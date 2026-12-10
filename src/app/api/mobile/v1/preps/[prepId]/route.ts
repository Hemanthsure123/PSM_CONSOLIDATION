import { fail, withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";
import { prepDetail } from "@/lib/mobile/preps/service";

/** GET /preps/{prepId} — one prep's page: interview, candidate, tags, resume, links, journey, activity. ETag-aware (unchanged → 304); private, no-store. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser<{ prepId: string }>(async (req, { user }, { prepId }) => {
  if (!/^[0-9a-f]{24}$/.test(prepId)) return fail(404, "This prep doesn't exist.", "not_found");
  return cachedJson(req, await prepDetail(user, prepId), { pii: true });
});
