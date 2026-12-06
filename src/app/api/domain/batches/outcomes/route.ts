import { NextResponse } from "next/server";
import { describeDbError } from "@/lib/db/client";
import { recordBatchOutcomes } from "@/lib/screening-outcomes";
import type { Screening } from "@/lib/domain-batches";

/**
 * Domain Shortlisting — the company's decisions on earlier batches, into the screening history
 * (automation.screening_outcomes, migration 027). JSON body:
 * { company, people: [{ batch, phone?, userId?, screening, furthest, rejectedInInterview }] }.
 * Each person is matched to this company's earlier screening runs by user id, then phone; names are
 * never sent or stored. Returns { ready, matched, written } — ready=false until migration 027 is applied.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_PEOPLE = 5_000;
const SCREENINGS = new Set<Screening>(["passed", "rejected", "pending", "unknown"]);

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { company?: unknown; people?: unknown } | null;
  const company = String(body?.company ?? "").trim().slice(0, 200);
  if (!company || !Array.isArray(body?.people)) return NextResponse.json({ error: "Send { company, people: [...] }." }, { status: 400 });
  if (body.people.length > MAX_PEOPLE) return NextResponse.json({ error: `At most ${MAX_PEOPLE} people per call.` }, { status: 413 });
  const people = (body.people as Record<string, unknown>[]).map((p) => {
    const screening = String(p?.screening ?? "unknown") as Screening;
    return {
      batch: String(p?.batch ?? "").slice(0, 120),
      phone: String(p?.phone ?? "").slice(0, 40),
      userId: String(p?.userId ?? "").slice(0, 80),
      screening: SCREENINGS.has(screening) ? screening : "unknown",
      furthest: String(p?.furthest ?? "").slice(0, 200),
      rejectedInInterview: p?.rejectedInInterview === true,
    };
  });
  try {
    return NextResponse.json(await recordBatchOutcomes(company, people));
  } catch (err) {
    console.error("[batch-outcomes] write failed:", err);
    return NextResponse.json({ error: `Earlier batches' decisions couldn't be saved: ${describeDbError(err)}` }, { status: 503 });
  }
}
