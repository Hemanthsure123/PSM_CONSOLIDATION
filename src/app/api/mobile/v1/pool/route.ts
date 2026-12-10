import { withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";
import { listPool } from "@/lib/mobile/pool/service";
import { lastPoolSync, SYNC_EVERY_MS, syncPool, syncPoolIfStale } from "@/lib/mobile/pool/sync";

/**
 * GET /pool — the Academy assessed pool, everyone's candidates (1.10.0): priority, track, tags,
 * assessment highlights, interviews, resumes and company shares, with mine / canEdit per candidate,
 * the header summary and the mentor groups. Read from the database (the sheet is copied every 10
 * minutes, the company sheets every hour), so it is fast. ETag-aware: unchanged → 304. Private,
 * no-store: phones, emails and names.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser(async (req, { user }) => {
  // First use ever: copy the sheet before answering. Afterwards a stale copy refreshes in the background.
  if (!(await lastPoolSync())) await syncPool(`first read (${user.email})`);
  else void syncPoolIfStale(SYNC_EVERY_MS, "app read").catch(() => undefined);
  const { body, etag } = await listPool(user);
  return cachedJson(req, body, { etag, pii: true });
});
