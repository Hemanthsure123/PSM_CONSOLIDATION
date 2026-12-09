import { NextResponse } from "next/server";
import { fail, readJson, withUser } from "@/lib/mobile/http";
import { assignPoolMentor } from "@/lib/mobile/pool/mentor-assign";

/**
 * PUT /pool/{uid}/mentor { email: string | null }: leads and admins assign (or, with null, unassign) an
 * Academy candidate's mentor. Writes the Academy sheet's MENTOR cell, then syncs the pool; returns the
 * candidate. 403 lead_only, 422 not_on_roster / not_in_dropdown, 409 row_moved, 503 sheet_not_writable.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const PUT = withUser<{ uid: string }>(async (req, { user }, { uid }) => {
  const body = await readJson<{ email?: unknown }>(req);
  if (!body || typeof body !== "object" || !("email" in body)) return fail(400, "Send { email } (null to unassign).", "invalid_body");
  return NextResponse.json(await assignPoolMentor(user, uid, body));
});
