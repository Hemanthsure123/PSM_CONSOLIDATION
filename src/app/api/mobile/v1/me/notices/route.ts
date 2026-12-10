import { openNotices } from "@/lib/admin/notices";
import { withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";

/** GET /me/notices — the signed-in person's sticky notifications not acknowledged yet. ETag-aware: unchanged → 304. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser(async (req, { user }) => cachedJson(req, { items: await openNotices(user.email) }));
