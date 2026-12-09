import { createHash } from "node:crypto";
import { findApplicationColumns, headOf, jobOfTitle, readApplicationRows, SCREENING_OUTPUT, type SheetJob } from "@/lib/mobile/pool/applications";
import {
  cellSignal,
  cellText,
  combinedState,
  isApplicationsTab,
  lastTen,
  logical,
  type MasterState,
  normHead,
  notShareTab,
  pickRequirement,
  pickTabs,
  readTabRows,
  type Round,
  SCREENING_ROUND,
  shareVerdict,
  type SheetTab,
  type TabColumns,
  tabColumns,
  type TabInfo,
  type TabRound,
} from "@/lib/mobile/pool/shares";

/**
 * Hiring funnels by candidate source (PSM 1.19.0) — the pure part. For every company-sheet tab: how
 * many people of each source (Academy assessed / non-assessed, Edge 2.0 / 1.0, External …) are in it,
 * how many reached, cleared or left each round, and how each ended (hired, rejected, dropped, still in
 * process); for every internal-sheet applications tab: how many applied per job and source. Then the
 * company page's answer (GET /pool/companies/{id}/funnel), merging tabs for "all roles".
 *
 * COUNTS ONLY: nothing here returns a phone, email, name or row of anyone. Everyone in a sheet is
 * counted (not just the Academy pool), so nothing about a person may leave this module but a count.
 *
 * Rounds and statuses are read with the shares' own rules (cellSignal, logical, shareVerdict), so the
 * funnel never disagrees with the status the app shows for an Academy candidate. No network, no
 * database: tested in scripts/company-funnel-selftest.ts; the I/O is in funnel-store.ts.
 */

// ── Sources ─────────────────────────────────────────────────────────────────

export const SOURCE_KEYS = ["academy_assessed", "academy_non_assessed", "edge2", "edge1", "edge", "external", "unknown"] as const;
export type SourceKey = (typeof SOURCE_KEYS)[number];

export const SOURCE_LABEL: Record<SourceKey, string> = {
  academy_assessed: "Academy assessed",
  academy_non_assessed: "Academy non-assessed",
  edge2: "Edge 2.0",
  edge1: "Edge 1.0",
  edge: "Edge (version unknown)",
  external: "External",
  unknown: "Source unknown",
};

export const isSourceKey = (v: unknown): v is SourceKey => typeof v === "string" && (SOURCE_KEYS as readonly string[]).includes(v);

/**
 * Who we know, built once per sync run (funnel-store.ts loadSourceIndex) and only ever used to
 * classify: phones are 10-digit mobiles, emails and user ids lower case.
 *  - pool*: the Academy assessed pool (app.pool_candidates);
 *  - marks*: people with Academy marks (placement.assessment_scores or an Academy pool record);
 *  - edge2* / edge1*: Edge 2.0 / Edge 1.0 records of the eligible pool.
 */
export interface SourceIndex {
  poolPhones: Set<string>;
  poolEmails: Set<string>;
  poolUids: Set<string>;
  marksPhones: Set<string>;
  marksUsers: Set<string>;
  edge2Phones: Set<string>;
  edge2Users: Set<string>;
  edge1Phones: Set<string>;
  edge1Users: Set<string>;
}

interface Who {
  phone: string | null;
  userId?: string | null;
}

const phoneKey = (raw: string | null | undefined) => (raw ? lastTen(String(raw)) : null);
const userKey = (raw: string | null | undefined) => {
  const v = String(raw ?? "").trim().toLowerCase();
  return v && v.length <= 64 ? v : null;
};

export function sourceIndex(input: { pool: { uid: string; phone: string | null; email: string | null }[]; marks: Who[]; edge2: Who[]; edge1: Who[] }): SourceIndex {
  const phones = (list: Who[]) => new Set(list.map((w) => phoneKey(w.phone)).filter((p): p is string => p !== null));
  const users = (list: Who[]) => new Set(list.map((w) => userKey(w.userId)).filter((u): u is string => u !== null));
  return {
    poolPhones: phones(input.pool),
    poolEmails: new Set(input.pool.map((p) => (p.email ?? "").trim().toLowerCase()).filter(Boolean)),
    poolUids: users(input.pool.map((p) => ({ phone: null, userId: p.uid }))),
    marksPhones: phones(input.marks),
    marksUsers: users(input.marks),
    edge2Phones: phones(input.edge2),
    edge2Users: users(input.edge2),
    edge1Phones: phones(input.edge1),
    edge1Users: users(input.edge1),
  };
}

export const emptySourceIndex = (): SourceIndex => sourceIndex({ pool: [], marks: [], edge2: [], edge1: [] });

/**
 * What a "Product" / "Source" cell (or a tab title) says about where a person comes from. The words
 * seen in the sheets (Dec 2026):
 *  - company sheets: "ACADEMY", "Assessed Academy", "ACADEMY SMART / GENIUS (CAREER PLUS)", "ACADEMY EDGE"
 *    (an Academy plan, not Edge), "EDGE", "EDGE 2.0" ("Edge 2.o"), "EDGE 1.0", "EXTERNAL", "NIAT";
 *  - the platform's applicant export: CCBP_ACADEMY_SMART / _GENIUS / _EDGE / _*_CAREER_PLUS (Academy),
 *    NXTWAVE_EDGE (Edge, version unknown), ASSESSMENT_CLEARED_ / TR1_CLEARED_ / TR2_CLEARED_EDGE_COLLEGE
 *    (Edge 2.0 stages), …_EDGE_COLLEGE_AND_ACADEMY (both), NXTWAVE_EXTERNAL_JOB_PORTAL (the channel they
 *    applied through: every such applicant checked was an Edge 2.0 record, so it is only a weak hint).
 * NIAT counts as External (NIAT students aren't Academy or Edge).
 */
export interface SourceLabel {
  academy: "assessed" | "non_assessed" | "any" | null;
  edge: "2.0" | "1.0" | "any" | null;
  external: "strong" | "weak" | null;
}

export function parseSourceLabel(raw: string): SourceLabel | null {
  let t = cellText(raw, 200)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return null;
  const out: SourceLabel = { academy: null, edge: null, external: null };
  if (/\bexternal job portal\b/.test(t)) out.external = "weak";
  else if (/\b(external|niat|non ?nxtwave|other sources?)\b/.test(t)) out.external = "strong";
  // "Academy Edge" / CCBP_ACADEMY_EDGE is an Academy plan; "Edge college" is Edge 2.0's stage code.
  if (/\bedge colleges?\b/.test(t)) {
    out.edge = "2.0";
    t = t.replace(/\bedge colleges?\b/g, " ");
  }
  t = t.replace(/\bacademy edge\b/g, "academy");
  if (/\b(academy|ccbp)\b/.test(t) || /^(non ?|not ?|un ?)?assessed$/.test(t)) {
    out.academy = /\b(non|not|un) ?assessed\b/.test(t) ? "non_assessed" : /\bassessed\b/.test(t) ? "assessed" : "any";
  }
  if (/\bedge\b/.test(t) && !out.edge) {
    out.edge = /\bedge ?(2(\.0|\.o)?|ii)\b/.test(t) ? "2.0" : /\bedge ?(1(\.0|\.o)?|i)\b/.test(t) ? "1.0" : "any";
  }
  return out.academy || out.edge || out.external ? out : null;
}

/** A tab title as a label for its rows ("Edge Applied", "External Applicants"), only when it names one source. */
export function titleLabel(title: string): SourceLabel | null {
  const l = parseSourceLabel(title);
  if (!l) return null;
  const families = [l.academy, l.edge, l.external].filter(Boolean).length;
  return families === 1 ? l : null;
}

export interface PersonKeys {
  phones: string[];
  email: string | null;
  userId: string | null;
}

/**
 * Whether Academy marks in the database (placement.assessment_scores) make a person "Academy assessed"
 * when the sheet doesn't say. The team's own words say no: "assessed" means the "> 8LPA Assessed Pool"
 * (the CRPs master's "No of Assessed Academy shared"), and 108 of 247 rows labelled "Non Assessed
 * Academy" (Dec 2026) had marks. So marks alone make someone "Academy non-assessed", and the counts
 * agree with the CRPs master and the monthly CRP report; see classifySource.
 */
export const ACADEMY_MARKS_MEAN_ASSESSED = false;

/**
 * A person's source, first rule that holds:
 *  1. in the Academy assessed pool (User Id, any phone or the email) → academy_assessed;
 *  2. a label saying Academy (and not Edge too): "Assessed Academy" → academy_assessed, "Non Assessed
 *     Academy" → academy_non_assessed (the sheet's word wins over the database); a plain "Academy" →
 *     academy_non_assessed (academy_assessed by marks only when ACADEMY_MARKS_MEAN_ASSESSED is on);
 *  3. Academy marks in the database (not in the pool) → academy_non_assessed (assessed when the switch is on);
 *  4. a label saying External / NIAT → external;
 *  5. an Edge 2.0 record → edge2; an Edge 1.0 record → edge1 (phone or user id);
 *  6. the external job portal as the only hint → external;
 *  7. a label saying Edge → edge2 / edge1 by its version, else edge;
 *  8. unknown.
 */
export function classifySource(p: PersonKeys, label: SourceLabel | null, idx: SourceIndex, marksMeanAssessed = ACADEMY_MARKS_MEAN_ASSESSED): SourceKey {
  const phones = p.phones;
  const user = userKey(p.userId);
  const email = p.email ? p.email.trim().toLowerCase() : null;
  if ((user !== null && idx.poolUids.has(user)) || phones.some((x) => idx.poolPhones.has(x)) || (email !== null && idx.poolEmails.has(email))) return "academy_assessed";
  const has = (ph: Set<string>, us: Set<string>) => phones.some((x) => ph.has(x)) || (user !== null && us.has(user));
  const marks = has(idx.marksPhones, idx.marksUsers);
  const byMarks: SourceKey = marksMeanAssessed ? "academy_assessed" : "academy_non_assessed";
  if (label?.academy && !label.edge) {
    if (label.academy === "assessed") return "academy_assessed";
    if (label.academy === "non_assessed") return "academy_non_assessed";
    return marks ? byMarks : "academy_non_assessed";
  }
  if (marks) return byMarks;
  if (label?.external === "strong") return "external";
  if (has(idx.edge2Phones, idx.edge2Users)) return "edge2";
  if (has(idx.edge1Phones, idx.edge1Users)) return "edge1";
  if (label?.external === "weak") return "external";
  if (label?.edge) return label.edge === "2.0" ? "edge2" : label.edge === "1.0" ? "edge1" : "edge";
  return "unknown";
}

// ── One row's rounds and end ────────────────────────────────────────────────

/** The order of a stored round tuple. */
export const ROUND_FIELDS = ["reached", "cleared", "rejected", "no_show", "on_hold", "pending"] as const;
export type RoundTuple = [number, number, number, number, number, number];
export const FINAL_KEYS = ["hired", "rejected", "dropped", "in_process"] as const;
export type FinalKey = (typeof FINAL_KEYS)[number];

/** Where a person stands in one round. "blank": not reached. */
export type RoundState = "blank" | "cleared" | "rejected" | "no_show" | "on_hold" | "pending";

const normValue = (raw: string) =>
  String(raw ?? "")
    .normalize("NFKC")
    .replace(/[‘’ʼ`]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** The candidate left (backed out, withdrew, declined, not interested …), unless the cell says the company / panel did it. */
const LEFT =
  /\b(back(ed|ing)? ?out|withdr(ew|awn|awal|aw)|drop(ped)? ?out|dropped|declined|not interested|no longer interested|not joining|did ?n ?'?o?t join|didnt join|absconded|not responding|no response|unreachable|not reachable|refused|opted out|rejected (the )?offer|offer (declined|rejected|not accepted))\b/;
const BY_COMPANY = /\b(company|client|panel|hr|interviewer|recruiter|hiring manager|team)\b/;

export const candidateLeft = (raw: string) => {
  const s = normValue(raw);
  return Boolean(s) && LEFT.test(s) && !BY_COMPANY.test(s);
};

/**
 * One round cell → a state, with cellSignal's rules. A requirement closed at that round counts as
 * rejected there (as the shares' 1.10 outcome does); a candidate who left counts as a no-show.
 * A value cellSignal can't read (a date, a score) means the round is on, result unknown: pending.
 */
export function cellState(value: string, lastRound = false): RoundState {
  const v = value.trim();
  if (!v) return "blank";
  if (candidateLeft(v)) return "no_show";
  const sig = cellSignal(v, "round", lastRound);
  if (!sig) return "pending";
  if (sig.status === "selected" || sig.cleared) return "cleared";
  if (sig.status === "rejected" || sig.status === "closed") return "rejected";
  if (sig.status === "no_show") return "no_show";
  if (sig.status === "on_hold") return "on_hold";
  return "pending";
}

/**
 * How a row ended, from shareVerdict (the status the app shows): selected → hired; rejected / closed →
 * rejected, or dropped when the deciding cell says the candidate left; no show → dropped; anything still
 * open → in process, unless the final status or the furthest round says the candidate left.
 */
export function finalOf(rounds: Round[], finalStatus: string, lastRoundName?: string): FinalKey {
  const v = shareVerdict(rounds, finalStatus, lastRoundName);
  switch (v.status) {
    case "selected":
      return "hired";
    case "no_show":
      return "dropped";
    case "rejected":
    case "closed": {
      const fin = finalStatus ? cellSignal(finalStatus, "final") : null;
      return candidateLeft(fin?.decisive ? finalStatus : v.stage) ? "dropped" : "rejected";
    }
    default:
      return candidateLeft(finalStatus) || candidateLeft(logical(rounds).at(-1)?.value ?? "") ? "dropped" : "in_process";
  }
}

/** A tab's rounds: every round column (for the status rules) and the ones in use (the funnel's steps). */
export interface RoundPlan {
  /** Every round column, sheet order. */
  columns: TabRound[];
  /** Round columns at least one row filled in, in process order (screening first): the steps. */
  used: TabRound[];
  /** The tab's last round column, where "Selected" means selected (as buildShares passes it). */
  lastRoundName?: string;
}

export function roundPlan(cols: Pick<TabColumns, "rounds">, rows: unknown[][]): RoundPlan {
  const filled = new Set<number>();
  for (const r of rows) for (const rc of cols.rounds) if (!filled.has(rc.index) && cellText(r?.[rc.index])) filled.add(rc.index);
  return {
    columns: cols.rounds,
    used: logical(cols.rounds.filter((rc) => filled.has(rc.index))),
    lastRoundName: logical(cols.rounds).at(-1)?.name,
  };
}

const isLastRound = (name: string, lastRoundName?: string) => lastRoundName !== undefined && name === lastRoundName && !SCREENING_ROUND.test(name);

export interface RowOutcome {
  /** One state per step of the plan. */
  states: RoundState[];
  final: FinalKey;
  /** Something is filled in for this row (a round or the final status). */
  acted: boolean;
}

/**
 * One row through the tab's steps. Explicit cells first; then what they imply:
 *  - hired: every step not rejected / no-show is cleared;
 *  - a blank step before the furthest filled one was passed (cleared);
 *  - after a cleared step, the next one is reached: rejected / no-show / on hold when the row ended so
 *    (final status, or its verdict), else pending;
 *  - a pending / on-hold last step of a row that ended rejected / dropped is where it ended.
 * Nothing filled in: no step is reached (the final status may still say how it ended).
 */
export function rowOutcome(plan: RoundPlan, raw: unknown[], finalStatus: string): RowOutcome {
  const rounds: Round[] = [];
  for (const rc of plan.columns) {
    const value = cellText(raw[rc.index]);
    if (value) rounds.push({ name: rc.name, value });
  }
  const fin = cellText(finalStatus);
  const final = finalOf(rounds, fin, plan.lastRoundName);
  const states = plan.used.map((u) => cellState(cellText(raw[u.index]), isLastRound(u.name, plan.lastRoundName)));
  const acted = rounds.length > 0 || Boolean(fin);
  if (final === "hired") {
    for (let i = 0; i < states.length; i++) if (states[i] === "blank" || states[i] === "pending" || states[i] === "on_hold") states[i] = "cleared";
    return { states, final, acted };
  }
  const furthest = states.findLastIndex((s) => s !== "blank");
  if (furthest < 0) return { states, final, acted };
  for (let i = 0; i < furthest; i++) if (states[i] === "blank") states[i] = "cleared";
  const at = states[furthest];
  if (at === "cleared" && furthest + 1 < states.length) {
    const hold = Boolean(fin) && cellSignal(fin, "final")?.status === "on_hold";
    states[furthest + 1] = final === "rejected" ? "rejected" : final === "dropped" ? "no_show" : hold ? "on_hold" : "pending";
  } else if (at === "pending" || at === "on_hold") {
    if (final === "rejected") states[furthest] = "rejected";
    else if (final === "dropped") states[furthest] = "no_show";
  }
  return { states, final, acted };
}

// ── Counting a company sheet ────────────────────────────────────────────────

export interface SourceCounts {
  /** Rows (people) of this source in the tab. */
  rows: number;
  /** Rows with a round or the final status filled in. */
  acted: number;
  /** One tuple per step (ROUND_FIELDS order). */
  rounds: RoundTuple[];
  final: Record<FinalKey, number>;
}

export type FunnelCounts = Partial<Record<SourceKey, SourceCounts>>;

export interface FunnelTab {
  tab: string;
  gid: number | null;
  role: string;
  /** "applied": an applications tab in the company sheet; its rows count as applied, the acted ones as shared. */
  kind: "shared" | "applied";
  /** The steps' labels, as typed in the header. */
  rounds: string[];
  counts: FunnelCounts;
  /** Rows naming someone, before de-duplication. */
  rowsSeen: number;
}

/**
 * The columns that say where a person comes from: "Product" (most tabs) and "Stage", which the team
 * fills with "Assessed Academy" / "Non Assessed Academy" or an Edge 2.0 stage (Dec 2026 sheets).
 */
const LABEL_HEAD = /^(product|products|source|candidate source|candidate type|category|program|programme|internal product|stage)$/;

/** Several label cells of one row read together: the most specific word of each family wins. */
export function combineLabels(...list: (SourceLabel | null)[]): SourceLabel | null {
  const out: SourceLabel = { academy: null, edge: null, external: null };
  for (const l of list) {
    if (!l) continue;
    if (l.academy && (out.academy === null || out.academy === "any")) out.academy = l.academy;
    if (l.edge && (out.edge === null || out.edge === "any")) out.edge = l.edge;
    if (l.external && out.external !== "strong") out.external = l.external;
  }
  return out.academy || out.edge || out.external ? out : null;
}

const labelColumns = (head: string[]) => head.map((h, i) => (LABEL_HEAD.test(h) ? i : -1)).filter((i) => i >= 0);
const rowLabel = (raw: unknown[], at: number[], fallback: SourceLabel | null) => combineLabels(...at.map((i) => parseSourceLabel(cellText(raw[i], 200)))) ?? fallback;
const USER_ID_HEAD = /^(user ?id|userid|uid)$/;

const emptyCounts = (steps: number): SourceCounts => ({
  rows: 0,
  acted: 0,
  rounds: Array.from({ length: steps }, () => [0, 0, 0, 0, 0, 0] as RoundTuple),
  final: { hired: 0, rejected: 0, dropped: 0, in_process: 0 },
});

const STATE_FIELD: Record<Exclude<RoundState, "blank" | "cleared">, number> = { rejected: 2, no_show: 3, on_hold: 4, pending: 5 };

function addOutcome(c: SourceCounts, out: RowOutcome): void {
  out.states.forEach((s, i) => {
    if (s === "blank") return;
    const t = c.rounds[i];
    t[0]++;
    if (s === "cleared") t[1]++;
    else t[STATE_FIELD[s]]++;
  });
  c.final[out.final]++;
}

/** A tab that is our shortlisting tool's output (rank, "Not shortlisted because" …), not profiles shared. */
export function isScreeningOutput(rows: unknown[][], headerRow: number): boolean {
  return (rows[headerRow] ?? []).some((h) => SCREENING_OUTPUT.test(headOf(h)));
}

/** The company-sheet tabs counted: the ones buildShares reads (pickTabs, a candidate header, not a platform export / scratch tab), minus our shortlisting outputs. */
export function funnelTabsOf(tabs: SheetTab[]): { info: TabInfo; cols: TabColumns; rows: unknown[][] }[] {
  const out: { info: TabInfo; cols: TabColumns; rows: unknown[][] }[] = [];
  for (const info of pickTabs(tabs.map((t) => t.info))) {
    const t = tabs.find((x) => x.info.gid === info.gid && x.info.title === info.title);
    if (!t) continue;
    const cols = tabColumns(t.rows);
    if (!cols || notShareTab(info, t.rows, cols) || isScreeningOutput(t.rows, cols.headerRow)) continue;
    out.push({ info, cols, rows: t.rows });
  }
  return out;
}

const identityKeys = (phones: string[], email: string | null, userId: string | null) => [
  ...phones.map((p) => `p:${p}`),
  ...(email ? [`e:${email}`] : []),
  ...(userId ? [`u:${userId}`] : []),
];

/**
 * Every company-sheet tab's counts by source. A person listed twice in a tab counts once (the row that
 * got furthest, as buildShares keeps). Role = the tab title, or the master Role when the sheet has one
 * counted tab (as buildShares names it).
 */
export function buildFunnelTabs(sheet: { roles: string[] }, tabs: SheetTab[], idx: SourceIndex, now = Date.now()): FunnelTab[] {
  const parsed = funnelTabsOf(tabs);
  const single = parsed.length === 1;
  const masterRole = sheet.roles.join(" / ").slice(0, 200);
  return parsed.map(({ info, cols, rows }) => {
    const head = (rows[cols.headerRow] ?? []).map(headOf);
    const labelAt = labelColumns(head);
    const userAt = head.findIndex((h) => USER_ID_HEAD.test(h));
    const tabLabel = titleLabel(info.title);
    const tabRows = readTabRows(rows, cols, now);
    // One entry per person: the row with the most filled in.
    const kept: { raw: unknown[]; keys: PersonKeys; finalStatus: string; score: number }[] = [];
    const byKey = new Map<string, number>();
    for (const r of tabRows) {
      const raw = rows[r.sheetRow - 1] ?? [];
      const userId = userAt >= 0 ? userKey(cellText(raw[userAt], 80)) : null;
      const keys = identityKeys(r.phones, r.email, userId);
      const entry = { raw, keys: { phones: r.phones, email: r.email, userId }, finalStatus: r.finalStatus, score: r.rounds.length + (r.finalStatus ? 1 : 0) };
      const hit = keys.map((k) => byKey.get(k)).find((i) => i !== undefined);
      if (hit === undefined) {
        kept.push(entry);
        for (const k of keys) byKey.set(k, kept.length - 1);
      } else {
        if (entry.score > kept[hit].score) kept[hit] = entry;
        for (const k of keys) byKey.set(k, hit);
      }
    }
    const plan = roundPlan(cols, kept.map((k) => k.raw));
    const kind: FunnelTab["kind"] = isApplicationsTab(info.title) ? "applied" : "shared";
    const counts: FunnelCounts = {};
    for (const k of kept) {
      const label = rowLabel(k.raw, labelAt, tabLabel);
      const source = classifySource(k.keys, label, idx);
      const c = (counts[source] ??= emptyCounts(plan.used.length));
      const out = rowOutcome(plan, k.raw, k.finalStatus);
      c.rows++;
      if (out.acted) c.acted++;
      // An applications tab's untouched rows are applicants, not people in the process.
      if (kind === "shared" || out.acted) addOutcome(c, out);
    }
    return {
      tab: info.title.slice(0, 200),
      gid: Number.isInteger(info.gid) && info.gid >= 0 ? info.gid : null,
      role: (single && masterRole ? masterRole : info.title.trim()).slice(0, 200) || masterRole || "—",
      kind,
      rounds: plan.used.map((u) => u.name.slice(0, 120)),
      counts,
      rowsSeen: tabRows.length,
    };
  });
}

// ── Counting an internal sheet's applicants ─────────────────────────────────

export interface ApplicantCounts {
  tab: string;
  /** Lower case; "" when the row's job couldn't be told (a form in a sheet serving several jobs). */
  jobId: string;
  counts: Partial<Record<SourceKey, number>>;
  /** Rows of this tab and job naming someone, before de-duplication. */
  rowsSeen: number;
}

/**
 * How many applied, per tab, job and source, in one internal sheet (the tabs buildApplications reads).
 * Each person counts once per job in the whole sheet ("Applied Users", "Need to Shortlist" and a copy of
 * a form tab overlap): portal tabs first (they carry the job id), then forms; a form row whose job can't
 * be told counts only when the person isn't counted for any job yet.
 */
export function buildApplicantCounts(sheet: { jobIds: string[]; jobs?: SheetJob[] }, tabs: SheetTab[], idx: SourceIndex, now = Date.now()): ApplicantCounts[] {
  const jobIds = [...new Set(sheet.jobIds.map((j) => j.trim().toLowerCase()).filter(Boolean))];
  const only = jobIds.length === 1 ? jobIds[0] : "";
  const read = tabs
    .map((t) => ({ t, cols: findApplicationColumns(t.rows, t.info.title) }))
    .filter((x): x is { t: SheetTab; cols: NonNullable<ReturnType<typeof findApplicationColumns>> } => x.cols !== null && !(x.cols.source === "form" && x.t.info.hidden));
  read.sort((a, b) => Number(a.cols.source === "form") - Number(b.cols.source === "form"));
  const seenJob = new Set<string>();
  const seenAny = new Set<string>();
  const out = new Map<string, ApplicantCounts>();
  for (const { t, cols } of read) {
    const tab = t.info.title.slice(0, 200);
    const tabJob = only || (cols.source === "form" ? jobOfTitle(t.info.title, sheet.jobs ?? []) : "");
    const head = (t.rows[cols.headerRow] ?? []).map(headOf);
    const labelAt = labelColumns(head);
    const tabLabel = titleLabel(t.info.title);
    for (const row of readApplicationRows(t.rows, cols, now, t.info.locale)) {
      const jobId = (row.jobId || tabJob).slice(0, 80);
      const key = `${tab}\u0000${jobId}`;
      const entry = out.get(key) ?? { tab, jobId, counts: {}, rowsSeen: 0 };
      out.set(key, entry);
      entry.rowsSeen++;
      const userId = userKey(row.userId);
      const keys = identityKeys(row.phones, row.email, userId);
      if (jobId ? keys.some((k) => seenJob.has(`${k}|${jobId}`)) : keys.some((k) => seenAny.has(k))) continue;
      for (const k of keys) {
        seenJob.add(`${k}|${jobId}`);
        seenAny.add(k);
      }
      const raw = t.rows[row.sheetRow - 1] ?? [];
      const label = rowLabel(raw, labelAt, tabLabel);
      const source = classifySource({ phones: row.phones, email: row.email, userId }, label, idx);
      entry.counts[source] = (entry.counts[source] ?? 0) + 1;
    }
  }
  return [...out.values()];
}

// ── Stored rows → the company page's answer ─────────────────────────────────

const nonNeg = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/** A drive_funnels counts column, defensively (unknown sources dropped, tuples padded to [steps]). */
export function parseFunnelCounts(raw: unknown, steps: number): FunnelCounts {
  const out: FunnelCounts = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSourceKey(k) || !v || typeof v !== "object") continue;
    const o = v as { rows?: unknown; acted?: unknown; rounds?: unknown; final?: unknown };
    const c = emptyCounts(steps);
    c.rows = nonNeg(o.rows);
    c.acted = Math.min(nonNeg(o.acted), c.rows);
    if (Array.isArray(o.rounds)) {
      for (let i = 0; i < steps; i++) {
        const t = o.rounds[i];
        if (Array.isArray(t)) c.rounds[i] = [0, 1, 2, 3, 4, 5].map((j) => nonNeg(t[j])) as RoundTuple;
      }
    }
    const f = (o.final && typeof o.final === "object" ? o.final : {}) as Record<string, unknown>;
    for (const fk of FINAL_KEYS) c.final[fk] = nonNeg(f[fk]);
    out[k] = c;
  }
  return out;
}

/** A job_applicant_counts counts column, defensively. */
export function parseApplicantCounts(raw: unknown): Partial<Record<SourceKey, number>> {
  const out: Partial<Record<SourceKey, number>> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (isSourceKey(k) && nonNeg(v) > 0) out[k] = nonNeg(v);
  return out;
}

export interface StoredFunnelTab {
  tab: string;
  gid: number | null;
  role: string;
  kind: "shared" | "applied";
  rounds: string[];
  counts: FunnelCounts;
  computedAt: Date;
}

export interface StoredApplicantCount {
  sheetId: string;
  tab: string;
  jobId: string;
  counts: Partial<Record<SourceKey, number>>;
  computedAt: Date;
}

export interface FunnelRequirement {
  key: string;
  role: string;
  crpMonth: string;
  jobId: string;
  internalSheetId: string | null;
  state: MasterState;
}

export interface FunnelRoundDto {
  label: string;
  reached: number;
  cleared: number;
  rejected: number;
  noShow: number;
  onHold: number;
  pending: number;
}

export interface FunnelView {
  applied: number | null;
  shared: number;
  rounds: FunnelRoundDto[];
  final: { hired: number; rejected: number; dropped: number; inProcess: number };
}

export interface CompanyFunnelDto {
  companyId: string;
  company: string;
  asOf: string | null;
  roles: { key: string; label: string }[];
  role: string | null;
  /** The sources with someone in them (applied, shared or in a round), in SOURCE_KEYS order. */
  sources: { key: SourceKey; label: string }[];
  /** Every key, always: a source without anyone is all zeros (applied null when unknown). */
  views: Record<"all" | SourceKey, FunnelView>;
  coverage: { sheets: number; sheetsRead: number; appliedKnown: boolean; unknownSource: number; notes: string[] };
}

/** A role's key in the URL: the tab's gid (stable across renames), else a hash of its title. URL-safe. */
export function roleKey(t: { gid: number | null; tab: string }): string {
  return t.gid !== null && t.gid >= 0 ? `g${t.gid}` : `t${createHash("sha1").update(t.tab).digest("hex").slice(0, 12)}`;
}

/** A round label for lining tabs up: "TR Round 1", "TR1", "tr-1" → "tr 1"; "Screening Round" → "screening". */
export function stepKey(label: string): string {
  const h = normHead(label);
  return (
    h
      .replace(/([a-z])(\d)/g, "$1 $2")
      .replace(/\brounds?\b/g, " ")
      .replace(/\s+/g, " ")
      .trim() || h
  );
}

export interface MergedSteps {
  labels: string[];
  /** Per tab: the merged step of each of its rounds. */
  map: number[][];
  byPosition: boolean;
}

/**
 * Lines several tabs' rounds up. By label (stepKey) when every tab with rounds shares a label with
 * another (or only one has rounds): a label one tab lacks is a step of its own, placed after the tab's
 * previous label. Otherwise by position: "Round 1", "Round 2" ….
 */
export function mergeSteps(tabs: { rounds: string[] }[]): MergedSteps {
  const keyed = tabs.map((t) => {
    const seen = new Map<string, number>();
    return t.rounds.map((r) => {
      const k = stepKey(r);
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      return n > 1 ? `${k}#${n}` : k;
    });
  });
  const withRounds = keyed.filter((k) => k.length > 0);
  const linked = withRounds.length <= 1 || withRounds.every((k, i) => withRounds.some((o, j) => j !== i && o.some((x) => k.includes(x))));
  if (!linked) {
    const n = Math.max(0, ...tabs.map((t) => t.rounds.length));
    return { labels: Array.from({ length: n }, (_, i) => `Round ${i + 1}`), map: tabs.map((t) => t.rounds.map((_, i) => i)), byPosition: true };
  }
  const order: string[] = [];
  const display = new Map<string, string>();
  keyed.forEach((keys, ti) => {
    keys.forEach((k, j) => {
      if (order.includes(k)) return;
      let at = -1;
      for (let p = j - 1; p >= 0 && at < 0; p--) {
        const i = order.indexOf(keys[p]);
        if (i >= 0) at = i + 1;
      }
      for (let n = j + 1; n < keys.length && at < 0; n++) {
        const i = order.indexOf(keys[n]);
        if (i >= 0) at = i;
      }
      order.splice(at < 0 ? order.length : at, 0, k);
      display.set(k, tabs[ti].rounds[j]);
    });
  });
  return { labels: order.map((k) => display.get(k) ?? k), map: keyed.map((keys) => keys.map((k) => order.indexOf(k))), byPosition: false };
}

export interface FunnelInput {
  companyId: string;
  company: string;
  /** The company sheet (null: a requirement without one, or a drive known only from the schedule). */
  companySheetId: string | null;
  /** The company sheet's stored tabs (drive_funnels), sheet order. */
  tabs: StoredFunnelTab[];
  requirements: FunnelRequirement[];
  /** job_applicant_counts rows of the company's internal sheets. */
  applicants: StoredApplicantCount[];
  /** Every requirement key (whole master) that lists each internal sheet: rows without a job count only where the sheet is the company's (or the role's) alone. */
  internalLinks: Map<string, string[]>;
  /** A role key from roles[], or null for all roles. */
  role: string | null;
}

interface Acc {
  applied: number | null;
  shared: number;
  rounds: RoundTuple[];
  final: Record<FinalKey, number>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The company page's funnel. Null when [input.role] isn't one of the company's roles. Applied counts:
 * the requirement's internal sheet (job_applicant_counts) when read, else the company sheet's own
 * applications tabs, else null. A requirement the master calls closed turns its tab's "in process"
 * people into rejected (the sheet often isn't updated once a drive ends).
 */
export function companyFunnelDto(input: FunnelInput): CompanyFunnelDto | null {
  const roles = input.tabs.map((t) => ({ key: roleKey(t), label: (t.role || t.tab).slice(0, 200) }));
  const picked = input.role === null ? input.tabs : input.tabs.filter((t) => roleKey(t) === input.role);
  if (input.role !== null && !picked.length) return null;
  const reqs = input.requirements;
  const notes: string[] = [];

  // Rounds: one tab as typed; several lined up.
  const merged = mergeSteps(picked);
  const steps = merged.labels.length;
  const accs = new Map<SourceKey, Acc>();
  const acc = (s: SourceKey) => {
    let a = accs.get(s);
    if (!a) {
      a = { applied: null, shared: 0, rounds: Array.from({ length: steps }, () => [0, 0, 0, 0, 0, 0] as RoundTuple), final: { hired: 0, rejected: 0, dropped: 0, in_process: 0 } };
      accs.set(s, a);
    }
    return a;
  };
  let closedMoved = 0;
  const reqOf = (t: StoredFunnelTab) => (reqs.length ? pickRequirement({ tab: t.tab, role: t.role }, reqs) : null);
  const tabApplied = new Map<SourceKey, number>();
  let appliedTabs = 0;
  picked.forEach((t, ti) => {
    const req = reqOf(t);
    const state: MasterState = req ? req.state : combinedState(reqs.map((r) => r.state));
    if (t.kind === "applied") appliedTabs++;
    for (const s of SOURCE_KEYS) {
      const c = t.counts[s];
      if (!c) continue;
      const a = acc(s);
      a.shared += t.kind === "shared" ? c.rows : c.acted;
      if (t.kind === "applied") tabApplied.set(s, (tabApplied.get(s) ?? 0) + c.rows);
      c.rounds.forEach((tuple, j) => {
        const step = merged.map[ti]?.[j];
        if (step === undefined || step < 0 || step >= steps) return;
        for (let f = 0; f < 6; f++) a.rounds[step][f] += tuple[f];
      });
      a.final.hired += c.final.hired;
      a.final.rejected += c.final.rejected;
      a.final.dropped += c.final.dropped;
      if (state === "closed") {
        a.final.rejected += c.final.in_process;
        closedMoved += c.final.in_process;
      } else a.final.in_process += c.final.in_process;
    }
  });

  // Applied: the internal sheets' counts for the requirements in scope.
  const companyKeys = new Set(reqs.map((r) => r.key));
  const bySheet = new Map<string, StoredApplicantCount[]>();
  for (const a of input.applicants) bySheet.set(a.sheetId, [...(bySheet.get(a.sheetId) ?? []), a]);
  const scopeReqs: FunnelRequirement[] = [];
  let roleUnmapped = false;
  if (input.role === null) scopeReqs.push(...reqs);
  else {
    const r = reqOf(picked[0]);
    if (r) scopeReqs.push(r);
    else if (reqs.length) roleUnmapped = true;
  }
  const internalRows: StoredApplicantCount[] = [];
  const sheetsInScope = [...new Set(scopeReqs.map((r) => r.internalSheetId).filter((s): s is string => Boolean(s)))];
  let internalRead = 0;
  let jobMismatch = 0;
  for (const sid of sheetsInScope) {
    const rows = bySheet.get(sid) ?? [];
    if (!rows.length) continue;
    internalRead++;
    const linked = input.internalLinks.get(sid) ?? [];
    const mine = scopeReqs.filter((r) => r.internalSheetId === sid);
    const jobs = new Set(mine.map((r) => r.jobId.trim().toLowerCase()).filter(Boolean));
    // The sheet is ours alone: the role's only requirement, or (all roles) only this company's requirements.
    const alone = input.role === null ? linked.every((k) => companyKeys.has(k)) : linked.length <= 1 && mine.length === 1;
    const take = rows.filter((r) => jobs.has(r.jobId) || (alone && (r.jobId === "" || !jobs.size)));
    // Rows, but none for these job ids: the CRPs sheet's Job Id doesn't match the export (unknown, not zero).
    if (!take.length && rows.some((r) => Object.keys(r.counts).length > 0)) jobMismatch++;
    internalRows.push(...take);
  }
  const appliedFromInternal = !roleUnmapped && internalRead > jobMismatch;
  let appliedFrom: "internal" | "company" | null = null;
  if (appliedFromInternal) {
    appliedFrom = "internal";
    for (const s of SOURCE_KEYS) {
      const n = internalRows.reduce((sum, r) => sum + (r.counts[s] ?? 0), 0);
      if (n > 0) acc(s).applied = n;
    }
  } else if (appliedTabs > 0) {
    appliedFrom = "company";
    for (const [s, n] of tabApplied) acc(s).applied = n;
  }
  if (appliedFrom) for (const a of accs.values()) a.applied ??= 0;

  const sources = SOURCE_KEYS.filter((s) => {
    const a = accs.get(s);
    return a && (a.shared > 0 || (a.applied ?? 0) > 0 || a.rounds.some((t) => t[0] > 0) || Object.values(a.final).some((n) => n > 0));
  });
  const toView = (a: Acc): FunnelView => ({
    applied: appliedFrom ? a.applied ?? 0 : null,
    shared: a.shared,
    rounds: merged.labels.map((label, i) => ({
      label,
      reached: a.rounds[i][0],
      cleared: a.rounds[i][1],
      rejected: a.rounds[i][2],
      noShow: a.rounds[i][3],
      onHold: a.rounds[i][4],
      pending: a.rounds[i][5],
    })),
    final: { hired: a.final.hired, rejected: a.final.rejected, dropped: a.final.dropped, inProcess: a.final.in_process },
  });
  const total: Acc = { applied: appliedFrom ? 0 : null, shared: 0, rounds: Array.from({ length: steps }, () => [0, 0, 0, 0, 0, 0] as RoundTuple), final: { hired: 0, rejected: 0, dropped: 0, in_process: 0 } };
  for (const s of sources) {
    const a = accs.get(s)!;
    if (total.applied !== null) total.applied += a.applied ?? 0;
    total.shared += a.shared;
    a.rounds.forEach((t, i) => t.forEach((n, f) => (total.rounds[i][f] += n)));
    for (const fk of FINAL_KEYS) total.final[fk] += a.final[fk];
  }
  const views = { all: toView(total) } as CompanyFunnelDto["views"];
  for (const s of SOURCE_KEYS) views[s] = toView(accs.get(s) ?? acc(s));

  // Coverage and notes (plain sentences for the screen).
  const allInternal = [...new Set(reqs.map((r) => r.internalSheetId).filter((s): s is string => Boolean(s)))];
  const internalCounted = allInternal.filter((sid) => (bySheet.get(sid) ?? []).length > 0).length;
  const sheets = (input.companySheetId ? 1 : 0) + allInternal.length;
  const sheetsRead = (input.companySheetId && input.tabs.length ? 1 : 0) + internalCounted;
  const unknown = accs.get("unknown");
  const unknownSource = unknown ? unknown.shared + (appliedFrom ? unknown.applied ?? 0 : 0) : 0;
  if (input.companySheetId && !input.tabs.length) notes.push("The company sheet hasn't been counted yet (it is read within the hour), or it has no candidate tabs.");
  if (!input.companySheetId) notes.push("This drive has no company sheet, so nothing shared is known.");
  if (appliedFrom === "internal") {
    const inScope = scopeReqs.length;
    const covered = scopeReqs.filter((r) => r.internalSheetId && (bySheet.get(r.internalSheetId) ?? []).length > 0).length;
    notes.push(
      inScope > 1 && covered < inScope
        ? `Applied counts come from the internal sheet; ${covered} of ${inScope} roles have one.`
        : "Applied counts come from the internal sheet (each person once per role).",
    );
    if (jobMismatch > 0) notes.push("An internal sheet's Job Id doesn't match the CRPs sheet, so its applicants aren't counted.");
  } else if (appliedFrom === "company") notes.push("Applied counts come from the company sheet's applications tab (no internal sheet was read).");
  else if (roleUnmapped) notes.push("Applied counts can't be split by role here: the company sheet's tab doesn't name one of the requirements. Choose all roles to see them.");
  else if (jobMismatch > 0) notes.push("The internal sheet's Job Id doesn't match the CRPs sheet: applied is unknown.");
  else if (sheetsInScope.length && !internalRead) notes.push("The internal sheet hasn't been counted yet, or the server can't open it: applied is unknown.");
  else notes.push("No internal sheet with the applicants is linked in the CRPs sheet: applied is unknown.");
  if (unknownSource > 0) notes.push(`${plural(unknownSource, "person", "people")} couldn't be matched to a source (no Product cell and not in our records).`);
  if (closedMoved > 0) notes.push(`The requirement is closed: ${plural(closedMoved, "person", "people")} still open in the sheet ${closedMoved === 1 ? "is" : "are"} counted as rejected.`);
  if (merged.byPosition) notes.push("The roles use different rounds, so rounds are lined up by position (Round 1, Round 2 …).");
  if (input.role === null && picked.length > 1) notes.push("All roles adds the roles up: someone shared for two roles counts twice.");

  const times = [...picked.map((t) => t.computedAt.getTime()), ...internalRows.map((r) => r.computedAt.getTime())].filter((n) => Number.isFinite(n));
  return {
    companyId: input.companyId,
    company: input.company,
    asOf: times.length ? new Date(Math.max(...times)).toISOString() : null,
    roles,
    role: input.role,
    sources: sources.map((key) => ({ key, label: SOURCE_LABEL[key] })),
    views,
    coverage: { sheets, sheetsRead, appliedKnown: appliedFrom !== null, unknownSource, notes },
  };
}
