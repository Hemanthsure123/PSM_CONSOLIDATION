import { NextResponse } from "next/server";
import { readCompareGroup } from "@/lib/domain-compare-judge";
import { DIGEST_MAX } from "@/lib/domain-compare";
import { collectLlmUsage } from "@/lib/llm/context";
import { callUsage } from "@/lib/llm/run-usage";

/**
 * Domain Shortlisting, stage 2 — read ONE group of candidates side by side (src/lib/domain-compare.ts deals the groups
 * in the browser and settles the scores). No names, phones or links are sent: an id, and the résumé's work text.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const people = (Array.isArray(body.people) ? body.people : [])
    .slice(0, 12)
    .map((p) => ({ id: text((p as { id?: unknown })?.id, 200), digest: text((p as { digest?: unknown })?.digest, DIGEST_MAX + 200) }))
    .filter((p) => p.id && p.digest.trim());
  const domain = text(body.domain, 4_000);
  if (!people.length || !domain.trim()) return NextResponse.json({ error: "The role and at least one candidate are required." }, { status: 400 });
  const started = performance.now();
  const { tally, done } = collectLlmUsage(() =>
    readCompareGroup(
      { group: text(body.group, 40) || "g", people },
      { domain, mandatory: text(body.mandatory, 1_500), remarks: text(body.remarks, 1_500), companyLearning: text(body.companyLearning, 3_000) },
    ),
  );
  const result = await done.catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message.slice(0, 200) : "comparison failed" }));
  return NextResponse.json({ result, usage: callUsage(tally, performance.now() - started) });
}
