/**
 * Résumé refinement loop — which Academy assessed candidates were not shortlisted, and where.
 * Pure (the self-test runs it on invented data); the loader in load.ts gathers the inputs.
 *
 *  - Company screening: the candidate is in the company sheet for the job and the latest decisive
 *    round is a screening / résumé shortlisting rejection, on or after the start day.
 *  - NxtWave screening: the candidate applied (internal sheet) but is not in the company sheet for the
 *    job, once the task is decided: delivered SEND_GRACE_H hours ago, or (no delivery time) DECIDE_AFTER_H
 *    hours after the task date. A company sheet not read since then holds the task back for at most
 *    SHEET_READ_WAIT_H hours. With no company sheet (or no CRPs row) the internal sheet's final list
 *    (our "final shortlist" tab, or rows marked Shortlisted) stands in for it; with no final list
 *    either, every Academy applicant counts. A candidate who shows up in the company sheet later is
 *    dropped again (pass.ts).
 */

import { DECIDE_AFTER_H, jobLabel, rejectionKey, SEND_GRACE_H, SHEET_READ_WAIT_H, WHERE, type Where } from "./config";

export interface Task {
  /** Row number in the task list (1-based). */
  row: number;
  /** IST day, YYYY-MM-DD. */
  day: string;
  jobId: string;
  company: string;
  techStack: string;
  internalSheetId: string | null;
  jdUrl: string | null;
  doneBy: string;
  deliveredAt: number | null;
}

export interface Requirement {
  jobId: string;
  company: string;
  role: string;
  ctc: string;
  sheetId: string | null;
  jdUrl: string | null;
  techStack: string;
}

export interface Share {
  uid: string;
  sheetId: string;
  tab: string;
  role: string;
  outcome: string;
  stage: string;
  /** When the outcome was last seen to change (ms). */
  at: number;
}

export interface Application {
  uid: string;
  jobId: string;
  resumeUrl: string | null;
  appliedAt: number | null;
}

export interface Rejection {
  key: string;
  uid: string;
  jobId: string;
  company: string;
  role: string;
  ctc: string;
  label: string;
  where: Where;
  resumeUrl: string | null;
  note: string;
  techStack: string;
  jdUrl: string | null;
  /** The event the rejection comes from (ms): the round result, or the task's delivery. */
  at: number;
}

export type TaskState = "ok" | "waiting_delivery" | "no_requirement" | "no_company_sheet" | "company_sheet_not_read" | "no_internal_sheet" | "internal_unreadable";

export const TASK_STATE_TEXT: Record<TaskState, string> = {
  ok: "Checked: applicants not in the company sheet counted",
  waiting_delivery: `Waiting: counted once the shortlist is delivered, or ${DECIDE_AFTER_H / 24} days after the task date`,
  no_requirement: "Job ID not in the CRPs master: counted from the task row (role = tech stack); every applicant counts",
  no_company_sheet: "No company sheet linked: applicants not on our final shortlist (internal sheet) counted; everyone if there is no final list",
  company_sheet_not_read: `Company sheet not read since the delivery yet (counted anyway after ${SHEET_READ_WAIT_H} h)`,
  no_internal_sheet: "No internal sheet link: applicants unknown",
  internal_unreadable: "Internal sheet can't be read (not shared with the service account or the team account)",
};

export interface TaskResult {
  task: Task;
  req: Requirement | null;
  state: TaskState;
  applicants: number;
  sent: number;
  company: number;
  nxtwave: number;
}

export interface DetectInput {
  tasks: Task[];
  /** By lower-case job id. */
  reqs: Map<string, Requirement>;
  /** Requirements per company sheet (to tell several jobs in one sheet apart). */
  jobsBySheet: Map<string, { jobId: string; role: string }[]>;
  sharesBySheet: Map<string, Share[]>;
  sheetReadAt: Map<string, number | null>;
  /** By lower-case job id. */
  applications: Map<string, Application[]>;
  /** Internal sheet id → phone (10 digits) → our screening's "Not shortlisted because". */
  notes: Map<string, Map<string, string>>;
  phones: Map<string, string | null>;
  /** uid → lower-case email. */
  emails?: Map<string, string | null>;
  /** Internal sheet id → phones (10 digits) and lower-case emails on our final shortlist. */
  picked?: Map<string, Set<string>>;
  /** Internal sheets that could not be read. */
  unreadable?: Set<string>;
  fromMs: number;
  now: number;
  /** Tells which job a tab belongs to when a sheet serves several ("" when unsure). */
  jobOfTitle: (title: string, jobs: { jobId: string; role: string }[]) => string;
}

const COMPANY_SCREENING = /(screen|resume|résumé|shortlist|profile)/i;
const REJECTED = /reject/i;

export function isScreeningRejection(s: Pick<Share, "outcome" | "stage">): boolean {
  return s.outcome === "rejected" && COMPANY_SCREENING.test(s.stage) && REJECTED.test(s.stage);
}

/** The shares that belong to one job of a company sheet. */
export function sharesForJob(jobId: string, shares: Share[], jobs: { jobId: string; role: string }[], jobOfTitle: DetectInput["jobOfTitle"]): Share[] {
  const id = jobId.trim().toLowerCase();
  const distinct = [...new Map(jobs.map((j) => [j.jobId.trim().toLowerCase(), j])).values()];
  if (distinct.length <= 1) return shares;
  const owner = new Map<Share, string>();
  for (const s of shares) owner.set(s, jobOfTitle(`${s.tab} ${s.role}`, distinct).trim().toLowerCase());
  const mine = shares.filter((s) => owner.get(s) === id);
  // No tab could be told apart: every share counts for every job of the sheet (never a false "not sent").
  if ([...owner.values()].every((o) => !o)) return shares;
  return mine;
}

const IST_MS = 330 * 60_000;
const H = 3600_000;

export function detect(input: DetectInput): { rejections: Rejection[]; tasks: TaskResult[]; sent: Set<string> } {
  const out = new Map<string, Rejection>();
  const results: TaskResult[] = [];
  /** Rejection keys of candidates who ARE in the job's company sheet (a NxtWave-screening rejection is dropped again). */
  const sentKeys = new Set<string>();
  for (const task of input.tasks) {
    const id = task.jobId.trim().toLowerCase();
    const known = input.reqs.get(id) ?? null;
    // A job missing from the CRPs master is still counted from its task row.
    const req: Requirement = known ?? { jobId: id, company: task.company, role: task.techStack || "Role not in the CRPs master", ctc: "", sheetId: null, jdUrl: task.jdUrl, techStack: task.techStack };
    const res: TaskResult = { task, req, state: "ok", applicants: 0, sent: 0, company: 0, nxtwave: 0 };
    results.push(res);
    const apps = input.applications.get(id) ?? [];
    res.applicants = new Set(apps.map((a) => a.uid)).size;
    const appOf = new Map(apps.map((a) => [a.uid, a]));
    const company = task.company.trim() || req.company;
    const techStack = task.techStack.trim() || req.techStack;
    const jdUrl = task.jdUrl ?? req.jdUrl;
    const label = jobLabel(company, req.role, req.ctc);
    const add = (uid: string, where: Where, at: number) => {
      const key = rejectionKey(uid, id);
      if (out.has(key)) return;
      const phone = input.phones.get(uid) ?? null;
      const note = (task.internalSheetId && phone && input.notes.get(task.internalSheetId)?.get(phone)) || "";
      out.set(key, {
        key,
        uid,
        jobId: id,
        company,
        role: req.role,
        ctc: req.ctc,
        label,
        where,
        resumeUrl: appOf.get(uid)?.resumeUrl ?? null,
        note,
        techStack,
        jdUrl,
        at,
      });
      if (where === WHERE.company) res.company++;
      else res.nxtwave++;
    };

    const sent = new Set<string>();
    if (req.sheetId) {
      const shares = sharesForJob(id, input.sharesBySheet.get(req.sheetId) ?? [], input.jobsBySheet.get(req.sheetId) ?? [{ jobId: id, role: req.role }], input.jobOfTitle);
      for (const s of shares) {
        sent.add(s.uid);
        sentKeys.add(rejectionKey(s.uid, id));
      }
      for (const s of shares) if (isScreeningRejection(s) && s.at >= input.fromMs) add(s.uid, WHERE.company, s.at);
    } else if (task.internalSheetId) {
      // No company sheet: our own final shortlist says who was sent.
      const list = input.picked?.get(task.internalSheetId);
      if (list?.size)
        for (const a of apps) {
          const phone = input.phones.get(a.uid);
          const email = input.emails?.get(a.uid);
          if ((phone && list.has(phone)) || (email && list.has(email))) {
            sent.add(a.uid);
            sentKeys.add(rejectionKey(a.uid, id));
          }
        }
    }
    res.sent = sent.size;

    if (!task.internalSheetId) {
      res.state = "no_internal_sheet";
      continue;
    }
    if (input.unreadable?.has(task.internalSheetId)) {
      res.state = "internal_unreadable";
      continue;
    }
    // Decided: delivered (plus the sync's lag), or DECIDE_AFTER_H after the task date when no delivery time is written.
    const taskDay = Date.parse(`${task.day}T00:00:00Z`) - IST_MS;
    const since = task.deliveredAt ?? taskDay + DECIDE_AFTER_H * H;
    if (input.now < since + (task.deliveredAt ? SEND_GRACE_H * H : 0)) {
      res.state = "waiting_delivery";
      continue;
    }
    if (req.sheetId) {
      const readAt = input.sheetReadAt.get(req.sheetId) ?? null;
      if ((!readAt || readAt < since) && input.now < since + SHEET_READ_WAIT_H * H) {
        res.state = "company_sheet_not_read";
        continue;
      }
    }
    for (const a of apps) if (!sent.has(a.uid)) add(a.uid, WHERE.nxtwave, since);
    res.state = !known ? "no_requirement" : !req.sheetId ? "no_company_sheet" : "ok";
  }
  return { rejections: [...out.values()].sort((a, b) => a.at - b.at || a.label.localeCompare(b.label)), tasks: results, sent: sentKeys };
}
