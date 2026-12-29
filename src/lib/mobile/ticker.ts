import "server-only";
import { engagementTick } from "@/lib/mobile/engagement";
import { prereadTick } from "@/lib/automation/preread";
import { refreshDocsIfDue } from "@/lib/chat/refresh";
import { databaseConfigured } from "@/lib/db/client";
import { syncAssignments } from "@/lib/mobile/assignments";
import { sendAcademyDigest, syncPoolInterviews } from "@/lib/mobile/pool/notify";
import { isMissingSchema } from "@/lib/mobile/pool/schema";
import { sharesTickIfDue } from "@/lib/mobile/pool/shares-sync";
import { SYNC_EVERY_MS, syncPoolIfStale } from "@/lib/mobile/pool/sync";
import { syncPrepNotifications } from "@/lib/mobile/preps/notify";
import { syncMeetings } from "@/lib/team/meetings";
import { resumeRecordings } from "@/lib/team/recordings";
import { syncRecordingRequests } from "@/lib/team/recording-requests";
import { hubspotApplicationsTick } from "@/lib/hubspot/applications";
import { suggestionsTick } from "@/lib/mobile/pool/suggestions";
import { interviewReportsTick, interviewRoundsTick } from "@/lib/interview-rounds/tick";
import { resumeLoopTick } from "@/lib/resume-loop/pass";

/**
 * Once a minute: new Mentor assignments, reminders, escalations and job news become pushes (1.11.0:
 * blank Mentor cells are first filled from the ISE mapping, and the 09:15 / 18:00 IST task digests
 * go out; all inside syncAssignments, each step wrapped so it never stops the others), and
 * the drill-down tab's preps and interviews are synced (the SLA clock starts when a row first
 * appears) and pushed (preps/notify.ts). The Academy pool: its sheet copy every 10 minutes, the
 * company-sheet shares every hour (pool/shares-sync.ts, in the background), and the interview and
 * daily digest pushes for Academy candidates (pool/notify.ts).
 * Runs where the automation worker runs (AUTOMATION_WORKER=on: Render), or with MOBILE_TICKER=on.
 * A sleeping free Render instance doesn't tick; POST /api/automation/tick (the sheet's 5-minute
 * sweep or any cron) wakes it and runs one pass.
 */
const g = globalThis as unknown as { __mobileTicker?: NodeJS.Timeout; __recReqAt?: number; __mobileTickRunning?: boolean; __tickBeside?: Set<string> };
const EVERY_MS = 60_000;

const short = (err: unknown) => (err instanceof Error ? err.message.slice(0, 200) : String(err));

type TickResult = { tasks: { checked: number; pushed: number } | null; preps: { checked: number; pushed: number } | null; skipped?: boolean };

/**
 * One pass of both syncs; a failure of one never stops the other. One pass at a time per process: a
 * pass that is still running (a slow sheet read) makes the next minute's tick, or a POST
 * /api/automation/tick, skip instead of starting a second pass beside it (skipped: nothing checked
 * or pushed, as the steps' own guards answered when two passes overlapped).
 */
export async function mobileTick(): Promise<TickResult> {
  if (g.__mobileTickRunning) return { tasks: { checked: 0, pushed: 0 }, preps: { checked: 0, pushed: 0 }, skipped: true };
  g.__mobileTickRunning = true;
  try {
    return await tickOnce();
  } finally {
    g.__mobileTickRunning = false;
  }
}

/**
 * Starts a step that can take minutes beside the pass (one run of it at a time), so the pass stays
 * short and the next minute's pushes are never held back by it. Its failure is logged.
 */
function beside(name: string, work: () => Promise<unknown>, failed: string): void {
  const running = (g.__tickBeside ??= new Set<string>());
  if (running.has(name)) return;
  running.add(name);
  void work()
    .catch((err) => console.warn(failed, short(err)))
    .finally(() => running.delete(name));
}

async function tickOnce(): Promise<TickResult> {
  // Meetings (emails, Meet artifacts) and interrupted call recordings: transcribing one takes minutes.
  beside("prep-work", prepWorkTick, "[mobile] prep documents, meetings and calls tick failed:");
  // Free plan: 01:00–06:30 IST, resumes read ahead into the cache while nothing else runs (never throws).
  beside("preread", () => prereadTick(), "[preread] tick failed:");
  // Interview rounds (INTERVIEW_ROUNDS_SHEET_ID): meetings from the sheet, then scorecards from Meet transcripts.
  if (process.env.INTERVIEW_ROUNDS_SHEET_ID) {
    beside("interview-rounds", () => interviewRoundsTick(), "[interview-rounds] tick failed:");
    beside("interview-reports", () => interviewReportsTick(), "[interview-reports] tick failed:");
  }
  // Résumé refinement loop (RESUME_LOOP_SHEET_ID): rejections → feedback documents → updated résumés, every hour (IST clock).
  if (process.env.RESUME_LOOP_SHEET_ID) beside("resume-loop", () => resumeLoopTick(), "[resume-loop] tick failed:");
  // "Ask the pool": new and replaced resumes / feedback docs, every 10 minutes (its own turn-taking; never throws).
  beside("chat-docs", () => refreshDocsIfDue(), "[chat-docs] tick failed:");
  const [tasks, preps, pool, shares, academy] = await Promise.allSettled([
    syncAssignments(),
    syncPrepNotifications(),
    poolTick(),
    sharesTick(),
    academyTick(),
    // 1.15.0: the 19:30 day summary and the Monday applying nudge (never throws).
    engagementTick(),
  ]);
  if (tasks.status === "rejected") console.warn("[mobile] task tick failed:", short(tasks.reason));
  if (pool.status === "rejected") console.warn("[mobile] pool tick failed:", short(pool.reason));
  if (shares.status === "rejected") console.warn("[mobile] company shares tick failed:", short(shares.reason));
  if (academy.status === "rejected") console.warn("[mobile] Academy interview / digest tick failed:", short(academy.reason));
  if (preps.status === "rejected") console.warn("[mobile] prep tick failed:", short(preps.reason));
  return { tasks: tasks.status === "fulfilled" ? tasks.value : null, preps: preps.status === "fulfilled" ? preps.value : null };
}

/** The Academy priority pool's copy of the sheet, every 10 minutes. Skipped until migration 015 exists. */
async function poolTick(): Promise<void> {
  try {
    await syncPoolIfStale(SYNC_EVERY_MS, "ticker");
  } catch (err) {
    if (/relation "app.pool_\w+" does not exist/.test(short(err))) return;
    throw err;
  }
}

/**
 * The Academy candidates' company shares, hourly and single-flight (the run itself goes on in the
 * background; shares-sync.ts). Skipped until migration 020 exists; never throws into the other ticks.
 */
async function sharesTick(): Promise<void> {
  try {
    await sharesTickIfDue();
  } catch (err) {
    if (isMissingSchema(err)) return;
    console.warn("[mobile] company shares tick:", short(err));
  }
}

/** pool_interview pushes (every minute) and the 08:30 IST academy_digest. Skipped until migration 020 exists. */
async function academyTick(): Promise<void> {
  try {
    await syncPoolInterviews();
  } catch (err) {
    if (!isMissingSchema(err)) console.warn("[mobile] Academy interview pushes:", short(err));
  }
  try {
    await sendAcademyDigest();
  } catch (err) {
    if (!isMissingSchema(err)) console.warn("[mobile] Academy digest:", short(err));
  }
  // 1.17.0: HubSpot's applications (hourly, GET only, in the background) and the 09:30 suggestions.
  await hubspotApplicationsTick().catch((err) => console.warn("[mobile] HubSpot applications:", short(err)));
  await suggestionsTick().catch((err) => console.warn("[mobile] suggestions:", short(err)));
}

/** Meetings (due emails, reminders, Meet recordings) and interrupted call recordings. Skipped until migration 010 exists. */
async function prepWorkTick(): Promise<void> {
  try {
    await syncMeetings();
    await resumeRecordings();
    // 1.17.0: given preps / ended Meets without a recording → requests and reminders (every 5 min).
    if (Date.now() - (g.__recReqAt ?? 0) >= 5 * 60_000) {
      g.__recReqAt = Date.now();
      await syncRecordingRequests();
    }
  } catch (err) {
    if (/relation "app.(meetings|call_recordings)" does not exist/.test(short(err))) return;
    throw err;
  }
}

export function startMobileTicker(): void {
  const on = process.env.MOBILE_TICKER === "on" || (process.env.AUTOMATION_WORKER === "on" && process.env.MOBILE_TICKER !== "off");
  if (!on || g.__mobileTicker || !databaseConfigured()) return;
  const tick = () => {
    mobileTick()
      .then((r) => {
        const pushed = (r.tasks?.pushed ?? 0) + (r.preps?.pushed ?? 0);
        if (pushed) console.log(`[mobile] tick: ${r.tasks?.pushed ?? 0} task pushes, ${r.preps?.pushed ?? 0} prep pushes`);
      })
      .catch((err) => console.warn("[mobile] tick failed:", short(err)));
  };
  g.__mobileTicker = setInterval(tick, EVERY_MS);
  g.__mobileTicker.unref?.();
  setTimeout(tick, 15_000).unref?.();
  console.log("[mobile] ticker on (every 60 s): tasks, preps, Academy pool (hourly company shares)");
}
