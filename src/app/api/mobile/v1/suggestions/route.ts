import { NextResponse } from "next/server";
import { withUser } from "@/lib/mobile/http";
import { listSuggestions } from "@/lib/mobile/pool/suggestions";

/**
 * GET /suggestions?scope=mine|all&status=open|all (1.17.0): candidates suggested for open requirements
 * they haven't applied to (≥ 60% match, above the pool average). mine (default): the caller's candidates.
 */
export const dynamic = "force-dynamic";

export const GET = withUser(async (req, { user }) => {
  const url = new URL(req.url);
  const scope = url.searchParams.get("scope") === "all" ? "all" : "mine";
  const status = url.searchParams.get("status") === "all" ? "all" : "open";
  return NextResponse.json(await listSuggestions(user, scope, status), {
    headers: { "Cache-Control": "no-store" },
  });
});
