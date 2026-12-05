import { NextResponse } from "next/server";
import { fail, withUser } from "@/lib/mobile/http";
import { groupView, saveGroup } from "@/lib/mobile/pool/whatsapp-groups";

/**
 * GET / PUT /pool/companies/{companyId}/whatsapp-group (1.17.0): the company's WhatsApp group (made in a
 * mentor's own WhatsApp; the server keeps its name and invite link) and the candidates to invite.
 */
export const dynamic = "force-dynamic";

export const GET = withUser<{ companyId: string }>(async (_req, { user }, { companyId }) => {
  return NextResponse.json(await groupView(user, decodeURIComponent(companyId)), { headers: { "Cache-Control": "no-store" } });
});

export const PUT = withUser<{ companyId: string }>(async (req, { user }, { companyId }) => {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return fail(400, "Send JSON.", "invalid_body");
  return NextResponse.json(await saveGroup(user, decodeURIComponent(companyId), body), { headers: { "Cache-Control": "no-store" } });
});
