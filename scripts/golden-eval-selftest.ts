/**
 * Self-test for the golden-set regression gate and its statistics, on made-up data only:
 *  - src/lib/evals/stats.ts — midranks, rank-sum AUC (checked against brute-force pair counting on random data with
 *    ties), grouped AUC, Spearman, Cohen's κ, the seeded PRNG and the paired bootstrap;
 *  - src/lib/evals/golden-metrics.ts — each metric on a hand-built set, and the gate's pass / fail rules;
 *  - src/lib/domain-ranking.ts — the bar, the gates, the order and the outcomes production ranks with.
 * Run: npx tsx scripts/golden-eval-selftest.ts
 */
import { auc, cohenKappa, groupedAuc, midranks, pairedBootstrap, seededRandom, spearman } from "../src/lib/evals/stats";
import { calibrationMonotonic, computeGoldenMetrics, gate, metricOn, stability, type GoldenLabels, type GoldenPrediction, type GoldenRow, type Thresholds } from "../src/lib/evals/golden-metrics";
import { groupedAuc as ledgerGroupedAuc } from "../src/lib/screening-evals";
import { rankCandidates, rankedOutcomes, type RankOptions } from "../src/lib/domain-ranking";
import { MIN_DOMAIN_SCORE } from "../src/lib/domain-scoring";
import type { DomainCandidate } from "../src/lib/types";

let passed = 0;
let failed = 0;
function ok(name: string, cond: boolean, detail?: unknown) {
  if (cond) passed++;
  else {
    failed++;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
  }
}
const near = (a: number | null | undefined, b: number, eps = 1e-9) => a !== null && a !== undefined && Math.abs(a - b) < eps;

// ── stats ───────────────────────────────────────────────────────────────────
ok("midranks with ties", JSON.stringify(midranks([3, 1, 2, 2])) === JSON.stringify([4, 1, 2.5, 2.5]), midranks([3, 1, 2, 2]));
ok("midranks all equal", JSON.stringify(midranks([5, 5, 5])) === JSON.stringify([2, 2, 2]));
ok("auc perfect", auc([3, 4], [1, 2]) === 1);
ok("auc inverted", auc([1, 2], [3, 4]) === 0);
ok("auc all tied = 0.5", auc([2, 2], [2, 2]) === 0.5);
ok("auc empty class = null", auc([], [1]) === null && auc([1], []) === null);

const brute = (pos: number[], neg: number[]) => {
  let w = 0;
  for (const p of pos) for (const n of neg) w += p > n ? 1 : p === n ? 0.5 : 0;
  return pos.length && neg.length ? w / (pos.length * neg.length) : null;
};
const rand = seededRandom(7);
let mismatches = 0;
for (let t = 0; t < 300; t++) {
  const np = 1 + Math.floor(rand() * 12);
  const nn = 1 + Math.floor(rand() * 12);
  // Integers 0–9 so ties are common.
  const pos = Array.from({ length: np }, () => Math.floor(rand() * 10));
  const neg = Array.from({ length: nn }, () => Math.floor(rand() * 10));
  if (!near(auc(pos, neg), brute(pos, neg)!, 1e-12)) mismatches++;
}
ok("rank-sum AUC = brute-force pair count on 300 random cases with ties", mismatches === 0, mismatches);

const items = [
  { group: "a", score: 9, positive: true },
  { group: "a", score: 3, positive: false },
  { group: "a", score: 5, positive: false },
  { group: "b", score: 1, positive: true },
  { group: "b", score: 4, positive: false },
  { group: "b", score: null, positive: true },
  { group: "c", score: 7, positive: true }, // no negatives: contributes no pairs
];
const g = groupedAuc(items);
ok("grouped AUC pools within-group pairs only", g.pairs === 3 && near(g.auc, 2 / 3), g);
ok("ledger groupedAuc uses the same implementation", JSON.stringify(ledgerGroupedAuc(items)) === JSON.stringify(g));

ok("spearman monotonic = 1", near(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1));
ok("spearman reversed = -1", near(spearman([1, 2, 3, 4], [4, 3, 2, 1]), -1));
ok("spearman constant side = null", spearman([1, 2, 3], [5, 5, 5]) === null);
ok("spearman skips nulls", near(spearman([1, null, 2, 3], [1, 9, 2, 3]), 1));
ok("spearman under 3 pairs = null", spearman([1, 2], [1, 2]) === null);

ok("kappa perfect = 1", near(cohenKappa([true, false, true], [true, false, true]), 1));
ok("kappa textbook 0.5", near(cohenKappa([true, true, false, false], [true, false, false, false]), 0.5));
ok("kappa skips nulls", near(cohenKappa([true, null, false], [true, true, false]), 1));
ok("kappa no pairs = null", cohenKappa([null], [true]) === null);

const r1 = seededRandom(42);
const r2 = seededRandom(42);
ok("seeded PRNG is reproducible", Array.from({ length: 5 }, () => r1()).join() === Array.from({ length: 5 }, () => r2()).join());

const xs = Array.from({ length: 60 }, (_, i) => i);
const same = pairedBootstrap(xs.length, (idx) => idx.reduce((s, i) => s + xs[i], 0) / idx.length, { draws: 400 });
ok("bootstrap: identical sides → diff 0, interval at 0", !!same && same.diff === 0 && same.lo === 0 && same.hi === 0, same);
const shifted = pairedBootstrap(xs.length, (idx, side) => idx.reduce((s, i) => s + xs[i] + (side === "cand" ? 5 : 0), 0) / idx.length, { draws: 400 });
ok("bootstrap: a constant shift is detected", !!shifted && near(shifted.diff, 5) && shifted.lo > 0, shifted);
const b1 = pairedBootstrap(xs.length, (idx, side) => idx.reduce((s, i) => s + (side === "cand" ? xs[i] * 1.1 : xs[i]), 0) / idx.length, { draws: 300, seed: 3 });
const b2 = pairedBootstrap(xs.length, (idx, side) => idx.reduce((s, i) => s + (side === "cand" ? xs[i] * 1.1 : xs[i]), 0) / idx.length, { draws: 300, seed: 3 });
ok("bootstrap: same seed, same interval", JSON.stringify(b1) === JSON.stringify(b2));

// ── golden metrics ─────────────────────────────────────────────────────────
const PIN = "gemini/demo-flash";
const L = (refFit: number | null, refMustAllMet: boolean | null, companyAdvance: 0 | 1 | null = null): GoldenLabels => ({ refFit, refMustAllMet, companyAdvance });
const P = (id: string, job: string, domainScore: number, o: Partial<GoldenPrediction> = {}): GoldenPrediction => ({
  id,
  job,
  status: "screened",
  domainScore,
  rankScore: domainScore,
  meetsMandatory: true,
  shortlisted: domainScore >= MIN_DOMAIN_SCORE,
  scoredBy: PIN,
  ms: 10_000,
  costUsd: 0.002,
  ...o,
});
const set: GoldenRow[] = [
  { labels: L(5, true, 1), pred: P("g1", "J1", 92) },
  { labels: L(4, true, 1), pred: P("g2", "J1", 80) },
  { labels: L(2, false, 0), pred: P("g3", "J1", 60, { meetsMandatory: false }) },
  { labels: L(1, false, 0), pred: P("g4", "J1", 30, { meetsMandatory: false }) },
  { labels: L(4, true, 0), pred: P("g5", "J2", 75) },
  { labels: L(3, true, 1), pred: P("g6", "J2", 50, { scoredBy: "openai/demo-mini" }) },
  { labels: L(null, null, null), pred: P("g7", "J2", 0, { status: "failed", domainScore: null, rankScore: null, meetsMandatory: null, shortlisted: false }) },
  { labels: L(2, false, null), pred: P("g8", "J2", 0, { status: "invalid", domainScore: null, rankScore: null, meetsMandatory: null, shortlisted: false }) },
];
const m = computeGoldenMetrics(set, PIN);
ok("metrics: counts", m.n === 8 && m.screened === 6, m);
ok("metrics: precision = fit≥4 among picks (3 of 4)", near(m.precision, 3 / 4), m.precision);
ok("metrics: recall = picks among fit≥4 (3 of 3)", near(m.recall, 1), m.recall);
ok("metrics: weak picks = fit≤2 among picks (1 of 4)", near(m.weakPickShare, 1 / 4), m.weakPickShare);
ok("metrics: fail rate ignores 'not a résumé' (1 of 7)", near(m.failRate, 1 / 7), m.failRate);
ok("metrics: fallback share (1 of 6)", near(m.fallbackShare, 1 / 6), m.fallbackShare);
ok("metrics: kappa mandatory = 1 here", near(m.kappaMandatory, 1), m.kappaMandatory);
ok("metrics: AUC vs fit≥4 within job", near(m.aucRefFit, 1), m.aucRefFit);
// J1: advanced 92, 80 vs rejected 60, 30 → 1; J2: advanced 50 vs rejected 75 → 0; pooled 4 of 5 pairs.
ok("metrics: AUC vs company within job", near(m.aucCompany, 4 / 5), m.aucCompany);
ok("metrics: cost per screened résumé", near(m.costPerResume, 0.002));
ok("metrics: median seconds", near(m.secondsPerResume, 10));
ok("metrics: single metric on a subset", near(metricOn(set.slice(0, 4), "precision", PIN), 2 / 3));
ok("calibration: rising is monotonic", calibrationMonotonic([{ band: "a", n: 5, meanRefFit: 1.5 }, { band: "b", n: 9, meanRefFit: 3 }, { band: "c", n: 2, meanRefFit: 1 }]));
ok("calibration: a fall is caught", !calibrationMonotonic([{ band: "a", n: 5, meanRefFit: 3 }, { band: "b", n: 9, meanRefFit: 2 }]));

// The gate on a larger made-up set: 12 jobs × 12 résumés, domain score tracking the reference fit.
const rng = seededRandom(99);
const goldenItems: { id: string; labels: GoldenLabels }[] = [];
const basePreds: GoldenPrediction[] = [];
for (let j = 0; j < 12; j++) {
  for (let k = 0; k < 12; k++) {
    const id = `x${j}-${k}`;
    const fit = 1 + Math.floor(rng() * 5);
    const score = Math.max(0, Math.min(100, fit * 18 + Math.floor(rng() * 14) - 7));
    goldenItems.push({ id, labels: L(fit, fit >= 3, fit >= 4 ? 1 : 0) });
    basePreds.push(P(id, `J${j}`, score, { meetsMandatory: fit >= 3, shortlisted: score >= MIN_DOMAIN_SCORE }));
  }
}
const T: Thresholds = {
  maxDrop: { aucRefFit: 0.03, spearmanRefFit: 0.03, aucCompany: 0.05, kappaMandatory: 0.05, precision: 0.05, recall: 0.05, weakPickShare: 0.03, failRate: 0.02, fallbackShare: 0.05 },
  limits: { aucRefFit: 0.7, failRate: 0.05 },
  calibration: true,
};
const pins = { base: PIN, cand: PIN };
const same2 = gate(goldenItems, basePreds, basePreds, pins, T, { draws: 300 });
ok("gate: identical runs pass", same2.pass, same2.checks.filter((c) => !c.ok));
const shuffled = basePreds.map((p) => ({ ...p, rankScore: Math.floor(rng() * 100), domainScore: Math.floor(rng() * 100) }));
const broke = gate(goldenItems, basePreds, shuffled, pins, T, { draws: 300 });
ok("gate: a random ranking fails on AUC", !broke.pass && broke.checks.some((c) => c.metric === "aucRefFit" && !c.ok), broke.checks.filter((c) => !c.ok).map((c) => c.metric));
const nudged = basePreds.map((p, i) => (i % 37 === 0 ? { ...p, rankScore: (p.rankScore ?? 0) - 3 } : p));
const tiny = gate(goldenItems, basePreds, nudged, pins, T, { draws: 300 });
ok("gate: a tiny change within tolerance passes", tiny.pass, tiny.checks.filter((c) => !c.ok));
const failing = basePreds.map((p, i) => (i % 8 === 0 ? { ...p, status: "failed" as const, domainScore: null, rankScore: null, meetsMandatory: null, shortlisted: false } : p));
const fl = gate(goldenItems, basePreds, failing, pins, T, { draws: 300 });
ok("gate: failures above the limit fail", !fl.pass && fl.checks.some((c) => c.metric === "failRate" && !c.ok), fl.checks.filter((c) => !c.ok).map((c) => c.metric));
const first = gate(goldenItems, null, basePreds, pins, T);
ok("gate: first run (no baseline) checks limits only", first.pass && first.baseMetrics === null);

// Stability between two runs on the same résumés.
const st0 = stability(basePreds, basePreds);
ok("stability: a run against itself never flips", st0.n === basePreds.length && st0.shortlistFlips === 0 && st0.mandatoryFlips === 0 && near(st0.scoreSpearman, 1) && st0.meanAbsScoreChange === 0, st0);
const moved = basePreds.map((p, i) => (i < 10 ? { ...p, shortlisted: !p.shortlisted, meetsMandatory: !p.meetsMandatory, domainScore: (p.domainScore ?? 0) + 4 } : p));
const st1 = stability(basePreds, moved);
ok("stability: flips and score change counted", st1.shortlistFlips === 10 && st1.mandatoryFlips === 10 && near(st1.shortlistFlipRate, 10 / basePreds.length) && near(st1.meanAbsScoreChange, 40 / basePreds.length), st1);
const partial = stability(basePreds, basePreds.slice(0, 5).map((p, i) => (i === 0 ? { ...p, status: "failed" as const } : p)));
ok("stability: only résumés screened in both runs are paired", partial.n === 4, partial);

// ── ranking (the production decision) ──────────────────────────────────────
const C = (id: string, o: Partial<DomainCandidate> = {}): DomainCandidate =>
  ({
    id,
    name: `${id} Demo`,
    resumeUrl: "",
    domainScore: 70,
    meetsMandatory: true,
    coreSkills: [],
    evidence: "",
    hasDomainExperience: false,
    experience: "",
    presentationScore: 0,
    presentationNotes: "",
    githubStatus: "off",
    githubScore: 0,
    githubMatches: 0,
    githubTechs: [],
    githubTopRepos: [],
    githubNote: "",
    githubCommits2y: 0,
    leetcodeSolved: 0,
    scoredBy: PIN,
    ...o,
  }) as unknown as DomainCandidate;
const opts: RankOptions = {
  gates: { mandatoryActive: true, requireExperience: false, minLeetcode: 0, minCommits: 0, checkPresentation: false, minPresentation: 0 } as RankOptions["gates"],
  useGithub: false,
  checkPresentation: false,
  useDsa: false,
  internalFirst: false,
  limitToTopN: true,
  topN: 2,
};
const pool = [C("a", { domainScore: 62 }), C("b", { domainScore: 90 }), C("c", { domainScore: 40 }), C("d", { domainScore: 88, meetsMandatory: false }), C("e", { domainScore: 75 })];
const r = rankCandidates(pool, opts);
ok("ranking: bar and mandatory gate drop c and d", r.matches.map((c) => c.id).join() === "b,e,a", r.matches.map((c) => c.id));
ok("ranking: top 2", r.ranked.map((c) => c.id).join() === "b,e");
ok("ranking: the mandatory gate is counted", r.excluded.mandatory === 1 && r.excluded.experience === 0, r.excluded);
const outs = rankedOutcomes(r, opts);
ok("outcomes: every candidate once", outs.length === 5 && new Set(outs.map((o) => o.id)).size === 5);
ok("outcomes: shortlist ranks 1–2", outs[0].id === "b" && outs[0].rank === 1 && outs[0].shortlisted && outs[1].rank === 2);
ok("outcomes: cleared but outside the top", outs[2].id === "a" && outs[2].rank === 3 && !outs[2].shortlisted && /outside the top 2/.test(outs[2].outcomeReason), outs[2]);
ok("outcomes: dropped have rank 0 and a reason", outs.slice(3).every((o) => o.rank === 0 && o.outcomeReason.length > 0));
ok("outcomes: the bar's reason names the bar", outs.some((o) => o.id === "c" && o.outcomeReason.includes(`${MIN_DOMAIN_SCORE} bar`)));
const unlimited = rankCandidates(pool, { ...opts, limitToTopN: false });
ok("ranking: no top-N cut keeps everyone who cleared", unlimited.ranked.length === 3);

console.log(`golden-eval selftest: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
