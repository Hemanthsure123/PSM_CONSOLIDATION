import { keyText, parseCrpMonth } from "@/lib/mobile/pool/shares";

/**
 * "Actively applying" (PSM 1.14.0): did the candidate apply to at least half of this month's
 * companies? Pure — the data is loaded by applying.ts; tested in scripts/applying-selftest.ts.
 *
 * The month's companies are the CRPs master's requirements with this CRP month (IST). A company
 * counts for a candidate when we can see its applications (an internal sheet read, an applications
 * tab in its company sheet, or a reviewed analysis that covered it) and either the candidate applied,
 * or they could have: their year of passing is in the requirement's "Pass Out Year" (or either is
 * blank) and the requirement isn't limited to particular colleges. Companies whose applications we
 * can't see are left out of both numbers (and counted separately), so an unreadable sheet never makes
 * anyone look inactive. Applied ≥ 50% of the counted companies → actively applying.
 */

export const ACTIVE_SHARE = 0.5;

export interface ApplyingRequirement {
  company: string;
  jobId: string;
  sheetId: string | null;
  crpMonth: string;
  crpYear: number | null;
  passOut: string;
  requested: string;
}

export interface ApplyingFacts {
  /** The month in question (IST): year and 0-based month. */
  year: number;
  month: number;
  requirements: ApplyingRequirement[];
  /** Job ids (lower case) whose applications we can see. */
  observableJobs: Set<string>;
  /** Company sheets with an applications tab we read. */
  observableSheets: Set<string>;
}

export interface CandidateApplications {
  /** Job ids (lower case) the candidate applied to. */
  jobIds: Set<string>;
  /** Company sheets where the candidate is in an applications tab. */
  sheets: Set<string>;
}

export type ApplyingStatus = "active" | "inactive" | "unknown";

export interface ApplyingDto {
  /** "2026-11" */
  month: string;
  /** "November 2026" */
  monthLabel: string;
  /** active: applied to ≥ 50% of the counted companies; unknown: no company this month could be counted. */
  status: ApplyingStatus;
  /** Companies this month the candidate applied to. */
  applied: number;
  /** Companies counted (the denominator). */
  companies: number;
  /** applied / companies, whole percent; null when nothing was counted. */
  percent: number | null;
  /** This month's companies whose applications couldn't be read (not counted). */
  unknownCompanies: number;
  /** The companies applied to this month, A–Z. */
  appliedTo: string[];
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026, 2027" / "2025-2027" / "2026 & 2027 batch" → [2026, 2027]; [] when none (= any year). */
export function passOutYears(text: string): number[] {
  const out = new Set<number>();
  const s = String(text ?? "");
  for (const m of s.matchAll(/\b(20\d{2})\s*(?:-|–|to)\s*(20\d{2})\b/gi)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (b >= a && b - a <= 6) for (let y = a; y <= b; y++) out.add(y);
  }
  for (const m of s.matchAll(/\b(20\d{2})\b/g)) out.add(Number(m[1]));
  return [...out].sort();
}

/** The requirement asks only for particular colleges ("Company-Specified Colleges Only", "Tier1 College Criteria"). */
export const collegeLimited = (requested: string) => /company[- ]?specified colleges|specific colleges|selected colleges|tier\s*-?\s*1/i.test(String(requested ?? ""));

/** This month's requirements (CRP month and year). */
export function monthRequirements(all: ApplyingRequirement[], year: number, month: number): ApplyingRequirement[] {
  return all.filter((r) => {
    const m = parseCrpMonth(r.crpMonth);
    return m !== null && m.month === month && (m.year ?? r.crpYear) === year;
  });
}

interface CompanyGroup {
  name: string;
  jobIds: string[];
  sheets: string[];
  reqs: ApplyingRequirement[];
}

function groups(reqs: ApplyingRequirement[]): CompanyGroup[] {
  const by = new Map<string, CompanyGroup>();
  for (const r of reqs) {
    const k = keyText(r.company) || r.company.toLowerCase();
    if (!k) continue;
    const g = by.get(k) ?? { name: r.company.trim(), jobIds: [], sheets: [], reqs: [] };
    const j = r.jobId.trim().toLowerCase();
    if (j && !g.jobIds.includes(j)) g.jobIds.push(j);
    if (r.sheetId && !g.sheets.includes(r.sheetId)) g.sheets.push(r.sheetId);
    g.reqs.push(r);
    by.set(k, g);
  }
  return [...by.values()];
}

/** The month's companies, grouped once and reused for every candidate. */
export function monthCompanies(facts: ApplyingFacts): CompanyGroup[] {
  return groups(monthRequirements(facts.requirements, facts.year, facts.month));
}

export function applyingOf(yog: number | null, applied: CandidateApplications, facts: ApplyingFacts, companies = monthCompanies(facts)): ApplyingDto {
  let counted = 0;
  let unknown = 0;
  const appliedTo: string[] = [];
  for (const c of companies) {
    const didApply = c.jobIds.some((j) => applied.jobIds.has(j)) || c.sheets.some((s) => applied.sheets.has(s));
    const visible = didApply || c.jobIds.some((j) => facts.observableJobs.has(j)) || c.sheets.some((s) => facts.observableSheets.has(s));
    if (!visible) {
      unknown++;
      continue;
    }
    const couldApply = c.reqs.some((r) => {
      if (collegeLimited(r.requested)) return false;
      const years = passOutYears(r.passOut);
      return !years.length || yog === null || years.includes(yog);
    });
    if (!didApply && !couldApply) continue;
    counted++;
    if (didApply) appliedTo.push(c.name);
  }
  const percent = counted ? Math.round((appliedTo.length / counted) * 100) : null;
  return {
    month: `${facts.year}-${String(facts.month + 1).padStart(2, "0")}`,
    monthLabel: `${MONTHS[facts.month]} ${facts.year}`,
    status: !counted ? "unknown" : appliedTo.length / counted >= ACTIVE_SHARE ? "active" : "inactive",
    applied: appliedTo.length,
    companies: counted,
    percent,
    unknownCompanies: unknown,
    appliedTo: appliedTo.sort((a, b) => a.localeCompare(b)),
  };
}
