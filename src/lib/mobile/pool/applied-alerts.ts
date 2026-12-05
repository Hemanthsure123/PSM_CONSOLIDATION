import "server-only";
import { query } from "@/lib/db/client";
import { sameCompany } from "@/lib/mobile/pool/companies-model";
import { poolPeople } from "@/lib/mobile/pool/notify";
import { release117SchemaReady } from "@/lib/mobile/pool/schema";
import { pushToUser } from "@/lib/mobile/push";
import { listRoster, matchMentor, type RosterUser } from "@/lib/mobile/roster";

/**
 * "Your candidate applied" (PSM 1.17.0, push `pool_applied`). Two sources call this with the
 * applications they saw for the first time: the internal sheets (applications-sync.ts, hourly) and
 * HubSpot's application records (hubspot/applications.ts, GET only, hourly). One alert per candidate and
 * job whichever source sees it first; an application the company sheet's applications tab already told
 * the mentor about (pool_shared "Applied to …") is not told again.
 *
 * Only applications made in the last 72 hours alert: a backfill (a sheet or a job read for the first
 * time) never floods anyone. More than MAX_EACH for one mentor in one run come as one summary push.
 * Candidates without a mentor go to the admins, as one summary push per run.
 */

export interface AppliedEvent {
  uid: string;
  jobId: string;
  company: string;
  role: string;
  appliedAt: Date | null;
  source: "sheet" | "hubspot";
}

export const APPLIED_MAX_AGE_MS = 72 * 3_600_000;
const MAX_EACH = 5;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Whether an application is recent enough to alert about. */
export function alertable(appliedAt: Date | null, firstSeenAt: Date = new Date(), now = Date.now()): boolean {
  const at = appliedAt?.getTime() ?? firstSeenAt.getTime();
  return now - at <= APPLIED_MAX_AGE_MS && at <= now + 3_600_000;
}

/** "applied 2 h ago" / "applied today" for the push body. */
function whenText(at: Date | null, now = Date.now()): string {
  if (!at) return "just now";
  const h = Math.round((now - at.getTime()) / 3_600_000);
  if (h < 1) return "just now";
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

/** Sends the alerts for one run; returns how many pushes went out. Never throws. */
export async function notifyApplied(events: AppliedEvent[], run: string, now = Date.now()): Promise<number> {
  try {
    const fresh = events.filter((e) => e.uid && e.jobId && alertable(e.appliedAt, new Date(now), now));
    // Applications that answer a suggestion close it (applied), recent or not.
    await markSuggestionsApplied(events).catch(() => undefined);
    if (!fresh.length) return 0;
    const unique = new Map<string, AppliedEvent>();
    for (const e of fresh) if (!unique.has(`${e.uid}|${e.jobId}`)) unique.set(`${e.uid}|${e.jobId}`, e);
    const list = [...unique.values()];

    // Told before: this candidate and job (any source), or the same company's applications tab.
    const told = await query<{
      uid: string;
      job: string | null;
      company: string | null;
      kind: string;
    }>(
      `select data->>'uid' as uid, data->>'jobId' as job, data->>'company' as company, kind from app.notifications
        where kind in ('pool_applied', 'pool_shared') and at > now() - interval '21 days' and data->>'uid' = any($1::text[])`,
      [list.map((e) => e.uid)],
    );
    const already = (e: AppliedEvent) =>
      told.some(
        (t) =>
          t.uid === e.uid && ((t.kind === "pool_applied" && t.job === e.jobId) || (t.kind === "pool_shared" && t.company && sameCompany(t.company, e.company))),
      );

    const [people, roster] = await Promise.all([poolPeople(), listRoster()]);
    const byUid = new Map(people.map((p) => [p.uid, p]));
    const admins = roster.filter((u) => u.active && u.role === "admin");
    const perMentor = new Map<string, { user: RosterUser; items: { e: AppliedEvent; name: string }[] }>();
    const unassigned: { e: AppliedEvent; name: string }[] = [];
    for (const e of list) {
      if (already(e)) continue;
      const p = byUid.get(e.uid);
      if (!p) continue;
      const m = p.mentor_name ? matchMentor(p.mentor_name, roster) : null;
      const item = { e, name: p.name || "Academy candidate" };
      if (m?.active) {
        const slot = perMentor.get(m.email) ?? { user: m, items: [] };
        slot.items.push(item);
        perMentor.set(m.email, slot);
      } else unassigned.push(item);
    }

    let n = 0;
    const send = async (email: string, data: Record<string, string>, dedupeKey: string) => {
      const r = await pushToUser({
        email,
        kind: "pool_applied",
        data,
        dedupeKey,
      }).catch(() => null);
      if (r && !r.skipped) n++;
    };
    for (const { user, items } of perMentor.values()) {
      if (items.length <= MAX_EACH) {
        for (const { e, name } of items) {
          await send(
            user.email,
            {
              uid: e.uid,
              name,
              company: e.company,
              role: e.role,
              jobId: e.jobId,
              source: e.source,
              title: clip(`${name} applied · ${e.company}`, 200),
              body: clip(`${e.role || "Open role"} · applied ${whenText(e.appliedAt, now)}`, 1000),
            },
            `applied:${e.uid}:${e.jobId}:${user.email}`.slice(0, 200),
          );
        }
      } else {
        // Each one still claims its own key (a row without a title: not in the inbox), so another
        // source seeing the same application later never repeats it one by one.
        for (const { e } of items) {
          await query(
            "insert into app.notifications (user_email, kind, dedupe_key, data, delivered) values ($1, 'pool_applied', $2, $3, 0) on conflict (dedupe_key) do nothing",
            [
              user.email,
              `applied:${e.uid}:${e.jobId}:${user.email}`.slice(0, 200),
              JSON.stringify({
                uid: e.uid,
                jobId: e.jobId,
                company: e.company,
                summarised: "true",
              }),
            ],
          ).catch(() => undefined);
        }
        const names = items.slice(0, 3).map((x) => `${x.name} → ${x.e.company}`);
        await send(
          user.email,
          {
            summary: "true",
            count: String(items.length),
            title: `${items.length} of your candidates applied`,
            body: clip(`${names.join(", ")}${items.length > 3 ? ` +${items.length - 3} more` : ""}`, 1000),
          },
          `applied:summary:${run}:${user.email}`.slice(0, 200),
        );
      }
    }
    if (unassigned.length && admins.length) {
      for (const { e } of unassigned) {
        await query(
          "insert into app.notifications (user_email, kind, dedupe_key, data, delivered) values ($1, 'pool_applied', $2, $3, 0) on conflict (dedupe_key) do nothing",
          [
            admins[0].email,
            `applied:${e.uid}:${e.jobId}:unassigned`.slice(0, 200),
            JSON.stringify({
              uid: e.uid,
              jobId: e.jobId,
              company: e.company,
              summarised: "true",
            }),
          ],
        ).catch(() => undefined);
      }
      const names = unassigned.slice(0, 3).map((x) => `${x.name} → ${x.e.company}`);
      for (const a of admins) {
        await send(
          a.email,
          {
            summary: "true",
            count: String(unassigned.length),
            title: `${unassigned.length} Academy candidate${unassigned.length === 1 ? "" : "s"} without a mentor applied`,
            body: clip(`${names.join(", ")}${unassigned.length > 3 ? ` +${unassigned.length - 3} more` : ""}`, 1000),
          },
          `applied:unassigned:${run}:${a.email}`.slice(0, 200),
        );
      }
    }
    if (n) console.log(`[applied] ${n} pushes (${run})`);
    return n;
  } catch (err) {
    console.warn("[applied] alerts failed:", err instanceof Error ? err.message.slice(0, 200) : err);
    return 0;
  }
}

/** Open suggestions for a job the candidate has now applied to become "applied". */
async function markSuggestionsApplied(events: AppliedEvent[]): Promise<void> {
  if (!events.length || !(await release117SchemaReady())) return;
  await query(
    `update app.suggestions s set status = 'applied', applied_at = coalesce(x.at, now()), updated_at = now()
       from unnest($1::text[], $2::text[], $3::timestamptz[]) as x(uid, job, at)
      where s.uid = x.uid and s.job_id = x.job and s.status in ('new', 'asked')`,
    [events.map((e) => e.uid), events.map((e) => e.jobId), events.map((e) => e.appliedAt)],
  );
}
