/**
 * Domain Shortlisting — one model per run (2026-12-06 evals, fix 7). When the main model's quota runs
 * out, the judge falls back to another model (9% of rows in November), and scores from different
 * models aren't on the same scale — which matters most around the shortlist's cut. After the main
 * pass, the candidates a fallback model scored whose result could still change (domain fit within
 * PIN_MARGIN of the bar or above) are re-scored with the run's main model. Pure; tested in
 * scripts/screening-ledger-selftest.ts.
 */

/** How far below the bar a fallback score can be and still be worth re-scoring. */
export const PIN_MARGIN = 20;
/** At most this many re-scores per run (free-tier quotas). */
export const PIN_LIMIT = 120;

/** First-choice providers, best first: the run's main model is the commonest model of the best provider used. */
const PROVIDER_ORDER = ["anthropic", "gemini", "openai"];

const providerOf = (scoredBy: string) => scoredBy.split("/")[0]?.toLowerCase() ?? "";

/** The model the run should be pinned to: the commonest model of the most preferred provider that scored anyone. */
export function mainModel(scoredBy: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const s of scoredBy) if (s) counts.set(s, (counts.get(s) ?? 0) + 1);
  if (!counts.size) return "";
  const best = (list: [string, number][]) => list.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "";
  for (const p of PROVIDER_ORDER) {
    const of = [...counts.entries()].filter(([s]) => providerOf(s) === p);
    if (of.length) return best(of);
  }
  return best([...counts.entries()]);
}

/** "gemini/gemini-3.6-flash" → "gemini:gemini-3.6-flash" (the judge's chain format); "" when it isn't one. */
export function chainFor(scoredBy: string): string {
  const m = /^(gemini|anthropic|openai|mistral|groq)\/([A-Za-z0-9._-]{1,60})$/.exec(scoredBy.trim());
  return m ? `${m[1]}:${m[2]}` : "";
}

/** A chain the analyze route accepts from the browser: exactly one known provider:model. */
export const PINNED_CHAIN = /^(gemini|anthropic|openai|mistral|groq):[A-Za-z0-9._-]{1,60}$/;

export interface PinPlan<T> {
  /** The run's main model ("" = nothing scored). */
  main: string;
  /** The judge chain that pins it ("" when the main model can't be named as a chain). */
  chain: string;
  /** Who to re-score, strongest first. */
  targets: T[];
  /** Fallback-scored candidates left as they are (too far below the bar, or over the limit). */
  left: number;
}

/** Which fallback-scored candidates to re-score with the main model. O(n log n). */
export function pinPlan<T extends { scoredBy?: string; domainScore: number }>(candidates: readonly T[], bar: number, limit = PIN_LIMIT): PinPlan<T> {
  const main = mainModel(candidates.map((c) => c.scoredBy ?? ""));
  const chain = main ? chainFor(main) : "";
  const fallback = candidates.filter((c) => c.scoredBy && c.scoredBy !== main);
  if (!chain) return { main, chain, targets: [], left: fallback.length };
  const eligible = fallback.filter((c) => c.domainScore >= bar - PIN_MARGIN).sort((a, b) => b.domainScore - a.domainScore);
  const targets = eligible.slice(0, Math.max(0, limit));
  return { main, chain, targets, left: fallback.length - targets.length };
}
