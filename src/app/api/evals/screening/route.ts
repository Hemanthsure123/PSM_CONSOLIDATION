import { NextResponse } from "next/server";
import { describeDbError } from "@/lib/db/client";
import { ledgerReady } from "@/lib/screening-ledger";
import { fillFromCompanyShares, readEvalData } from "@/lib/screening-outcomes";
import { computeScreeningEvals } from "@/lib/screening-evals";

/**
 * Screening accuracy from the screening history (migration 027): GET ?days=90. First brings in the
 * company's decisions from the company-sheet sync (at most every 10 minutes), then returns the
 * metrics and a per-run table. Aggregates only: no names, phone numbers or user ids.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const days = Number(new URL(req.url).searchParams.get("days") ?? 90);
  try {
    if (!(await ledgerReady())) return NextResponse.json({ ready: false });
    let outcomesNote = "";
    try {
      await fillFromCompanyShares();
    } catch (err) {
      console.error("[evals] company-sheet decisions not read:", err);
      outcomesNote = "The company sheets' latest decisions couldn't be read just now; showing what was saved before.";
    }
    const { runs, results } = await readEvalData(Number.isFinite(days) ? days : 90);
    return NextResponse.json({ ready: true, days: Math.max(1, Math.min(400, Math.round(Number.isFinite(days) ? days : 90))), note: outcomesNote, ...computeScreeningEvals(runs, results) });
  } catch (err) {
    console.error("[evals] screening accuracy failed:", err);
    return NextResponse.json({ error: `Screening accuracy couldn't be read: ${describeDbError(err)}` }, { status: 503 });
  }
}
