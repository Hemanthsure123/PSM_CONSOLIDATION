import { NextResponse } from "next/server";
import { describeDbError } from "@/lib/db/client";
import { pastInterviewsFor } from "@/lib/past-interviews";

/**
 * Domain Shortlisting — past company interviews for a batch of people (read-only). JSON body:
 * { people: [{ phone?, userId? }] }. Returns { configured, interviews: { "p:<phone>" | "u:<uid>":
 * PastInterview[] }, sources } — the CSV's "Past Interview Details" column.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_PEOPLE = 20_000;

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { people?: { phone?: unknown; userId?: unknown }[] } | null;
  if (!Array.isArray(body?.people)) return NextResponse.json({ error: "Send { people: [{ phone, userId }] }." }, { status: 400 });
  if (body.people.length > MAX_PEOPLE) return NextResponse.json({ error: `At most ${MAX_PEOPLE} people per lookup.` }, { status: 413 });
  const people = body.people.map((p) => ({ phone: String(p?.phone ?? "").slice(0, 40), userId: String(p?.userId ?? "").slice(0, 80) }));
  try {
    return NextResponse.json(await pastInterviewsFor(people));
  } catch (err) {
    console.error("[past-interviews] lookup failed:", err);
    return NextResponse.json({ error: `Past interviews couldn't be read: ${describeDbError(err)}` }, { status: 503 });
  }
}
