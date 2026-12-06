/**
 * Small, exact statistics for the screening evals (pure, client-safe, no dependencies).
 *  - AUC by rank sums (Mann–Whitney U with midranks): O(n log n), and identical to counting every positive/negative pair
 *    with ties as ½ — the definition the ledger evals and the eval report use.
 *  - Spearman's ρ (Pearson on midranks), Cohen's κ for two binary raters.
 *  - A seeded PRNG and a paired bootstrap, so a gate decision is reproducible run to run.
 */

/** Midranks (1-based; tied values share the mean of their ranks), in the input's order. */
export function midranks(xs: number[]): number[] {
  const idx = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const ranks = new Array<number>(xs.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && xs[idx[j + 1]] === xs[idx[i]]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]] = r;
    i = j + 1;
  }
  return ranks;
}

/** AUC of one group: P(score of a positive > score of a negative), ties ½. Null when a class is empty. */
export function auc(pos: number[], neg: number[]): number | null {
  if (!pos.length || !neg.length) return null;
  const ranks = midranks([...pos, ...neg]);
  let rPos = 0;
  for (let i = 0; i < pos.length; i++) rPos += ranks[i];
  const u = rPos - (pos.length * (pos.length + 1)) / 2;
  return u / (pos.length * neg.length);
}

/**
 * AUC within groups (e.g. within one job: a company compares its own applicants), pooled over every within-group
 * positive/negative pair. Rows without a finite score are skipped.
 */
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
    const a = auc(pos, neg);
    if (a === null) continue;
    const n = pos.length * neg.length;
    wins += a * n;
    pairs += n;
  }
  return { auc: pairs ? wins / pairs : null, pairs };
}

/** Spearman's ρ over pairs with both values finite; null under 3 pairs or when either side is constant. */
export function spearman(xs: (number | null)[], ys: (number | null)[]): number | null {
  const a: number[] = [];
  const b: number[] = [];
  for (let i = 0; i < Math.min(xs.length, ys.length); i++) {
    const x = xs[i];
    const y = ys[i];
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    a.push(x);
    b.push(y);
  }
  if (a.length < 3) return null;
  const ra = midranks(a);
  const rb = midranks(b);
  const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
  const ma = mean(ra);
  const mb = mean(rb);
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < ra.length; i++) {
    sab += (ra[i] - ma) * (rb[i] - mb);
    saa += (ra[i] - ma) ** 2;
    sbb += (rb[i] - mb) ** 2;
  }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : null;
}

/** Cohen's κ for two binary raters over pairs where both said something; null when there are none or chance is 1. */
export function cohenKappa(a: (boolean | null)[], b: (boolean | null)[]): number | null {
  let n = 0;
  let agree = 0;
  let aYes = 0;
  let bYes = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === null || b[i] === null) continue;
    n++;
    if (a[i] === b[i]) agree++;
    if (a[i]) aYes++;
    if (b[i]) bYes++;
  }
  if (!n) return null;
  const po = agree / n;
  const pe = (aYes / n) * (bYes / n) + (1 - aYes / n) * (1 - bYes / n);
  return pe === 1 ? null : (po - pe) / (1 - pe);
}

/** mulberry32: a tiny, fast, seeded PRNG in [0, 1). */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired bootstrap of a difference: resample the same item indices for both sides B times and return the observed
 * difference and its central (1 − alpha) interval. `stat(indices, side)` computes the statistic on those items.
 * Draws where either side is null are skipped; null when fewer than half the draws were usable.
 */
export function pairedBootstrap(
  n: number,
  stat: (indices: number[], side: "base" | "cand") => number | null,
  opts: { draws?: number; seed?: number; alpha?: number } = {},
): { diff: number; lo: number; hi: number } | null {
  const all = Array.from({ length: n }, (_, i) => i);
  const b0 = stat(all, "base");
  const c0 = stat(all, "cand");
  if (b0 === null || c0 === null || !n) return null;
  const draws = opts.draws ?? 1000;
  const alpha = opts.alpha ?? 0.1;
  const rand = seededRandom(opts.seed ?? 20261207);
  const diffs: number[] = [];
  const idx = new Array<number>(n);
  for (let d = 0; d < draws; d++) {
    for (let i = 0; i < n; i++) idx[i] = Math.floor(rand() * n);
    const b = stat(idx, "base");
    const c = stat(idx, "cand");
    if (b === null || c === null) continue;
    diffs.push(c - b);
  }
  if (diffs.length < draws / 2) return null;
  diffs.sort((x, y) => x - y);
  const at = (q: number) => diffs[Math.min(diffs.length - 1, Math.max(0, Math.floor(q * diffs.length)))];
  return { diff: c0 - b0, lo: at(alpha / 2), hi: at(1 - alpha / 2) };
}
