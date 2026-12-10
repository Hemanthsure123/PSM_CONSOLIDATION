import "server-only";
import { query } from "@/lib/db/client";
import { hubspotDealApplicants } from "@/lib/hubspot/applications";
import { UserError } from "@/lib/mobile/http";
import { companyById } from "@/lib/mobile/pool/companies";
import { type CompanyFunnelDto, companyFunnelDto, type FunnelRequirement, parseFunnelCounts, type StoredFunnelTab } from "@/lib/mobile/pool/funnel";
import { funnelSchemaReady } from "@/lib/mobile/pool/funnel-store";
import { loadRequirements } from "@/lib/mobile/pool/requirements-store";
import { release117SchemaReady } from "@/lib/mobile/pool/schema";
import { requirementState } from "@/lib/mobile/pool/shares";

/**
 * GET /pool/companies/{companyId}/funnel (PSM 1.19.0): a drive's hiring funnel by candidate source,
 * from the counts the hourly run stored (funnel-store.ts): shared, rounds and outcomes from the company
 * sheet; since 1.20.0 Applied from HubSpot (the requirements' job deals, read hourly with GET only by
 * src/lib/hubspot/applications.ts). Reads the database only.
 */

const ROLE_KEY = /^[gt][0-9a-f]{1,24}$/;

const roundsOf = (raw: unknown): string[] => (Array.isArray(raw) ? raw.map((r) => String(r ?? "").slice(0, 120)) : []);

export async function companyFunnel(companyId: string, role: string | null): Promise<CompanyFunnelDto> {
  if (!(await funnelSchemaReady())) throw new UserError(503, "Hiring funnels arrive with the next server update. Try again later.", "not_ready");
  if (role !== null && !ROLE_KEY.test(role)) throw new UserError(404, "This role isn't in the company sheet any more.", "not_found");
  // 503 not_ready before migration 022 (Companies).
  const company = await companyById(companyId);
  const all = await loadRequirements();
  const sheetId = companyId.startsWith("req:") || companyId.startsWith("iv:") ? null : companyId;
  const reqs = sheetId ? all.filter((r) => r.sheetId === sheetId) : all.filter((r) => `req:${r.key}` === companyId);
  if (!company && !reqs.length) throw new UserError(404, "This company isn't in Companies.", "not_found");

  const dealIds = [...new Set(reqs.map((r) => r.hubspotDealId).filter((d): d is string => Boolean(d)))];
  const [tabRows, hubspot] = await Promise.all([
    sheetId
      ? query<{ tab: string; gid: number | null; role: string; kind: string; rounds: unknown; counts: unknown; computed_at: Date }>(
          "select tab, gid, role, kind, rounds, counts, computed_at from app.drive_funnels where sheet_id = $1 order by position, tab",
          [sheetId],
        )
      : Promise.resolve([]),
    // Null before migration 026 (the funnel says Applied isn't available yet).
    release117SchemaReady()
      .catch(() => false)
      .then((ok) => (ok ? hubspotDealApplicants(dealIds) : null)),
  ]);
  const tabs: StoredFunnelTab[] = tabRows.map((t) => {
    const rounds = roundsOf(t.rounds);
    return { tab: t.tab, gid: t.gid, role: t.role, kind: t.kind === "applied" ? "applied" : "shared", rounds, counts: parseFunnelCounts(t.counts, rounds.length), computedAt: t.computed_at };
  });
  const requirements: FunnelRequirement[] = reqs.map((r) => ({
    key: r.key,
    role: r.role,
    crpMonth: r.crpMonth,
    jobId: r.jobId,
    dealId: r.hubspotDealId ?? null,
    state: requirementState(r.finalStatus, r.stage, r.idStatus),
  }));

  const dto = companyFunnelDto({
    companyId,
    company: company?.company ?? reqs[0]?.company ?? "Company",
    companySheetId: sheetId,
    tabs,
    requirements,
    hubspot,
    role,
  });
  if (!dto) throw new UserError(404, "This role isn't in the company sheet any more.", "not_found");
  return dto;
}
