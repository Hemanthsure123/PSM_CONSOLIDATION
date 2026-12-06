/**
 * Tokens, cost and time of one request and of a whole run (pure; shared by the API routes and the
 * browser). Costs are list prices in USD (src/lib/llm/pricing.ts): what the calls would cost on a
 * paid key. Free keys spend nothing; the AI usage view shows what was really paid.
 */

export interface CallUsage {
  /** Successful model calls (a cached judgement makes none). */
  calls: number;
  failures: number;
  inputTokens: number;
  cachedTokens: number;
  /** Answer tokens. */
  outputTokens: number;
  /** Reasoning tokens, billed like output. */
  thinkingTokens: number;
  inputCostUsd: number;
  /** Output + thinking. */
  outputCostUsd: number;
  costUsd: number;
  /** Wall-clock time of the request on the server. */
  ms: number;
  /** "provider/model" of each successful call. */
  models: string[];
}

/** A run's totals: the requests added up, plus how many came from a cache (no model call). */
export interface RunUsage extends CallUsage {
  requests: number;
  /** Requests answered without any model call (cached judgement, cached review). */
  cachedRequests: number;
}

export const ZERO_RUN_USAGE: RunUsage = {
  calls: 0,
  failures: 0,
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  inputCostUsd: 0,
  outputCostUsd: 0,
  costUsd: 0,
  ms: 0,
  models: [],
  requests: 0,
  cachedRequests: 0,
};

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** A route's usage → the reply's `usage` (rounded; bounded model list). */
export function callUsage(
  tally: {
    calls: number;
    failures: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    inputCostUsd: number;
    outputCostUsd: number;
    models: string[];
  },
  ms: number,
): CallUsage {
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  return {
    calls: tally.calls,
    failures: tally.failures,
    inputTokens: tally.inputTokens,
    cachedTokens: tally.cachedTokens,
    outputTokens: tally.outputTokens,
    thinkingTokens: tally.thinkingTokens,
    inputCostUsd: r6(tally.inputCostUsd),
    outputCostUsd: r6(tally.outputCostUsd),
    costUsd: r6(tally.inputCostUsd + tally.outputCostUsd),
    ms: Math.max(0, Math.round(ms)),
    models: tally.models.slice(0, 8),
  };
}

/** Reads a reply's `usage` defensively (absent / malformed → null). */
export function readCallUsage(v: unknown): CallUsage | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return {
    calls: num(o.calls),
    failures: num(o.failures),
    inputTokens: num(o.inputTokens),
    cachedTokens: num(o.cachedTokens),
    outputTokens: num(o.outputTokens),
    thinkingTokens: num(o.thinkingTokens),
    inputCostUsd: num(o.inputCostUsd),
    outputCostUsd: num(o.outputCostUsd),
    costUsd: num(o.costUsd),
    ms: num(o.ms),
    models: Array.isArray(o.models) ? o.models.filter((m): m is string => typeof m === "string").slice(0, 8) : [],
  };
}

/** Adds one request to a run's totals. */
export function addUsage(run: RunUsage, u: CallUsage | null): RunUsage {
  if (!u) return run;
  return {
    calls: run.calls + u.calls,
    failures: run.failures + u.failures,
    inputTokens: run.inputTokens + u.inputTokens,
    cachedTokens: run.cachedTokens + u.cachedTokens,
    outputTokens: run.outputTokens + u.outputTokens,
    thinkingTokens: run.thinkingTokens + u.thinkingTokens,
    inputCostUsd: run.inputCostUsd + u.inputCostUsd,
    outputCostUsd: run.outputCostUsd + u.outputCostUsd,
    costUsd: run.costUsd + u.costUsd,
    ms: run.ms + u.ms,
    models: run.models,
    requests: run.requests + 1,
    cachedRequests: run.cachedRequests + (u.calls === 0 && u.failures === 0 ? 1 : 0),
  };
}

/** "$0.0042", "$1.27" — small amounts keep their significant digits. */
export function formatUsd(n: number): string {
  if (!n) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

/** "12.4k", "1.32M", "860". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** "4 min 12 s", "38 s", "1 h 05 min". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}
