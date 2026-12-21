import { lastRefresh } from "@/lib/chat/refresh";
import { metricsSummary } from "@/lib/chat/stats";

/**
 * "Ask the pool" live metrics (this server process, since its last start): latency p50 / p95 per stage, cache
 * and fast-path hit rates, verifier pass rate, intents, 👍/👎, today's chat spend vs its budget, recent traces.
 * Behind the app's sign-in. No question text is kept — traces hold ids, intents, timings and counts only.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({ ...metricsSummary(), documents: lastRefresh() ?? null });
}
