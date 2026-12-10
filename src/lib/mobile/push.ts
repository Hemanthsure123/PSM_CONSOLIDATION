import "server-only";
import { JWT } from "google-auth-library";
import { query } from "@/lib/db/client";
import { env } from "@/lib/env";
import { normalizePrivateKey } from "@/lib/private-key";
import { listRoster } from "@/lib/mobile/roster";
import { copySubscribers } from "@/lib/mobile/user-settings";

/**
 * FCM HTTP v1 pushes through the existing service account (it has "Firebase Cloud Messaging API
 * Admin" in project FCM_PROJECT_ID). Data messages only: the app builds every notification itself
 * (PushMessage in docs/mobile-api.yaml). Each push is recorded in app.notifications; a dedupe key
 * makes sure a reminder goes out once even if two server ticks race.
 */

export type PushKind =
  | "assignment"
  | "reminder"
  | "overdue"
  | "escalation"
  | "job_update"
  | "test"
  | "prep_assigned"
  | "prep_reminder"
  | "prep_overdue"
  | "prep_escalation"
  | "prep_unassigned"
  | "interview_checkin"
  | "prep_digest"
  | "recording_ready"
  | "meeting_reminder"
  | "prep_doc_ready"
  | "rsa_ready"
  | "admin_notice"
  | "app_update"
  | "team_account"
  | "task_unassigned"
  | "feedback"
  | "pool_assigned"
  | "pool_shared"
  | "pool_status"
  | "pool_interview"
  | "pool_meeting"
  | "academy_digest"
  | "task_done"
  | "task_digest"
  | "feedback_doc_ready"
  | "prep_short"
  | "day_summary"
  | "applying_nudge"
  | "pool_applied"
  | "pool_suggestion"
  | "recording_missing"
  | "ai_budget"
  | "mentor_copy";

const g = globalThis as unknown as { __fcmAuth?: JWT };

function auth(): JWT {
  g.__fcmAuth ??= new JWT({
    email: process.env.GCP_SERVICE_ACCOUNT_CLIENT_EMAIL,
    key: normalizePrivateKey(process.env.GCP_SERVICE_ACCOUNT_PRIVATE_KEY),
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  return g.__fcmAuth;
}

async function sendOne(token: string, data: Record<string, string>, accessToken: string): Promise<"ok" | "dead" | "error"> {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${env.mobile.fcmProjectId}/messages:send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message: { token, data, android: { priority: "HIGH", ttl: "86400s" } } }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!res) return "error";
  if (res.ok) return "ok";
  const body = (await res.json().catch(() => ({}))) as { error?: { status?: string; details?: { errorCode?: string }[] } };
  const code = body.error?.details?.find((d) => d.errorCode)?.errorCode ?? body.error?.status ?? "";
  // The app was uninstalled or the token rotated: forget it.
  if (res.status === 404 || code === "UNREGISTERED" || (res.status === 400 && /INVALID_ARGUMENT/.test(code))) return "dead";
  return "error";
}

export interface PushRequest {
  email: string;
  kind: PushKind;
  data: Record<string, string>;
  /** One push per key, ever (e.g. "reminder:half:<taskId>"). Omit for one-offs like tests. */
  dedupeKey?: string;
  taskId?: string;
  jobId?: string;
}

/**
 * The line the app's notification inbox shows for a push (the bell icon). Pushes that carry their
 * own title / body keep them; the others get a plain sentence from their fields.
 */
export function inboxText(kind: PushKind, d: Record<string, string>): { title: string; body: string } {
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  if (d.title) return { title: clip(d.title, 200), body: clip(d.body ?? "", 1000) };
  const who = [d.candidate, d.company, d.round].filter(Boolean).join(" · ");
  const company = d.company || "a company";
  const t: Record<PushKind, [string, string]> = {
    assignment: [`New task · ${company}`, d.profilesRequired ? `${d.profilesRequired} profiles required.` : "Open the task to start."],
    reminder: [`Reminder · ${company}`, "This task is still waiting to be started."],
    overdue: [`Overdue · ${company}`, "This task is past its deadline."],
    escalation: [`Escalation · ${company}`, "A task on your team needs attention."],
    job_update: [`${company} · screening ${d.jobStatus ?? "updated"}`, d.earlyShortlist === "true" ? "The early shortlist is ready." : "Open the job for details."],
    test: ["Test notification", "Notifications work on this phone."],
    prep_assigned: [`Prep assigned · ${who || company}`, "Open the prep to get started."],
    prep_reminder: [`Prep due soon · ${who || company}`, "Give the prep before the interview."],
    prep_overdue: [`Prep overdue · ${who || company}`, "This prep is past its time."],
    prep_escalation: [`Prep needs attention · ${who || company}`, "A prep on your team is overdue."],
    prep_unassigned: [`No one on this prep · ${who || company}`, "Assign a mentor."],
    interview_checkin: [`How did the interview go? · ${who || company}`, "Update the candidate's status."],
    prep_digest: ["Your day", ""],
    recording_ready: [`Call recording ready · ${who || company}`, "Its transcript and summary are in the sheet."],
    meeting_reminder: ["Meeting soon", d.company ? `With ${d.company}.` : "Your meeting starts in 10 minutes."],
    prep_doc_ready: [`Prep document ready · ${[d.company, d.round].filter(Boolean).join(" ") || "your prep"}`, "Open it to review."],
    admin_notice: ["Message from your admin", ""],
    app_update: ["Update available", "Tap to update the PSM app."],
    rsa_ready: [`RSA document ready · ${who || company}`, "Open it to review."],
    team_account: ["Team Google account needs attention", "An admin should reconnect it in Me → Team."],
    task_unassigned: [`New task · ${company}`, "No mentor yet. Tap to take it."],
    feedback: [`Feedback from ${d.from || "the team"}`, "Open Me → Feedback."],
    pool_assigned: [`New candidate · ${d.name || "Academy pool"}`, "Assigned to you in the Academy pool."],
    pool_shared: [`Shared with ${company} · ${d.name || "your candidate"}`, "Follow the rounds in the app."],
    pool_status: [`${d.name || "Your candidate"} · ${company}`, d.stage ? `Now: ${d.stage}` : "The status changed."],
    pool_interview: [`Interview · ${[d.name, d.company].filter(Boolean).join(" · ") || "your candidate"}`, [d.round, d.day, d.time].filter(Boolean).join(" · ")],
    pool_meeting: [`Meeting · ${d.name || "your candidate"}`, d.by ? `Scheduled by ${d.by}.` : "A meeting was scheduled."],
    academy_digest: ["Academy candidates", ""],
    task_done: [`${d.by || "A mentor"} finished ${company}'s shortlisting`, "Marked done in the app."],
    task_digest: ["Your tasks", ""],
    feedback_doc_ready: [`Feedback document ready · ${d.name || "your candidate"}`, "Review it before sending."],
    prep_short: [`Prep under 10 minutes · ${who || company}`, "Plan a follow-up call."],
    day_summary: ["Your day in numbers", ""],
    applying_nudge: ["Candidates not actively applying", "Tap to see who."],
    pool_applied: [`${d.name || "Your candidate"} applied · ${company}`, d.role || "Tap to see the candidate."],
    pool_suggestion: ["Suggestions for your candidates", "Tap to see who fits which opening."],
    recording_missing: [`Submit the call recording · ${who || company}`, "Submit the call or say why it wasn't recorded."],
    ai_budget: ["Paid Gemini budget", d.percent ? `${d.percent}% of today's budget used.` : ""],
    mentor_copy: ["Copy of a mentor's notification", ""],
  };
  const [title, body] = t[kind] ?? ["Notification", ""];
  return { title: clip(title, 200), body: clip(body, 1000) };
}

/** Only the short string fields go into the inbox row (no URLs longer than needed, nothing nested). */
function inboxData(d: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(d)) if (typeof v === "string" && k !== "title" && k !== "body") out[k] = v.slice(0, 500);
  return out;
}

/**
 * The keys among [keys] that already have a push (one indexed read). The once-a-minute loops ask this
 * once per pass and call pushToUser only for the others, instead of an insert attempt per key every
 * minute (each also used up a sequence value). pushToUser still claims every key itself, so two passes
 * that race never send twice.
 */
export async function sentDedupeKeys(keys: string[]): Promise<Set<string>> {
  const unique = [...new Set(keys)];
  if (!unique.length) return new Set();
  const rows = await query<{ dedupe_key: string }>("select dedupe_key from app.notifications where dedupe_key = any($1::text[])", [unique]);
  return new Set(rows.map((r) => r.dedupe_key));
}

/** Sends to every device of the user. Returns how many devices got it (0 = none signed in). */
export async function pushToUser(p: PushRequest): Promise<{ delivered: number; skipped: boolean }> {
  const text = inboxText(p.kind, p.data);
  const result = await deliver(p, text);
  if (!result.skipped && COPYABLE(p.kind)) queueMentorCopies(p, text);
  return result;
}

/**
 * Admin copies (1.19.0): an admin who switched on "Copies of mentors' notifications" (Me screen, on by
 * default for admins, migration 028) gets every notification a member or lead gets, as kind mentor_copy
 * with the original's fields plus origType and "for" (the mentor's name). Copies are plain notifications
 * on their own quiet channel: no alarms, no Start now, no acknowledgements.
 *
 * Not copied: broadcasts admins already get themselves (app updates, unassigned tasks, admin notices,
 * team-account and budget alerts) and tests. A copy is never copied again.
 */
const NOT_COPIED = new Set<PushKind>(["mentor_copy", "test", "app_update", "task_unassigned", "admin_notice", "team_account", "ai_budget"]);
export const COPYABLE = (kind: PushKind) => !NOT_COPIED.has(kind);

/** The copy one admin gets of [p] (pure, so the self-test can check it). */
export function mentorCopy(p: PushRequest, text: { title: string; body: string }, adminEmail: string, mentorName: string): PushRequest {
  const data: Record<string, string> = { ...p.data, origType: p.kind, for: mentorName.slice(0, 80), title: text.title, body: text.body.slice(0, 600) };
  return {
    email: adminEmail,
    kind: "mentor_copy",
    data,
    ...(p.dedupeKey ? { dedupeKey: `copy:${adminEmail}:${p.dedupeKey}`.slice(0, 500) } : {}),
    ...(p.taskId ? { taskId: p.taskId } : {}),
    ...(p.jobId ? { jobId: p.jobId } : {}),
  };
}

/**
 * Copies go out one after another off the caller's path: the minute tick that sent the original never
 * waits for them, and a failed copy is logged, never thrown.
 */
const cq = globalThis as unknown as { __copyQueue?: Promise<void> };

function queueMentorCopies(p: PushRequest, text: { title: string; body: string }): void {
  const prev = cq.__copyQueue ?? Promise.resolve();
  cq.__copyQueue = prev.then(() => sendMentorCopies(p, text)).catch((err) => {
    console.warn("[push] mentor copy not sent:", err instanceof Error ? err.message.slice(0, 160) : err);
  });
}

async function sendMentorCopies(p: PushRequest, text: { title: string; body: string }): Promise<void> {
  const subs = await copySubscribers();
  if (!subs.size) return;
  const roster = await listRoster();
  const to = p.email.trim().toLowerCase();
  const mentor = roster.find((u) => u.email.toLowerCase() === to);
  if (!mentor || mentor.role === "admin") return;
  for (const admin of roster) {
    if (!admin.active || admin.role !== "admin" || admin.email.toLowerCase() === to || !subs.has(admin.email.toLowerCase())) continue;
    const copy = mentorCopy(p, text, admin.email, mentor.name);
    await deliver(copy, inboxText(copy.kind, copy.data));
  }
}

async function deliver(p: PushRequest, text: { title: string; body: string }): Promise<{ delivered: number; skipped: boolean }> {
  const data = JSON.stringify(inboxData(p.data));
  if (p.dedupeKey) {
    const claimed = await query<{ id: string }>(
      `insert into app.notifications (user_email, kind, task_id, job_id, dedupe_key, title, body, data)
       values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (dedupe_key) do nothing returning id`,
      [p.email, p.kind, p.taskId ?? null, p.jobId ?? null, p.dedupeKey, text.title, text.body, data],
    );
    if (!claimed.length) return { delivered: 0, skipped: true };
  }
  const devices = await query<{ fcm_token: string }>("select fcm_token from app.devices where user_email = $1", [p.email]);
  let delivered = 0;
  let failed = 0;
  if (devices.length) {
    const { token: accessToken } = await auth().getAccessToken();
    if (!accessToken) throw new Error("FCM: no access token for the service account");
    const data = { ...p.data, type: p.kind };
    const dead: string[] = [];
    for (const d of devices) {
      const outcome = await sendOne(d.fcm_token, data, accessToken);
      if (outcome === "ok") delivered++;
      else failed++;
      if (outcome === "dead") dead.push(d.fcm_token);
    }
    if (dead.length) {
      // One delete for every token Firebase no longer knows. Logged so a person who stops getting
      // notifications can be traced (their phone re-registers on next open).
      await query("delete from app.devices where fcm_token = any($1::text[])", [dead]);
      console.warn(`[push] removed ${dead.length} device(s) Firebase no longer knows (${p.email}); ${devices.length - dead.length} left for that person`);
    }
  }
  if (p.dedupeKey) {
    await query("update app.notifications set delivered = $2, failed = $3 where dedupe_key = $1", [p.dedupeKey, delivered, failed]);
  } else {
    await query(
      "insert into app.notifications (user_email, kind, task_id, job_id, delivered, failed, title, body, data) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [p.email, p.kind, p.taskId ?? null, p.jobId ?? null, delivered, failed, text.title, text.body, data],
    );
  }
  return { delivered, skipped: false };
}
