/**
 * Résumé refinement loop — health: what is blocking the loop right now, in plain words with what to
 * do, and when a problem is worth an email. Pure (the self-test runs it); store.ts keeps the alerts,
 * pass.ts sends the emails.
 *
 * The loop never stops on a problem: it keeps the last good data and works around it, but a problem
 * that lasts gets emailed (once a day) until someone fixes it.
 */

import { ALERT_AFTER_H, ALERT_EVERY_H, ALERT_FAILED_AFTER_H } from "./config";
import type { TaskResult } from "./detect";

export interface Problem {
  /** Stable key: the same problem keeps its key from one pass to the next. */
  key: string;
  text: string;
  fix: string;
}

export interface AlertRow extends Problem {
  firstSeen: number;
  lastSeen: number;
  lastEmailed: number | null;
  resolved: number | null;
}

export const PASS_FAILED = "pass-failed";
const H = 3600_000;

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MON[m - 1]} ${y}`;
};

/** Problems found in the shortlisting tasks: an internal sheet that can't be opened, a missing link. */
export function taskProblems(tasks: TaskResult[], serviceAccount: string): Problem[] {
  const out = new Map<string, Problem>();
  for (const t of tasks) {
    const who = `${t.task.company || t.req?.company || "a"} task of ${day(t.task.day)} (row ${t.task.row} of the task list)`;
    if (t.state === "internal_unreadable" && t.task.internalSheetId) {
      out.set(`internal:${t.task.internalSheetId}`, {
        key: `internal:${t.task.internalSheetId}`,
        text: `The internal sheet of the ${who} can't be opened, so its applicants are not counted`,
        fix: `Share that sheet with ${serviceAccount || "the service account"} or with mockinterviews2 (Viewer is enough)`,
      });
    }
    if (t.state === "no_internal_sheet") {
      out.set(`no-internal:${t.task.jobId.toLowerCase()}`, {
        key: `no-internal:${t.task.jobId.toLowerCase()}`,
        text: `The ${who} has no internal sheet link, so its applicants are not counted`,
        fix: "Add the internal sheet link in the task list",
      });
    }
  }
  return [...out.values()];
}

export const DOCS_ACCOUNT: Problem = {
  key: "docs-account",
  text: "The documents account (mockinterviews2) is disconnected: new company tabs are not added and written feedback is not counted",
  fix: "Reconnect the team Google account (mockinterviews2) in the placement app",
};

export function docErrorsProblem(n: number): Problem {
  return {
    key: "doc-errors",
    text: `${n} candidate document${n === 1 ? "" : "s"} could not be updated in the last check`,
    fix: "Usually a short Google limit that clears by itself; if it stays for a day, check the server logs",
  };
}

export function failedProblem(message: string): Problem {
  return {
    key: PASS_FAILED,
    text: `The hourly update failed: ${message.slice(0, 160)}`,
    fix: "It is tried again in 10 minutes. If it keeps failing, check that the task list sheet is shared and that its tab name matches the Settings tab",
  };
}

/** How long a problem may last before it is emailed. */
export const alertAfterH = (key: string) => (key === PASS_FAILED ? ALERT_FAILED_AFTER_H : ALERT_AFTER_H);

/** The open problems to email now: lasted long enough, not emailed in the last day. */
export function dueAlerts(rows: AlertRow[], now: number): AlertRow[] {
  return rows.filter(
    (r) => r.resolved === null && now - r.firstSeen >= alertAfterH(r.key) * H && (r.lastEmailed === null || now - r.lastEmailed >= ALERT_EVERY_H * H),
  );
}

const IST = 330 * 60_000;
export const istStamp = (ms: number) => {
  const d = new Date(ms + IST);
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

/** One email for the problems due now (plain text). */
export function alertEmail(due: AlertRow[], trackerUrl: string, owner: string): { subject: string; text: string } {
  const subject = due.length === 1 ? `Résumé refinement loop needs attention: ${due[0].text.split(":")[0].slice(0, 90)}` : `Résumé refinement loop needs attention: ${due.length} problems`;
  const lines = due.flatMap((p, i) => [`${due.length > 1 ? `${i + 1}. ` : ""}Since ${istStamp(p.firstSeen)} IST: ${p.text}.`, `   What to do: ${p.fix}.`, ""]);
  const text = [
    "Hello,",
    "",
    ...lines,
    `${owner}'s sheet keeps its last good data until this is fixed; nothing is lost.`,
    trackerUrl ? `Tracker: ${trackerUrl}` : "",
    "",
    "This email is sent once a day while the problem lasts.",
  ]
    .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
    .join("\n");
  return { subject, text };
}
