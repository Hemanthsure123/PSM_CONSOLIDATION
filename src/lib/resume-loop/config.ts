/**
 * Résumé refinement loop — Academy assessed candidates whose profile was not shortlisted for a job
 * (by the company's screening, or by NxtWave's own screening before sending), from the shortlisting
 * tasks in "Profile Shortlisting - New" dated on or after RESUME_LOOP_FROM.
 *
 * Opening the loop: each candidate gets ONE Google Doc (team account, anyone with the link can view)
 * with one tab per job they were not shortlisted for, holding only "Company · Role · CTC"; Kasif
 * writes the improvement points and marks the row Done. Closing the loop: Kasif collects up to five
 * updated résumés per candidate and marks each Verified. Two sheets: Kasif's working sheet and the
 * tracker (KPIs) — both kept by the server; no database table is needed (state lives in the sheets,
 * documents are found again by their Drive appProperties and their tab titles).
 *
 * Pure: no I/O, so the self-test can import it.
 */

export const env = {
  /** Kasif's working sheet. */
  sheetId: () => process.env.RESUME_LOOP_SHEET_ID?.trim() || "",
  /** The tracker (dashboard) the lead reads. */
  trackerId: () => process.env.RESUME_LOOP_TRACKER_ID?.trim() || "",
  /** Drive folder for the candidates' feedback documents (inside the shared drive). */
  docsFolderId: () => process.env.RESUME_LOOP_DOCS_FOLDER_ID?.trim() || "",
  /** The shortlisting task list. */
  sourceSheetId: () => process.env.RESUME_LOOP_SOURCE_SHEET_ID?.trim() || "",
  sourceTab: () => process.env.RESUME_LOOP_SOURCE_TAB?.trim() || "Profile Shortlisting - New",
  /** Tasks dated on or after this day (IST) are in scope. */
  from: () => process.env.RESUME_LOOP_FROM?.trim() || "2026-12-15",
  /** Minutes between two full passes. */
  everyMin: () => Math.min(120, Math.max(3, Number(process.env.RESUME_LOOP_EVERY_MIN) || 10)),
  /** Who does the analysis (the sheet's wording only). */
  owner: () => process.env.RESUME_LOOP_OWNER?.trim() || "Kasif",
};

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
  pending: "Improvement points not written yet",
  ok: "✓ Done properly",
  noTab: "⚠ The tab was not found in the document",
} as const;
export type Check = (typeof CHECK)[keyof typeof CHECK];

export const SHARED_OPTIONS = ["Not shared", "Shared on WhatsApp", "Shared on email"];
export const VERIFIED = { yes: "Verified ✓", fix: "Needs changes", none: "Not checked" } as const;
export const VERIFIED_OPTIONS = [VERIFIED.yes, VERIFIED.fix, VERIFIED.none];
export const QUALITY_OPTIONS = ["Strong", "Average", "Weak"];
export const ATS_OPTIONS = ["Yes", "No"];
export const LINKS_OPTIONS = ["Strong (GitHub + live)", "Partial", "None"];

export const LOOP = {
  none: "No rejection yet",
  analysis: "Open · analysis pending",
  share: "Open · share the document",
  resume: "Open · waiting for updated résumé",
  verify: "Open · résumé to verify",
  closed: "Closed ✓",
} as const;
export type LoopStatus = (typeof LOOP)[keyof typeof LOOP];

/**
 * Kasif's sheet: ONE tab, one row per Academy assessed candidate (the row count always equals the
 * assessed pool). Per-company detail lives in the candidate's document (one tab per company) and in
 * the row's dropdown; hidden columns (automation state) last.
 */
export const CANDIDATES_TAB = "Candidates";
export const C = {
  name: "Candidate",
  phone: "Phone",
  mentor: "Mentor",
  track: "Track",
  latest: "Latest rejection",
  rejections: "Rejections (input)",
  prepared: "Feedback prepared %",
  analysed: "Analysed properly",
  pct: "Analysis %",
  pick: "Not shortlisted for ▼",
  open: "Open that tab",
  doc: "Feedback document",
  why: "Why not shortlisted (internal, never share)",
  shared: "Document shared? ▼",
  resume: (n: number) => `Updated résumé ${n}`,
  verified: (n: number) => `Verified ${n} ▼`,
  collected: "Résumés collected",
  verifiedCount: "Résumés verified",
  loop: "Loop status",
  quality: "Project quality ▼",
  ats: "ATS friendly ▼",
  links: "Verifiable links ▼",
  notes: "Notes",
  updated: "Last updated",
  uid: "UID",
  docId: "Doc ID",
  tabMap: "Tab map",
  state: "State",
} as const;

export const CANDIDATE_HEADERS: string[] = [
  C.name,
  C.phone,
  C.mentor,
  C.track,
  C.latest,
  C.rejections,
  C.prepared,
  C.analysed,
  C.pct,
  C.pick,
  C.open,
  C.doc,
  C.why,
  C.shared,
  ...Array.from({ length: UPDATED_SLOTS }, (_, i) => [C.resume(i + 1), C.verified(i + 1)]).flat(),
  C.collected,
  C.verifiedCount,
  C.loop,
  C.quality,
  C.ats,
  C.links,
  C.notes,
  C.updated,
  C.uid,
  C.docId,
  C.tabMap,
  C.state,
];
export const CANDIDATE_HIDDEN: string[] = [C.uid, C.docId, C.tabMap, C.state];

/** The columns the automation writes (everything else is Kasif's; the pick only gets a default). */
export const AUTO_CANDIDATE_COLS = new Set<string>([
  C.name,
  C.phone,
  C.mentor,
  C.track,
  C.latest,
  C.rejections,
  C.prepared,
  C.analysed,
  C.pct,
  C.open,
  C.doc,
  C.why,
  C.collected,
  C.verifiedCount,
  C.loop,
  C.updated,
  C.uid,
  C.docId,
  C.tabMap,
  C.state,
]);

export const HOW_TAB = "How it works";
export const TRACKER_TABS = { dash: "Dashboard", candidates: "Candidates", companies: "By company", pending: "Pending > 48 h" } as const;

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

/** The dropdown's text for one company: ✓ analysed properly, ○ not yet. */
export const pickLabel = (label: string, done: boolean) => `${done ? "✓" : "○"} ${label}`;
