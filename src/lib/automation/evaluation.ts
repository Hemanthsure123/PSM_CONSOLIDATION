import "server-only";
import { reviewDomainProjects } from "@/lib/domain-project-review";
import { GITHUB_BUDGET_FLOOR, INSPECT_FROM, MIN_DOMAIN_SCORE, adjustForPool, shortlistBar } from "@/lib/domain-scoring";
import { pinPlan } from "@/lib/domain-model-pin";
import { comparePool, isContender } from "@/lib/domain-compare";
import { readCompareGroup } from "@/lib/domain-compare-judge";
import { inspectDomainGithub, screenDomainCandidate, type DomainScreenResult, type GithubInspectResult } from "@/lib/domain-screen";
import { BELOW_BAR_NOTE } from "@/lib/domain-csv";
import { checkGithubAccess } from "@/lib/github-analysis";
import { runQueue } from "@/lib/parallel-queue";
import { adaptiveConcurrency, cpuGate, ioConcurrency } from "@/lib/automation/load";
import { secondOpinionChain } from "@/lib/automation/engine";
import { compareOpinions, secondOpinionPicks } from "@/lib/automation/second-opinion";
import { logEvent } from "@/lib/automation/store";
import { clearsGates, type GateConfig } from "@/lib/automation/ranking-bounds";
import { loadCandidates, markPending, saveEvaluated, saveEvaluatedMany, type CandidateCheckpoint } from "@/lib/automation/store";
import type { RunContext } from "@/lib/automation/context";
import type { DomainCandidate, DomainProjectReviewResult } from "@/lib/types";

/**
 * Evaluation agent — the evidence beyond the resume, exactly as Domain shortlisting gathers it:
 *  - GitHub: deep inspection of the candidates the plan's scope names (domain-fit only, or
 *    everyone with a link), paced by GitHub's hourly budget (it waits for the reset rather than
 *    failing candidates), with the account-identity check;
 *  - code review: everyone who can be shortlisted gets their top domain
 *    repos read file by file;
 *  - DSA profiles were read during screening; internal assessments came from the eligible pool.
 * Everyone who clears the bar and the gates is inspected and reviewed, however many they are; with "(all candidates)" everyone else's GitHub is read too, after the shortlist.
 * Who was picked is stored (pending), so a restart continues the same set.
 */

const githubParallel = () => adaptiveConcurrency(4, 6);
const reviewParallel = () => adaptiveConcurrency(3, 4);

const gatesOf = (ctx: RunContext): GateConfig => ({ mandatoryActive: ctx.plan.mandatory.trim().length > 0, dsaGates: ctx.plan.dsa.gates });

/** Why a candidate's GitHub wasn't read (shown in the GitHub Notes column). */
export const NOT_READ_NOTE = "Not inspected — the run ended before their GitHub was read";
const BUDGET_CHECK_MS = 60_000;

/** Copy an inspection onto the candidate (same fields as the screen's GitHub step). */
function applyGithub(c: DomainCandidate, gh: GithubInspectResult) {
  c.githubStatus = gh.status;
  c.githubNote = gh.note;
  c.githubScore = gh.score;
  c.githubMatches = gh.matches;
  c.githubTechs = gh.techs;
  c.githubTopRepos = gh.topRepos;
  c.githubCommits2y = gh.commits2y;
  c.githubLastDomainCommit = gh.lastDomainCommit;
  c.githubAiLikelihood = gh.aiLikelihood;
  c.githubAiSummary = gh.aiSummary;
  c.githubEvidence = gh.evidence ?? [];
  c.githubMandatoryGaps = gh.mandatoryGaps ?? [];
  c.githubClaimedNotFound = gh.claimedNotFound ?? [];
  c.githubCheckedAt = gh.checkedAt ?? "";
  c.githubFromCache = Boolean(gh.fromCache);
  c.githubAccountName = gh.accountName ?? "";
  c.githubIdentity = gh.identity;
}

/** GitHub's hourly budget: checked every minute; below the floor the run waits for the reset. */
class BudgetGate {
  private checkedAt = 0;
  constructor(private readonly ctx: RunContext) {}
  async pass(): Promise<void> {
    if (Date.now() - this.checkedAt < BUDGET_CHECK_MS) return;
    this.checkedAt = Date.now();
    const access = await checkGithubAccess();
    if (access.ok && access.remaining < GITHUB_BUDGET_FLOOR) {
      const reset = Date.parse(access.resetAt);
      const ms = Number.isFinite(reset) ? reset + 5_000 - Date.now() : 15 * 60_000;
      if (ms > 0) await this.ctx.wait("evaluating", ms, { note: "GitHub hourly limit" });
      this.checkedAt = 0;
    }
  }
}

const screened = (all: CandidateCheckpoint[]) => all.filter((c) => c.state === "screened" && c.candidate);
const withInternal = (cp: CandidateCheckpoint): DomainCandidate => ({ ...cp.candidate!, internal: cp.internal });

/**
 * GitHub for the contenders (`everyone` = also every other candidate with a link, for the
 * "(all candidates)" scope once the shortlist is out). Called again later, it only adds the
 * newly wanted ones; finished inspections are never repeated.
 */
export async function evaluateGithub(ctx: RunContext, everyone = false): Promise<void> {
  if (ctx.plan.github === "off") return;
  let all = screened(await loadCandidates(ctx.job.id));
  const withLink = (cp: CandidateCheckpoint) => Boolean(cp.candidate!.githubProfile || cp.candidate!.githubRepos.length);
  // Same pool-wide must-have adjustment as the final ranking, so the two agree.
  const pool = adjustForPool(all.map(withInternal));
  const byId = new Map(pool.map((c) => [c.id, c]));
  const wanted = new Set(
    everyone
      ? all.filter(withLink).map((cp) => cp.key)
      : all.filter((cp) => withLink(cp) && clearsGates(byId.get(cp.candidate!.id) ?? withInternal(cp), gatesOf(ctx))).map((cp) => cp.key),
  );
  const fresh = all.filter((cp) => wanted.has(cp.key) && cp.githubState === "none" && cp.candidate!.githubStatus === "not-inspected").map((cp) => cp.key);
  if (fresh.length) {
    await markPending(ctx.job.id, fresh, "github_state");
    all = screened(await loadCandidates(ctx.job.id));
  }
  const todo = all.filter((c) => c.githubState === "pending");
  const total = all.filter((c) => c.githubState !== "none").length;
  let done = total - todo.length;
  await ctx.beat("evaluating", { githubDone: done, githubTotal: total }, true);
  if (!todo.length) return;
  const gate = new BudgetGate(ctx);
  const saves: Promise<unknown>[] = [];
  await runQueue<CandidateCheckpoint, GithubInspectResult>({
    items: todo,
    concurrency: githubParallel,
    stopped: () => ctx.stopped,
    run: async (cp) => {
      await gate.pass();
      const c = cp.candidate!;
      return inspectDomainGithub(
        { id: c.id, githubProfile: c.githubProfile, githubRepos: c.githubRepos, claimedTechs: c.resumeTechs ?? [], name: c.name },
        ctx.plan.brief,
        ctx.plan.mandatory,
      ).catch(
        (err): GithubInspectResult => ({
          id: c.id,
          status: "failed",
          note: err instanceof Error ? err.message : "GitHub inspection failed",
          score: 0,
          matches: 0,
          techs: [],
          topRepos: [],
          commits2y: 0,
          lastDomainCommit: null,
          aiLikelihood: "",
          aiSummary: "",
          evidence: [],
          mandatoryGaps: [],
          claimedNotFound: [],
          checkedAt: "",
          fromCache: false,
          retryable: true,
        }),
      );
    },
    retryAfter: (gh, attempt) => (gh.rateLimited && attempt <= 3 ? 60_000 : gh.retryable && attempt <= 2 ? 10_000 : null),
    onDone: (cp, gh) => {
      applyGithub(cp.candidate!, gh);
      done++;
      saves.push(saveEvaluated(ctx.job.id, cp.key, cp.candidate!, { githubState: "done" }).catch((e) => console.warn("[automation] save failed:", e)));
      ctx.beat("evaluating", { githubDone: done, githubTotal: total }).catch(() => undefined);
    },
  });
  await Promise.all(saves);
}

/** Code review of the contenders' top domain repos (after their GitHub is read). */
export async function evaluateReviews(ctx: RunContext): Promise<void> {
  if (ctx.plan.github === "off" || !ctx.plan.review) return;
  let all = screened(await loadCandidates(ctx.job.id));
  const fresh = all
    .filter((cp) => {
      const c = withInternal(cp);
      if (cp.reviewState !== "none" || c.githubStatus !== "checked" || !c.githubTopRepos.length || c.githubIdentity === "mismatch") return false;
      return c.compared ? c.compared.score >= INSPECT_FROM : c.domainScore >= shortlistBar(c);
    })
    .map((cp) => cp.key);
  if (fresh.length) {
    await markPending(ctx.job.id, fresh, "review_state");
    all = screened(await loadCandidates(ctx.job.id));
  }
  const todo = all.filter((c) => c.reviewState === "pending");
  const total = all.filter((c) => c.reviewState !== "none").length;
  let done = total - todo.length;
  await ctx.beat("evaluating", { reviewDone: done, reviewTotal: total }, true);
  if (!todo.length) return;
  const gate = new BudgetGate(ctx);
  const saves: Promise<unknown>[] = [];
  await runQueue<CandidateCheckpoint, DomainProjectReviewResult>({
    items: todo,
    concurrency: reviewParallel,
    stopped: () => ctx.stopped,
    run: async (cp) => {
      await gate.pass();
      const c = cp.candidate!;
      return reviewDomainProjects(
        { id: c.id, repos: c.githubTopRepos.map((r) => ({ url: r.url, name: r.name, matchPct: r.matchPct, techs: r.techs })) },
        ctx.plan.brief,
        ctx.plan.mandatory,
      ).catch(
        (err): DomainProjectReviewResult => ({
          id: c.id,
          status: "failed",
          note: err instanceof Error ? err.message : "review failed",
          score: 0,
          reviews: [],
          reviewedAt: "",
          fromCache: false,
          retryable: true,
        }),
      );
    },
    retryAfter: (r, attempt) => (r.status !== "failed" ? null : r.rateLimited && attempt <= 2 ? 60_000 : r.retryable && attempt <= 1 ? 10_000 : null),
    onDone: (cp, r) => {
      cp.candidate!.projectReview = r;
      done++;
      saves.push(saveEvaluated(ctx.job.id, cp.key, cp.candidate!, { reviewState: "done" }).catch((e) => console.warn("[automation] save failed:", e)));
      ctx.beat("evaluating", { reviewDone: done, reviewTotal: total }).catch(() => undefined);
    },
  });
  await Promise.all(saves);
}

/** Notes for the candidates whose GitHub wasn't read, so the complete sheet says why. */
export async function noteUninspected(ctx: RunContext): Promise<void> {
  if (ctx.plan.github === "off") return;
  const all = screened(await loadCandidates(ctx.job.id));
  const cfg = gatesOf(ctx);
  const noted: { key: string; candidate: DomainCandidate }[] = [];
  const adjusted = new Map(adjustForPool(all.map(withInternal)).map((c) => [c.id, c]));
  for (const cp of all) {
    const c = cp.candidate!;
    if (c.githubStatus !== "not-inspected" || c.githubNote) continue;
    const cand = adjusted.get(c.id) ?? withInternal(cp);
    c.githubNote = clearsGates(cand, cfg)
      ? NOT_READ_NOTE
      : cand.domainScore < shortlistBar(cand)
        ? `${BELOW_BAR_NOTE} — not inspected`
        : "Not inspected — misses a must-have, so GitHub can't change the result";
    noted.push({ key: cp.key, candidate: c });
  }
  // One statement for all of them (there can be hundreds), not one per candidate.
  await saveEvaluatedMany(ctx.job.id, noted);
}

const secondOpinionParallel = () => ioConcurrency(3, 4);
/** Waits before the comparison is tried again while someone in the pool is still unread. */
const COMPARE_RETRY_MS = [10 * 60_000, 30 * 60_000];

/**
 * Stage 2 (src/lib/domain-compare.ts): everyone who could be strong is read again next to others, on one scale for the
 * whole pool. It decides the order and who is shortlisted. The scores are saved with the candidates, so a restart
 * doesn't repeat it; a person no model answered for keeps the first reading and is named in the coverage line.
 * Returns whether the pool was compared. Never fails the run.
 */
export async function compareCandidates(ctx: RunContext): Promise<boolean> {
  const all = screened(await loadCandidates(ctx.job.id));
  const people = all.map((cp) => ({ id: cp.key, domainScore: cp.candidate!.domainScore, injection: cp.candidate!.injection, digest: cp.candidate!.digest }));
  const wanted = all.filter((_, i) => isContender(people[i]));
  if (!wanted.length) return false;
  if (wanted.every((cp) => cp.candidate!.compared)) return true;
  await ctx.beat("evaluating", { note: `comparing ${wanted.length} candidates side by side` }, true);
  let failed = 0;
  const compareOnce = () => comparePool(people, {
    concurrency: secondOpinionParallel(),
    stopped: () => ctx.stopped,
    ask: async (g) => {
      const res = await readCompareGroup(g, { domain: ctx.plan.brief, mandatory: ctx.plan.mandatory });
      if (!res.ok) failed++;
      return res;
    },
    onProgress: (done, total) => void ctx.beat("evaluating", { note: `comparing side by side: ${done} of ${total} groups` }).catch(() => undefined),
  });
  // Someone unread means every model was busy. A job can wait for the free limits to refill, so it does: a person who
  // wasn't compared is the likeliest one to be missed. The fullest comparison is kept.
  let best = await compareOnce();
  for (const pause of COMPARE_RETRY_MS) {
    if (!best.unread.length || ctx.stopped || (await ctx.checkStopRequested())) break;
    await logEvent(ctx.job.id, "evaluating", "warn", `${best.unread.length} of ${wanted.length} could not be compared (the models were busy): trying again in ${Math.round(pause / 60_000)} min.`);
    await ctx.wait("evaluating", pause, { note: "waiting for the AI limits to compare everyone" });
    const again = await compareOnce();
    if (again.unread.length < best.unread.length) best = again;
  }
  const { scores, unread } = best;
  await ctx.beat("evaluating", { note: undefined }, true);
  // Two scales must not be mixed: the comparison counts only when it reached most people.
  if (ctx.stopped || scores.size * 2 < wanted.length) {
    if (!ctx.stopped) await logEvent(ctx.job.id, "evaluating", "warn", `The side-by-side comparison reached only ${scores.size} of ${wanted.length} (the models were busy): the first readings are used.`);
    return false;
  }
  for (const cp of all) {
    const s = scores.get(cp.key);
    if (s) cp.candidate!.compared = s;
  }
  await saveEvaluatedMany(ctx.job.id, all.filter((cp) => scores.has(cp.key)).map((cp) => ({ key: cp.key, candidate: cp.candidate! })));
  await logEvent(
    ctx.job.id,
    "evaluating",
    unread.length ? "warn" : "info",
    `Compared ${scores.size} candidates side by side on one scale${unread.length ? `; ${unread.length} could not be compared` : ""}${failed ? ` (${failed} calls were retried)` : ""}.`,
  );
  return true;
}

/**
 * One model per run (as the web screen does since 2026-12-06): when the main model's quota ran out mid-run, a fallback
 * model judged some résumés, and its scores aren't on the same scale (2026-12-15 recall eval: gpt-5.4-mini ran ~4–10
 * points above gemini-3.6-flash on the same people, so whoever the stricter model read sank in the ranking). Before
 * GitHub and code review, the fallback-scored candidates near or above the bar are re-scored with the run's main model.
 * Only candidates whose GitHub/review hasn't started are touched, so no evidence is lost; a re-score that can't be had
 * keeps the fallback score and isn't tried again. Never fails the run.
 */
export async function pinToMainModel(ctx: RunContext): Promise<void> {
  const all = screened(await loadCandidates(ctx.job.id));
  const open = all.filter((cp) => cp.githubState === "none" && cp.reviewState === "none");
  const plan = pinPlan(all.map((cp) => cp.candidate!), MIN_DOMAIN_SCORE);
  if (!plan.chain) return;
  const byCand = new Map(open.map((cp) => [cp.candidate!, cp]));
  const jobs = plan.targets
    .filter((c) => c.pinTried !== plan.main)
    .map((c) => byCand.get(c))
    .filter((cp): cp is CandidateCheckpoint => Boolean(cp));
  if (!jobs.length) return;
  await ctx.beat("evaluating", { note: `re-scoring ${jobs.length} with ${plan.main} (one model per run)` }, true);
  let replaced = 0;
  const saves: Promise<unknown>[] = [];
  await runQueue<CandidateCheckpoint, DomainScreenResult>({
    items: jobs,
    concurrency: () => adaptiveConcurrency(3, 4),
    stopped: () => ctx.stopped,
    run: (cp) =>
      screenDomainCandidate(cp.row, {
        domain: ctx.plan.brief,
        mandatory: ctx.plan.mandatory,
        useDsa: ctx.plan.dsa.use,
        useGithub: ctx.plan.github !== "off",
        requireExperience: false,
        checkPresentation: false,
        gate: (work) => cpuGate.run(work),
        chain: plan.chain,
        cache: true,
      }),
    retryAfter: (res, attempt) => (!res.ok && res.retryable && attempt <= 1 ? 30_000 : null),
    onDone: (cp, res) => {
      const before = cp.candidate!;
      const next: DomainCandidate =
        res.ok && res.candidate.scoredBy === plan.main
          ? { ...res.candidate, internal: cp.internal, rescoredFrom: before.scoredBy }
          : { ...before, pinTried: plan.main };
      if (next.rescoredFrom) replaced++;
      cp.candidate = next;
      saves.push(saveEvaluated(ctx.job.id, cp.key, next, {}).catch((e) => console.warn("[automation] save failed:", e)));
    },
  });
  await Promise.all(saves);
  await ctx.beat("evaluating", { note: undefined }, true);
  const kept = jobs.length - replaced;
  await logEvent(
    ctx.job.id,
    "evaluating",
    kept ? "warn" : "info",
    `One model per run: ${replaced} of ${jobs.length} résumés a fallback model scored were re-scored with ${plan.main}` +
      `${kept ? `; ${kept} kept the fallback score (the main model was busy)` : ""}${plan.left ? `; ${plan.left} more, well below the bar, left as they are` : ""}.`,
  );
}

/**
 * Second opinions for the candidates next to the bar (second-opinion.ts): the same resume
 * judged again by an independent model, grounded by the same checks. Stored on the candidate;
 * a disagreement becomes a review flag in validation — scores and ranking never change. Called
 * again later, it only judges candidates who don't have one yet; failures are simply skipped.
 */
export async function evaluateSecondOpinions(ctx: RunContext): Promise<void> {
  const chain = secondOpinionChain();
  if (!chain) return;
  const all = screened(await loadCandidates(ctx.job.id));
  const byId = new Map(all.map((cp) => [cp.candidate!.id, cp]));
  const picks = secondOpinionPicks(all.map(withInternal), ctx.plan.mandatory.trim().length > 0)
    .map((id) => byId.get(id))
    .filter((cp): cp is CandidateCheckpoint => Boolean(cp));
  if (!picks.length) return;
  const mandatoryActive = ctx.plan.mandatory.trim().length > 0;
  await ctx.beat("evaluating", { note: `second opinion on ${picks.length} near the bar` }, true);
  let agree = 0;
  let disagree = 0;
  let failed = 0;
  const saves: Promise<unknown>[] = [];
  await runQueue<CandidateCheckpoint, DomainScreenResult>({
    items: picks,
    concurrency: secondOpinionParallel,
    stopped: () => ctx.stopped,
    run: (cp) =>
      screenDomainCandidate(cp.row, {
        domain: ctx.plan.brief,
        mandatory: ctx.plan.mandatory,
        useDsa: false,
        useGithub: false,
        requireExperience: Boolean(ctx.plan.requireExperience),
        checkPresentation: false,
        gate: (work) => cpuGate.run(work),
        chain,
        cache: true,
      }),
    retryAfter: () => null,
    onDone: (cp, res) => {
      if (!res.ok) {
        failed++;
        return;
      }
      const first = withInternal(cp);
      const second = { domainScore: res.candidate.domainScore, meetsMandatory: res.candidate.meetsMandatory, scoredBy: res.candidate.scoredBy ?? chain };
      const verdict = compareOpinions(first, second, mandatoryActive);
      if (verdict.agrees) agree++;
      else disagree++;
      cp.candidate!.secondOpinion = { ...second, ...verdict, at: new Date().toISOString() };
      saves.push(saveEvaluated(ctx.job.id, cp.key, cp.candidate!, {}).catch((e) => console.warn("[automation] save failed:", e)));
    },
  });
  await Promise.all(saves);
  await ctx.beat("evaluating", { note: undefined }, true);
  await logEvent(
    ctx.job.id,
    "evaluating",
    disagree ? "warn" : "info",
    `Second opinion (${chain.replace(/^openai:/, "openai/")}) on ${picks.length} near the cut-off: ${agree} agree, ${disagree} disagree (flagged for a person)${failed ? `, ${failed} couldn't be judged` : ""}.`,
  );
}
