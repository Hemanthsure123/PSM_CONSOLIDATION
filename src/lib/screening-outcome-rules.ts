import { readDecisions, type BatchPerson } from "@/lib/domain-batches";
import { phoneKey, uidKey } from "@/lib/pool/mentor-label";

/**
 * What PSM and the company did with a screened candidate (automation.screening_outcomes, migration
 * 027), from the two places the company's decisions are written down. Pure; tested in
 * scripts/screening-ledger-selftest.ts.
 *  - An earlier batch's tab in the candidates' sheet (read by "Earlier batches" in the Domain panel):
 *    everyone in it was sent, with the company's decision columns.
 *  - app.company_shares (the hourly company-sheet sync, Academy-assessed candidates only): rounds
 *    as typed plus the final status.
 */

export type CompanyDecision = "selected" | "rejected" | "in_process" | "on_hold" | "no_show" | "awaiting" | "closed" | "shared" | "unknown";

export interface Outcome {
  phone: string | null;
  uid: string | null;
  /** The candidate was sent to the company. */
  psmSelected: boolean;
  /** Passed the company's first filter (résumé screen, call, test or TR1); null = no decision yet. */
  passedScreening: boolean | null;
  decision: CompanyDecision;
  /** The furthest decision as written, e.g. "TR Round 1: Rejected". */
  stage: string;
  /** Where it was read (batch tab / sheet + tab). */
  ref: string;
}

/** A company name compared loosely: "Acme Labs Pvt. Ltd" and "acme labs pvt ltd" are the same. */
export const companyKey = (s: unknown): string =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

const SELECTED = /\b(offer(ed)?|hired|joined|onboarded|final(ly)?\s*selected|selected\s*(in|for)\s*(the\s*)?final)\b/i;

/** An earlier batch's row → its outcome (null when the row has neither phone nor user id). */
export function outcomeFromBatch(p: Pick<BatchPerson, "batch" | "phone" | "userId" | "screening" | "furthest" | "rejectedInInterview">): Outcome | null {
  const phone = phoneKey(p.phone);
  const uid = uidKey(p.userId);
  if (!phone && !uid) return null;
  const passed = p.screening === "passed" ? true : p.screening === "rejected" ? false : null;
  const decision: CompanyDecision =
    p.screening === "rejected" || p.rejectedInInterview
      ? "rejected"
      : p.screening === "passed"
        ? SELECTED.test(p.furthest)
          ? "selected"
          : "in_process"
        : p.screening === "pending"
          ? "awaiting"
          : "shared";
  return { phone, uid, psmSelected: true, passedScreening: passed, decision, stage: String(p.furthest ?? "").slice(0, 200), ref: `Batch tab: ${String(p.batch ?? "").slice(0, 120)}` };
}

const DECISIONS = new Set<CompanyDecision>(["selected", "rejected", "in_process", "on_hold", "no_show", "awaiting", "closed", "shared", "unknown"]);

/** A company_shares row → its outcome. */
export function outcomeFromShare(r: { phone?: string | null; uid?: string | null; rounds: unknown; status?: string | null; outcome?: string | null; tab?: string | null; sheetId?: string | null }): Outcome {
  const rounds = Array.isArray(r.rounds)
    ? r.rounds.map((x) => ({ column: String((x as { name?: unknown })?.name ?? ""), value: String((x as { value?: unknown })?.value ?? "") }))
    : [];
  const read = readDecisions(rounds);
  const status = String(r.status ?? "") as CompanyDecision;
  const outcome = String(r.outcome ?? "") as CompanyDecision;
  const decision: CompanyDecision = DECISIONS.has(status) && status !== "unknown" ? status : DECISIONS.has(outcome) && outcome !== "unknown" ? outcome : read.screening === "pending" ? "awaiting" : "shared";
  const passed = read.screening === "passed" || decision === "selected" ? true : read.screening === "rejected" ? false : null;
  return {
    phone: phoneKey(r.phone),
    uid: uidKey(r.uid),
    psmSelected: true,
    passedScreening: passed,
    decision,
    stage: read.furthest.slice(0, 200),
    ref: `Company sheet ${String(r.sheetId ?? "").slice(0, 60)}${r.tab ? ` · ${String(r.tab).slice(0, 100)}` : ""}`,
  };
}
