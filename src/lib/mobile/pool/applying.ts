import "server-only";
import { query } from "@/lib/db/client";
import { dayOf } from "@/lib/mobile/preps/parse";
import {
  type ApplyingDto,
  type ApplyingFacts,
  type ApplyingRequirement,
  applyingOf,
  type CandidateApplications,
  dealObservable,
  monthCompanies,
  monthKeys,
  requirementOfApplication,
} from "@/lib/mobile/pool/applying-model";
import { sameCompany } from "@/lib/mobile/pool/companies-model";
import { loadRequirements } from "@/lib/mobile/pool/requirements-store";
import { release117SchemaReady } from "@/lib/mobile/pool/schema";
import { bestStatus, crpMonthLabel, effectiveStatus, parseCrpMonth, requirementState, type ShareStatus } from "@/lib/mobile/pool/shares";

/**
 * "Actively applying" and every application of a candidate (PSM 1.14.0), from HubSpot only since
 * 1.20.0 (the lead's rule: application facts come from HubSpot): app.hubspot_applications (the
 * Academy pool's application deals, read with GET only by src/lib/hubspot/applications.ts) joined to
 * the CRPs requirements by their Jobs Pipeline deal (or job id). The rule is in applying-model.ts.
 * Null / empty before migration 026. The internal sheets, company-sheet applications tabs and reviewed
 * analyses are no longer read here.
 */

const g = globalThis as unknown as { __applyingFacts?: { at: number; key: string; facts: ApplyingFacts } };

/** This month's companies and which of their job deals HubSpot shows applications for (5 minutes in memory). */
export async function applyingFacts(now = Date.now()): Promise<ApplyingFacts | null> {
  if (!(await release117SchemaReady().catch(() => false))) return null;
  const day = dayOf(now);
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7)) - 1;
  const key = `${year}-${month}`;
  const hit = g.__applyingFacts;
  if (hit && hit.key === key && Date.now() - hit.at < 5 * 60_000) return hit.facts;
  const [reqs, scans] = await Promise.all([
    query<{ company: string; job_id: string; hubspot_deal_id: string | null; crp_month: string; crp_year: number | null; pass_out: string; requested: string }>(
      "select company, job_id, hubspot_deal_id, crp_month, crp_year, pass_out, requested from app.crp_requirements",
    ),
    query<{ job_deal_id: string; last_scanned_at: Date | null; error: string | null; applications: number }>(
      "select job_deal_id, last_scanned_at, error, applications from app.hubspot_job_scans where last_scanned_at is not null and error is null and applications > 0",
    ),
  ]);
  const facts: ApplyingFacts = {
    year,
    month,
    requirements: reqs.map(
      (r): ApplyingRequirement => ({
        company: r.company,
        jobId: r.job_id,
        dealId: r.hubspot_deal_id,
        crpMonth: r.crp_month,
        crpYear: r.crp_year,
        passOut: r.pass_out ?? "",
        requested: r.requested ?? "",
      }),
    ),
    observableDeals: new Set(
      scans.filter((s) => dealObservable({ lastScannedAt: s.last_scanned_at, error: s.error, applications: s.applications })).map((s) => s.job_deal_id),
    ),
  };
  g.__applyingFacts = { at: Date.now(), key, facts };
  return facts;
}

/** The HubSpot applications on this month's deals / job ids, per candidate; every candidate when [uids] is null. */
async function applicationsByUid(uids: string[] | null, keys: { deals: string[]; jobIds: string[] }): Promise<Map<string, CandidateApplications>> {
  const out = new Map<string, CandidateApplications>();
  if (!keys.deals.length && !keys.jobIds.length) return out;
  const rows = await query<{ uid: string; job_deal_id: string; job_id: string | null }>(
    `select distinct uid, job_deal_id, job_id from app.hubspot_applications
      where uid is not null and (job_deal_id = any($1::text[]) or job_id = any($2::text[]))${uids ? " and uid = any($3::text[])" : ""}`,
    uids ? [keys.deals, keys.jobIds, uids] : [keys.deals, keys.jobIds],
  );
  for (const r of rows) {
    let a = out.get(r.uid);
    if (!a) {
      a = { deals: new Set(), jobIds: new Set() };
      out.set(r.uid, a);
    }
    a.deals.add(r.job_deal_id);
    if (r.job_id) a.jobIds.add(r.job_id.trim().toLowerCase());
  }
  return out;
}

/** The tag for every candidate given (uid → year of passing); null before migration 026. */
export async function applyingFor(candidates: { uid: string; yog: number | null }[], opts: { all?: boolean } = {}): Promise<Map<string, ApplyingDto> | null> {
  const facts = await applyingFacts().catch(() => null);
  if (!facts) return null;
  const companies = monthCompanies(facts);
  const applied = await applicationsByUid(opts.all ? null : candidates.map((c) => c.uid), monthKeys(facts, companies)).catch(() => null);
  if (!applied) return null;
  const none: CandidateApplications = { deals: new Set(), jobIds: new Set() };
  return new Map(candidates.map((c) => [c.uid, applyingOf(c.yog, applied.get(c.uid) ?? none, facts, companies)]));
}

export interface ApplicationDto {
  company: string;
  role: string;
  jobId: string | null;
  /** When they applied (ISO): HubSpot's created date of the application; null when it has none. */
  appliedAt: string | null;
  /** When our HubSpot read first saw the application (ISO). */
  seenAt: string | null;
  /** The job's CRP month ("Nov 2026"), when known. */
  crpMonth: string | null;
  /**
   * 1.20.0: always "hubspot" (HubSpot's application records). Before 1.20.0: internal_sheet (the platform
   * export / application form), company_sheet (the company sheet's applications tab), review (a reviewed analysis).
   */
  source: "hubspot" | "internal_sheet" | "company_sheet" | "review";
  /** 1.20.0: the application's stage in HubSpot ("Applied", "Resume Screening Round Rejected" …); null when not read yet. */
  stage: string | null;
}

interface ReqRow {
  key: string;
  job_id: string;
  company: string;
  role: string;
  crp_month: string;
  crp_year: number | null;
  hubspot_deal_id: string | null;
  row_index: number;
}

/** Every application of a candidate in HubSpot (newest first, at most 300): one per job deal. */
export async function applicationsOf(uid: string): Promise<ApplicationDto[]> {
  if (!(await release117SchemaReady().catch(() => false))) return [];
  const apps = await query<{ job_deal_id: string; job_id: string | null; stage: string | null; applied_at: Date | null; first_seen_at: Date }>(
    "select job_deal_id, job_id, stage, applied_at, first_seen_at from app.hubspot_applications where uid = $1 order by applied_at nulls last, first_seen_at",
    [uid],
  );
  if (!apps.length) return [];
  const dealIds = [...new Set(apps.map((a) => a.job_deal_id))];
  const jobIds = [...new Set(apps.map((a) => (a.job_id ?? "").trim().toLowerCase()).filter(Boolean))];
  const [reqs, deals] = await Promise.all([
    query<ReqRow>(
      `select key, job_id, company, role, crp_month, crp_year, hubspot_deal_id, row_index from app.crp_requirements
        where hubspot_deal_id = any($1::text[]) or lower(job_id) = any($2::text[])`,
      [dealIds, jobIds],
    ),
    query<{ deal_id: string; deal_name: string }>("select deal_id, deal_name from app.hubspot_deals where deal_id = any($1::text[])", [dealIds]).catch(() => []),
  ]);
  const dealName = new Map(deals.map((d) => [d.deal_id, d.deal_name.trim()]));
  const reqList = reqs.map((r) => ({ ...r, jobId: r.job_id, dealId: r.hubspot_deal_id, rowIndex: r.row_index }));
  const month = (r: ReqRow | null) => {
    const m = r ? parseCrpMonth(r.crp_month) : null;
    const y = m ? m.year ?? r?.crp_year ?? null : null;
    return m && y ? crpMonthLabel(y, m.month).replace(/^(\w{3})\w*/, "$1") : null;
  };
  // One row per job deal: the first application's date, the newest one's stage.
  const out = new Map<string, ApplicationDto>();
  for (const a of apps) {
    const cur = out.get(a.job_deal_id);
    if (cur) {
      if (a.stage) cur.stage = a.stage;
      continue;
    }
    const r = requirementOfApplication({ jobDealId: a.job_deal_id, jobId: a.job_id }, reqList);
    out.set(a.job_deal_id, {
      company: r?.company ?? (dealName.get(a.job_deal_id) || "Unknown company"),
      role: r?.role ?? "",
      jobId: r?.job_id || a.job_id || null,
      appliedAt: a.applied_at?.toISOString() ?? null,
      seenAt: a.first_seen_at.toISOString(),
      crpMonth: month(r),
      source: "hubspot",
      stage: a.stage,
    });
  }
  return [...out.values()]
    .sort((a, b) => (b.appliedAt ?? b.seenAt ?? "").localeCompare(a.appliedAt ?? a.seenAt ?? "") || a.company.localeCompare(b.company))
    .slice(0, 300);
}

// ── 1.20.0: the pool's HubSpot applications (Companies, the pool card) ─────────

/** An Academy candidate's application in HubSpot (a matched row of app.hubspot_applications). */
export interface PoolApplication {
  uid: string;
  jobDealId: string;
  jobId: string | null;
  /** HubSpot's stage label, null when the application wasn't read yet. */
  stage: string | null;
  appliedAt: Date | null;
  firstSeen: Date;
}

/** Every matched application (or the [uids]'); null before migration 026. */
export async function poolApplications(uids?: string[]): Promise<PoolApplication[] | null> {
  if (!(await release117SchemaReady().catch(() => false))) return null;
  if (uids && !uids.length) return [];
  const rows = await query<{ uid: string; job_deal_id: string; job_id: string | null; stage: string | null; applied_at: Date | null; first_seen_at: Date }>(
    `select uid, job_deal_id, job_id, stage, applied_at, first_seen_at from app.hubspot_applications
      where uid is not null${uids ? " and uid = any($1::text[])" : ""}`,
    uids ? [uids] : [],
  );
  return rows.map((r) => ({ uid: r.uid, jobDealId: r.job_deal_id, jobId: r.job_id, stage: r.stage, appliedAt: r.applied_at, firstSeen: r.first_seen_at }));
}

export interface AppliedCompany {
  company: string;
  /** The newest application there (HubSpot's created date, else when our read first saw it). */
  at: Date;
  /** "applied", or "closed" / "on_hold" when the requirement is (as an applications-tab row was). */
  status: ShareStatus;
}

/**
 * Per candidate, the companies they applied to in HubSpot, newest first, one entry per company (the
 * requirement's company, else the deal's name): the pool card's "Applied to N". null before migration 026.
 */
export async function appliedCompaniesByUid(uids?: string[]): Promise<Map<string, AppliedCompany[]> | null> {
  const apps = await poolApplications(uids);
  if (!apps) return null;
  const out = new Map<string, AppliedCompany[]>();
  if (!apps.length) return out;
  const reqs = await loadRequirements();
  const linkable = reqs.map((r) => ({ jobId: r.jobId, dealId: r.hubspotDealId, rowIndex: r.rowIndex, r }));
  const linked = apps.map((a) => ({ a, req: requirementOfApplication(a, linkable)?.r ?? null }));
  const loose = [...new Set(linked.filter((x) => !x.req).map((x) => x.a.jobDealId))];
  const names = new Map(
    loose.length
      ? (await query<{ deal_id: string; deal_name: string }>("select deal_id, deal_name from app.hubspot_deals where deal_id = any($1::text[])", [loose]).catch(() => [])).map(
          (d) => [d.deal_id, d.deal_name.trim()] as const,
        )
      : [],
  );
  const at = (a: PoolApplication) => a.appliedAt ?? a.firstSeen;
  for (const { a, req } of linked.sort((x, y) => at(y.a).getTime() - at(x.a).getTime())) {
    const company = (req?.company ?? names.get(a.jobDealId) ?? "").trim();
    if (!company) continue;
    const status = effectiveStatus("shared", "applied", req ? requirementState(req.finalStatus, req.stage, req.idStatus) : "unknown");
    const list = out.get(a.uid) ?? [];
    const cur = list.find((c) => c.company.toLowerCase() === company.toLowerCase() || sameCompany(c.company, company));
    if (cur) cur.status = bestStatus([cur.status, status]) ?? cur.status;
    else list.push({ company, at: at(a), status });
    out.set(a.uid, list);
  }
  return out;
}
