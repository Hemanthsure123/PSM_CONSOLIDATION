import { MIN_DOMAIN_SCORE } from "@/lib/domain-scoring";

/**
 * When a résumé gets a second, independent reading (pure; tested in scripts/recall-pass-selftest.ts).
 *
 * The tool's key KPI is recall: no strong profile left out. A single model reading is noisy — on a real
 * run of 14 Dec 2026 a candidate working as a Forward Deployed Engineer, shipping an agentic AI copilot, was
 * scored 45 by the first reading while the same résumé was a top-2 profile on a careful read. So a résumé whose
 * first reading looks inconsistent or borderline is read again (domain-screen.ts) and the higher grounded reading
 * is kept. Cost: one extra call for the triggered share only (about a third of a typical pool).
 */

/** A first reading this close under the bar gets a second look. */
export const RECALL_NEAR_BAR = 15;

interface FirstReading {
  hasDomainExperience: boolean;
  experience?: string;
}

interface Grounded {
  domainScore: number;
  rawScore: number;
  capped: string;
}

/** This many of the role's own technologies in the projects and jobs, and a low fit doesn't add up. */
export const RECALL_TECHS = 4;

/** Why the résumé should be read again ("" = no second reading). `techs` = the role's technologies its WORK names. */
export function recallTrigger(first: FirstReading, g: Grounded, bar = MIN_DOMAIN_SCORE, techs = 0): string {
  if (g.domainScore >= bar) return "";
  if (techs >= RECALL_TECHS) return `${techs} of the role's technologies are used in the projects / jobs, but the fit came out at ${g.domainScore}`;
  if (first.hasDomainExperience) return "domain internship / job, but the fit came out under the bar";
  if (g.capped && g.rawScore >= bar) return `the evidence check lowered a passing score (${g.rawScore})`;
  if (g.domainScore >= bar - RECALL_NEAR_BAR) return `fit ${g.domainScore}, just under the ${bar} bar`;
  return "";
}
