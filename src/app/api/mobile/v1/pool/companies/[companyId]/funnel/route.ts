import { NextResponse } from "next/server";
import { withUser } from "@/lib/mobile/http";
import { companyFunnel } from "@/lib/mobile/pool/funnel-service";

/**
 * GET /pool/companies/{companyId}/funnel[?role=<roleKey>] (1.19.0): the drive's hiring funnel — applied,
 * shared, each round and how it ended — in total and per candidate source. Anyone signed in. Counts only.
 */
export const dynamic = "force-dynamic";

export const GET = withUser<{ companyId: string }>(async (req, _ctx, { companyId }) => {
  const role = new URL(req.url).searchParams.get("role")?.trim() || null;
  return NextResponse.json(await companyFunnel(decodeURIComponent(companyId), role), { headers: { "Cache-Control": "no-store" } });
});
