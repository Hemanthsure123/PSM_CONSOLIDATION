import "server-only";
import { query } from "@/lib/db/client";
import { parsePdf, parseStats } from "@/lib/pdf-text";
import { fetchResume } from "@/lib/resume";

/**
 * Overnight pre-read of the resumes Academy candidates applied with (free-plan screening). Between
 * 01:00 and 06:30 IST, while no screening runs, the server downloads the resume links of recent
 * applications and company-sheet rows and reads them (on the low-priority PDF worker), which fills
 * the resume cache (automation.resume_cache, by the file's SHA-256). A daytime screening then
 * downloads these files but doesn't read them again: the CPU-heavy part is already done.
 *
 * A few files a minute (the ticker calls [prereadTick] every minute), each link once per server run.
 * Never throws; a failure only means the file is read when a screening needs it, as before.
 */

const FROM_MIN = 60; // 01:00 IST
const UNTIL_MIN = 6 * 60 + 30; // 06:30 IST
const PER_TICK = 4;
const RECENT_DAYS = 60;

const g = globalThis as unknown as { __preread?: { night: string; queue: string[]; seen: Set<string>; read: number; cached: number; failed: number; running: boolean } };

const istMinute = (now: Date) => {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return { day: ist.toISOString().slice(0, 10), minute: ist.getUTCHours() * 60 + ist.getUTCMinutes() };
};

/** Inside the night window (IST). */
export const inPrereadWindow = (now: Date) => {
  const { minute } = istMinute(now);
  return minute >= FROM_MIN && minute < UNTIL_MIN;
};

async function links(): Promise<string[]> {
  const rows = await query<{ url: string }>(
    `select url from (
       select resume_url as url, max(first_seen_at) as at from app.company_shares
        where resume_url is not null and removed_at is null and first_seen_at > now() - make_interval(days => $1) group by resume_url
       union all
       select resume_url, max(coalesce(applied_at, first_seen_at)) from app.job_applications
        where resume_url is not null and removed_at is null and coalesce(applied_at, first_seen_at) > now() - make_interval(days => $1) group by resume_url
     ) l group by url order by max(at) desc limit 3000`,
    [RECENT_DAYS],
  );
  return rows.map((r) => r.url);
}

export async function prereadTick(now = new Date()): Promise<void> {
  if (!inPrereadWindow(now)) return;
  const night = istMinute(now).day;
  let s = g.__preread;
  if (s?.running) return;
  try {
    if (!s || s.night !== night) {
      const seen = s?.seen ?? new Set<string>();
      s = { night, queue: [], seen, read: 0, cached: 0, failed: 0, running: false };
      g.__preread = s;
      s.queue = (await links()).filter((u) => !seen.has(u));
      if (s.queue.length) console.log(`[preread] ${s.queue.length} resume links to read tonight`);
    }
    if (!s.queue.length) return;
    // A screening running now has the CPU: tonight's reading waits for the next minute.
    const [busy] = await query<{ n: number }>("select count(*)::int as n from automation.jobs where status = 'processing'");
    if ((busy?.n ?? 0) > 0) return;
    s.running = true;
    for (const url of s.queue.splice(0, PER_TICK)) {
      s.seen.add(url);
      const fetched = await fetchResume(url).catch(() => null);
      if (!fetched?.ok) {
        s.failed++;
        continue;
      }
      const isPdf = fetched.bytes.mimeType === "application/pdf" || fetched.bytes.data.subarray(0, 5).toString("latin1") === "%PDF-";
      if (!isPdf) continue;
      const before = parseStats.cacheHits;
      await parsePdf(fetched.bytes.data).catch(() => null);
      if (parseStats.cacheHits > before) s.cached++;
      else s.read++;
    }
    if (!s.queue.length) console.log(`[preread] night ${night} done: ${s.read} read, ${s.cached} already cached, ${s.failed} not downloadable`);
  } catch (err) {
    console.warn("[preread] skipped:", err instanceof Error ? err.message.slice(0, 160) : err);
  } finally {
    if (s) s.running = false;
  }
}
