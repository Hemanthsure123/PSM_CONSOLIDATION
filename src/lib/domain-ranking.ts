import { MIN_DOMAIN_SCORE, compareShortlist, gateFailure, priorityGroup, shortlistBar, type GateKey, type ShortlistGates } from "@/lib/domain-scoring";
import { isAssessed } from "@/lib/pool/match";
import type { DomainCandidate, DomainCandidateOutcome } from "@/lib/types";

/**
 * The Domain shortlist's decision, pure and client-safe: who clears the domain-fit bar and the strict gates, in what order,
 * and each candidate's outcome. buildDomainReport (src/actions/domain.ts) and the golden-set eval (scripts/eval-golden.ts)
 * both call this, so the eval measures exactly what production ships.
 */
export interface RankOptions {
  gates: ShortlistGates;
  useGithub: boolean;
  checkPresentation: boolean;
  useDsa: boolean;
  /** Internally assessed people first (sheet automation's policy); false = best résumé first (the web default). */
  internalFirst: boolean;
  /** Cut the shortlist to the best `topN`; false = everyone who clears the gates. */
  limitToTopN: boolean;
  topN: number;
}

export interface RankResult<T extends DomainCandidate> {
  /** Every candidate with why they were dropped ("" = cleared the bar and every gate). */
  judged: { c: T; reason: string }[];
  /** Cleared everything, best first. */
  matches: T[];
  /** The shortlist (matches, cut to topN when limited). */
  ranked: T[];
  /** How many each gate removed (the bar's drops are not counted here). */
  excluded: Record<GateKey, number>;
  byRank: (a: T, b: T) => number;
}

/** Domain-fit floor first, then the strict gates — a candidate is dropped at the first one they fail. */
export function rankCandidates<T extends DomainCandidate>(candidates: T[], o: RankOptions): RankResult<T> {
  const excluded: Record<GateKey, number> = { mandatory: 0, leetcode: 0, dsa: 0, commits: 0, experience: 0, presentation: 0 };
  const rejectionReason = (c: T): string => {
    const bar = shortlistBar(c, o.internalFirst);
    if (c.domainScore < bar) {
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
  const byRank = (a: T, b: T) => compareShortlist(a, b, o.useGithub, o.checkPresentation, o.useDsa, o.internalFirst);
  const matches = judged
    .filter((j) => !j.reason)
    .map((j) => j.c)
    .sort(byRank);
  const ranked = o.limitToTopN ? matches.slice(0, Math.max(1, o.topN)) : matches;
  return { judged, matches, ranked, excluded, byRank };
}

/**
 * Every evaluated candidate's outcome: the shortlist best first (rank = position); with a top-N limit, those who cleared
 * every gate but ranked below it (rank continues N+1 …); then everyone dropped — strongest first, rank 0, with the reason.
 */
export function rankedOutcomes<T extends DomainCandidate>(r: RankResult<T>, o: Pick<RankOptions, "internalFirst" | "limitToTopN">): DomainCandidateOutcome[] {
  const { judged, matches, ranked, byRank } = r;
  const outcomes: DomainCandidateOutcome[] = ranked.map((c, i) => ({ ...c, rank: i + 1, shortlisted: true, outcomeReason: "", priority: priorityGroup(c, o.internalFirst) ?? 0 }));
  if (o.limitToTopN) {
    matches.slice(ranked.length).forEach((c, i) => {
      const rank = ranked.length + i + 1;
      outcomes.push({
        ...c,
        rank,
        shortlisted: false,
        outcomeReason: `Cleared every gate — ranked #${rank} of ${matches.length}, outside the top ${ranked.length}`,
        priority: priorityGroup(c, o.internalFirst) ?? 0,
      });
    });
  }
  const dropped = judged.filter((j) => j.reason).sort((a, b) => byRank(a.c, b.c));
  for (const { c, reason } of dropped) outcomes.push({ ...c, rank: 0, shortlisted: false, outcomeReason: reason, priority: 0 });
  return outcomes;
}
