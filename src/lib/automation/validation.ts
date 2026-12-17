import { GOOD_FROM } from "@/lib/domain-compare";
import { STRONG_FIT, mandatoryGapText, shortlistBar } from "@/lib/domain-scoring";
import { possibleMissFlag, secondOpinionFlag } from "@/lib/automation/second-opinion";
import type { AutomationPlan } from "@/lib/automation/types";
import type { DomainCandidateOutcome } from "@/lib/types";

/**
 * Validation agent — deterministic checks on the ranked result before anything is delivered
 * (tested in scripts/automation-selftest.ts). A flag never removes a candidate; it marks what a
 * person should look at. The job ends AWAITING_REVIEW when a shortlisted candidate is flagged
 * or the run itself is incomplete, COMPLETED otherwise.
 */

/** How close to the domain-fit bar counts as borderline. */
export const NEAR_BAR = 5;

/** What the whole run says about a candidate's judgement (for the model-mix flag). */
export interface RunContextFacts {
  /** The model that judged most of this job's candidates ("" = unknown). */
  mainModel?: string;
}

/** The model most of the candidates were judged by ("" when none recorded). */
export function mainModelOf(candidates: { scoredBy?: string }[]): string {
  const counts = new Map<string, number>();
  for (const c of candidates) if (c.scoredBy) counts.set(c.scoredBy, (counts.get(c.scoredBy) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

/** Review flags for one shortlisted candidate ("" free). */
export function reviewFlags(c: DomainCandidateOutcome, plan: Pick<AutomationPlan, "github" | "dsa">, run: RunContextFacts = {}): string[] {
  const flags: string[] = [];
  const bar = shortlistBar(c);
  if (c.compared) {
    if (c.compared.score < GOOD_FROM + NEAR_BAR) flags.push(`Near the "good" line (${Math.round(c.compared.score)}/100)`);
  } else if (c.domainScore - bar < NEAR_BAR) flags.push(`Borderline domain fit (${c.domainScore}, bar ${bar})`);
  if (c.domainCapped) flags.push(`Domain score lowered from ${c.rawDomainScore}: ${c.domainCapped}`);
  if (!(c.domainProofs ?? []).length) flags.push("No resume evidence quoted for the domain fit");
  if (plan.github !== "off" && c.githubStatus === "checked") {
    if (c.githubIdentity === "mismatch") flags.push(`GitHub account looks like someone else's (“${c.githubAccountName}”)`);
    const gaps = (c.githubMandatoryGaps ?? []).map((g) => g.tech);
    if (gaps.length) flags.push(`Mandatory not proven in their code: ${gaps.join(", ")}`);
    if (c.githubAiLikelihood === "high") flags.push("High AI-commit signal on GitHub");
  }
  if (plan.github !== "off" && c.githubStatus === "failed") flags.push("GitHub check failed");
  if (plan.dsa.use && c.dsa?.partial) flags.push("A DSA profile couldn't be read in full");
  const second = secondOpinionFlag(c);
  if (second) flags.push(second);
  // Recall policy: shortlisted with must-have gaps — the team confirms them before sending.
  const gap = mandatoryGapText(c);
  if (gap) flags.push(`Must-have gaps (${gap}) — confirm before sending`);
  for (const f of c.integrityFlags ?? []) flags.push(f);
  if (c.recallPass?.adopted) flags.push(`Fit raised by a second reading (${c.recallPass.first} → ${c.recallPass.second}) — check the résumé`);
  // Different models grade differently: a candidate judged by a fallback model ranks on another scale.
  if (!c.compared && run.mainModel && c.scoredBy && c.scoredBy !== run.mainModel) flags.push(`Judged by ${c.scoredBy} (most of this job by ${run.mainModel})`);
  return flags;
}

/** Flags for a candidate who was NOT shortlisted (only what suggests a person should look again). */
export function missFlags(c: DomainCandidateOutcome, mandatoryActive: boolean): string[] {
  const out: string[] = [];
  const miss = possibleMissFlag(c, mandatoryActive);
  if (miss) out.push(miss);
  // The KPI: a strong profile is never dropped silently.
  if (!c.shortlisted && c.rank === 0 && (c.compared ? c.compared.score >= GOOD_FROM : c.domainScore >= STRONG_FIT)) out.push(`Strong profile (fit ${c.domainScore}) not shortlisted: ${c.outcomeReason} — decide by hand`);
  if (c.injection) out.push("Résumé contains text aimed at AI screeners — read it yourself");
  return out;
}

export interface RunFacts {
  shortlisted: number;
  /** "Top N" asked for (null = everyone who clears). */
  requested: number | null;
  /** Rows that couldn't be scored after every retry. */
  unscored: number;
  flaggedShortlisted: number;
  briefSource: AutomationPlan["briefSource"];
}

/** COMPLETED, or AWAITING_REVIEW with the reasons. */
export function jobVerdict(f: RunFacts): { status: "completed" | "awaiting_review"; reasons: string[] } {
  const reasons: string[] = [];
  if (f.flaggedShortlisted) reasons.push(`${f.flaggedShortlisted} shortlisted candidate${f.flaggedShortlisted === 1 ? "" : "s"} flagged`);
  if (f.unscored) reasons.push(`${f.unscored} resume${f.unscored === 1 ? "" : "s"} couldn't be screened`);
  if (f.requested !== null && f.shortlisted < f.requested) reasons.push(`only ${f.shortlisted} of ${f.requested} cleared every requirement`);
  if (f.briefSource === "focus") reasons.push("the focus text was used as is (the model couldn't draft the criteria)");
  return { status: reasons.length ? "awaiting_review" : "completed", reasons };
}
