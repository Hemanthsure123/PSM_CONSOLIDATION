import { NextResponse } from "next/server";
import { fail, readJson, withUser } from "@/lib/mobile/http";
import { cachedJson, NO_STORE_HEADERS } from "@/lib/mobile/http-cache";
import { poolDetail, type PoolUpdateInput, updatePoolCandidate } from "@/lib/mobile/pool/service";

/**
 * GET /pool/{uid} — one candidate (anyone signed in): profile, every assessment attempt, interviews,
 * resumes, meetings, history, company shares and canEdit. PATCH /pool/{uid} { version, priority?,
 * track?, tags? } — the assigned mentor's choices (leads and admins too; others 403
 * not_your_candidate; 409 version_conflict when someone else changed them first). Both return the candidate
 * (private, no-store); GET is ETag-aware (unchanged → 304).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser<{ uid: string }>(async (req, { user }, { uid }) => cachedJson(req, await poolDetail(user, uid), { pii: true }));

export const PATCH = withUser<{ uid: string }>(async (req, { user }, { uid }) => {
  const body = await readJson<PoolUpdateInput>(req);
  if (!body || typeof body !== "object") return fail(400, "Send a JSON body.", "invalid_body");
  return NextResponse.json(await updatePoolCandidate(user, uid, body), { headers: NO_STORE_HEADERS });
});
