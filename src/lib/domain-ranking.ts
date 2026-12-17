import { BAND_LABEL, bandOf, type Band } from "@/lib/domain-compare";
import { GH_UNKNOWN_BONUS, MIN_DOMAIN_SCORE, NOT_FOR_ROLE, adjustForPool, compareShortlist, gateFailure, githubPoints, priorityGroup, shortlistBar, type GateKey, type ShortlistGates } from "@/lib/domain-scoring";
import { isAssessed } from "@/lib/pool/match";
import type { DomainCandidate, DomainCandidateOutcome } from "@/lib/types";

/**
 * The Domain shortlist's decision, pure and client-safe: who clears the domain-fit bar and the strict gates, in what order,
 * how good they are (strong / good / possible) and each candidate's outcome. There is no count limit: until 17 Dec 2026 the
 * shortlist was cut at the top 5 / 10 / 20, which left out strong people whenever a pool held more of them. buildDomainReport (src/actions/domain.ts) and the golden-set eval (scripts/eval-golden.ts)
 * both call this, so the eval measures exactly what production ships.
 */
export interface RankOptions {
  gates: ShortlistGates;
  useGithub: boolean;
  checkPresentation: boolean;
  useDsa: boolean;
  /** Internally assessed people first (sheet automation's policy); false = best résumé first (the web default). */
  internalFirst: boolean;
}

export interface RankResult<T extends DomainCandidate> {
  /** Every candidate with why they were dropped ("" = cleared the bar and every gate). */
  judged: { c: T; reason: string }[];
  /** Cleared everything, best first. */
  matches: T[];
  /** The shortlist: everyone in `matches` who is strong or good. */
  ranked: T[];
  /** How many each gate removed (the bar's drops are not counted here). */
  excluded: Record<GateKey, number>;
  byRank: (a: T, b: T) => number;
}

/**
 * How good a candidate is. Compared with the pool: the compared score, moved a little by what their GitHub code showed.
 * Not compared (an older run, or no model answered): whoever cleared the bar and the gates counts as good — nobody is
 * left out because a model was busy.
 */
export function bandFor(c: DomainCandidate, useGithub: boolean): Band {
  if (!c.compared) return c.domainScore >= 85 ? "strong" : "good";
  return bandOf(c.compared.score + (useGithub ? githubPoints(c, true) - GH_UNKNOWN_BONUS : 0));
}

/** Domain-fit floor first, then the strict gates — a candidate is dropped at the first one they fail. */
export function rankCandidates<T extends DomainCandidate>(input: T[], o: RankOptions): RankResult<T> {
  // Must-haves most of this pool lacks are a requirement problem, not a candidate's: not penalised (domain-scoring.ts).
  const candidates = adjustForPool(input);
  const excluded: Record<GateKey, number> = { integrity: 0, mandatory: 0, leetcode: 0, dsa: 0, commits: 0, experience: 0, presentation: 0 };
  const rejectionReason = (c: T): string => {
    const bar = shortlistBar(c, o.internalFirst);
    // Read next to the pool: that reading decides, so one low first score can't drop anyone.
    if (c.compared) {
      if (c.compared.score < NOT_FOR_ROLE) return `Compared with the pool: ${Math.round(c.compared.score)}/100 for this role${c.compared.gap ? ` — ${c.compared.gap}` : ""}`;
    } else if (c.domainScore < bar) {
      return isAssessed(c.internal) && o.internalFirst
        ? `Domain fit ${c.domainScore} is below the ${bar} bar for internally assessed candidates`
        : `Domain fit ${c.domainScore} is below the ${MIN_DOMAIN_SCORE} bar`;
    }
    const failed = gateFailure(c, o.gates);
    if (!failed) return "";
    excluded[failed.gate]++;
    return failed.reason;
  };
  const judged = candidates.map((c) => ({ c, reason: rejectionReason(c) }));
  // Internal-first: priority group, then internal stage, then the combined score. Best résumé first: the combined score
  // (domain fit + work-evidence bonus + the live GitHub / DSA / presentation signals when used).
  // The band comes first: GitHub, DSA or presentation points never put a "possible" person above a "good" one.
  const level: Record<Band, number> = { strong: 0, good: 1, possible: 2 };
  const byRank = (a: T, b: T) =>
    level[bandFor(a, o.useGithub)] - level[bandFor(b, o.useGithub)] || compareShortlist(a, b, o.useGithub, o.checkPresentation, o.useDsa, o.internalFirst);
  const matches = judged
    .filter((j) => !j.reason)
    .map((j) => j.c)
    .sort(byRank);
  const ranked = matches.filter((c) => bandFor(c, o.useGithub) !== "possible");
  return { judged, matches, ranked, excluded, byRank };
}

/**
 * Every evaluated candidate's outcome: the shortlist best first (rank = position); those who cleared every gate but are
 * only "possible" (rank continues); then everyone dropped — strongest first, rank 0, with the reason.
 */
export function rankedOutcomes<T extends DomainCandidate>(r: RankResult<T>, o: Pick<RankOptions, "internalFirst" | "useGithub">): DomainCandidateOutcome[] {
  const { judged, matches, byRank } = r;
  const outcomes: DomainCandidateOutcome[] = matches.map((c, i) => {
    const band = bandFor(c, o.useGithub);
    const shortlisted = band !== "possible";
    const reason = shortlisted ? "" : `${BAND_LABEL[band]}: ${Math.round(c.compared!.score)}/100 next to the rest of the pool${c.compared!.gap ? ` — ${c.compared!.gap}` : ""}`;
    return { ...c, rank: i + 1, band, shortlisted, outcomeReason: reason, priority: priorityGroup(c, o.internalFirst) ?? 0 };
  });
  const dropped = judged.filter((j) => j.reason).sort((a, b) => byRank(a.c, b.c));
  for (const { c, reason } of dropped) outcomes.push({ ...c, rank: 0, shortlisted: false, outcomeReason: reason, priority: 0 });
  return outcomes;
}
