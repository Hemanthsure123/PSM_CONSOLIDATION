import type { Product, Tier } from "@/lib/pool/types";

/**
 * The eligibility rules in words — the same rules src/lib/pool/standing.ts applies,
 * written for the dashboard and the Domain shortlisting help. Keep the two in step.
 */
export const TIER_RULES: { tier: Exclude<Tier, 4>; title: string; rules: Record<Product, string> }[] = [
  {
    tier: 1,
    title: "TR-2 cleared · top level",
    rules: {
      edge2: "TR-2 cleared — Strong or Medium hire in a track (Low hire is not a clear)",
      edge1: "TR-2 shortlisted",
      academy: "Bucket A TR-2 cleared, or L3 / L4 / L5 in any competency interview",
    },
  },
  {
    tier: 2,
    title: "TR-1 cleared",
    rules: {
      edge2: "TR-1 cleared",
      edge1: "TR-1 Strong or Medium hire",
      academy: "TR-1 cleared in Bucket A, B or C",
    },
  },
  {
    tier: 3,
    title: "Assessment cleared",
    rules: {
      edge2: "DSA offline assessment cleared",
      edge1: "Assessment selected",
      academy: "Old DSA offline (Bucket A–D) or a competency exam",
    },
  },
];

/**
 * Domain shortlisting's order (since the 2026-12-06 evals): one bar for everyone, then one of two
 * orders. The "assessed + average resume (40–54)" group was retired — companies passed it at chance.
 */
export const SHORTLIST_ORDER: { group: 1 | 2 | 3; title: string; detail: string }[] = [
  {
    group: 1,
    title: "One bar for everyone",
    detail: "Domain fit 55+ and every gate the run sets (must-haves used in projects / work, experience, DSA, commits, presentation).",
  },
  {
    group: 2,
    title: "Best résumé first (default)",
    detail: "Ranked by the evidence-based rank score (fit, work-evidence bonus, GitHub, DSA). Internal standing is shown and only breaks exact ties.",
  },
  {
    group: 3,
    title: "Assessed first (toggle; sheet automation)",
    detail: "Internally assessed people who clear the bar go first, TR-2 → TR-1 → assessment, then external candidates, each by score.",
  },
];
