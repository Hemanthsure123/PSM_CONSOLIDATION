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
  return (store.getStore()?.feature ?? own ?? "other").slice(0, 60);
}
