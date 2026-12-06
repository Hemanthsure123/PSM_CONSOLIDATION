import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which feature an LLM call belongs to, carried through async calls (AsyncLocalStorage), so the usage
 * meter and the paid-key policy know it without every function passing it down.
 *
 * automation: unattended server work (screening jobs, sheet automation, suggestions, prep / RSA /
 * feedback documents, call summaries). The paid Gemini key is tried FIRST for it (the user's rule,
 * 2026-12-05: "automation first, capped"); everywhere else the free keys come first and the paid key
 * is only the overflow.
 */
export interface LlmContext {
  feature: string;
  automation: boolean;
  /** Allow Pro-class models on the paid key (several times Flash's price). Off unless a feature asks. */
  allowPaidPro?: boolean;
  /** Adds up every call made inside it (tokens, list cost) — one request's usage (collectLlmUsage). */
  collector?: UsageTally;
}

/** Tokens and list cost (USD) of the calls made inside one collectLlmUsage(). */
export interface UsageTally {
  calls: number;
  failures: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  inputCostUsd: number;
  outputCostUsd: number;
  /** "provider/model" of each successful call, in order. */
  models: string[];
}

export const emptyTally = (): UsageTally => ({
  calls: 0,
  failures: 0,
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  inputCostUsd: 0,
  outputCostUsd: 0,
  models: [],
});

/**
 * Runs [fn] with a fresh usage tally (keeping the surrounding feature / automation flags). The
 * tally is filled by the usage meter as calls finish, so it is readable even when [fn] is
 * abandoned on a timeout.
 */
export function collectLlmUsage<T>(fn: () => Promise<T>): { tally: UsageTally; done: Promise<T> } {
  const tally = emptyTally();
  const outer = store.getStore();
  // No surrounding context: feature "" keeps each call's own label (llmFeature) and automation off.
  const done = store.run({ ...(outer ?? { feature: "", automation: false }), collector: tally }, fn);
  return { tally, done };
}

const g = globalThis as unknown as {
  __llmContext?: AsyncLocalStorage<LlmContext>;
};
const store = (g.__llmContext ??= new AsyncLocalStorage<LlmContext>());

export function withLlmContext<T>(ctx: LlmContext, fn: () => Promise<T>): Promise<T> {
  return store.run(ctx, fn);
}

/** Runs [fn] as unattended automation for [feature]. */
export function asAutomation<T>(feature: string, fn: () => Promise<T>): Promise<T> {
  return store.run({ feature, automation: true }, fn);
}

export function llmContext(): LlmContext | undefined {
  return store.getStore();
}

/** The feature a call is metered under: the surrounding context wins, then the call's own label. */
export function llmFeature(own?: string): string {
  // "" = a context that only collects usage (collectLlmUsage): the call's own label still wins.
  return (store.getStore()?.feature || own || "other").slice(0, 60);
}
