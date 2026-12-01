import { companyKey, interviewVerdict, sameCompany, upcomingInterview } from "@/lib/mobile/pool/companies-model";
import type { ShareDto, ShareStatus } from "@/lib/mobile/pool/shares";

/**
 * A candidate's companies in three lists (PSM 1.15.0), for the candidate's page:
 *  - active: a round next or a result awaited (the company sheet), or an interview still to come in
 *    the drill-down (the schedule is often ahead of the company sheet);
 *  - recentApplications: the last 10 companies they applied to (newest first, whatever happened next);
 *  - others: every other company they were shared with, applied to or interviewed at.
 * One entry per company: the sheet rows, applications and interviews of the same company are merged.
 * Each entry names its drive in Pool → Companies (companyId), so the page opens the company and the
 * company's page opens the candidate. Pure: tested in scripts/candidate-companies-selftest.ts.
 */

export interface CandidateInterviewLike {
  prepId: string;
  company: string;
  round: string;
  day: string | null;
  time: string;
  state: string;
}

export interface CandidateApplicationLike {
  company: string;
  role: string;
  appliedAt: string | null;
  seenAt: string | null;
}

export type CandidateCompanySource = "shared" | "applied" | "application" | "interview";

export interface CandidateCompanyDto {
  /** Stable within the candidate (the company's matching key). */
  key: string;
  /** The drive in GET /pool/companies (null: it isn't listed there). */
  companyId: string | null;
  company: string;
  role: string;
  /** The candidate's best known status there (the company sheet, or a newer interview); null when only known as an application with no tab. */
  status: ShareStatus | null;
  stage: string;
  sources: CandidateCompanySource[];
  /** When they applied (ISO), the newest application. */
  appliedAt: string | null;
  lastActivityAt: string | null;
  interview: { prepId: string; round: string; day: string | null; time: string; state: string; upcoming: boolean } | null;
}

export interface CandidateCompaniesDto {
  active: CandidateCompanyDto[];
  recentApplications: CandidateCompanyDto[];
  others: CandidateCompanyDto[];
}

export interface CompanyRef {
  id: string;
  /** The drive's company names (its requirements'). */
  names: string[];
  sheetId: string | null;
}

export const RECENT_APPLICATIONS = 10;

const sheetIdOf = (url: string) => url.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/)?.[1] ?? null;
const maxIso = (a: string | null, b: string | null) => (!a ? b : !b ? a : a >= b ? a : b);
const ACTIVE: ShareStatus[] = ["in_process", "awaiting"];

interface Entry extends CandidateCompanyDto {
  /** The sheet row's last change (ISO), for "is the interview newer". */
  sheetChangedAt: string | null;
}

export function candidateCompanies(
  input: { shares: ShareDto[]; applications: CandidateApplicationLike[]; interviews: CandidateInterviewLike[]; companies: CompanyRef[] },
  now: Date = new Date(),
): CandidateCompaniesDto {
  const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const entries: Entry[] = [];
  const find = (name: string) => entries.find((e) => sameCompany(e.company, name)) ?? null;
  const make = (company: string): Entry => {
    const e: Entry = {
      key: companyKey(company) || company.trim().toLowerCase(),
      companyId: null,
      company: company.trim(),
      role: "",
      status: null,
      stage: "",
      sources: [],
      appliedAt: null,
      lastActivityAt: null,
      interview: null,
      sheetChangedAt: null,
    };
    entries.push(e);
    return e;
  };
  const resolve = (e: Entry, sheetId: string | null) => {
    if (e.companyId) return;
    const bySheet = sheetId ? input.companies.find((c) => c.sheetId === sheetId) : undefined;
    const byName = input.companies.find((c) => c.names.some((n) => sameCompany(n, e.company)));
    e.companyId = (bySheet ?? byName)?.id ?? null;
  };
  const addSource = (e: Entry, s: CandidateCompanySource) => {
    if (!e.sources.includes(s)) e.sources.push(s);
  };

  // The company sheets: the most advanced row per company (shared beats applied).
  const rank = (s: ShareDto) => (s.kind === "shared" ? 100 : 0) + STATUS_ORDER.indexOf(s.status);
  for (const s of [...input.shares].sort((a, b) => rank(b) - rank(a) || b.updatedAt.localeCompare(a.updatedAt))) {
    if (!s.company.trim()) continue;
    const e = find(s.company) ?? make(s.company);
    addSource(e, s.kind);
    if (e.status === null) {
      e.status = s.status;
      e.stage = s.stage;
      e.role = s.role;
      e.sheetChangedAt = s.updatedAt;
    }
    e.lastActivityAt = maxIso(e.lastActivityAt, s.updatedAt);
    resolve(e, sheetIdOf(s.sheetUrl));
  }
  // Applications (internal sheets, applications tabs, reviewed analyses).
  for (const a of input.applications) {
    if (!a.company.trim()) continue;
    const e = find(a.company) ?? make(a.company);
    addSource(e, "application");
    const at = a.appliedAt ?? a.seenAt;
    if (at && (!e.appliedAt || at > e.appliedAt)) {
      e.appliedAt = at;
      if (!e.role) e.role = a.role;
    }
    if (!e.role) e.role = a.role;
    e.lastActivityAt = maxIso(e.lastActivityAt, at);
    resolve(e, null);
  }
  // Interviews: the newest per company; it decides the status when the sheet is behind it.
  const latest = new Map<Entry, CandidateInterviewLike>();
  for (const iv of input.interviews) {
    if (!iv.company.trim()) continue;
    const e = find(iv.company) ?? make(iv.company);
    addSource(e, "interview");
    resolve(e, null);
    const cur = latest.get(e);
    if (!cur || (iv.day ?? "9999") >= (cur.day ?? "9999")) latest.set(e, iv);
  }
  for (const [e, iv] of latest) {
    e.interview = { prepId: iv.prepId, round: iv.round, day: iv.day, time: iv.time, state: iv.state, upcoming: upcomingInterview(iv, today) };
    if (!e.role) e.role = iv.round;
    const v = interviewVerdict(iv, today);
    if (iv.day) e.lastActivityAt = maxIso(e.lastActivityAt, `${iv.day <= today ? iv.day : today}T00:00:00.000Z`);
    if (!v) continue;
    const ivAt = iv.day ? `${iv.day}T00:00:00+05:30` : null;
    const newer = e.status === null || (ivAt !== null && (!e.sheetChangedAt || Date.parse(ivAt) > Date.parse(e.sheetChangedAt)));
    if (newer) {
      e.status = v.status;
      e.stage = v.stage;
    }
  }
  for (const e of entries) {
    if (e.status === null && e.sources.includes("application")) {
      e.status = "applied";
      e.stage = "Applied";
    }
  }

  const isActive = (e: Entry) => Boolean(e.interview?.upcoming) || (e.status !== null && ACTIVE.includes(e.status));
  const active = entries
    .filter(isActive)
    .sort(
      (a, b) =>
        Number(Boolean(b.interview?.upcoming)) - Number(Boolean(a.interview?.upcoming)) ||
        (a.interview?.upcoming && b.interview?.upcoming ? (a.interview.day ?? "9999").localeCompare(b.interview.day ?? "9999") : 0) ||
        (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "") ||
        a.company.localeCompare(b.company),
    );
  const recentApplications = entries
    .filter((e) => e.appliedAt)
    .sort((a, b) => (b.appliedAt ?? "").localeCompare(a.appliedAt ?? "") || a.company.localeCompare(b.company))
    .slice(0, RECENT_APPLICATIONS);
  const shown = new Set<Entry>([...active, ...recentApplications]);
  const others = entries
    .filter((e) => !shown.has(e))
    .sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "") || a.company.localeCompare(b.company));
  const dto = ({ sheetChangedAt: _s, ...e }: Entry): CandidateCompanyDto => e;
  return { active: active.map(dto), recentApplications: recentApplications.map(dto), others: others.map(dto) };
}

/** Least to most advanced (for picking a company's row among several tabs). */
const STATUS_ORDER: ShareStatus[] = ["rejected", "no_show", "closed", "applied", "shared", "on_hold", "awaiting", "in_process", "selected"];

