import { withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";
import { listSuggestions } from "@/lib/mobile/pool/suggestions";

/**
 * GET /suggestions?scope=mine|all&status=open|all (1.17.0): candidates suggested for open requirements
 * they haven't applied to (≥ 60% match, above the pool average). mine (default): the caller's candidates.
 * ETag-aware (unchanged → 304); private, no-store (candidates' names).
 */
export const dynamic = "force-dynamic";

export const GET = withUser(async (req, { user }) => {
  const url = new URL(req.url);
  const scope = url.searchParams.get("scope") === "all" ? "all" : "mine";
  const status = url.searchParams.get("status") === "all" ? "all" : "open";
  return cachedJson(req, await listSuggestions(user, scope, status), { pii: true });
});
