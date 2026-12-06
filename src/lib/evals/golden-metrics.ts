import { cohenKappa, groupedAuc, pairedBootstrap, spearman } from "@/lib/evals/stats";

/**
 * The golden-set regression gate (scripts/eval-golden.ts): the screening pipeline is run on a frozen, labelled set of
 * résumés and scored against two references — what the company decided, and a careful reference read (fit 1–5, every
 * must-have shown in work). A change to the prompt, the model or the ranking may ship only when no metric drops by more
 * than its tolerance with the drop being statistically real (paired bootstrap), and every floor still holds.
 * Pure and client-safe; the set itself (real résumés) never enters this repository.
 */

export interface GoldenLabels {
  /** Reference read: fit 1 (weak) … 5 (excellent) for this job; null = not read. */
  refFit: number | null;
  /** Reference read: every must-have shown in a project / internship / job. */
  refMustAllMet: boolean | null;
  /** Company moved the person past its first filter (1) or not (0); null = no decision / not sent. */
  companyAdvance: 0 | 1 | null;
}

export interface GoldenPrediction {
  id: string;
  job: string;
  status: "screened" | "invalid" | "failed";
  domainScore: number | null;
  rankScore: number | null;
  meetsMandatory: boolean | null;
  /** Cleared the bar and every gate (the shortlist before any top-N cut). */
  shortlisted: boolean;
  scoredBy: string;
  ms: number;
  costUsd: number;
}

export interface GoldenRow {
  labels: GoldenLabels;
  pred: GoldenPrediction;
}

export const METRICS = {
  aucRefFit: { label: "AUC vs reference fit ≥ 4 (within job)", higherIsBetter: true },
  spearmanRefFit: { label: "Spearman ρ: domain score vs reference fit", higherIsBetter: true },
  aucCompany: { label: "AUC vs company advance (within job)", higherIsBetter: true },
  kappaMandatory: { label: "κ: meets mandatory vs reference (all must-haves in work)", higherIsBetter: true },
  precision: { label: "Shortlist precision (reference fit ≥ 4)", higherIsBetter: true },
  recall: { label: "Shortlist recall (reference fit ≥ 4)", higherIsBetter: true },
  weakPickShare: { label: "Shortlisted with reference fit ≤ 2", higherIsBetter: false },
  failRate: { label: "Résumés not screened (error)", higherIsBetter: false },
  fallbackShare: { label: "Scored by a model other than the pinned one", higherIsBetter: false },
  costPerResume: { label: "Cost per résumé (USD)", higherIsBetter: false },
  secondsPerResume: { label: "Median seconds per résumé", higherIsBetter: false },
} as const;
export type MetricKey = keyof typeof METRICS;
export type GoldenMetrics = Record<MetricKey, number | null> & { n: number; screened: number; calibration: CalibrationBand[] };

export interface CalibrationBand {
  band: string;
  n: number;
  meanRefFit: number | null;
}

const BANDS: [string, number, number][] = [
  ["0–54", 0, 54],
  ["55–69", 55, 69],
  ["70–84", 70, 84],
  ["85–100", 85, 100],
];

const share = (k: number, n: number): number | null => (n ? k / n : null);
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** One metric on a subset of rows (the bootstrap calls this with resampled indices). */
export function metricOn(rows: GoldenRow[], key: MetricKey, pinned: string): number | null {
  const screened = rows.filter((r) => r.pred.status === "screened");
  const read = screened.filter((r) => r.labels.refFit !== null);
  switch (key) {
    case "aucRefFit":
      return groupedAuc(read.map((r) => ({ group: r.pred.job, score: r.pred.rankScore, positive: (r.labels.refFit ?? 0) >= 4 }))).auc;
    case "spearmanRefFit":
      return spearman(
        read.map((r) => r.pred.domainScore),
        read.map((r) => r.labels.refFit),
      );
    case "aucCompany":
      return groupedAuc(
        screened.filter((r) => r.labels.companyAdvance !== null).map((r) => ({ group: r.pred.job, score: r.pred.rankScore, positive: r.labels.companyAdvance === 1 })),
      ).auc;
    case "kappaMandatory":
      return cohenKappa(
        screened.map((r) => r.pred.meetsMandatory),
        screened.map((r) => r.labels.refMustAllMet),
      );
    case "precision": {
      const picks = read.filter((r) => r.pred.shortlisted);
      return share(picks.filter((r) => (r.labels.refFit ?? 0) >= 4).length, picks.length);
    }
    case "recall": {
      const strong = read.filter((r) => (r.labels.refFit ?? 0) >= 4);
      return share(strong.filter((r) => r.pred.shortlisted).length, strong.length);
    }
    case "weakPickShare": {
      const picks = read.filter((r) => r.pred.shortlisted);
      return share(picks.filter((r) => (r.labels.refFit ?? 5) <= 2).length, picks.length);
    }
    case "failRate": {
      const tried = rows.filter((r) => r.pred.status !== "invalid");
      return share(tried.filter((r) => r.pred.status === "failed").length, tried.length);
    }
    case "fallbackShare":
      return share(screened.filter((r) => r.pred.scoredBy && r.pred.scoredBy !== pinned).length, screened.length);
    case "costPerResume":
      return screened.length ? screened.reduce((s, r) => s + r.pred.costUsd, 0) / screened.length : null;
    case "secondsPerResume": {
      const m = median(screened.map((r) => r.pred.ms));
      return m === null ? null : m / 1000;
    }
  }
}

export function computeGoldenMetrics(rows: GoldenRow[], pinned: string): GoldenMetrics {
  const out = { n: rows.length, screened: rows.filter((r) => r.pred.status === "screened").length } as GoldenMetrics;
  for (const key of Object.keys(METRICS) as MetricKey[]) out[key] = metricOn(rows, key, pinned);
  out.calibration = BANDS.map(([band, lo, hi]) => {
    const inBand = rows.filter((r) => r.pred.status === "screened" && r.labels.refFit !== null && r.pred.domainScore !== null && r.pred.domainScore >= lo && r.pred.domainScore <= hi);
    return { band, n: inBand.length, meanRefFit: inBand.length ? inBand.reduce((s, r) => s + (r.labels.refFit ?? 0), 0) / inBand.length : null };
  });
  return out;
}

/** Mean reference fit never falls as the domain-score band rises (bands with at least `minN` résumés). */
export function calibrationMonotonic(bands: CalibrationBand[], minN = 5): boolean {
  const used = bands.filter((b) => b.n >= minN && b.meanRefFit !== null);
  return used.every((b, i) => i === 0 || (b.meanRefFit ?? 0) >= (used[i - 1].meanRefFit ?? 0) - 1e-9);
}

/**
 * How stable two runs' verdicts are on the same résumés (both screened): run two identical runs to measure the
 * pipeline's own noise, or a before / after pair to see how much a change moved. Flip rates are the share of
 * résumés whose verdict differs between the runs.
 */
export interface Stability {
  n: number;
  scoreSpearman: number | null;
  meanAbsScoreChange: number | null;
  shortlistFlips: number;
  shortlistFlipRate: number | null;
  mandatoryFlips: number;
  mandatoryFlipRate: number | null;
}

export function stability(a: GoldenPrediction[], b: GoldenPrediction[]): Stability {
  const byId = new Map(b.map((p) => [p.id, p]));
  const pairs = a
    .filter((p) => p.status === "screened")
    .map((p) => [p, byId.get(p.id)] as const)
    .filter((x): x is readonly [GoldenPrediction, GoldenPrediction] => x[1]?.status === "screened");
  const n = pairs.length;
  const scored = pairs.filter(([x, y]) => x.domainScore !== null && y.domainScore !== null);
  const shortlistFlips = pairs.filter(([x, y]) => x.shortlisted !== y.shortlisted).length;
  const mandatoryFlips = pairs.filter(([x, y]) => x.meetsMandatory !== null && y.meetsMandatory !== null && x.meetsMandatory !== y.meetsMandatory).length;
  return {
    n,
    scoreSpearman: spearman(
      scored.map(([x]) => x.domainScore),
      scored.map(([, y]) => y.domainScore),
    ),
    meanAbsScoreChange: scored.length ? scored.reduce((s, [x, y]) => s + Math.abs((x.domainScore ?? 0) - (y.domainScore ?? 0)), 0) / scored.length : null,
    shortlistFlips,
    shortlistFlipRate: share(shortlistFlips, n),
    mandatoryFlips,
    mandatoryFlipRate: share(mandatoryFlips, n),
  };
}

export interface Thresholds {
  /** Largest allowed worsening vs the accepted baseline (absolute units of the metric). */
  maxDrop: Partial<Record<MetricKey, number>>;
  /** Absolute limits: higher-is-better metrics must stay ≥, lower-is-better ≤. */
  limits: Partial<Record<MetricKey, number>>;
  /** Calibration must stay monotonic. */
  calibration: boolean;
}

export interface GateCheck {
  metric: MetricKey | "calibration";
  label: string;
  base: number | null;
  cand: number | null;
  /** Paired bootstrap of cand − base (90% interval). */
  ci: { lo: number; hi: number } | null;
  ok: boolean;
  why: string;
}

/**
 * Pairs a baseline run and a candidate run item by item (same ids) and decides. A metric fails when it breaks its
 * absolute limit, or when it worsened by more than maxDrop AND the bootstrap interval says the worsening is real.
 */
export function gate(
  items: { id: string; labels: GoldenLabels }[],
  base: GoldenPrediction[] | null,
  cand: GoldenPrediction[],
  pinned: { base: string; cand: string },
  t: Thresholds,
  opts: { draws?: number; seed?: number } = {},
): { pass: boolean; checks: GateCheck[]; candMetrics: GoldenMetrics; baseMetrics: GoldenMetrics | null } {
  const byIdC = new Map(cand.map((p) => [p.id, p]));
  const byIdB = new Map((base ?? []).map((p) => [p.id, p]));
  const paired = items.filter((it) => byIdC.has(it.id) && (!base || byIdB.has(it.id)));
  const rowsC: GoldenRow[] = paired.map((it) => ({ labels: it.labels, pred: byIdC.get(it.id)! }));
  const rowsB: GoldenRow[] | null = base ? paired.map((it) => ({ labels: it.labels, pred: byIdB.get(it.id)! })) : null;
  const candMetrics = computeGoldenMetrics(rowsC, pinned.cand);
  const baseMetrics = rowsB ? computeGoldenMetrics(rowsB, pinned.base) : null;

  const checks: GateCheck[] = [];
  for (const key of Object.keys(METRICS) as MetricKey[]) {
    const { label, higherIsBetter } = METRICS[key];
    const c = candMetrics[key];
    const b = baseMetrics ? baseMetrics[key] : null;
    const limit = t.limits[key];
    const maxDrop = t.maxDrop[key];
    const reasons: string[] = [];
    if (limit !== undefined && c !== null && (higherIsBetter ? c < limit : c > limit)) reasons.push(`${higherIsBetter ? "below" : "above"} the limit ${limit}`);
    let ci: GateCheck["ci"] = null;
    if (rowsB && b !== null && c !== null && maxDrop !== undefined) {
      const worse = higherIsBetter ? b - c : c - b;
      if (worse > maxDrop) {
        const boot = pairedBootstrap(
          paired.length,
          (idx, side) =>
            metricOn(
              idx.map((i) => (side === "base" ? rowsB[i] : rowsC[i])),
              key,
              side === "base" ? pinned.base : pinned.cand,
            ),
          opts,
        );
        ci = boot ? { lo: boot.lo, hi: boot.hi } : null;
        // Real worsening: the whole interval of (cand − base) is on the bad side of zero.
        const real = boot ? (higherIsBetter ? boot.hi < 0 : boot.lo > 0) : true;
        if (real) reasons.push(`worse by ${worse.toFixed(3)} (> ${maxDrop})`);
      }
    }
    if (c === null && limit !== undefined) reasons.push("not measurable on this set");
    checks.push({ metric: key, label, base: b, cand: c, ci, ok: !reasons.length, why: reasons.join("; ") });
  }
  if (t.calibration) {
    const ok = calibrationMonotonic(candMetrics.calibration);
    checks.push({ metric: "calibration", label: "Mean reference fit rises with the domain-score band", base: null, cand: null, ci: null, ok, why: ok ? "" : "not monotonic" });
  }
  return { pass: checks.every((c) => c.ok), checks, candMetrics, baseMetrics };
}
