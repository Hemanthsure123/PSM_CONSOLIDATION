/**
 * Résumé refinement loop — Academy assessed candidates whose profile was not shortlisted for a job
 * (by the company's screening, or by NxtWave's own screening before sending), from the shortlisting
 * tasks in the task list dated on or after the "Tasks from" setting.
 *
 * Opening the loop: each candidate gets ONE Google Doc (team account, anyone with the link can view)
 * with one tab per job they were not shortlisted for, holding only "Company · Role · CTC"; the owner
 * writes the feedback below it. Closing the loop: the owner collects up to five updated résumés per
 * candidate and approves each. The database (store.ts) is the loop's memory; the owner's sheet and the
 * tracker are views rebuilt from it every hour, and the sheet's Settings tab changes the owner, the
 * task list and the alert emails without a code change.
 *
 * Pure: no I/O, so the self-test can import it.
 */

/** Values from the sheet's Settings tab (settings.ts), used ahead of the environment. */
export interface SettingValues {
  owner: string;
  alertTo: string;
  from: string;
  sourceSheetId: string;
  sourceTab: string;
}
let overrides: Partial<SettingValues> = {};
export const setSettings = (v: Partial<SettingValues>) => {
  overrides = { ...v };
};

export const env = {
  /** The owner's working sheet. */
  sheetId: () => process.env.RESUME_LOOP_SHEET_ID?.trim() || "",
  /** The tracker (dashboard) the lead reads. */
  trackerId: () => process.env.RESUME_LOOP_TRACKER_ID?.trim() || "",
  /** Drive folder for the candidates' feedback documents (inside the shared drive). */
  docsFolderId: () => process.env.RESUME_LOOP_DOCS_FOLDER_ID?.trim() || "",
  /** The shortlisting task list. */
  sourceSheetId: () => overrides.sourceSheetId || process.env.RESUME_LOOP_SOURCE_SHEET_ID?.trim() || "",
  sourceTab: () => overrides.sourceTab || process.env.RESUME_LOOP_SOURCE_TAB?.trim() || "Profile Shortlisting - New",
  /** Tasks dated on or after this day (IST, YYYY-MM-DD) are in scope. */
  from: () => overrides.from || process.env.RESUME_LOOP_FROM?.trim() || "2026-12-15",
  /** Minutes between two passes (aligned to the IST clock: 60 = at the top of every hour). */
  everyMin: () => Math.min(180, Math.max(5, Number(process.env.RESUME_LOOP_EVERY_MIN) || 60)),
  /** Who writes the feedback (the sheet's wording only). */
  owner: () => overrides.owner || process.env.RESUME_LOOP_OWNER?.trim() || "Kasif",
  /** Who gets an email when the loop is blocked (comma-separated). */
  alertTo: () => overrides.alertTo || process.env.RESUME_LOOP_ALERT_TO?.trim() || "",
};

/** Minutes before a failed pass is tried again. */
export const RETRY_MIN = 10;
/** Hours a problem lasts before it is emailed (a failing hourly update: sooner), and between two emails. */
export const ALERT_AFTER_H = 24;
export const ALERT_FAILED_AFTER_H = 3;
export const ALERT_EVERY_H = 24;
/** Days a backup copy of the old "Candidates" tab is kept after a rebuild. */
export const BACKUP_DAYS = 30;

/** Hours after a shortlisting task was delivered before "not sent" counts as not shortlisted (the company sheets sync hourly). */
export const SEND_GRACE_H = 2;
/** A task with no delivery time counts as decided this many hours after its task date. */
export const DECIDE_AFTER_H = 48;
/** A company sheet the hourly sync has not read since the delivery stops holding a task back after this. */
export const SHEET_READ_WAIT_H = 24;
/** Hours Kasif has for one analysis (turnaround target on the tracker). */
export const SLA_H = 48;
/** Per pass: new document tabs, documents read for the "done properly" check, updated-résumé checks. */
export const MAX_TABS_PER_PASS = 60;
export const MAX_MIGRATIONS_PER_PASS = 60;
export const MAX_DOC_READS_PER_PASS = 40;
export const MAX_RESUME_CHECKS_PER_PASS = 8;
export const UPDATED_SLOTS = 5;

export const WHERE = { company: "Company screening", nxtwave: "NxtWave screening" } as const;
export type Where = (typeof WHERE)[keyof typeof WHERE];

/** One company tab's analysis, as the automation sees it in the document. */
export const CHECK = {
  preparing: "Tab being prepared",
  pending: "Feedback not written yet",
  ok: "Feedback written",
  noTab: "Tab missing in the document",
} as const;
/** Earlier wording of the same checks (the old State cells), read as the new one. */
export const CHECK_ALIASES: Record<string, Check> = {
  "Improvement points not written yet": CHECK.pending,
  "✓ Done properly": CHECK.ok,
  "⚠ The tab was not found in the document": CHECK.noTab,
};
export type Check = (typeof CHECK)[keyof typeof CHECK];

export const SHARED_OPTIONS = ["Not shared", "Shared on WhatsApp", "Shared on email"];
export const VERIFIED = { yes: "Approved", fix: "Needs changes", none: "Not checked" } as const;
export const VERIFIED_OPTIONS = [VERIFIED.yes, VERIFIED.fix, VERIFIED.none];
export const QUALITY_OPTIONS = ["Strong", "Average", "Weak"];
export const ATS_OPTIONS = ["Yes", "No"];
export const LINKS_OPTIONS = ["Strong (GitHub and live)", "Partial", "None"];

export const LOOP = {
  none: "No companies yet",
  analysis: "Write feedback",
  share: "Share the document",
  resume: "Waiting for updated résumé",
  verify: "Check the updated résumé",
  closed: "Done",
} as const;
export type LoopStatus = (typeof LOOP)[keyof typeof LOOP];

/**
 * The owner's sheet: one row per Academy assessed candidate (the row count always equals the assessed
 * pool). Every company the candidate was not shortlisted for is listed in one cell, each line linking
 * to its tab in the candidate's document. Plain look: no colours, no symbols.
 */
export const CANDIDATES_TAB = "Candidates";
export const C = {
  name: "Candidate",
  phone: "Phone",
  mentor: "Mentor",
  track: "Track",
  list: "Not shortlisted for",
  companies: "Companies",
  written: "Feedback written",
  latest: "Last not shortlisted on",
  doc: "Feedback document",
  shared: "Document shared?",
  resume: (n: number) => `Updated résumé ${n}`,
  check: (n: number) => `Résumé ${n} check`,
  received: "Résumés received",
  approved: "Résumés approved",
  status: "Status",
  quality: "Project quality",
  ats: "ATS friendly",
  links: "Links working",
  notes: "Notes",
  updated: "Last updated",
  uid: "UID",
} as const;

export const CANDIDATE_HEADERS: string[] = [
  C.name,
  C.phone,
  C.mentor,
  C.track,
  C.list,
  C.companies,
  C.written,
  C.latest,
  C.doc,
  C.shared,
  ...Array.from({ length: UPDATED_SLOTS }, (_, i) => [C.resume(i + 1), C.check(i + 1)]).flat(),
  C.received,
  C.approved,
  C.status,
  C.quality,
  C.ats,
  C.links,
  C.notes,
  C.updated,
  C.uid,
];
export const CANDIDATE_HIDDEN: string[] = [C.uid];

/** The owner's columns (everything else is written by the automation). */
export const OWNER_COLS: string[] = [C.shared, ...Array.from({ length: UPDATED_SLOTS }, (_, i) => [C.resume(i + 1), C.check(i + 1)]).flat(), C.quality, C.ats, C.links, C.notes];
export const AUTO_CANDIDATE_COLS = new Set<string>(CANDIDATE_HEADERS.filter((h) => !OWNER_COLS.includes(h)));
/** The owner's columns in words (the sheet's help text and warnings). */
export const OWNER_COLS_TEXT = `${C.shared}, Updated résumé 1 to ${UPDATED_SLOTS}, Résumé 1 to ${UPDATED_SLOTS} check, ${C.quality}, ${C.ats}, ${C.links} and ${C.notes}`;

/** Earlier names of the owner's columns (a rebuild carries their values over). */
export const HEADER_ALIASES: Record<string, string> = {
  "Document shared? ▼": C.shared,
  "Project quality ▼": C.quality,
  "ATS friendly ▼": C.ats,
  "Verifiable links ▼": C.links,
  ...Object.fromEntries(Array.from({ length: UPDATED_SLOTS }, (_, i) => [`Verified ${i + 1} ▼`, C.check(i + 1)])),
};
/** Earlier dropdown values, read as the new ones. */
export const VALUE_ALIASES: Record<string, string> = { "Verified ✓": VERIFIED.yes, "Strong (GitHub + live)": LINKS_OPTIONS[0] };

export const SETTINGS_TAB = "Settings";
export const HOW_TAB = "How it works";
export const TRACKER_TABS = { dash: "Dashboard", candidates: "Candidates", companies: "By company", pending: "Waiting over 48 hours", month: "By month" } as const;
/** Earlier tracker tab names (renamed in place). */
export const TRACKER_TAB_RENAMES: Record<string, string> = { "Pending > 48 h": TRACKER_TABS.pending };

/** A job as the candidate and Kasif see it: "Company · Role · CTC LPA". */
export function jobLabel(company: string, role: string, ctc: string): string {
  const c = ctc.replace(/\s*lpa\s*$/i, "").replace(/\s+/g, " ").trim();
  return [company.trim(), role.trim(), c ? `${c} LPA` : ""].filter(Boolean).join(" · ").slice(0, 120);
}

/** The document tab title for a job (Docs keeps titles short). */
export function tabTitle(company: string, role: string): string {
  const t = [company.trim(), role.trim()].filter(Boolean).join(" · ");
  return t.length > 48 ? `${t.slice(0, 47)}…` : t;
}

export const rejectionKey = (uid: string, jobId: string) => `${uid}|${jobId.trim().toLowerCase()}`;

