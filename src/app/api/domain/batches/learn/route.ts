import { NextResponse } from "next/server";
import { learnFromBatches, LEARN_SAMPLE, type LearnPerson } from "@/lib/domain-batch-learn";
import { collectLlmUsage } from "@/lib/llm/context";
import { callUsage } from "@/lib/llm/run-usage";
import type { BatchCounts } from "@/lib/domain-batches";

/**
 * Domain Shortlisting — learn from earlier batches. JSON body:
 * { domain, mandatory, batches: string[], counts: BatchCounts, people: [{ group: "passed" | "rejected",
 *   resumeUrl, furthest, feedback }] }. The page classifies the batch tabs (domain-batches.ts) and
 * sends a sample of each group; this reads their resumes, counts the signals and asks one model.
 * Returns { result: LearnResult, usage }.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const count = (v: unknown) => Math.max(0, Math.min(100_000, Math.floor(Number(v) || 0)));

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || !text(body.domain, 3_000).trim()) return NextResponse.json({ error: "The domain is required." }, { status: 400 });
  const people: LearnPerson[] = (Array.isArray(body.people) ? body.people : [])
    .map((p) => {
      const o = (p ?? {}) as Record<string, unknown>;
      return {
        group: o.group === "passed" ? ("passed" as const) : ("rejected" as const),
        resumeUrl: text(o.resumeUrl, 2_000).trim(),
        furthest: text(o.furthest, 200),
        feedback: text(o.feedback, 400),
        valid: o.group === "passed" || o.group === "rejected",
      };
    })
    .filter((p) => p.valid && /^https?:\/\//i.test(p.resumeUrl))
    .map(({ valid: _valid, ...p }) => p);
  const passed = people.filter((p) => p.group === "passed").slice(0, LEARN_SAMPLE);
  const rejected = people.filter((p) => p.group === "rejected").slice(0, LEARN_SAMPLE);
  if (!passed.length && !rejected.length) {
    return NextResponse.json({ error: "No resume links among the people with a company decision." }, { status: 400 });
  }
  const c = (body.counts ?? {}) as Record<string, unknown>;
  const counts: BatchCounts = {
    sent: count(c.sent),
    passed: count(c.passed),
    rejected: count(c.rejected),
    pending: count(c.pending),
    unknown: count(c.unknown),
    rejectedInInterview: count(c.rejectedInInterview),
  };
  const batches = (Array.isArray(body.batches) ? body.batches : []).map((b) => text(b, 80)).filter(Boolean).slice(0, 12);
  const started = performance.now();
  try {
    const { tally, done } = collectLlmUsage(() =>
      learnFromBatches({ domain: text(body.domain, 3_000), mandatory: text(body.mandatory, 1_000), batches, counts, people: [...passed, ...rejected] }),
    );
    const result = await done;
    return NextResponse.json({ result, usage: callUsage(tally, performance.now() - started) });
  } catch (err) {
    console.error("[domain-batch-learn] failed:", err);
    return NextResponse.json({ error: "Learning from the earlier batches failed — try again." }, { status: 500 });
  }
}
