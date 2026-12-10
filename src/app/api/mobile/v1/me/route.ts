import { withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";

/** GET /me: the signed-in user as the roster has them now. ETag-aware: unchanged → 304. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser(async (req, { user }) =>
  cachedJson(req, { id: user.email, email: user.email, name: user.name, role: user.role, teamsLinked: false }),
);
