/**
 * Screening accuracy from the screening history (automation.screening_evaluation, migration 027): did
 * the app's shortlist match what PSM sent, and did the company advance what was sent? Pure; the API
 * (/api/evals/screening) reads the rows, the Domain page shows the result. Definitions and targets
 * follow the 2026-12-06 eval report (Downloads/psm-evals/report.md):
 *  - pass rate (A): sent candidates the company moved past its first filter, of those it decided on;
 *    target ≥ 50%;
 *  - ranking AUC (B): inside one run, how often an advanced send has a higher rank score than a
 *    rejected one (0.5 = chance); target ≥ 0.70;
 *  - agreement (E): app shortlist ∩ sent ÷ app shortlist (precision) and ÷ sent (recall); ≥ 70%;
 *  - calibration (F): pass rate by domain-score band should rise with the band;
 *  - fallback share (H2): scored by a model other than the run's main one; ≤ 5%;
 *  - cost and time per résumé (H4/H5).
 * No names or phone numbers go in or out: rows carry scores and decisions only.
 */

export interface EvalResultRow {
  runId: string;
  status: string;
  rank: number | null;
  rankScore: number | null;
  domainScore: number | null;
  meetsMandatory: boolean | null;
  shortlisted: boolean;
  scoredBy: string;
  costUsd: number;
  screenMs: number;
  psmSelected: boolean | null;
  passedScreening: boolean | null;
  decision: string;
}

export interface EvalRunRow {
  id: string;
  source: "web" | "automation";
  company: string;
  role: string;
  runName: string;
  batchNo: number | null;
  runDay: string;
  runBy: string;
  screened: number;
  shortlisted: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  runMs: number;
  internalFirst: boolean | null;
}

export type Verdict = "good" | "needs work" | "too few" | "no data";

export interface Metric {
  /** 0–1 for rates and AUC; USD / ms for cost and time. */
  value: number | null;
  /** How many cases (pairs for AUC) it rests on. */
  n: number;
  /** 95% Wilson interval for rates. */
  ci?: [number, number];
  target?: string;
  verdict: Verdict;
}

export interface RunEval extends EvalRunRow {
  sent: number;
  sentShortlisted: number;
  decided: number;
  passed: number;
  passRate: number | null;
  auc: number | null;
  aucPairs: number;
  costPerResume: number | null;
  fallbackShare: number | null;
}

export interface ScreeningEvals {
  runs: RunEval[];
  summary: {
    runs: number;
    screened: number;
    shortlisted: number;
    sent: number;
    decided: number;
    passRate: Metric;
    passRateAppPicks: Metric;
    passRateHumanAdded: Metric;
    precision: Metric;
    recall: Metric;
    aucRankScore: Metric;
    aucDomainScore: Metric;
    calibration: { band: string; passed: number; decided: number; rate: number | null }[];
    mandatoryPass: { meets: Metric; misses: Metric };
    fallbackShare: Metric;
    costPerResume: Metric;
    msPerResume: Metric;
    totalCostUsd: number;
    totalInputTokens: number;
    totalOutputTokens: number;
  };
}

/** 95% Wilson score interval. */
export function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - m) / d), Math.min(1, (c + m) / d)];
}

const MIN_N = 10;

function rate(k: number, n: number, target: number, targetText: string, higherIsBetter = true): Metric {
  if (!n) return { value: null, n, target: targetText, verdict: "no data" };
  const v = k / n;
  const verdict: Verdict = n < MIN_N ? "too few" : (higherIsBetter ? v >= target : v <= target) ? "good" : "needs work";
  return { value: v, n, ci: wilson(k, n), target: targetText, verdict };
}

/** Within-group AUC: P(score of a positive > score of a negative), ties count half. */
export function groupedAuc(items: { group: string; score: number | null; positive: boolean }[]): { auc: number | null; pairs: number } {
  const groups = new Map<string, { pos: number[]; neg: number[] }>();
  for (const it of items) {
    if (it.score === null || !Number.isFinite(it.score)) continue;
    const g = groups.get(it.group) ?? { pos: [], neg: [] };
    (it.positive ? g.pos : g.neg).push(it.score);
    groups.set(it.group, g);
  }
  let wins = 0;
  let pairs = 0;
  for (const { pos, neg } of groups.values()) {
    for (const p of pos) {
      for (const n of neg) {
        pairs++;
        wins += p > n ? 1 : p === n ? 0.5 : 0;
      }
    }
  }
  return { auc: pairs ? wins / pairs : null, pairs };
}

const aucMetric = (r: { auc: number | null; pairs: number }): Metric => ({
  value: r.auc,
  n: r.pairs,
  target: "≥ 0.70",
  verdict: r.auc === null ? "no data" : r.pairs < MIN_N ? "too few" : r.auc >= 0.7 ? "good" : "needs work",
});

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The model most of a run's rows were scored by. */
function mainModel(rows: EvalResultRow[]): string {
  const count = new Map<string, number>();
  for (const r of rows) if (r.scoredBy) count.set(r.scoredBy, (count.get(r.scoredBy) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

const BANDS: { band: string; lo: number; hi: number }[] = [
  { band: "Below 70", lo: -1, hi: 70 },
  { band: "70–84", lo: 70, hi: 85 },
  { band: "85–100", lo: 85, hi: 101 },
];

export function computeScreeningEvals(runs: EvalRunRow[], results: EvalResultRow[]): ScreeningEvals {
  const byRun = new Map<string, EvalResultRow[]>();
  for (const r of results) {
    const list = byRun.get(r.runId) ?? [];
    list.push(r);
    byRun.set(r.runId, list);
  }
  const sentOf = (r: EvalResultRow) => r.psmSelected === true;
  const decidedSend = (r: EvalResultRow) => sentOf(r) && r.passedScreening !== null;

  let fallbackRows = 0;
  let scoredRows = 0;
  const runEvals: RunEval[] = runs.map((run) => {
    const rows = byRun.get(run.id) ?? [];
    const scored = rows.filter((r) => r.status === "screened" && r.scoredBy);
    const main = mainModel(scored);
    const fallback = scored.filter((r) => r.scoredBy !== main).length;
    fallbackRows += fallback;
    scoredRows += scored.length;
    const sent = rows.filter(sentOf);
    const decided = rows.filter(decidedSend);
    const passed = decided.filter((r) => r.passedScreening === true).length;
    const auc = groupedAuc(decided.map((r) => ({ group: run.id, score: r.rankScore, positive: r.passedScreening === true })));
    return {
      ...run,
      sent: sent.length,
      sentShortlisted: sent.filter((r) => r.shortlisted).length,
      decided: decided.length,
      passed,
      passRate: decided.length ? passed / decided.length : null,
      auc: auc.auc,
      aucPairs: auc.pairs,
      costPerResume: run.screened ? run.costUsd / run.screened : null,
      fallbackShare: scored.length ? fallback / scored.length : null,
    };
  });

  const known = new Set(runs.map((r) => r.id));
  const rows = results.filter((r) => known.has(r.runId));
  const decided = rows.filter(decidedSend);
  const passedN = decided.filter((r) => r.passedScreening === true).length;
  const picks = decided.filter((r) => r.shortlisted);
  const added = decided.filter((r) => !r.shortlisted);
  // Agreement only over runs where we know who was sent (at least one send recorded).
  const sentRuns = new Set(rows.filter(sentOf).map((r) => r.runId));
  const inSentRuns = rows.filter((r) => sentRuns.has(r.runId));
  const appPicks = inSentRuns.filter((r) => r.shortlisted);
  const sentScored = inSentRuns.filter((r) => sentOf(r) && r.status === "screened");
  const overlap = inSentRuns.filter((r) => r.shortlisted && sentOf(r)).length;
  const meets = decided.filter((r) => r.meetsMandatory === true);
  const misses = decided.filter((r) => r.meetsMandatory === false);
  const screened = runs.reduce((s, r) => s + r.screened, 0);
  const totalCost = runs.reduce((s, r) => s + r.costUsd, 0);
  const ms = rows.filter((r) => r.status === "screened" && r.screenMs > 0).map((r) => r.screenMs);
  const msMedian = median(ms);

  return {
    runs: runEvals,
    summary: {
      runs: runs.length,
      screened,
      shortlisted: runs.reduce((s, r) => s + r.shortlisted, 0),
      sent: rows.filter(sentOf).length,
      decided: decided.length,
      passRate: rate(passedN, decided.length, 0.5, "≥ 50%"),
      passRateAppPicks: rate(picks.filter((r) => r.passedScreening).length, picks.length, 0.5, "≥ 50%"),
      passRateHumanAdded: rate(added.filter((r) => r.passedScreening).length, added.length, 0.5, "≥ 50%"),
      precision: rate(overlap, appPicks.length, 0.7, "≥ 70%"),
      recall: rate(overlap, sentScored.length, 0.7, "≥ 70%"),
      aucRankScore: aucMetric(groupedAuc(decided.map((r) => ({ group: r.runId, score: r.rankScore, positive: r.passedScreening === true })))),
      aucDomainScore: aucMetric(groupedAuc(decided.map((r) => ({ group: r.runId, score: r.domainScore, positive: r.passedScreening === true })))),
      calibration: BANDS.map((b) => {
        const inBand = decided.filter((r) => r.domainScore !== null && r.domainScore >= b.lo && r.domainScore < b.hi);
        const p = inBand.filter((r) => r.passedScreening === true).length;
        return { band: b.band, passed: p, decided: inBand.length, rate: inBand.length ? p / inBand.length : null };
      }),
      mandatoryPass: {
        meets: rate(meets.filter((r) => r.passedScreening).length, meets.length, 0.5, "≥ 50%"),
        misses: rate(misses.filter((r) => r.passedScreening).length, misses.length, 0.5, "≥ 50%"),
      },
      fallbackShare: rate(fallbackRows, scoredRows, 0.05, "≤ 5%", false),
      costPerResume: { value: screened ? totalCost / screened : null, n: screened, verdict: screened ? "good" : "no data" },
      msPerResume: { value: msMedian, n: ms.length, verdict: ms.length ? "good" : "no data" },
      totalCostUsd: totalCost,
      totalInputTokens: runs.reduce((s, r) => s + r.inputTokens, 0),
      totalOutputTokens: runs.reduce((s, r) => s + r.outputTokens, 0),
    },
  };
}
