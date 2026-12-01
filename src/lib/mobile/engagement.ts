import "server-only";
import { query } from "@/lib/db/client";
import { applyingFor } from "@/lib/mobile/pool/applying";
import { addDays, atIst, dayOf } from "@/lib/mobile/preps/parse";
import { readPrepSnapshot } from "@/lib/mobile/preps/sheet";
import { mentorsOf } from "@/lib/mobile/preps/track";
import { pushToUser } from "@/lib/mobile/push";
import { listRoster, matchMentor, type RosterUser } from "@/lib/mobile/roster";
import { prepCallTotals, SHORT_PREP_SEC } from "@/lib/team/prep-calls";

/**
 * Pushes that keep the team's day visible (PSM 1.15.0), each at most once (dedupe keys):
 *   prep_short      right after a prep call is processed, when the prep's calls add up to less than
 *                   10 minutes → the mentor who gave it;
 *   day_summary     19:30 IST — what I did today (calls, minutes, preps given, short preps); leads and
 *                   admins get the team's numbers too. Nothing is sent on a day with nothing done;
 *   applying_nudge  Mondays 10:30 IST — my candidates not actively applying this month (they applied
 *                   to less than half of the companies they could apply to) → each mentor.
 */

const g = globalThis as unknown as { __daySummary?: string; __applyingNudge?: string };
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 160);
const minutes = (sec: number) => Math.round(sec / 60);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ── prep_short ──────────────────────────────────────────────────────────────

/** After a call on [prepKey] finished: a push to [mentorEmail] when the prep's calls add up to less than 10 minutes. */
export async function notifyShortPrep(prepKey: string, mentorEmail: string, ctx: { candidate: string; company: string; round: string }): Promise<boolean> {
  const t = (await prepCallTotals([prepKey])).get(prepKey);
  if (!t?.short) return false;
  const who = [ctx.candidate, [ctx.company, ctx.round].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  const r = await pushToUser({
    email: mentorEmail,
    kind: "prep_short",
    dedupeKey: `prep_short:${prepKey}`,
    data: {
      prepId: prepKey,
      candidate: ctx.candidate,
      company: ctx.company,
      round: ctx.round,
      totalSec: String(t.totalSec),
      title: "Prep under 10 minutes",
      body: `${who || "This prep"}: ${minutes(t.totalSec) || "<1"} min in all. A prep this short rarely covers the round; plan a follow-up call.`,
    },
  });
  return !r.skipped;
}

// ── day_summary ─────────────────────────────────────────────────────────────

export interface DayWork {
  calls: number;
  callSec: number;
  prepsGiven: number;
  shortPreps: number;
}

export function daySummaryText(mine: DayWork, team: DayWork | null): { title: string; body: string } | null {
  const line = (w: DayWork) =>
    [
      w.calls ? `${plural(w.calls, "call")} · ${minutes(w.callSec)} min` : "",
      w.prepsGiven ? `${plural(w.prepsGiven, "prep")} given` : "",
      w.shortPreps ? `${w.shortPreps} under 10 min` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  const me = line(mine);
  const all = team ? line(team) : "";
  if (!me && !all) return null;
  return {
    title: me ? "Your day in numbers" : "The team's day",
    body: [me, all && `Team: ${all}`].filter(Boolean).join("\n"),
  };
}

/** 19:30–22:00 IST, once a day per person. */
export async function sendDaySummaries(now = new Date()): Promise<number> {
  const today = dayOf(now);
  const minute = Math.round((now.getTime() - atIst(today, 0).getTime()) / 60_000);
  if (minute < 19 * 60 + 30 || minute >= 22 * 60 || g.__daySummary === today) return 0;
  const [roster, snap, calls] = await Promise.all([
    listRoster(),
    readPrepSnapshot(),
    query<{ email: string; secs: number; prep_key: string | null }>(
      `select mentor_email as email, duration_sec as secs, prep_key from app.call_recordings
        where status <> 'failed' and call_at >= $1 and call_at < $2
       union all
       select created_by, duration_sec, coalesce(prep_key, prep_keys[1]) from app.meetings
        where kind in ('prep', 'mock', 'guidance') and artifacts_status = 'ready' and duration_sec is not null and starts_at >= $1 and starts_at < $2`,
      [atIst(today, 0), atIst(addDays(today, 1), 0)],
    ),
  ]);
  const totals = await prepCallTotals(calls.map((c) => c.prep_key ?? ""));
  const work = new Map<string, DayWork>();
  const of = (email: string) => {
    const w = work.get(email) ?? { calls: 0, callSec: 0, prepsGiven: 0, shortPreps: 0 };
    work.set(email, w);
    return w;
  };
  const shortSeen = new Set<string>();
  for (const c of calls) {
    const w = of(c.email);
    w.calls++;
    w.callSec += Number(c.secs) || 0;
    const t = c.prep_key ? totals.get(c.prep_key) : undefined;
    if (c.prep_key && t && t.totalSec < SHORT_PREP_SEC && !shortSeen.has(`${c.email}|${c.prep_key}`)) {
      shortSeen.add(`${c.email}|${c.prep_key}`);
      w.shortPreps++;
    }
  }
  for (const p of snap.preps) {
    if (p.prepStatus !== "done" || p.prepDay !== today) continue;
    for (const m of mentorsOf(p, roster)) if (m.email) of(m.email).prepsGiven++;
  }
  const team: DayWork = [...work.values()].reduce((a, w) => ({ calls: a.calls + w.calls, callSec: a.callSec + w.callSec, prepsGiven: a.prepsGiven + w.prepsGiven, shortPreps: a.shortPreps + w.shortPreps }), {
    calls: 0,
    callSec: 0,
    prepsGiven: 0,
    shortPreps: 0,
  });
  let sent = 0;
  for (const u of roster.filter((r) => r.active)) {
    const lead = u.role === "admin" || u.role === "lead";
    const text = daySummaryText(work.get(u.email) ?? { calls: 0, callSec: 0, prepsGiven: 0, shortPreps: 0 }, lead ? team : null);
    if (!text) continue;
    const r = await pushToUser({ email: u.email, kind: "day_summary", dedupeKey: `day_summary:${today}:${u.email}`, data: { day: today, ...text } }).catch((err) => {
      console.warn("[engagement] day summary push failed:", short(err));
      return null;
    });
    if (r && !r.skipped) sent++;
  }
  g.__daySummary = today;
  return sent;
}

// ── applying_nudge ──────────────────────────────────────────────────────────

export function applyingNudgeText(inactive: number, monthLabel: string): { title: string; body: string } | null {
  if (inactive <= 0) return null;
  return {
    title: `${plural(inactive, "candidate")} not actively applying`,
    body: `${monthLabel}: applied to less than half of this month's companies they could apply to. Tap to see who and nudge them.`,
  };
}

/** Mondays 10:30–13:00 IST, once a week per mentor (only mentors with candidates not actively applying). */
export async function sendApplyingNudges(now = new Date()): Promise<number> {
  const today = dayOf(now);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const minute = Math.round((now.getTime() - atIst(today, 0).getTime()) / 60_000);
  if (weekday !== 1 || minute < 10 * 60 + 30 || minute >= 13 * 60 || g.__applyingNudge === today) return 0;
  const [roster, people] = await Promise.all([
    listRoster(),
    query<{ uid: string; yog: number | null; mentor_name: string }>("select uid, yog, mentor_name from app.pool_candidates where removed_at is null"),
  ]);
  const applying = await applyingFor(people, { all: true });
  g.__applyingNudge = today;
  if (!applying) return 0;
  const byMentor = new Map<string, { user: RosterUser; inactive: number; month: string }>();
  for (const p of people) {
    const a = applying.get(p.uid);
    if (a?.status !== "inactive" || !p.mentor_name.trim()) continue;
    const u = matchMentor(p.mentor_name, roster);
    if (!u?.active) continue;
    const cur = byMentor.get(u.email) ?? { user: u, inactive: 0, month: a.monthLabel };
    cur.inactive++;
    byMentor.set(u.email, cur);
  }
  let sent = 0;
  for (const { user, inactive, month } of byMentor.values()) {
    const text = applyingNudgeText(inactive, month);
    if (!text) continue;
    const r = await pushToUser({ email: user.email, kind: "applying_nudge", dedupeKey: `applying_nudge:${today}:${user.email}`, data: { filter: "applying_inactive", month, ...text } }).catch(
      (err) => {
        console.warn("[engagement] applying nudge push failed:", short(err));
        return null;
      },
    );
    if (r && !r.skipped) sent++;
  }
  return sent;
}

/** The ticker's entry point: never throws into the other ticks. */
export async function engagementTick(now = new Date()): Promise<void> {
  await sendDaySummaries(now).catch((err) => console.warn("[engagement] day summaries:", short(err)));
  await sendApplyingNudges(now).catch((err) => console.warn("[engagement] applying nudges:", short(err)));
}
