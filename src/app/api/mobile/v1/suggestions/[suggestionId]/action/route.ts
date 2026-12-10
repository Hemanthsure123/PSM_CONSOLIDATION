import { NextResponse } from "next/server";
import { fail, withUser } from "@/lib/mobile/http";
import { NO_STORE_HEADERS } from "@/lib/mobile/http-cache";
import { suggestionAction } from "@/lib/mobile/pool/suggestions";

/** POST /suggestions/{suggestionId}/action { action: asked | dismissed | reopen, reason?, note? } (1.17.0). */
export const dynamic = "force-dynamic";

export const POST = withUser<{ suggestionId: string }>(async (req, { user }, { suggestionId }) => {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return fail(400, "Send JSON.", "invalid_body");
  return NextResponse.json(await suggestionAction(user, suggestionId, body), { headers: NO_STORE_HEADERS });
});
