import "server-only";
import { query } from "@/lib/db/client";
import { dayOf } from "@/lib/mobile/preps/parse";
import { type ApplyingDto, type ApplyingFacts, type ApplyingRequirement, applyingOf, type CandidateApplications, monthCompanies } from "@/lib/mobile/pool/applying-model";
import { feedbackSchemaReady } from "@/lib/mobile/pool/schema";
import { crpMonthLabel, isApplicationsTab, parseCrpMonth } from "@/lib/mobile/pool/shares";

/**
 * "Actively applying" and every application of a candidate (PSM 1.14.0), from what the syncs store:
 * the internal sheets (app.job_applications), the company sheets' applications tabs
 * (app.company_shares) and reviewed analyses (app.application_reviews). The rule is in
 * applying-model.ts. Null / empty before migration 023.
 */

const g = globalThis as unknown as { __applyingFacts?: { at: number; key: string; facts: ApplyingFacts } };

/** This month's companies and which of them we can see applications for (5 minutes in memory). */
export async function applyingFacts(now = Date.now()): Promise<ApplyingFacts | null> {
  if (!(await feedbackSchemaReady().catch(() => false))) return null;
  const day = dayOf(now);
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7)) - 1;
  const key = `${year}-${month}`;
  const hit = g.__applyingFacts;
  if (hit && hit.key === key && Date.now() - hit.at < 5 * 60_000) return hit.facts;
  const [reqs, internal, reviewed, tabs] = await Promise.all([
    query<{ company: string; job_id: string; sheet_id: string | null; crp_month: string; crp_year: number | null; pass_out: string; requested: string }>(
      "select company, job_id, sheet_id, crp_month, crp_year, pass_out, requested from app.crp_requirements",
    ),
    query<{ job_id: string }>("select distinct unnest(job_ids) as job_id from app.internal_sheets where last_read_at is not null and read_error is null"),
    query<{ job_id: string }>("select distinct job_id from app.application_reviews where source <> 'live'"),
    query<{ sheet_id: string; tab: string }>("select distinct sheet_id, tab from app.company_shares where removed_at is null"),
  ]);
  const facts: ApplyingFacts = {
    year,
    month,
    requirements: reqs.map((r): ApplyingRequirement => ({
      company: r.company,
      jobId: r.job_id,
      sheetId: r.sheet_id,
      crpMonth: r.crp_month,
      crpYear: r.crp_year,
      passOut: r.pass_out ?? "",
      requested: r.requested ?? "",
    })),
    observableJobs: new Set([...internal, ...reviewed].map((r) => r.job_id.trim().toLowerCase()).filter(Boolean)),
    observableSheets: new Set(tabs.filter((t) => isApplicationsTab(t.tab)).map((t) => t.sheet_id)),
  };
  g.__applyingFacts = { at: Date.now(), key, facts };
  return facts;
}

/** What each candidate applied to (job ids and company sheets with an applications tab); all candidates when [uids] is null. */
async function applicationsByUid(uids: string[] | null): Promise<Map<string, CandidateApplications>> {
  const filter = uids ? "and uid = any($1::text[])" : "";
  const params = uids ? [uids] : [];
  const [apps, tabs, reviewed] = await Promise.all([
    query<{ uid: string; job_id: string }>(`select distinct uid, job_id from app.job_applications where removed_at is null ${filter}`, params),
    query<{ uid: string; sheet_id: string; tab: string }>(`select distinct uid, sheet_id, tab from app.company_shares where removed_at is null ${filter}`, params),
    query<{ uid: string; job_id: string }>(`select distinct uid, job_id from app.application_reviews where source <> 'live' and applied ${filter}`, params),
  ]);
  const out = new Map<string, CandidateApplications>();
  const of = (uid: string) => {
    let a = out.get(uid);
    if (!a) {
      a = { jobIds: new Set(), sheets: new Set() };
      out.set(uid, a);
    }
    return a;
  };
  for (const r of [...apps, ...reviewed]) of(r.uid).jobIds.add(r.job_id.trim().toLowerCase());
  for (const r of tabs) if (isApplicationsTab(r.tab)) of(r.uid).sheets.add(r.sheet_id);
  return out;
}

/** The tag for every candidate given (uid → year of passing); null before migration 023. */
export async function applyingFor(candidates: { uid: string; yog: number | null }[], opts: { all?: boolean } = {}): Promise<Map<string, ApplyingDto> | null> {
  const facts = await applyingFacts().catch(() => null);
  if (!facts) return null;
  const applied = await applicationsByUid(opts.all ? null : candidates.map((c) => c.uid)).catch(() => null);
  if (!applied) return null;
  const companies = monthCompanies(facts);
  const none: CandidateApplications = { jobIds: new Set(), sheets: new Set() };
  return new Map(candidates.map((c) => [c.uid, applyingOf(c.yog, applied.get(c.uid) ?? none, facts, companies)]));
}

export interface ApplicationDto {
  company: string;
  role: string;
  jobId: string | null;
  /** When they applied (ISO): the export's / form's own time; null when the source has none. */
  appliedAt: string | null;
  /** When our sync first saw the application (ISO); null for a reviewed analysis. */
  seenAt: string | null;
  /** The job's CRP month ("Nov 2026"), when known. */
  crpMonth: string | null;
  /** internal_sheet: the platform export / application form; company_sheet: the company sheet's applications tab; review: a reviewed analysis. */
  source: "internal_sheet" | "company_sheet" | "review";
}

/** Every application of a candidate (newest first, at most 300): the companies where they applied. */
export async function applicationsOf(uid: string): Promise<ApplicationDto[]> {
  if (!(await feedbackSchemaReady().catch(() => false))) return [];
  const [apps, tabs, reviewed, reqs] = await Promise.all([
    query<{ job_id: string; applied_at: Date | null; first_seen_at: Date }>(
      "select job_id, min(applied_at) as applied_at, min(first_seen_at) as first_seen_at from app.job_applications where uid = $1 and removed_at is null group by job_id",
      [uid],
    ),
    query<{ sheet_id: string; tab: string; company: string; role: string; first_seen_at: Date }>(
      "select sheet_id, tab, company, role, first_seen_at from app.company_shares where uid = $1 and removed_at is null",
      [uid],
    ),
    query<{ job_id: string }>("select distinct job_id from app.application_reviews where uid = $1 and source <> 'live' and applied", [uid]),
    query<{ job_id: string; company: string; role: string; crp_month: string; crp_year: number | null; sheet_id: string | null; row_index: number }>(
      "select job_id, company, role, crp_month, crp_year, sheet_id, row_index from app.crp_requirements",
    ),
  ]);
  const byJob = new Map<string, (typeof reqs)[number]>();
  for (const r of [...reqs].sort((a, b) => a.row_index - b.row_index)) {
    const j = r.job_id.trim().toLowerCase();
    if (j) byJob.set(j, r);
  }
  const month = (r: (typeof reqs)[number] | undefined) => {
    const m = r ? parseCrpMonth(r.crp_month) : null;
    const y = m ? m.year ?? r?.crp_year ?? null : null;
    return m && y ? crpMonthLabel(y, m.month).replace(/^(\w{3})\w*/, "$1") : null;
  };
  const out = new Map<string, ApplicationDto>();
  for (const a of apps) {
    const j = a.job_id.trim().toLowerCase();
    const r = byJob.get(j);
    out.set(`job:${j}`, {
      company: r?.company ?? "Unknown company",
      role: r?.role ?? "",
      jobId: a.job_id,
      appliedAt: a.applied_at?.toISOString() ?? null,
      seenAt: a.first_seen_at.toISOString(),
      crpMonth: month(r),
      source: "internal_sheet",
    });
  }
  for (const v of reviewed) {
    const j = v.job_id.trim().toLowerCase();
    if (out.has(`job:${j}`)) continue;
    const r = byJob.get(j);
    if (!r) continue;
    out.set(`job:${j}`, { company: r.company, role: r.role, jobId: r.job_id, appliedAt: null, seenAt: null, crpMonth: month(r), source: "review" });
  }
  for (const t of tabs) {
    if (!isApplicationsTab(t.tab)) continue;
    // The same job already listed from its internal sheet: one row.
    const r = reqs.find((x) => x.sheet_id === t.sheet_id && out.has(`job:${x.job_id.trim().toLowerCase()}`));
    if (r) continue;
    const key = `sheet:${t.sheet_id}:${t.tab.toLowerCase()}`;
    if (out.has(key)) continue;
    const req = reqs.filter((x) => x.sheet_id === t.sheet_id).sort((a, b) => b.row_index - a.row_index)[0];
    out.set(key, { company: t.company, role: t.role || req?.role || "", jobId: req?.job_id || null, appliedAt: null, seenAt: t.first_seen_at.toISOString(), crpMonth: month(req), source: "company_sheet" });
  }
  return [...out.values()]
    .sort((a, b) => (b.appliedAt ?? b.seenAt ?? "").localeCompare(a.appliedAt ?? a.seenAt ?? "") || a.company.localeCompare(b.company))
    .slice(0, 300);
}
