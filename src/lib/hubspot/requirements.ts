import "server-only";
import { query } from "@/lib/db/client";
import { getDeal, hubspotConfigured, hubspotFactsReady, saveDeal } from "@/lib/hubspot/deals";
import { requirementPeriod, sameCompany } from "@/lib/mobile/pool/companies-model";

/**
 * What HubSpot says a requirement needs (PSM 1.16.0), for the Domain shortlisting form (website) and
 * the screening form (app): the Nurturing Team Remarks, the Profiling & Shortlisting Remarks and the
 * Mandatory / Optional / Other Technologies Required of the requirement's Jobs Pipeline deal (the
 * CRPs master's HubSpot link). Using any of it in a screening is always the mentor's choice: these
 * are only offered, never applied by the server.
 *
 * Read from app.hubspot_deals (the hourly sync keeps it fresh); a requirement asked for whose deal
 * was never read, or was read more than FRESH_MS ago, is read once now (GET, through the read-only
 * client). Nothing here returns or logs the HubSpot token.
 */

const FRESH_MS = 6 * 3_600_000;
const RECENT_MONTHS = 4;

export interface HubspotRequirementDto {
  key: string;
  company: string;
  role: string;
  jobId: string;
  /** "Nov 2026" (null when the master has no CRP month). */
  crpMonth: string | null;
  /** The deal in HubSpot (as linked in the CRPs master), for people who can open HubSpot. */
  dealUrl: string | null;
  nurturingRemarks: string | null;
  shortlistingRemarks: string | null;
  mandatoryTech: string[];
  optionalTech: string[];
  otherTech: string;
  /** When the deal was last read from HubSpot (null: never). */
  fetchedAt: string | null;
  /** Why the deal couldn't be read (null when it was). */
  error: string | null;
}

interface Row {
  key: string;
  company: string;
  role: string;
  job_id: string;
  crp_month: string;
  crp_year: number | null;
  crp_week: number | null;
  hubspot_url: string | null;
  hubspot_deal_id: string;
  listed_at: Date | null;
}

interface DealRow {
  deal_id: string;
  remarks: string | null;
  shortlisting_remarks?: string | null;
  mandatory_tech?: string[];
  optional_tech?: string[];
  other_tech?: string;
  error: string | null;
  fetched_at: Date;
}

async function requirementRows(where: string, params: unknown[]): Promise<Row[]> {
  return query<Row>(
    `select key, company, role, job_id, crp_month, crp_year, crp_week, hubspot_url, hubspot_deal_id, listed_at
       from app.crp_requirements where hubspot_deal_id is not null and ${where}`,
    params,
  );
}

async function dealRows(ids: string[]): Promise<Map<string, DealRow>> {
  if (!ids.length) return new Map();
  const facts = await hubspotFactsReady();
  const cols = facts ? ", shortlisting_remarks, mandatory_tech, optional_tech, other_tech" : "";
  const rows = await query<DealRow>(`select deal_id, remarks, error, fetched_at${cols} from app.hubspot_deals where deal_id = any($1::text[])`, [ids]);
  return new Map(rows.map((r) => [r.deal_id, r]));
}

/** Reads the deals that were never read or are older than FRESH_MS, now (at most [max], GET only). */
async function refreshStale(ids: string[], known: Map<string, DealRow>, max: number): Promise<boolean> {
  if (!hubspotConfigured()) return false;
  const now = Date.now();
  const stale = ids.filter((id) => {
    const k = known.get(id);
    return !k || now - k.fetched_at.getTime() > FRESH_MS;
  });
  if (!stale.length) return false;
  const facts = await hubspotFactsReady();
  for (const id of stale.slice(0, max)) {
    const r = await getDeal(id);
    if (r.ok) await saveDeal(id, r.deal, facts);
    else {
      await query(
        `insert into app.hubspot_deals (deal_id, http_status, error, fetched_at) values ($1, $2, $3, now())
         on conflict (deal_id) do update set http_status = excluded.http_status, error = excluded.error, fetched_at = now()`,
        [id, r.status, r.error.slice(0, 300)],
      );
      if (r.status === 401 || r.status === 403) break;
    }
  }
  return true;
}

function dto(r: Row, d: DealRow | undefined): HubspotRequirementDto {
  const period = requirementPeriod({ crpMonth: r.crp_month, crpYear: r.crp_year, crpWeek: r.crp_week });
  return {
    key: r.key,
    company: r.company,
    role: r.role,
    jobId: r.job_id,
    crpMonth: period?.month ?? (r.crp_month || null),
    dealUrl: r.hubspot_url && /^https:\/\/app(-[a-z0-9]+)?\.hubspot\.com\//i.test(r.hubspot_url) ? r.hubspot_url : null,
    nurturingRemarks: d?.remarks ?? null,
    shortlistingRemarks: d?.shortlisting_remarks ?? null,
    mandatoryTech: d?.mandatory_tech ?? [],
    optionalTech: d?.optional_tech ?? [],
    otherTech: d?.other_tech ?? "",
    fetchedAt: d?.fetched_at ? d.fetched_at.toISOString() : null,
    error: d?.error ?? null,
  };
}

async function withFacts(rows: Row[], refreshMax: number): Promise<HubspotRequirementDto[]> {
  const ids = [...new Set(rows.map((r) => r.hubspot_deal_id))];
  let known = await dealRows(ids);
  if (await refreshStale(ids, known, refreshMax).catch(() => false)) known = await dealRows(ids);
  return rows.map((r) => dto(r, known.get(r.hubspot_deal_id)));
}

const newestFirst = (a: Row, b: Row) => {
  const pa = requirementPeriod({ crpMonth: a.crp_month, crpYear: a.crp_year, crpWeek: a.crp_week })?.to ?? "";
  const pb = requirementPeriod({ crpMonth: b.crp_month, crpYear: b.crp_year, crpWeek: b.crp_week })?.to ?? "";
  return pb.localeCompare(pa) || (b.listed_at?.getTime() ?? 0) - (a.listed_at?.getTime() ?? 0);
};

/** The requirements with a HubSpot deal listed in the last few months (for the website's picker), newest first, without their facts. */
export async function hubspotRequirementList(q = ""): Promise<{ key: string; company: string; role: string; crpMonth: string | null }[]> {
  const rows = await requirementRows("listed_at > now() - make_interval(months => $1)", [RECENT_MONTHS]);
  const needle = q.trim().toLowerCase();
  return rows
    .filter((r) => !needle || `${r.company} ${r.role}`.toLowerCase().includes(needle))
    .sort(newestFirst)
    .slice(0, 300)
    .map((r) => ({ key: r.key, company: r.company, role: r.role, crpMonth: requirementPeriod({ crpMonth: r.crp_month, crpYear: r.crp_year, crpWeek: r.crp_week })?.month ?? (r.crp_month || null) }));
}

/** One requirement's facts (read from HubSpot now when stale). Null when it has no HubSpot deal. */
export async function hubspotRequirement(key: string): Promise<HubspotRequirementDto | null> {
  if (!/^[0-9a-f]{24}$/.test(key)) return null;
  const rows = await requirementRows("key = $1", [key]);
  if (!rows.length) return null;
  return (await withFacts(rows, 1))[0];
}

/** A task's company: its recent requirements with a HubSpot deal, newest CRP first (at most 5), with their facts. */
export async function hubspotForCompany(company: string): Promise<HubspotRequirementDto[]> {
  if (!company.trim()) return [];
  const rows = (await requirementRows("listed_at > now() - make_interval(months => $1)", [RECENT_MONTHS]))
    .filter((r) => sameCompany(r.company, company))
    .sort(newestFirst)
    .slice(0, 5);
  return withFacts(rows, 3);
}
