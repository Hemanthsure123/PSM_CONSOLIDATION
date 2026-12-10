import { withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";
import { listCompanies } from "@/lib/mobile/pool/companies";

/**
 * GET /pool/companies (PSM 1.12.0) — every hiring drive Academy assessed candidates were sent to:
 * requirements from the CRPs master (CTC, openings, Academy counts, JD / HubSpot remarks, tentative
 * start), the candidates found in the company sheet with their status, and the drive's state. Every
 * active member sees everything ("mine" marks the caller's candidates). ETag-aware: unchanged → 304.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser(async (req, { user }) => {
  const { body, etag } = await listCompanies(user);
  return cachedJson(req, body, { etag, pii: true });
});
