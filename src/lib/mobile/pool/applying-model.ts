import { keyText, parseCrpMonth } from "@/lib/mobile/pool/shares";

/**
 * "Actively applying" (PSM 1.14.0; from HubSpot only since 1.20.0): did the candidate apply to at
 * least half of this month's companies? Pure — the data is loaded by applying.ts; tested in
 * scripts/applying-selftest.ts.
 *
 * The month's companies are the CRPs master's requirements with this CRP month (IST). A company counts
 * for a candidate when HubSpot shows its applications — one of its requirements' Jobs Pipeline deals was
 * listed without an error and has at least one application (a deal with none usually means HubSpot
 * doesn't track that job's applications, not that nobody applied) — and either the candidate applied
 * (a HubSpot application of theirs on one of its deals, or with one of its job ids), or they could have:
 * their year of passing is in the requirement's "Pass Out Year" (or either is blank) and the requirement
 * isn't limited to particular colleges. Companies HubSpot doesn't show are left out of both numbers (and
 * counted separately), so a missing deal never makes anyone look inactive. Applied ≥ 50% of the counted
 * companies → actively applying.
 */

export const ACTIVE_SHARE = 0.5;

export interface ApplyingRequirement {
  company: string;
  jobId: string;
  /** 1.20.0: the requirement's HubSpot Jobs Pipeline deal (null: none linked in the CRPs master). */
  dealId: string | null;
  crpMonth: string;
  crpYear: number | null;
  passOut: string;
  requested: string;
}

/** A job deal's last HubSpot listing (app.hubspot_job_scans). */
export interface JobScanState {
  lastScannedAt: Date | null;
  error: string | null;
  applications: number;
}

/** HubSpot shows the deal's applications: listed, without an error, with at least one application. */
export const dealObservable = (s: JobScanState | null | undefined): boolean => Boolean(s && s.lastScannedAt && !s.error && s.applications > 0);

export interface ApplyingFacts {
  /** The month in question (IST): year and 0-based month. */
  year: number;
  month: number;
  requirements: ApplyingRequirement[];
  /** Job deals whose applications HubSpot shows (dealObservable). */
  observableDeals: Set<string>;
}

export interface CandidateApplications {
  /** HubSpot job deals the candidate has an application on. */
  deals: Set<string>;
  /** Job ids (lower case) of the candidate's HubSpot applications. */
  jobIds: Set<string>;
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
  /** This month's companies whose applications HubSpot doesn't show (not counted). */
  unknownCompanies: number;
  /** The companies applied to this month, A–Z. */
  appliedTo: string[];
  /** 1.20.0: where the applications come from (always HubSpot). */
  source: "hubspot";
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
  deals: string[];
  reqs: ApplyingRequirement[];
}

function groups(reqs: ApplyingRequirement[]): CompanyGroup[] {
  const by = new Map<string, CompanyGroup>();
  for (const r of reqs) {
    const k = keyText(r.company) || r.company.toLowerCase();
    if (!k) continue;
    const g = by.get(k) ?? { name: r.company.trim(), jobIds: [], deals: [], reqs: [] };
    const j = r.jobId.trim().toLowerCase();
    if (j && !g.jobIds.includes(j)) g.jobIds.push(j);
    const d = (r.dealId ?? "").trim();
    if (d && !g.deals.includes(d)) g.deals.push(d);
    g.reqs.push(r);
    by.set(k, g);
  }
  return [...by.values()];
}

/** The month's companies, grouped once and reused for every candidate. */
export function monthCompanies(facts: ApplyingFacts): CompanyGroup[] {
  return groups(monthRequirements(facts.requirements, facts.year, facts.month));
}

/** The month's job deals and job ids (lower case): what a candidate's applications are read against. */
export function monthKeys(facts: ApplyingFacts, companies = monthCompanies(facts)): { deals: string[]; jobIds: string[] } {
  return { deals: [...new Set(companies.flatMap((c) => c.deals))], jobIds: [...new Set(companies.flatMap((c) => c.jobIds))] };
}

/**
 * The requirement a HubSpot application belongs to: one of its job deal's (the one with the same job id
 * first, else the newest master row), else a requirement with its job id; null when none.
 */
export function requirementOfApplication<R extends { jobId: string; dealId: string | null; rowIndex: number }>(app: { jobDealId: string; jobId: string | null }, reqs: R[]): R | null {
  const job = (app.jobId ?? "").trim().toLowerCase();
  const newest = (list: R[]) => [...list].sort((a, b) => b.rowIndex - a.rowIndex);
  const byDeal = newest(reqs.filter((r) => r.dealId === app.jobDealId));
  const sameJob = (r: R) => job !== "" && r.jobId.trim().toLowerCase() === job;
  return byDeal.find(sameJob) ?? byDeal[0] ?? newest(reqs.filter(sameJob))[0] ?? null;
}

export function applyingOf(yog: number | null, applied: CandidateApplications, facts: ApplyingFacts, companies = monthCompanies(facts)): ApplyingDto {
  let counted = 0;
  let unknown = 0;
  const appliedTo: string[] = [];
  for (const c of companies) {
    const didApply = c.deals.some((d) => applied.deals.has(d)) || c.jobIds.some((j) => applied.jobIds.has(j));
    const visible = didApply || c.deals.some((d) => facts.observableDeals.has(d));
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
    source: "hubspot",
  };
}
