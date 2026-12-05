import { NextResponse } from "next/server";
import { fail, withUser } from "@/lib/mobile/http";
import { recordInvites } from "@/lib/mobile/pool/whatsapp-groups";

/** POST /pool/companies/{companyId}/whatsapp-group/invites { uids, state: invited | joined | removed } (1.17.0). */
export const dynamic = "force-dynamic";

export const POST = withUser<{ companyId: string }>(async (req, { user }, { companyId }) => {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return fail(400, "Send JSON.", "invalid_body");
  return NextResponse.json(await recordInvites(user, decodeURIComponent(companyId), body), { headers: { "Cache-Control": "no-store" } });
});
