import "server-only";
import { query } from "@/lib/db/client";
import { UserError } from "@/lib/mobile/http";
import { normRound } from "@/lib/mobile/preps/parse";
import { readPrepSnapshot } from "@/lib/mobile/preps/sheet";
import { hasRunBefore, markRun, release117SchemaReady } from "@/lib/mobile/pool/schema";
import { pushToUser } from "@/lib/mobile/push";
import { listRoster, type RosterUser } from "@/lib/mobile/roster";

/**
 * Recording requests (PSM 1.17.0). Too few prep calls reach us (6 phone recordings and no recorded
 * Meet for 209 preps given in the 30 days to 2026-12-05), so a given prep now asks for its recording:
 *
 * - A prep marked given (drill-down "Prep Given" Yes) with no phone recording submitted from the app, no
 *   recording link in the row and no recorded Meet opens a request (medium "call").
 * - A Meet that was to be recorded (prep, mock or guidance), ended over 2 hours ago and has no recording
 *   opens one too (medium "meet").
 * - Its mentors get `recording_missing`: 30 minutes after it opens (a Meet's at once), then at 10:00 IST
 *   the next day and the day after — at most 3, never between 21:30 and 08:30 IST.
 * - It closes by itself when a recording arrives (submitted), or when a mentor says it wasn't recorded
 *   and why (not_recorded) from the app.
 *
 * Only preps given (and Meets ended) after this went live are asked about: the first run is a baseline.
 */

export type RecordingState = "none" | "missing" | "submitted" | "not_recorded";
export type NotRecordedReason = "call_dropped" | "candidate_declined" | "in_person" | "recorder_failed" | "forgot" | "other";
export const NOT_RECORDED_REASONS: NotRecordedReason[] = ["call_dropped", "candidate_declined", "in_person", "recorder_failed", "forgot", "other"];

export interface PrepRecordingDto {
  state: RecordingState;
  medium: "call" | "meet" | null;
  since: string | null;
  reminders: number;
  reason: NotRecordedReason | null;
  note: string | null;
  by: string | null;
}

const NONE: PrepRecordingDto = {
  state: "none",
  medium: null,
  since: null,
  reminders: 0,
  reason: null,
  note: null,
  by: null,
};
const MARK = "recording_requests";
const FIRST_AFTER_MS = 30 * 60_000;
const MEET_GRACE_MS = 2 * 3_600_000;
const LOOKBACK_MS = 3 * 86_400_000;
const MAX_REMINDERS = 3;
const IST = 330 * 60_000;

/** Minutes since midnight IST. */
const istMinutes = (at: number) => Math.floor(((at + IST) % 86_400_000) / 60_000);
/** 10:00 IST on the day after [at]'s IST day. */
function nextMorning(at: number): number {
  const dayStart = at + IST - ((at + IST) % 86_400_000) - IST;
  return dayStart + 86_400_000 + 10 * 3_600_000;
}
const quiet = (at: number) => istMinutes(at) >= 21 * 60 + 30 || istMinutes(at) < 8 * 60 + 30;

/** When reminder number [n] (1-based) is due for a request that opened at [since] and was last reminded at [last]. */
export function reminderDueAt(n: number, since: number, last: number | null, medium: "call" | "meet"): number {
  if (n <= 1) return since + (medium === "call" ? FIRST_AFTER_MS : 0);
  return nextMorning(last ?? since);
}

/** Whether a push may go out now (reminder due, not past the cap, not in quiet hours). */
export function reminderNow(now: number, reminders: number, since: number, last: number | null, medium: "call" | "meet"): boolean {
  if (reminders >= MAX_REMINDERS) return false;
  if (now < reminderDueAt(reminders + 1, since, last, medium)) return false;
  return !quiet(now);
}

async function rolloutAt(): Promise<number | null> {
  if (!(await hasRunBefore(MARK))) return null;
  const rows = await query<{ at: Date }>("select at from app.sync_marks where name = $1", [MARK]);
  return rows[0]?.at.getTime() ?? null;
}

/** Prep keys that have a recording: a phone call submitted (not failed) or a Meet with its recording. */
async function recordedKeys(keys: string[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const rows = await query<{ key: string }>(
    `select distinct prep_key as key from app.call_recordings where status <> 'failed' and prep_key = any($1::text[])
     union
     select distinct ks.k from app.meetings m
       cross join lateral (select distinct k from unnest(array_append(coalesce(m.prep_keys, '{}'::text[]), m.prep_key)) as k) ks
      where (m.artifacts_status = 'ready' or m.recording_file_id is not null) and ks.k = any($1::text[])`,
    [keys],
  );
  return new Set(rows.map((r) => r.key));
}

/** One pass: open, close and remind. Never throws (returns what it did). */
export async function syncRecordingRequests(now = Date.now()): Promise<{ opened: number; closed: number; pushed: number }> {
  const out = { opened: 0, closed: 0, pushed: 0 };
  try {
    if (!(await release117SchemaReady())) return out;
    const rollout = await rolloutAt();
    if (rollout === null) {
      await markRun(MARK); // baseline: from now on
      return out;
    }
    const since = Math.max(rollout, now - LOOKBACK_MS);
    const snap = await readPrepSnapshot().catch(() => null);

    // 1. Preps given since the rollout without a recording → call requests.
    const given = await query<{ key: string; done_at: Date }>(
      "select key, done_at from app.prep_rows where prep_status = 'done' and done_at is not null and done_at >= $1",
      [new Date(since)],
    );
    const meetKeys = new Set(
      (
        await query<{ k: string }>(
          `select distinct k from app.meetings m cross join lateral unnest(array_append(coalesce(m.prep_keys, '{}'::text[]), m.prep_key)) as k
            where m.status <> 'cancelled' and m.record and k is not null and m.starts_at >= $1`,
          [new Date(since - 7 * 86_400_000)],
        )
      ).map((r) => r.k),
    );
    const recorded = await recordedKeys(given.map((g) => g.key));
    const toOpen = given.filter((g) => !recorded.has(g.key) && !meetKeys.has(g.key) && !snap?.byKey.get(g.key)?.recordingUrl);
    if (toOpen.length) {
      const res = await query(
        `insert into app.recording_requests (prep_key, medium, since)
         select k, 'call', s from unnest($1::text[], $2::timestamptz[]) as x(k, s)
         on conflict (prep_key, medium) do nothing returning 1`,
        [toOpen.map((g) => g.key), toOpen.map((g) => g.done_at)],
      );
      out.opened += res.length;
    }

    // 2. Meets that were to be recorded, ended 2 h ago, and have no recording → meet requests.
    const meets = await query<{ id: string; key: string; ends_at: Date }>(
      `select m.id, coalesce(m.prep_key, m.prep_keys[1], 'm:' || m.id::text) as key, m.ends_at from app.meetings m
        where m.record and m.status <> 'cancelled' and m.ends_at is not null and m.ends_at <= $1 and m.ends_at >= $2
          and coalesce(m.artifacts_status, 'none') <> 'ready' and m.recording_file_id is null`,
      [new Date(now - MEET_GRACE_MS), new Date(since)],
    );
    if (meets.length) {
      out.opened += (
        await query(
          `insert into app.recording_requests (prep_key, medium, meeting_id, since)
         select k, 'meet', id, s from unnest($1::text[], $2::uuid[], $3::timestamptz[]) as x(k, id, s)
         on conflict (prep_key, medium) do nothing returning 1`,
          [meets.map((m) => m.key.slice(0, 64)), meets.map((m) => m.id), meets.map((m) => new Date(m.ends_at.getTime() + MEET_GRACE_MS))],
        )
      ).length;
    }

    // 3. Close the ones whose recording arrived.
    const open = await query<{
      prep_key: string;
      medium: "call" | "meet";
      meeting_id: string | null;
      since: Date;
      reminders: number;
      last_reminded_at: Date | null;
    }>("select prep_key, medium, meeting_id, since, reminders, last_reminded_at from app.recording_requests where state = 'missing'");
    const nowRecorded = await recordedKeys(open.map((o) => o.prep_key));
    const meetDone = new Set(
      (
        await query<{ id: string }>(
          "select id from app.meetings where id = any($1::uuid[]) and (artifacts_status = 'ready' or recording_file_id is not null)",
          [open.filter((o) => o.meeting_id).map((o) => o.meeting_id)],
        )
      ).map((r) => r.id),
    );
    const closed = open.filter(
      (o) => nowRecorded.has(o.prep_key) || (o.meeting_id && meetDone.has(o.meeting_id)) || (o.medium === "call" && snap?.byKey.get(o.prep_key)?.recordingUrl),
    );
    if (closed.length) {
      await query(
        `update app.recording_requests r set state = 'submitted', resolved_at = now(), updated_at = now()
           from unnest($1::text[], $2::text[]) as x(k, m) where r.prep_key = x.k and r.medium = x.m and r.state = 'missing'`,
        [closed.map((c) => c.prep_key), closed.map((c) => c.medium)],
      );
      out.closed += closed.length;
    }

    // 4. Remind.
    const closedSet = new Set(closed.map((c) => `${c.prep_key}|${c.medium}`));
    const due = open.filter(
      (o) => !closedSet.has(`${o.prep_key}|${o.medium}`) && reminderNow(now, o.reminders, o.since.getTime(), o.last_reminded_at?.getTime() ?? null, o.medium),
    );
    if (!due.length) return out;
    const roster = await listRoster();
    const mentorsByKey = new Map(
      (
        await query<{ key: string; mentor_emails: string[] | null }>("select key, mentor_emails from app.prep_rows where key = any($1::text[])", [
          due.map((d) => d.prep_key),
        ])
      ).map((r) => [r.key, r.mentor_emails ?? []]),
    );
    const meetOwner = new Map(
      (
        await query<{
          id: string;
          created_by: string;
          company: string | null;
          title: string | null;
          kind: string;
        }>("select id, created_by, company, title, kind from app.meetings where id = any($1::uuid[])", [
          due.filter((d) => d.meeting_id).map((d) => d.meeting_id),
        ])
      ).map((m) => [m.id, m]),
    );
    for (const d of due) {
      const p = snap?.byKey.get(d.prep_key);
      const meet = d.meeting_id ? meetOwner.get(d.meeting_id) : undefined;
      const emails = new Set<string>([...(mentorsByKey.get(d.prep_key) ?? []), ...(d.medium === "meet" && meet?.created_by ? [meet.created_by] : [])]);
      const targets = [...emails]
        .map((e) => roster.find((u) => u.active && (u.email === e || u.signInEmails?.includes(e))))
        .filter((u): u is RosterUser => Boolean(u));
      const n = d.reminders + 1;
      const who = [p?.candidate, p?.company ?? meet?.company ?? undefined].filter(Boolean).join(" · ") || meet?.title || "your prep";
      const title = d.medium === "meet" ? `No recording for the Meet · ${who}` : `Submit the call recording · ${who}`;
      const body =
        d.medium === "meet"
          ? "The Meet ended without a recording. Upload the recording, or say why it wasn't recorded."
          : n === 1
            ? "The prep is marked given. Submit the call from the prep, or say why it wasn't recorded."
            : `Reminder ${n} of ${MAX_REMINDERS}: the prep's call recording is still missing.`;
      for (const t of targets) {
        const r = await pushToUser({
          email: t.email,
          kind: "recording_missing",
          data: {
            ...(d.prep_key.startsWith("m:") ? { meetingId: d.meeting_id ?? "" } : { prepId: d.prep_key }),
            candidate: p?.candidate ?? "",
            company: p?.company ?? meet?.company ?? "",
            round: normRound(p?.round ?? "") || (meet?.kind ?? ""),
            medium: d.medium,
            reminder: String(n),
            title,
            body,
          },
          dedupeKey: `rec:${d.prep_key}:${d.medium}:${n}:${t.email}`,
        }).catch(() => ({ delivered: 0, skipped: true }));
        if (!r.skipped) out.pushed++;
      }
    }
    // Every reminded request's counter in one statement (each push above claimed its own dedupe key,
    // so a pass that stops half-way never sends a reminder twice).
    await query(
      `update app.recording_requests r set reminders = x.n, last_reminded_at = now(), updated_at = now()
         from unnest($1::text[], $2::text[], $3::int[]) as x(k, m, n) where r.prep_key = x.k and r.medium = x.m and r.state = 'missing'`,
      [due.map((d) => d.prep_key), due.map((d) => d.medium), due.map((d) => d.reminders + 1)],
    );
    if (out.pushed || out.opened || out.closed) console.log(`[recordings] requests: ${out.opened} opened, ${out.closed} closed, ${out.pushed} reminders`);
    return out;
  } catch (err) {
    console.warn("[recordings] request sync failed:", err instanceof Error ? err.message.slice(0, 200) : err);
    return out;
  }
}

/** Closes a prep's open requests at once when a recording is submitted from the app. Never throws. */
export async function recordingSubmitted(prepKey: string): Promise<void> {
  try {
    if (!(await release117SchemaReady())) return;
    await query("update app.recording_requests set state = 'submitted', resolved_at = now(), updated_at = now() where prep_key = $1 and state <> 'submitted'", [
      prepKey,
    ]);
  } catch {
    // The next sync closes it.
  }
}

/** The recording state of each prep for the app (PrepItem.recording). */
export async function prepRecordingStates(preps: { key: string; prepStatus: string; recordingUrl: string }[]): Promise<Map<string, PrepRecordingDto>> {
  const out = new Map<string, PrepRecordingDto>();
  const keys = preps.map((p) => p.key);
  if (!keys.length || !(await release117SchemaReady().catch(() => false))) return out;
  const [recorded, requests] = await Promise.all([
    recordedKeys(keys),
    query<{
      prep_key: string;
      medium: "call" | "meet";
      state: RecordingState;
      since: Date;
      reminders: number;
      reason: NotRecordedReason | null;
      note: string | null;
      resolved_by: string | null;
    }>(
      "select prep_key, medium, state, since, reminders, reason, note, resolved_by from app.recording_requests where prep_key = any($1::text[]) order by (state = 'missing') desc, updated_at desc",
      [keys],
    ),
  ]);
  const req = new Map<string, (typeof requests)[number]>();
  for (const r of requests) if (!req.has(r.prep_key)) req.set(r.prep_key, r);
  for (const p of preps) {
    const r = req.get(p.key);
    if (recorded.has(p.key) || p.recordingUrl)
      out.set(p.key, {
        ...NONE,
        state: "submitted",
        medium: r?.medium ?? null,
      });
    else if (r) {
      out.set(p.key, {
        state: r.state,
        medium: r.medium,
        since: r.since.toISOString(),
        reminders: r.reminders,
        reason: r.reason,
        note: r.note,
        by: r.resolved_by,
      });
    } else out.set(p.key, NONE);
  }
  return out;
}

/** POST /preps/{prepId}/recording-status: not recorded (with a reason) or back to missing. */
export async function setRecordingStatus(
  user: RosterUser,
  prepKey: string,
  body: { state?: unknown; reason?: unknown; note?: unknown },
): Promise<PrepRecordingDto> {
  if (!(await release117SchemaReady())) throw new UserError(503, "This needs the 1.17 database update. Try again later.", "not_ready");
  const state = body.state === "not_recorded" || body.state === "missing" ? body.state : null;
  if (!state) throw new UserError(400, 'state must be "not_recorded" or "missing".', "invalid_body");
  const reason = typeof body.reason === "string" && (NOT_RECORDED_REASONS as string[]).includes(body.reason) ? (body.reason as NotRecordedReason) : null;
  if (state === "not_recorded" && !reason) throw new UserError(400, "Pick why it wasn't recorded.", "invalid_body");
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) || null : null;
  const snap = await readPrepSnapshot().catch(() => null);
  if (!snap?.byKey.get(prepKey) && !(await query("select 1 from app.prep_rows where key = $1", [prepKey])).length) {
    throw new UserError(404, "This prep doesn't exist.", "not_found");
  }
  if (state === "not_recorded") {
    // The open request (call or Meet) is the one answered; with none open, the call's.
    const open = await query<{ medium: string }>("select medium from app.recording_requests where prep_key = $1 and state = 'missing' order by since limit 1", [
      prepKey,
    ]);
    const medium = open[0]?.medium ?? "call";
    await query(
      `insert into app.recording_requests (prep_key, medium, state, reason, note, resolved_by, resolved_at)
       values ($1, $2, 'not_recorded', $3, $4, $5, now())
       on conflict (prep_key, medium) do update set state = 'not_recorded', reason = excluded.reason, note = excluded.note,
         resolved_by = excluded.resolved_by, resolved_at = now(), updated_at = now()
       where app.recording_requests.state <> 'submitted'`,
      [prepKey, medium, reason, note, user.email],
    );
  } else {
    await query(
      `update app.recording_requests set state = 'missing', reason = null, note = null, resolved_by = null, resolved_at = null, updated_at = now()
        where prep_key = $1 and state = 'not_recorded'`,
      [prepKey],
    );
  }
  await query("insert into app.prep_events (prep_key, actor_email, action, value) values ($1, $2, $3, $4)", [
    prepKey,
    user.email,
    "recording_status",
    state === "not_recorded" ? `not recorded: ${reason}${note ? ` (${note})` : ""}` : "recording missing again",
  ]).catch(() => undefined);
  const p = snap?.byKey.get(prepKey);
  return (
    (
      await prepRecordingStates([
        {
          key: prepKey,
          prepStatus: p?.prepStatus ?? "done",
          recordingUrl: p?.recordingUrl ?? "",
        },
      ])
    ).get(prepKey) ?? NONE
  );
}

/** Analytics.recordings: preps given in the range and how many have their recording, per mentor. */
export async function recordingCoverage(
  given: { key: string; mentorEmails: string[]; hasLink?: boolean }[],
  roster: RosterUser[],
): Promise<{
  given: number;
  recorded: number;
  notRecorded: number;
  missing: number;
  coveragePercent: number | null;
  byMember: {
    email: string;
    name: string;
    given: number;
    recorded: number;
    notRecorded: number;
    missing: number;
  }[];
}> {
  const keys = [...new Set(given.map((g) => g.key))];
  const recorded = await recordedKeys(keys).catch(() => new Set<string>());
  const notRecorded = new Set<string>();
  if (await release117SchemaReady().catch(() => false)) {
    for (const r of await query<{ prep_key: string }>(
      "select distinct prep_key from app.recording_requests where state = 'not_recorded' and prep_key = any($1::text[])",
      [keys],
    )) {
      notRecorded.add(r.prep_key);
    }
  }
  const per = new Map<
    string,
    {
      email: string;
      name: string;
      given: number;
      recorded: number;
      notRecorded: number;
      missing: number;
    }
  >();
  let rec = 0;
  let nr = 0;
  for (const g of given) {
    const isRec = recorded.has(g.key) || Boolean(g.hasLink);
    const isNr = !isRec && notRecorded.has(g.key);
    if (isRec) rec++;
    else if (isNr) nr++;
    for (const email of new Set(g.mentorEmails)) {
      const u = roster.find((r) => r.email === email);
      const row = per.get(email) ?? {
        email,
        name: u?.name ?? email,
        given: 0,
        recorded: 0,
        notRecorded: 0,
        missing: 0,
      };
      row.given++;
      if (isRec) row.recorded++;
      else if (isNr) row.notRecorded++;
      else row.missing++;
      per.set(email, row);
    }
  }
  const total = given.length;
  return {
    given: total,
    recorded: rec,
    notRecorded: nr,
    missing: total - rec - nr,
    coveragePercent: total ? Math.round((rec / total) * 100) : null,
    byMember: [...per.values()].sort((a, b) => b.given - a.given),
  };
}
