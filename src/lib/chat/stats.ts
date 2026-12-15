import "server-only";
import { createHash } from "node:crypto";
import { istDay, paidBudgetUsd, paidFeatureAllowed } from "@/lib/llm/usage";

/**
 * "Ask the pool" — in-process state: the answer cache (keyed by data version), the chat's daily AI
 * spend (paid key first while under CHAT_DAILY_USD), and a ring buffer of recent question traces for
 * the live metrics endpoint (/api/chat/metrics: p50 / p95 per stage, cache hits, verifier pass rate).
 * Step 1 keeps these in memory only (no migration); a restart clears them.
 */

export interface Trace {
  at: string;
  intent: string;
  fastPath: boolean;
  planCached?: boolean;
  rewritten?: boolean;
  /** Sentences stopped before they were shown. */
  dropped?: number;
  cached: boolean;
  ms: Record<string, number>;
  calls: number;
  rows: number;
  verified: boolean | null;
  unsupported: number;
  costUsd: number;
  model?: string;
  error?: string;
  feedback?: "up" | "down";
  id: string;
}

interface State {
  cache: Map<string, { at: number; events: unknown[] }>;
  plans: Map<string, { at: number; plan: unknown }>;
  traces: Trace[];
  spend: { day: string; usd: number };
}

const g = globalThis as unknown as { __chatState?: State };
const state = (): State => (g.__chatState ??= { cache: new Map(), plans: new Map(), traces: [], spend: { day: "", usd: 0 } });

const CACHE_MAX = 300;
const CACHE_TTL_MS = 6 * 60 * 60_000;
const TRACE_MAX = 500;

export function cacheKey(parts: unknown[]): string {
  return createHash("sha1").update(JSON.stringify(parts)).digest("hex");
}

export function cacheGet(key: string): unknown[] | null {
  const hit = state().cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    state().cache.delete(key);
    return null;
  }
  // LRU: re-insert to mark as recently used
  state().cache.delete(key);
  state().cache.set(key, hit);
  return hit.events;
}

export function cachePut(key: string, events: unknown[]): void {
  const c = state().cache;
  c.set(key, { at: Date.now(), events });
  while (c.size > CACHE_MAX) c.delete(c.keys().next().value as string);
}

/**
 * Plan cache: a question's PLAN doesn't depend on the data, only on the words, the names resolved and today's date —
 * so it survives the 10-minute data refreshes that clear the answer cache. A hit skips the planner (~0.8-1.3 s).
 * Only plans that compiled and ran cleanly are stored.
 */
const PLAN_MAX = 1000;
const PLAN_TTL_MS = 24 * 60 * 60_000;

export function planGet(key: string): unknown | null {
  const p = state().plans ?? (state().plans = new Map());
  const hit = p.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > PLAN_TTL_MS) {
    p.delete(key);
    return null;
  }
  p.delete(key);
  p.set(key, hit);
  return hit.plan;
}

export function planPut(key: string, plan: unknown): void {
  const p = state().plans ?? (state().plans = new Map());
  p.set(key, { at: Date.now(), plan });
  while (p.size > PLAN_MAX) p.delete(p.keys().next().value as string);
}

export function chatDailyBudget(): number {
  const v = Number(process.env.CHAT_DAILY_USD ?? "1");
  return Number.isFinite(v) && v >= 0 ? v : 1;
}

export function chatSpentToday(): number {
  const s = state().spend;
  if (s.day !== istDay()) {
    s.day = istDay();
    s.usd = 0;
  }
  return s.usd;
}

export function addChatSpend(usd: number): void {
  chatSpentToday();
  state().spend.usd += Math.max(0, usd || 0);
}

/**
 * Free keys only, unless CHAT_PAID_KEY=on (a `--paid` test run) and GEMINI_PAID_DAILY_USD is above 0. Then the paid key first while the chat is
 * under its daily budget, then the default order (free first).
 */
export function chatKeyPreference(): "paid" | "free-only" | undefined {
  if (paidBudgetUsd() <= 0 || !paidFeatureAllowed("chat")) return "free-only";
  return chatSpentToday() < chatDailyBudget() ? "paid" : "free-only"; // its share is used up: the rest of the paid limit is for the other features
}

export function recordTrace(t: Trace): void {
  const list = state().traces;
  list.push(t);
  if (list.length > TRACE_MAX) list.splice(0, list.length - TRACE_MAX);
}

export function recordFeedback(id: string, value: "up" | "down"): boolean {
  const t = state().traces.find((x) => x.id === id);
  if (!t) return false;
  t.feedback = value;
  return true;
}

function pct(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export function metricsSummary() {
  const list = state().traces;
  const stages = new Set<string>();
  for (const t of list) for (const k of Object.keys(t.ms)) stages.add(k);
  const latency: Record<string, { p50: number | null; p95: number | null; n: number }> = {};
  for (const s of stages) {
    const vals = list.filter((t) => !t.cached && typeof t.ms[s] === "number").map((t) => t.ms[s]);
    latency[s] = { p50: pct(vals, 50), p95: pct(vals, 95), n: vals.length };
  }
  const answered = list.filter((t) => t.verified !== null);
  return {
    questions: list.length,
    cacheHitRate: list.length ? list.filter((t) => t.cached).length / list.length : null,
    fastPathRate: list.length ? list.filter((t) => t.fastPath).length / list.length : null,
    planCacheRate: list.length ? list.filter((t) => t.planCached).length / list.length : null,
    rewriteRate: list.length ? list.filter((t) => t.rewritten).length / list.length : null,
    verifiedRate: answered.length ? answered.filter((t) => t.verified).length / answered.length : null,
    errorRate: list.length ? list.filter((t) => t.error).length / list.length : null,
    feedback: { up: list.filter((t) => t.feedback === "up").length, down: list.filter((t) => t.feedback === "down").length },
    intents: list.reduce<Record<string, number>>((m, t) => ((m[t.intent] = (m[t.intent] ?? 0) + 1), m), {}),
    latencyMs: latency,
    costUsd: { today: chatSpentToday(), budget: chatDailyBudget(), avgPerQuestion: list.length ? list.reduce((s, t) => s + t.costUsd, 0) / list.length : null },
    recent: list.slice(-20).reverse(),
  };
}
