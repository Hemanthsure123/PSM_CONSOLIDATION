/**
 * Résumé refinement loop — which Academy assessed candidates were not shortlisted, and where.
 * Pure (the self-test runs it on invented data); the loader in load.ts gathers the inputs.
 *
 *  - Company screening: the candidate is in the company sheet for the job and the latest decisive
 *    round is a screening / résumé shortlisting rejection, on or after the start day.
 *  - NxtWave screening: the candidate applied (internal sheet) but is not in the company sheet for the
 *    job, once the shortlisting task was delivered at least SEND_GRACE_H hours ago and the company sheet
 *    was read after that. Without a company sheet nobody is called "not shortlisted" (we can't tell
 *    who was sent) — the task says so on the tracker instead.
 */

import { jobLabel, rejectionKey, SEND_GRACE_H, WHERE, type Where } from "./config";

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

export type TaskState = "ok" | "waiting_delivery" | "no_requirement" | "no_company_sheet" | "company_sheet_not_read" | "no_internal_sheet";

export const TASK_STATE_TEXT: Record<TaskState, string> = {
  ok: "Checked",
  waiting_delivery: "Shortlist not delivered yet (or delivered under 24 h ago)",
  no_requirement: "Job ID not in the CRPs master",
  no_company_sheet: "No company sheet linked in the CRPs master: can't tell who was sent",
  company_sheet_not_read: "Company sheet not read since the delivery yet",
  no_internal_sheet: "No internal sheet link: applicants unknown",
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

export function detect(input: DetectInput): { rejections: Rejection[]; tasks: TaskResult[] } {
  const out = new Map<string, Rejection>();
  const results: TaskResult[] = [];
  for (const task of input.tasks) {
    const id = task.jobId.trim().toLowerCase();
    const req = input.reqs.get(id) ?? null;
    const res: TaskResult = { task, req, state: "ok", applicants: 0, sent: 0, company: 0, nxtwave: 0 };
    results.push(res);
    if (!req) {
      res.state = "no_requirement";
      continue;
    }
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

    if (!req.sheetId) {
      res.state = "no_company_sheet";
      continue;
    }
    const shares = sharesForJob(id, input.sharesBySheet.get(req.sheetId) ?? [], input.jobsBySheet.get(req.sheetId) ?? [{ jobId: id, role: req.role }], input.jobOfTitle);
    const sent = new Set(shares.map((s) => s.uid));
    res.sent = sent.size;
    for (const s of shares) if (isScreeningRejection(s) && s.at >= input.fromMs) add(s.uid, WHERE.company, s.at);

    if (!task.internalSheetId) {
      res.state = "no_internal_sheet";
      continue;
    }
    if (!task.deliveredAt || input.now - task.deliveredAt < SEND_GRACE_H * 3600_000) {
      res.state = "waiting_delivery";
      continue;
    }
    const readAt = input.sheetReadAt.get(req.sheetId) ?? null;
    if (!readAt || readAt < task.deliveredAt) {
      res.state = "company_sheet_not_read";
      continue;
    }
    for (const a of apps) if (!sent.has(a.uid)) add(a.uid, WHERE.nxtwave, task.deliveredAt);
  }
  return { rejections: [...out.values()].sort((a, b) => a.at - b.at || a.label.localeCompare(b.label)), tasks: results };
}
