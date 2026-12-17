import { dsaBonus, dsaGateFailure, dsaGatesActive, type DsaGates } from "@/lib/dsa-scoring";
import type { DsaSnapshot } from "@/lib/dsa-types";
import { GOOD_FROM } from "@/lib/domain-compare";
import { isAssessed } from "@/lib/pool/match";
import type { InternalStanding } from "@/lib/pool/types";

/**
 * Shared domain-shortlisting scoring constants + combination formula. Kept in a
 * plain module (not the "use server" action file) so both the client component
 * and the server action agree on the threshold and how the GitHub signal folds
 * into the final rank.
 */

/**
 * A candidate must clear this resume domain-fit score to be shortlistable. The
 * LLM is calibrated so a strong fit is 80+, a clear-but-lighter fit 55-79; below
 * this the evidence is tangential and the candidate is dropped.
 */
export const MIN_DOMAIN_SCORE = 55;

// ── Internal assessments first ──────────────────────────────────────────────

/**
 * The bar for someone the eligible pool shows as internally assessed (Edge 2.0, Edge 1.0,
 * Academy — tiers 1-3) under the internal-first policy.
 *
 * Evidence floor (2026-12-06 evals, fix 3): it was 40, so an "average" resume (40-54) went out
 * for assessed people as "priority 2". Companies passed those at chance or below (Academy sends
 * 25% at the resume screen; résumés the reference rated fit ≤ 2 were 41% of Academy sends), and
 * internal standing did not predict advancing (odds ratio 0.78-0.84). It is now the same bar as
 * everyone's, so internal-first only ORDERS people who clear it and priority 2 no longer occurs.
 * Kept as its own constant: one place to change if the policy is ever revisited.
 */
export const ASSESSED_MIN_DOMAIN_SCORE = MIN_DOMAIN_SCORE;

interface PriorityCandidate {
  domainScore: number;
  compared?: { score: number };
  internal?: InternalStanding | null;
}

/**
 * Ranking policy. "Internal first" (the sheet automation, and the panel when ticked) puts internally
 * assessed people who clear the bar ahead of everyone else. Off ("best résumé first", the Domain
 * panel's default since 2026-12-06): one order by the evidence-based rank score, with internal
 * standing shown for information only — the 2026-12-06 evals found internal standing didn't predict
 * which profiles companies advance (odds ratio 0.84), while what the résumé proves did. Both
 * policies share one bar (the evidence floor, ASSESSED_MIN_DOMAIN_SCORE = MIN_DOMAIN_SCORE).
 */

/** The domain-fit score this candidate must reach (ASSESSED_MIN_DOMAIN_SCORE when assessed and internal first). */
export function shortlistBar(c: PriorityCandidate, internalFirst = true): number {
  return internalFirst && isAssessed(c.internal) ? ASSESSED_MIN_DOMAIN_SCORE : MIN_DOMAIN_SCORE;
}

/** Compared with the pool below this, a person is not for this role. */
export const NOT_FOR_ROLE = 45;

/** Over the fit bar — or, once compared with the pool, anyone that reading didn't rule out. */
const overBar = (c: PriorityCandidate): boolean => (c.compared ? c.compared.score >= NOT_FOR_ROLE : c.domainScore >= MIN_DOMAIN_SCORE);

/**
 * Shortlisting priority of a candidate (before the run's gates):
 *  1 — internally assessed, good resume (domain fit 55+);
 *  2 — internally assessed, under 55 but over ASSESSED_MIN_DOMAIN_SCORE (internal first only; can't
 *      occur while the evidence floor makes the two bars equal);
 *  3 — external (or assessed but not eligible), good resume (55+);
 *  null — below their bar.
 */
export function priorityGroup(c: PriorityCandidate, internalFirst = true): 1 | 2 | 3 | null {
  if (isAssessed(c.internal)) {
    if (overBar(c)) return 1;
    return internalFirst && !c.compared && c.domainScore >= ASSESSED_MIN_DOMAIN_SCORE ? 2 : null;
  }
  return overBar(c) ? 3 : null;
}

/**
 * The shortlist order: priority group; inside groups 1 and 2 the internal stage (TR-2 →
 * TR-1 → assessment); then the run's combined score; then the internal score. Best résumé first
 * (internalFirst off): over the bar first, then the combined score; the internal score only breaks ties.
 */
export function comparePriority<T extends PriorityCandidate>(a: T, b: T, score: (c: T) => number, internalFirst = true): number {
  const internalScore = (c: T) => (isAssessed(c.internal) ? c.internal.score : 0);
  if (!internalFirst) {
    const over = (c: T) => (overBar(c) ? 0 : 1);
    return over(a) - over(b) || score(b) - score(a) || internalScore(b) - internalScore(a);
  }
  const group = (c: T) => priorityGroup(c) ?? 4;
  const tier = (c: T) => (isAssessed(c.internal) ? c.internal.tier : 9);
  return (
    group(a) - group(b) ||
    tier(a) - tier(b) ||
    score(b) - score(a) ||
    (isAssessed(b.internal) ? b.internal.score : 0) - (isAssessed(a.internal) ? a.internal.score : 0)
  );
}

/** Candidates deep-inspected at once (each already reads 3 repos in parallel). */
export const GITHUB_BATCH_SIZE = 3;

// ── Which candidates' GitHub is deep-inspected ──────────────────────────────

/**
 * "fit": everyone who could be shortlisted — the default. "all": every candidate with a GitHub
 * link, domain-fit ones first — slower, and it finds candidates whose code proves the domain
 * although their resume doesn't show it. Neither has a count limit (until 17 Dec 2026 "fit" stopped
 * at 80 people, and since GitHub added up to 20 points, whoever was 81st could not reach the top).
 */
export type GithubScope = "fit" | "all";

/** About how many REST calls one deep inspection costs, and GitHub's hourly allowance per token. */
export const GITHUB_CALLS_PER_CANDIDATE = 20;
export const GITHUB_HOURLY_LIMIT = 5_000;
/** Below this many calls left in the hour, inspection pauses until GitHub's reset instead of failing candidates. */
export const GITHUB_BUDGET_FLOOR = 300;

/** A compared score from which GitHub can still change whether the person is shortlisted. */
export const INSPECT_FROM = GOOD_FROM - 8;

interface InspectionCandidate {
  compared?: { score: number };
  githubStatus: string;
  domainScore: number;
  githubProfile: string;
  githubRepos: string[];
  internal?: InternalStanding | null;
}

/**
 * The inspection queue for a run: candidates with a GitHub link that haven't been
 * inspected, domain-fit first (best first), then — only with scope "all" — everyone else. With
 * scope "fit", those who can't be shortlisted come back as `belowBar` (left out): after the
 * comparison stage that is anyone compared below INSPECT_FROM, before it anyone under the fit bar.
 */
export function planGithubInspection<T extends InspectionCandidate>(
  candidates: T[],
  scope: GithubScope,
  internalFirst = true,
): { pool: T[]; belowBar: T[] } {
  const waiting = candidates.filter((c) => c.githubStatus === "not-inspected" && (c.githubProfile || c.githubRepos.length));
  // Shortlist order: assessed people first (by stage) when internal first, then by fit.
  const byFit = (a: T, b: T) => comparePriority(a, b, (c) => c.compared?.score ?? c.domainScore, internalFirst);
  const inReach = (c: T) => (c.compared ? c.compared.score >= INSPECT_FROM : c.domainScore >= shortlistBar(c, internalFirst));
  const fit = waiting.filter(inReach).sort(byFit);
  const below = waiting.filter((c) => !inReach(c)).sort(byFit);
  if (scope === "all") return { pool: [...fit, ...below], belowBar: [] };
  return { pool: fit, belowBar: below };
}

/** Rough hours of GitHub budget an "all candidates" run needs (cache hits cost nothing). */
export const githubHoursFor = (candidates: number) => (candidates * GITHUB_CALLS_PER_CANDIDATE) / GITHUB_HOURLY_LIMIT;

// ── GitHub strength the resume doesn't show ─────────────────────────────────

/** From this GitHub score a candidate's own code clearly proves the domain. */
export const GITHUB_STRONG_SCORE = 60;

interface GithubSignalCandidate {
  githubStatus: string;
  githubScore: number;
  githubMatches: number;
  githubTechs: string[];
  domainScore: number;
  /** The domain technologies the resume names (set on GitHub runs). */
  resumeTechs?: string[];
  internal?: InternalStanding | null;
  githubIdentity?: "match" | "mismatch" | "unknown";
}

/** Domain technologies the candidate's code proves but the resume never names. */
export function githubTechsNotOnResume(c: GithubSignalCandidate): string[] {
  if (c.githubStatus !== "checked" || c.githubIdentity === "mismatch" || !Array.isArray(c.resumeTechs)) return [];
  const named = new Set(c.resumeTechs.map((t) => t.toLowerCase()));
  return c.githubTechs.filter((t) => !named.has(t.toLowerCase()));
}

/**
 * Strong domain code on GitHub while the resume stays below the domain-fit bar — the
 * candidate did the work but didn't put it on the resume. A signal for a human look;
 * it never changes the shortlist on its own.
 */
export function githubStrengthNotOnResume(c: GithubSignalCandidate, internalFirst = true): boolean {
  return (
    c.githubStatus === "checked" &&
    c.githubIdentity !== "mismatch" &&
    c.githubScore >= GITHUB_STRONG_SCORE &&
    c.githubMatches > 0 &&
    c.domainScore < shortlistBar(c, internalFirst)
  );
}

// ── The run's strict gates ──────────────────────────────────────────────────

// ── Must-haves: recall first ────────────────────────────────────────────────

/**
 * "strict": the old rule — one missing must-have drops the candidate. "recall" (the default since 2026-12-15):
 * a candidate who misses SOME must-haves is ranked with a penalty instead of dropped, and a strong profile is
 * never dropped for must-haves alone. Why: a run of 14 Dec 2026 dropped 226 of 244 on a ten-item
 * list, including all 21 of the strongest; the tool's key KPI is that no strong profile is ever left out.
 */
export type MandatoryPolicy = "recall" | "strict";

/** From this domain fit (evidence-checked) a profile counts as strong: never dropped for must-haves alone. */
export const STRONG_FIT = 75;
/** Rank points taken off per missing must-have, and the most taken off in all. A "listed only" item costs half. */
export const MANDATORY_MISS_POINTS = 4;
export const MANDATORY_MAX_PENALTY = 12;

interface MandatoryCandidate {
  meetsMandatory: boolean;
  domainScore: number;
  compared?: { score: number };
  mandatoryMissing?: string[];
  mandatoryListed?: string[];
  mandatoryTotal?: number;
}

/** How many must-have items may be missing before a candidate is dropped under "recall". */
export function mandatoryAllowance(c: Pick<MandatoryCandidate, "domainScore" | "mandatoryTotal">): number {
  const total = c.mandatoryTotal ?? 0;
  if (total <= 0) return 0;
  return c.domainScore >= STRONG_FIT ? Math.ceil(total / 2) : Math.floor(total / 3);
}

/** Rank points off for must-have gaps (0 when every item is shown, or for older runs without per-item data). */
export function mandatoryPenalty(c: Pick<MandatoryCandidate, "mandatoryMissing" | "mandatoryListed">): number {
  const missing = c.mandatoryMissing?.length ?? 0;
  const listed = c.mandatoryListed?.length ?? 0;
  return Math.min(MANDATORY_MAX_PENALTY, missing * MANDATORY_MISS_POINTS + listed * (MANDATORY_MISS_POINTS / 2));
}

/** Short words for the must-have gaps ("" = none). */
export function mandatoryGapText(c: Pick<MandatoryCandidate, "mandatoryMissing" | "mandatoryListed"> & { mandatoryPoolWide?: string[] }): string {
  const parts: string[] = [];
  if (c.mandatoryMissing?.length) parts.push(`not shown: ${c.mandatoryMissing.join(", ")}`);
  if (c.mandatoryListed?.length) parts.push(`only listed, not used in work: ${c.mandatoryListed.join(", ")}`);
  if (c.mandatoryPoolWide?.length) parts.push(`not shown, like most of this pool (not penalised): ${c.mandatoryPoolWide.join(", ")}`);
  return parts.join("; ");
}

/**
 * A must-have that most of the pool lacks is a requirement problem, not a candidate problem: on a 14 Dec 2026 run
 * "MLflow / Kubeflow / SageMaker" was missing for 235 of 244 résumés, so penalising it only re-shuffled the strong
 * profiles at random. Among the candidates who clear the domain-fit bar (at least POOL_WIDE_MIN_PEOPLE of them), an item
 * missing or only listed for POOL_WIDE_SHARE or more is "pool-wide": it costs no rank points, doesn't count against
 * the allowance, and the CSV names it so the team can move it to good-to-have.
 */
export const POOL_WIDE_SHARE = 0.6;
export const POOL_WIDE_MIN_PEOPLE = 8;

type PoolCandidate = MandatoryCandidate & { mandatoryPoolWide?: string[] };

/** The pool-wide must-have items of a pool (labels). */
export function poolWideGaps(candidates: readonly PoolCandidate[]): string[] {
  const over = candidates.filter((c) => (c.mandatoryTotal ?? 0) > 0 && Array.isArray(c.mandatoryMissing) && c.domainScore >= MIN_DOMAIN_SCORE);
  if (over.length < POOL_WIDE_MIN_PEOPLE) return [];
  const count = new Map<string, number>();
  for (const c of over) {
    for (const item of new Set([...(c.mandatoryMissing ?? []), ...(c.mandatoryListed ?? []), ...(c.mandatoryPoolWide ?? [])])) count.set(item, (count.get(item) ?? 0) + 1);
  }
  return [...count.entries()].filter(([, n]) => n / over.length >= POOL_WIDE_SHARE).map(([item]) => item).sort();
}

/** Copies of the candidates with the pool-wide items moved out of their gaps (idempotent; others returned as they are). */
export function adjustForPool<T extends PoolCandidate>(candidates: readonly T[]): T[] {
  const wide = new Set(poolWideGaps(candidates));
  if (!wide.size) return [...candidates];
  return candidates.map((c) => {
    if (!Array.isArray(c.mandatoryMissing)) return c;
    const moved = [...(c.mandatoryMissing ?? []), ...(c.mandatoryListed ?? [])].filter((i) => wide.has(i));
    if (!moved.length) return c;
    return {
      ...c,
      mandatoryMissing: c.mandatoryMissing.filter((i) => !wide.has(i)),
      mandatoryListed: (c.mandatoryListed ?? []).filter((i) => !wide.has(i)),
      mandatoryPoolWide: [...new Set([...(c.mandatoryPoolWide ?? []), ...moved])],
    };
  });
}

/** The mandatory gate under a policy: the reason it fails, or null. */
function mandatoryFailure(c: MandatoryCandidate, policy: MandatoryPolicy): string | null {
  const perItem = (c.mandatoryTotal ?? 0) > 0 && Array.isArray(c.mandatoryMissing);
  if (policy === "strict") {
    if (perItem ? (c.mandatoryMissing!.length > 0 || (c.mandatoryListed?.length ?? 0) > 0) : !c.meetsMandatory) {
      const gap = mandatoryGapText(c);
      return gap ? `Missing must-haves (${gap})` : "Missing a mandatory skill";
    }
    return null;
  }
  // Good or better next to the whole pool, by a reading that saw the must-haves: kept, with the gaps shown.
  if (c.compared && c.compared.score >= GOOD_FROM) return null;
  if (!perItem) {
    // Older judgement with one yes/no: a strong profile is kept (ranked), anyone else is dropped as before.
    return c.meetsMandatory || c.domainScore >= STRONG_FIT ? null : "Missing a mandatory skill";
  }
  // Listed-only items count as half a miss when deciding to drop.
  const gaps = c.mandatoryMissing!.length + (c.mandatoryListed?.length ?? 0) / 2;
  const allowed = mandatoryAllowance(c);
  if (gaps <= allowed) return null;
  return `Misses too many must-haves (${mandatoryGapText(c)}) — ${allowed} allowed at fit ${c.domainScore}`;
}

export interface ShortlistGates {
  mandatoryActive: boolean;
  /** How the must-haves are applied (default "recall"). */
  mandatoryPolicy?: MandatoryPolicy;
  requireExperience: boolean;
  /** @deprecated LeetCode-only gate of older clients (0 = off). */
  minLeetcode: number;
  dsaGates?: DsaGates;
  minCommits: number;
  /** Presentation was graded this run. */
  checkPresentation: boolean;
  /** 0 = graded but gates nobody. */
  minPresentation: number;
}

export type GateKey = "integrity" | "mandatory" | "experience" | "leetcode" | "dsa" | "commits" | "presentation";

interface GateCandidate extends Omit<MandatoryCandidate, "domainScore"> {
  compared?: { score: number };
  /** Needed by the "recall" policy (strong profiles); absent = 0. */
  domainScore?: number;
  injection?: boolean;
  meetsMandatory: boolean;
  hasDomainExperience: boolean;
  leetcodeSolved: number;
  dsa?: DsaSnapshot;
  githubCommits2y: number;
  githubStatus: string;
  githubNote: string;
  presentationScore: number;
  githubIdentity?: "match" | "mismatch" | "unknown";
  githubAccountName?: string;
}

/**
 * The first strict gate this candidate fails, with the reason in words — or null. Shared by
 * the ranking (server) and the browser (which spends the project-review budget only on
 * candidates who can still be shortlisted).
 */
export function gateFailure(c: GateCandidate, g: ShortlistGates): { gate: GateKey; reason: string } | null {
  // Text aimed at AI screeners: a person decides, the model's reading can't be trusted.
  if (c.injection) return { gate: "integrity", reason: "Résumé contains text aimed at AI screeners — review by hand" };
  if (g.mandatoryActive) {
    const why = mandatoryFailure({ ...c, domainScore: c.domainScore ?? 0 }, g.mandatoryPolicy ?? "recall");
    if (why) return { gate: "mandatory", reason: why };
  }
  if (g.requireExperience && !c.hasDomainExperience) return { gate: "experience", reason: "No domain internship / experience" };
  if (g.minLeetcode > 0 && c.leetcodeSolved < g.minLeetcode) {
    return { gate: "leetcode", reason: `${c.leetcodeSolved} LeetCode solved, below the ${g.minLeetcode} minimum` };
  }
  if (dsaGatesActive(g.dsaGates)) {
    const why = dsaGateFailure(c.dsa, g.dsaGates);
    if (why) return { gate: "dsa", reason: why };
  }
  // Commits of an account that clearly belongs to someone else don't count.
  if (g.minCommits > 0 && c.githubIdentity === "mismatch") {
    return { gate: "commits", reason: `GitHub account belongs to “${c.githubAccountName || "someone else"}” — its commits can't be counted` };
  }
  if (g.minCommits > 0 && c.githubCommits2y < g.minCommits) {
    // Say WHY the count is low — unknown (failed check) is not the same as zero.
    const reason =
      c.githubStatus === "failed"
        ? `GitHub check failed, commits unknown (${c.githubNote || "error"})`
        : c.githubStatus === "no-link"
          ? `No GitHub link in the resume — commits gate needs one`
          : c.githubStatus === "not-found"
            ? `GitHub user in the resume does not exist — commits gate`
            : `${c.githubCommits2y} GitHub commits (2y), below the ${g.minCommits} minimum`;
    return { gate: "commits", reason };
  }
  if (g.checkPresentation && g.minPresentation > 0 && c.presentationScore < g.minPresentation) {
    return { gate: "presentation", reason: `Resume presentation ${c.presentationScore}, below the ${g.minPresentation} minimum` };
  }
  return null;
}

// ── Deep project review ─────────────────────────────────────────────────────

/** Candidates whose top repos get the deep (file-level) project review, at most — best first. */
export const PROJECT_REVIEW_CAP = 60;
/** Project reviews running at once (each downloads up to two repos and makes a model call per repo). */
export const PROJECT_REVIEW_PARALLEL = 3;

/**
 * The GitHub evidence score used in the rank: the static inspection's score, blended with the
 * deep project review when there is one (the review weighs more — it judges the whole
 * project's features against the requirements, not just which packages it imports).
 */
export function githubEvidenceScore(c: {
  githubScore: number;
  projectReview?: { status: string; score: number } | null;
  githubIdentity?: "match" | "mismatch" | "unknown";
}): number {
  // A GitHub account that clearly belongs to someone else proves nothing about this candidate.
  if (c.githubIdentity === "mismatch") return 0;
  const review = c.projectReview?.status === "reviewed" ? c.projectReview.score : null;
  return review === null ? c.githubScore : Math.round(0.4 * c.githubScore + 0.6 * review);
}

/** The deep GitHub score (0-100) is worth at most this many points on the 0-100 merit score. */
export const GH_MAX_BONUS = 8;
/** No GitHub to read (no link, a private account, a failed check): the middle — unknown is not the same as weak. */
export const GH_UNKNOWN_BONUS = GH_MAX_BONUS / 2;

/**
 * Points added for the deep GitHub score — how strongly the candidate's public repos
 * prove the domain in their actual code. It confirms; it doesn't decide: it was worth 20 points until
 * 17 Dec 2026, which put everyone whose GitHub had not been opened below everyone whose had.
 */
export function githubBonus(githubScore: number, useGithub: boolean): number {
  if (!useGithub || !(githubScore > 0)) return 0;
  return Math.round((Math.min(githubScore, 100) / 100) * GH_MAX_BONUS);
}

/** GitHub's rank points for a candidate: the score when their code was read, the middle when there was nothing to read. */
export function githubPoints(c: { githubStatus?: string; githubScore: number; projectReview?: { status: string; score: number } | null; githubIdentity?: "match" | "mismatch" | "unknown" }, useGithub: boolean): number {
  if (!useGithub) return 0;
  if (c.githubIdentity === "mismatch" || (c.githubStatus !== undefined && c.githubStatus !== "checked")) return GH_UNKNOWN_BONUS;
  return githubBonus(githubEvidenceScore(c), true);
}

/**
 * Default bar for the resume-presentation gate: structure, alignment and visual
 * polish at or above what a hiring manager expects to see. 70+ is a resume that
 * looks professionally organised; below that it reads as rough or cluttered.
 */
export const DEFAULT_MIN_PRESENTATION = 70;

/** Presentation only starts earning rank points above this score … */
const PRES_FLOOR = 60;
/** … and is worth at most this many points at a perfect 100. */
const PRES_WEIGHT = 10;

/**
 * Points added for a well-structured, visually strong resume. Deliberately the
 * SMALLEST of the signals (half the GitHub maximum) and floored at `PRES_FLOOR`, so
 * presentation surfaces the eye-catching profiles first among comparably skilled
 * candidates: it can only overturn a domain-fit gap of up to `PRES_WEIGHT`
 * points, never a real difference in domain evidence.
 */
export function presentationBonus(presentationScore: number, checkPresentation: boolean): number {
  if (!checkPresentation || !presentationScore || presentationScore <= PRES_FLOOR) return 0;
  const span = 100 - PRES_FLOOR;
  return Math.round((Math.min(presentationScore, 100) - PRES_FLOOR) / span * PRES_WEIGHT);
}

/** What combinedScore is made of — for the CSV's Signals and Rank Score. */
export interface RankParts {
  fit: number;
  /** Work evidence companies advance on: a domain internship / job, two or more domain projects. */
  evidence: number;
  github: number;
  dsa: number;
  presentation: number;
  /** Points off for must-have gaps (0 or negative; recall policy — see mandatoryPenalty). */
  mustHave: number;
  total: number;
}

type RankedCandidate = {
  domainScore: number;
  compared?: { score: number };
  githubStatus?: string;
  githubScore: number;
  presentationScore?: number;
  dsa?: { score: number };
  projectReview?: { status: string; score: number } | null;
  githubIdentity?: "match" | "mismatch" | "unknown";
  hasDomainExperience?: boolean;
  domainProofs?: { source: string }[];
  mandatoryMissing?: string[];
  mandatoryListed?: string[];
};

/** Rank points for a domain internship / job the résumé quotes (evidence-checked). */
export const EXPERIENCE_POINTS = 6;
/** Rank points for two or more domain projects the résumé quotes. */
export const PROJECTS_POINTS = 3;

/**
 * Points for the kinds of work evidence companies advanced on in the 2026-12-06 evals (765 sends with
 * company decisions): a relevant internship or job (odds ratio 2.4) and relevant projects (2.3). Only
 * QUOTED evidence that held up against the résumé counts (domainProofs), and the model must also say
 * the internship / job is domain-relevant. It spreads the crowded 85-100 band, where the domain score
 * alone could not tell good from best.
 */
export function evidenceBonus(c: Pick<RankedCandidate, "hasDomainExperience" | "domainProofs">): number {
  const proofs = c.domainProofs ?? [];
  let points = 0;
  if (c.hasDomainExperience && proofs.some((p) => p.source === "experience")) points += EXPERIENCE_POINTS;
  if (proofs.filter((p) => p.source === "project").length >= 2) points += PROJECTS_POINTS;
  return points;
}

export function rankParts(c: RankedCandidate, useGithub: boolean, checkPresentation = false, useDsa = false): RankParts {
  const compared = c.compared !== undefined;
  const parts = {
    // Read next to the rest of the pool: that score is the merit, and it already weighed the internship and the projects.
    fit: compared ? Math.round(c.compared!.score) : c.domainScore,
    evidence: compared ? 0 : evidenceBonus(c),
    github: githubPoints(c, useGithub),
    dsa: dsaBonus(c.dsa?.score, useDsa),
    presentation: presentationBonus(c.presentationScore ?? 0, checkPresentation),
    // The comparison saw the must-haves too, so the gaps count half here.
    mustHave: -(compared ? Math.round(mandatoryPenalty(c) / 2) : mandatoryPenalty(c)),
  };
  return { ...parts, total: parts.fit + parts.evidence + parts.github + parts.dsa + parts.presentation + parts.mustHave };
}

/**
 * Final rank score: the score from the comparison with the pool (or, when a run has none, the resume's
 * domain fit + work evidence up to +9) + the (optional) GitHub (+8), DSA (+15, dsa-scoring.ts) and
 * presentation (+10) points, less the must-have gaps.
 */
export function combinedScore(c: RankedCandidate, useGithub: boolean, checkPresentation = false, useDsa = false): number {
  return rankParts(c, useGithub, checkPresentation, useDsa).total;
}

/**
 * The full shortlist order: priority group and internal stage (comparePriority), the rank
 * score, then — so equal scores never fall into an arbitrary order — the domain fit, the
 * GitHub evidence, DSA, the number of skills proven in projects / experience, and the name.
 */
export function compareShortlist<T extends RankedCandidate & { internal?: InternalStanding | null; coreSkills: string[]; name: string }>(
  a: T,
  b: T,
  useGithub: boolean,
  checkPresentation = false,
  useDsa = false,
  internalFirst = true,
): number {
  return (
    comparePriority(a, b, (c) => combinedScore(c, useGithub, checkPresentation, useDsa), internalFirst) ||
    b.domainScore - a.domainScore ||
    githubEvidenceScore(b) - githubEvidenceScore(a) ||
    (b.dsa?.score ?? 0) - (a.dsa?.score ?? 0) ||
    b.coreSkills.length - a.coreSkills.length ||
    a.name.localeCompare(b.name)
  );
}
