/**
 * Résumé refinement loop — the per-candidate state, the loop status and the KPIs. Pure.
 */

import { CHECK, type Check, LOOP, type LoopStatus, SHARED_OPTIONS, SLA_H, VERIFIED, WHERE } from "./config";

/** One job the candidate was not shortlisted for, as the automation remembers it. */
export interface RejState {
  jobId: string;
  company: string;
  role: string;
  ctc: string;
  label: string;
  where: string;
  /** When the loop found it (ms). */
  detectedAt: number;
  /** The round result / delivery it comes from (ms). */
  at: number;
  resumeUrl: string | null;
  note: string;
  tabId?: string;
  check: Check;
  /** When the improvement points were first seen written (ms). */
  doneAt?: number;
}

/** What the automation remembers about a candidate (the hidden "State" cell, JSON). */
export interface CandidateState {
  v: 2;
  rej: Record<string, RejState>;
  /** Updated résumé link → its automatic check. */
  checks: Record<string, ResumeCheck>;
  /** Updated résumé link → when it was first seen marked Verified (ms). */
  verifiedAt: Record<string, number>;
  /** The document's modifiedTime when its tabs were last read. */
  docReadAt?: string;
  /** 2 = the document has the empty layout (one "Company · Role · CTC" line per tab, no Overview). */
  layout?: 2;
  /** The dropdown's options last written (to rewrite only on change). */
  options?: string[];
}

export interface ResumeCheck {
  at: number;
  /** null: the file couldn't be opened. */
  textPdf: boolean | null;
  github: number;
  githubOpen: number;
  live: number;
  liveOpen: number;
  note: string;
}

export function emptyState(): CandidateState {
  return { v: 2, rej: {}, checks: {}, verifiedAt: {} };
}

export function parseState(raw: string): CandidateState {
  try {
    const s = JSON.parse(raw) as Partial<CandidateState>;
    if (s && s.v === 2) return { ...emptyState(), ...s, v: 2 };
  } catch {
    /* empty or hand-edited: start again */
  }
  return emptyState();
}

export interface RejectionRow {
  key: string;
  uid: string;
  name: string;
  company: string;
  role: string;
  ctc: string;
  label: string;
  where: string;
  detectedAt: number | null;
  check: string;
  doneAt: number | null;
}

export interface CandidateRow {
  uid: string;
  name: string;
  mentor: string;
  shared: string;
  resumes: { url: string; verified: string }[];
  quality: string;
  ats: string;
  links: string;
  state: CandidateState;
}

export function rejectionRows(c: Pick<CandidateRow, "uid" | "name" | "state">): RejectionRow[] {
  return Object.entries(c.state.rej).map(([key, r]) => ({
    key,
    uid: c.uid,
    name: c.name,
    company: r.company,
    role: r.role,
    ctc: r.ctc,
    label: r.label,
    where: r.where,
    detectedAt: r.detectedAt ?? null,
    check: r.check,
    doneAt: r.doneAt ?? null,
  }));
}

export const isDoneProperly = (r: Pick<RejectionRow, "check">) => r.check === CHECK.ok;
export const isShared = (v: string) => Boolean(v) && v !== SHARED_OPTIONS[0];

/** The loop status of one candidate. */
export function loopStatus(c: Pick<CandidateRow, "shared" | "resumes" | "state">, rejections: Pick<RejectionRow, "check" | "detectedAt">[]): LoopStatus {
  if (!rejections.length) return LOOP.none;
  if (rejections.some((r) => !isDoneProperly(r))) return LOOP.analysis;
  if (!isShared(c.shared)) return LOOP.share;
  const latest = Math.max(...rejections.map((r) => r.detectedAt ?? 0));
  const verifiedAfter = c.resumes.some((r) => r.url && r.verified === VERIFIED.yes && (c.state.verifiedAt[r.url] ?? 0) >= latest - 60_000);
  if (verifiedAfter) return LOOP.closed;
  if (c.resumes.some((r) => r.url && r.verified !== VERIFIED.yes)) return LOOP.verify;
  // Nothing collected, or verified before the latest rejection: a newer résumé is needed.
  return LOOP.resume;
}

export function hoursBetween(a: number | null, b: number | null): number | null {
  if (a === null || b === null || b < a) return null;
  return Math.round(((b - a) / 3600_000) * 10) / 10;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 10) / 10;
};
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null);

export interface Kpis {
  candidates: number;
  rejectedCandidates: number;
  rejections: number;
  companyScreening: number;
  nxtwaveScreening: number;
  /** Rejections whose document tab is ready (the feedback prepared). */
  prepared: number;
  preparedPct: number | null;
  analysed: number;
  analysedPct: number | null;
  pending: number;
  preparing: number;
  overdue: number;
  medianHours: number | null;
  withinSlaPct: number | null;
  docsShared: number;
  docsSharedPct: number | null;
  closed: number;
  closedPct: number | null;
  withResume: number;
  resumes: number;
  verified: number;
  quality: Record<string, number>;
  qualityRated: number;
  atsYes: number;
  atsRated: number;
  linksStrong: number;
  linksRated: number;
}

export function kpis(cands: CandidateRow[], rej: RejectionRow[], loops: Map<string, LoopStatus>, now: number): Kpis {
  const rejectedUids = new Set(rej.map((r) => r.uid));
  const done = rej.filter(isDoneProperly);
  const hours = done.map((r) => hoursBetween(r.detectedAt, r.doneAt)).filter((h): h is number => h !== null);
  const inScope = cands.filter((c) => rejectedUids.has(c.uid));
  const quality: Record<string, number> = {};
  for (const c of inScope) if (c.quality) quality[c.quality] = (quality[c.quality] ?? 0) + 1;
  const rated = (pick: (c: CandidateRow) => string) => inScope.filter((c) => pick(c)).length;
  return {
    candidates: cands.length,
    rejectedCandidates: rejectedUids.size,
    rejections: rej.length,
    companyScreening: rej.filter((r) => r.where === WHERE.company).length,
    nxtwaveScreening: rej.filter((r) => r.where === WHERE.nxtwave).length,
    prepared: rej.filter((r) => r.check !== CHECK.preparing).length,
    preparedPct: pct(rej.filter((r) => r.check !== CHECK.preparing).length, rej.length),
    analysed: done.length,
    analysedPct: pct(done.length, rej.length),
    pending: rej.filter((r) => r.check === CHECK.pending || r.check === CHECK.noTab).length,
    preparing: rej.filter((r) => r.check === CHECK.preparing).length,
    overdue: rej.filter((r) => !isDoneProperly(r) && r.detectedAt !== null && now - r.detectedAt > SLA_H * 3600_000).length,
    medianHours: median(hours),
    withinSlaPct: pct(hours.filter((h) => h <= SLA_H).length, hours.length),
    docsShared: inScope.filter((c) => isShared(c.shared)).length,
    docsSharedPct: pct(inScope.filter((c) => isShared(c.shared)).length, inScope.length),
    closed: inScope.filter((c) => loops.get(c.uid) === LOOP.closed).length,
    closedPct: pct(inScope.filter((c) => loops.get(c.uid) === LOOP.closed).length, inScope.length),
    withResume: inScope.filter((c) => c.resumes.some((r) => r.url)).length,
    resumes: inScope.reduce((n, c) => n + c.resumes.filter((r) => r.url).length, 0),
    verified: inScope.reduce((n, c) => n + c.resumes.filter((r) => r.url && r.verified === VERIFIED.yes).length, 0),
    quality,
    qualityRated: rated((c) => c.quality),
    atsYes: inScope.filter((c) => c.ats === "Yes").length,
    atsRated: rated((c) => c.ats),
    linksStrong: inScope.filter((c) => c.links.startsWith("Strong")).length,
    linksRated: rated((c) => c.links),
  };
}

/** Monday of the IST week, YYYY-MM-DD. */
export function weekOf(ms: number): string {
  const d = new Date(ms + 330 * 60_000);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

/**
 * The improvement points Kasif wrote in a tab: done properly with at least 3 points (4+ words each)
 * or 25 words. A tab is the "Company · Role · CTC" line and the points below it; a tab still in the
 * first layout (pre-filled review) counts only what is under its "Improvement points" heading.
 */
export const IMPROVE_HEADING = "Improvement points";
export const NEXT_HEADING = "Before your next application";
export const PLACEHOLDER = "Your improvement points will be added here.";

const strip = (l: string) => l.replace(/^[\s•●○◦▪\-*\d.)]+/, "").trim();

/** The lines Kasif wrote in a tab (without the header line, the placeholder or the first layout's template). */
export function improvementLines(tabText: string): string[] {
  const lines = tabText.replace(/\r/g, "").split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith(IMPROVE_HEADING));
  let body: string[];
  if (start >= 0) {
    const endRel = lines.slice(start + 1).findIndex((l) => l.trim().startsWith(NEXT_HEADING));
    body = lines.slice(start + 1, endRel < 0 ? undefined : start + 1 + endRel);
  } else {
    const first = lines.findIndex((l) => l.trim());
    body = first < 0 ? [] : lines.slice(first + 1);
  }
  return body.map((l) => l.trim()).filter((l) => l && !l.includes(PLACEHOLDER) && !/^\(.*\)$/.test(l));
}

export function improvementWritten(tabText: string): boolean {
  const points = improvementLines(tabText).map(strip).filter(Boolean);
  const words = points.join(" ").split(/\s+/).filter((w) => /[A-Za-z]/.test(w)).length;
  const real = points.filter((l) => l.split(/\s+/).length >= 4);
  return real.length >= 3 || words >= 25;
}
