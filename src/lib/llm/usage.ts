import "server-only";
import { databaseConfigured, query } from "@/lib/db/client";
import { llmContext } from "@/lib/llm/context";
import { costSplit, geminiCost, type TokenUse } from "@/lib/llm/pricing";
import { release117SchemaReady } from "@/lib/mobile/pool/schema";

/**
 * The LLM usage meter (PSM 1.17.0). Every Gemini / OpenAI / Mistral call adds its tokens to an
 * in-memory row per (IST day, feature, provider, model, key tier); rows are written to app.llm_usage
 * every 20 seconds (one upsert, counters added). The paid Gemini key's spend today is kept here too:
 * the key pool asks paidBudgetLeft() before using it, and admins are told at 80% and 100%.
 *
 * Never throws and never slows a call down: a failed write keeps the counts for the next flush, and
 * before migration 026 the meter only keeps today's paid spend in memory.
 */

/** "anthropic" (Claude) is a paid key: its list cost is real spend, kept apart from the paid Gemini budget. */
export type LlmProvider = "gemini" | "openai" | "mistral" | "groq" | "anthropic";
export type KeyTier = "free" | "paid";

interface Row {
  day: string;
  feature: string;
  provider: LlmProvider;
  model: string;
  tier: KeyTier;
  calls: number;
  failures: number;
  input: number;
  cached: number;
  output: number;
  thinking: number;
  cost: number;
  list: number;
}

interface Meter {
  rows: Map<string, Row>;
  timer: NodeJS.Timeout | null;
  paid: { day: string; spent: number; loadedFor: string | null };
  alerted: Set<string>;
  /** When app.llm_usage last refused provider 'anthropic' (before migration 032). */
  anthropicBlockedAt?: number;
}

const g = globalThis as unknown as { __llmMeter?: Meter };
const meter = (): Meter =>
  (g.__llmMeter ??= {
    rows: new Map(),
    timer: null,
    paid: { day: "", spent: 0, loadedFor: null },
    alerted: new Set(),
  });

const FLUSH_MS = 20_000;
/** How long Claude's rows are held back after app.llm_usage refused them, before trying again. */
const ANTHROPIC_RECHECK_MS = 10 * 60_000;

/** YYYY-MM-DD in India time. */
export function istDay(at = Date.now()): string {
  return new Date(at + 330 * 60_000).toISOString().slice(0, 10);
}

/** The paid key's daily budget in USD (GEMINI_PAID_DAILY_USD, default 8; 0 turns the paid key off). */
export function paidBudgetUsd(): number {
  const v = Number(process.env.GEMINI_PAID_DAILY_USD ?? "8");
  return Number.isFinite(v) && v >= 0 ? v : 8;
}

/**
 * Which features may use the paid key at all (the user's rule, 2026-12-14):
 *  - "Ask the pool" (chat…) runs on the free models only, unless CHAT_PAID_KEY is "after-free" (free keys first, then the paid
 *    key up to CHAT_DAILY_INR a day; the user's rule, 2026-12-15) or "on" (paid key first: a `--paid` test run);
 *  - GEMINI_PAID_FEATURES, a comma list, limits the paid key to those features. Unset = every other feature, as before.
 */
export function paidFeatureAllowed(feature: string): boolean {
  if (/^chat/i.test(feature) && !["on", "after-free"].includes(process.env.CHAT_PAID_KEY ?? "")) return false;
  const only = (process.env.GEMINI_PAID_FEATURES ?? "").split(",").map((f) => f.trim()).filter(Boolean);
  return !only.length || only.includes(feature);
}

function paidToday(): Meter["paid"] {
  const m = meter();
  const today = istDay();
  if (m.paid.day !== today) m.paid = { day: today, spent: 0, loadedFor: null };
  return m.paid;
}

/** Loads today's paid spend from app.llm_usage once a day (a restart must not forget the spend). */
export async function loadPaidSpend(): Promise<void> {
  const p = paidToday();
  if (p.loadedFor === p.day || !databaseConfigured()) return;
  p.loadedFor = p.day;
  try {
    if (!(await release117SchemaReady())) return;
    // The paid GEMINI key's budget: Claude's spend (also tier 'paid') is not part of it.
    const rows = await query<{ usd: string | null }>(
      "select sum(cost_usd)::text as usd from app.llm_usage where day = $1 and tier = 'paid' and provider = 'gemini'",
      [p.day],
    );
    const stored = Number(rows[0]?.usd ?? 0);
    // What is in memory but not flushed yet is added on top of what the database has.
    const pending = [...meter().rows.values()]
      .filter((r) => r.day === p.day && r.tier === "paid" && r.provider === "gemini")
      .reduce((s, r) => s + r.cost, 0);
    if (Number.isFinite(stored)) p.spent = Math.max(p.spent, stored + pending);
  } catch {
    p.loadedFor = null;
  }
}

/** USD the paid key may still spend today (0 when the budget is used up or set to 0). */
export function paidBudgetLeft(): number {
  void loadPaidSpend();
  return Math.max(0, paidBudgetUsd() - paidToday().spent);
}

export function paidSpentToday(): number {
  void loadPaidSpend();
  return paidToday().spent;
}

// ── "Ask the pool": its own daily cap on the paid key, in rupees ────────────

/** Answers, plans and document search; the test grader (chat-eval-judge) is not part of the chat's cap. */
const CHAT_FEATURES = ["chat", "chat-embed"];
export const isChatFeature = (feature: string): boolean => CHAT_FEATURES.includes(feature);
/** Kept free below the cap, so the question being answered doesn't go past it. */
const CHAT_RESERVE_USD = 0.01;
const CHAT_RELOAD_MS = 60_000;

interface ChatSpend {
  day: string;
  usd: number;
  /** When today's spend was last read from app.llm_usage (0 = not yet: the paid key waits for it). */
  readAt: number;
  reading: Promise<void> | null;
}
const gChat = globalThis as unknown as { __chatPaidSpend?: ChatSpend };

function chatSpend(): ChatSpend {
  const day = istDay();
  if (gChat.__chatPaidSpend?.day !== day) gChat.__chatPaidSpend = { day, usd: 0, readAt: 0, reading: null };
  return gChat.__chatPaidSpend!;
}

const positive = (v: string | undefined, fallback: number) => {
  const n = Number(v ?? "");
  return v?.trim() && Number.isFinite(n) && n >= 0 ? n : fallback;
};
/** Rupees the chat may spend on the paid key in one India day (CHAT_DAILY_INR, default 85; 0 = free keys only). */
export const chatCapInr = (): number => positive(process.env.CHAT_DAILY_INR, 85);
/** Rupees per dollar, a little above the market rate so the cap is never passed (USD_INR, default 95; tax not included). */
export const usdInr = (): number => positive(process.env.USD_INR, 95) || 95;

/**
 * Reads the chat's paid spend of today from app.llm_usage, at most once a minute: a restart must not forget it, and the local
 * and the live server share one key. The larger of "read" and "counted here" wins, so a row being written is never lost.
 */
export async function loadChatSpend(): Promise<void> {
  const c = chatSpend();
  if (Date.now() - c.readAt < CHAT_RELOAD_MS) return;
  if (!databaseConfigured()) {
    c.readAt = Date.now();
    return;
  }
  c.reading ??= (async () => {
    try {
      if (!(await release117SchemaReady())) return;
      const rows = await query<{ usd: string | null }>(
        "select sum(cost_usd)::text as usd from app.llm_usage where day = $1 and tier = 'paid' and provider = 'gemini' and feature = any($2::text[])",
        [c.day, CHAT_FEATURES],
      );
      const pending = [...meter().rows.values()]
        .filter((r) => r.day === c.day && r.tier === "paid" && r.provider === "gemini" && isChatFeature(r.feature))
        .reduce((s, r) => s + r.cost, 0);
      c.usd = Math.max(c.usd, Number(rows[0]?.usd ?? 0) + pending);
      c.readAt = Date.now();
    } catch {
      /* not read: the paid key stays off for the chat until it is */
    } finally {
      c.reading = null;
    }
  })();
  await c.reading;
}

export const chatPaidSpentUsd = (): number => chatSpend().usd;

/** USD the chat may still spend on the paid key today: its own cap, and what is left of the paid key's budget. */
export function chatPaidLeft(): number {
  void loadChatSpend();
  const c = chatSpend();
  if (!c.readAt) return 0;
  return Math.max(0, Math.min(chatCapInr() / usdInr() - c.usd, paidBudgetLeft()) - CHAT_RESERVE_USD);
}

export interface LlmCall {
  provider: LlmProvider;
  model: string;
  tier: KeyTier;
  feature: string;
  ok: boolean;
  usage?: TokenUse | null;
}

/** Adds one call to the meter. */
export function recordLlmCall(c: LlmCall): void {
  try {
    const m = meter();
    const day = istDay();
    const model = c.model.replace(/^models\//, "").slice(0, 80);
    const feature = (c.feature || "other").slice(0, 60);
    const key = `${day}|${feature}|${c.provider}|${model}|${c.tier}`;
    let row = m.rows.get(key);
    if (!row) {
      row = {
        day,
        feature,
        provider: c.provider,
        model,
        tier: c.tier,
        calls: 0,
        failures: 0,
        input: 0,
        cached: 0,
        output: 0,
        thinking: 0,
        cost: 0,
        list: 0,
      };
      m.rows.set(key, row);
    }
    if (!c.ok) row.failures++;
    else row.calls++;
    const u = c.usage;
    // One request's own tally (collectLlmUsage): tokens and list cost, split input / output.
    const tally = llmContext()?.collector;
    if (tally) {
      if (!c.ok) tally.failures++;
      else {
        tally.calls++;
        tally.models.push(`${c.provider}/${model}`);
      }
      if (u) {
        const split = costSplit(c.provider, model, u);
        tally.inputTokens += u.input;
        tally.cachedTokens += u.cached;
        tally.outputTokens += u.output;
        tally.thinkingTokens += u.thinking;
        tally.inputCostUsd += split.input;
        tally.outputCostUsd += split.output;
      }
    }
    if (u) {
      row.input += u.input;
      row.cached += u.cached;
      row.output += u.output;
      row.thinking += u.thinking;
      if (c.provider === "anthropic") {
        // Claude runs on a paid key: list cost is what was spent (never counted in the Gemini budget).
        const split = costSplit(c.provider, model, u);
        row.list += split.input + split.output;
        row.cost += split.input + split.output;
      } else if (c.provider !== "gemini") {
        // OpenAI / Mistral run on free allowances: list cost only ("what it would cost").
        const split = costSplit(c.provider, model, u);
        row.list += split.input + split.output;
      } else {
        const usd = geminiCost(model, u);
        row.list += usd;
        if (c.tier === "paid") {
          row.cost += usd;
          const p = paidToday();
          p.spent += usd;
          if (isChatFeature(feature)) chatSpend().usd += usd;
          void budgetAlerts(p.spent);
        }
      }
    }
    if (!m.timer) {
      m.timer = setTimeout(() => {
        m.timer = null;
        void flushLlmUsage();
      }, FLUSH_MS);
      m.timer.unref?.();
    }
  } catch {
    // The meter never breaks a call.
  }
}

/** Gemini's usageMetadata → tokens (output = answer tokens; thinking billed like output). */
export function geminiUsage(meta: unknown): TokenUse | null {
  const u = meta as
    | {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        cachedContentTokenCount?: number;
        totalTokenCount?: number;
      }
    | null
    | undefined;
  if (!u || typeof u !== "object") return null;
  const input = Number(u.promptTokenCount ?? 0) || 0;
  const output = Number(u.candidatesTokenCount ?? 0) || 0;
  let thinking = Number(u.thoughtsTokenCount ?? 0) || 0;
  // Older SDK typings drop thoughtsTokenCount; the total still has it.
  if (!thinking && u.totalTokenCount) thinking = Math.max(0, Number(u.totalTokenCount) - input - output);
  return {
    input,
    cached: Number(u.cachedContentTokenCount ?? 0) || 0,
    output,
    thinking,
  };
}

/** OpenAI-compatible usage (OpenAI, Mistral, Groq) → tokens. */
export function chatUsage(usage: unknown): TokenUse | null {
  const u = usage as
    | {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        completion_tokens_details?: { reasoning_tokens?: number };
      }
    | null
    | undefined;
  if (!u || typeof u !== "object") return null;
  const reasoning = Number(u.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  return {
    input: Number(u.prompt_tokens ?? 0) || 0,
    cached: Number(u.prompt_tokens_details?.cached_tokens ?? 0) || 0,
    output: Math.max(0, (Number(u.completion_tokens ?? 0) || 0) - reasoning),
    thinking: reasoning,
  };
}

/** Writes the buffered rows (counters are added to what is stored). */
export async function flushLlmUsage(): Promise<void> {
  const m = meter();
  if (!m.rows.size || !databaseConfigured()) return;
  if (!(await release117SchemaReady().catch(() => false))) {
    // Before migration 026: keep only today's rows (the paid budget still works from memory).
    const today = istDay();
    for (const [k, r] of m.rows) if (r.day !== today) m.rows.delete(k);
    return;
  }
  // Before migration 032, app.llm_usage refuses provider 'anthropic': Claude's rows then stay in memory
  // (today's only) so they never block the other providers' rows.
  const claudeBlocked = Date.now() - (m.anthropicBlockedAt ?? 0) < ANTHROPIC_RECHECK_MS;
  if (claudeBlocked) {
    const today = istDay();
    for (const [k, r] of m.rows) if (r.provider === "anthropic" && r.day !== today) m.rows.delete(k);
  }
  const rows = [...m.rows.values()].filter((r) => !(claudeBlocked && r.provider === "anthropic"));
  if (!rows.length) return;
  for (const r of rows) m.rows.delete(`${r.day}|${r.feature}|${r.provider}|${r.model}|${r.tier}`);
  try {
    await query(
      `insert into app.llm_usage (day, feature, provider, model, tier, calls, failures, input_tokens, cached_tokens, output_tokens, thinking_tokens, cost_usd, list_cost_usd)
       select * from unnest($1::date[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::int[], $8::bigint[], $9::bigint[], $10::bigint[], $11::bigint[], $12::numeric[], $13::numeric[])
       on conflict (day, feature, provider, model, tier) do update set
         calls = app.llm_usage.calls + excluded.calls, failures = app.llm_usage.failures + excluded.failures,
         input_tokens = app.llm_usage.input_tokens + excluded.input_tokens, cached_tokens = app.llm_usage.cached_tokens + excluded.cached_tokens,
         output_tokens = app.llm_usage.output_tokens + excluded.output_tokens, thinking_tokens = app.llm_usage.thinking_tokens + excluded.thinking_tokens,
         cost_usd = app.llm_usage.cost_usd + excluded.cost_usd, list_cost_usd = app.llm_usage.list_cost_usd + excluded.list_cost_usd, updated_at = now()`,
      [
        rows.map((r) => r.day),
        rows.map((r) => r.feature),
        rows.map((r) => r.provider),
        rows.map((r) => r.model),
        rows.map((r) => r.tier),
        rows.map((r) => r.calls),
        rows.map((r) => r.failures),
        rows.map((r) => r.input),
        rows.map((r) => r.cached),
        rows.map((r) => r.output),
        rows.map((r) => r.thinking),
        rows.map((r) => r.cost.toFixed(6)),
        rows.map((r) => r.list.toFixed(6)),
      ],
    );
  } catch (err) {
    // Put them back (merged with anything recorded meanwhile) for the next flush.
    for (const r of rows) {
      const key = `${r.day}|${r.feature}|${r.provider}|${r.model}|${r.tier}`;
      const now = m.rows.get(key);
      if (!now) m.rows.set(key, r);
      else {
        for (const f of ["calls", "failures", "input", "cached", "output", "thinking", "cost", "list"] as const) now[f] += r[f];
      }
    }
    const checkViolation = (err as { code?: unknown } | null)?.code === "23514";
    const claudeRefused = checkViolation && rows.some((r) => r.provider === "anthropic");
    if (claudeRefused) {
      // Migration 032 not applied yet: hold Claude's rows back and write the rest on the next flush.
      if (!m.anthropicBlockedAt) console.warn("[llm-usage] app.llm_usage does not accept provider 'anthropic' yet (migration 032); Claude usage kept in memory.");
      m.anthropicBlockedAt = Date.now();
    } else {
      console.warn("[llm-usage] write failed:", err instanceof Error ? err.message.slice(0, 160) : err);
    }
    if (!m.timer) {
      m.timer = setTimeout(() => {
        m.timer = null;
        void flushLlmUsage();
      }, claudeRefused ? 1_000 : FLUSH_MS * 3);
      m.timer.unref?.();
    }
  }
}

/** Tells the admins once a day at 80% and at 100% of the paid key's budget. */
async function budgetAlerts(spent: number): Promise<void> {
  const budget = paidBudgetUsd();
  if (budget <= 0) return;
  const pct = (spent / budget) * 100;
  const step = pct >= 100 ? 100 : pct >= 80 ? 80 : 0;
  if (!step) return;
  const m = meter();
  const day = istDay();
  const mark = `${day}:${step}`;
  if (m.alerted.has(mark)) return;
  m.alerted.add(mark);
  try {
    const [{ listRoster }, { pushToUser }] = await Promise.all([import("@/lib/mobile/roster"), import("@/lib/mobile/push")]);
    const admins = (await listRoster()).filter((u) => u.active && u.role === "admin");
    const title = step === 100 ? "Paid Gemini budget used up for today" : "Paid Gemini key at 80% of today's budget";
    const body =
      step === 100
        ? `$${spent.toFixed(2)} of $${budget.toFixed(2)}. Automation runs on the free keys until midnight (IST).`
        : `$${spent.toFixed(2)} of $${budget.toFixed(2)} spent today.`;
    for (const a of admins) {
      await pushToUser({
        email: a.email,
        kind: "ai_budget",
        data: {
          day,
          spentUsd: spent.toFixed(2),
          budgetUsd: budget.toFixed(2),
          percent: String(Math.round(pct)),
          title,
          body,
        },
        dedupeKey: `ai_budget:${day}:${step}:${a.email}`,
      }).catch(() => undefined);
    }
  } catch (err) {
    console.warn("[llm-usage] budget alert failed:", err instanceof Error ? err.message.slice(0, 160) : err);
  }
}

// ── Report ──────────────────────────────────────────────────────────────────

export interface UsageRow {
  day: string;
  feature: string;
  provider: string;
  model: string;
  tier: KeyTier;
  calls: number;
  failures: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  costUsd: number;
  listCostUsd: number;
}

export interface UsageReport {
  ready: boolean;
  /** A Gemini key Google refuses from this server's location (last 6 h), e.g. the paid key on Render Singapore. */
  locationProblem: { key: string; at: string } | null;
  days: number;
  budgetUsd: number;
  paidSpentToday: number;
  rows: UsageRow[];
}

/** The last [days] IST days of usage, newest first (what is still in memory is added). */
export async function llmUsageReport(days = 14): Promise<UsageReport> {
  const span = Math.min(90, Math.max(1, Math.round(days)));
  await flushLlmUsage();
  // Set by the key pool (gemini-keys.ts) when Google refuses a key from this server's location.
  const loc = (globalThis as unknown as { __geminiLocationProblem?: { key: string; at: number } }).__geminiLocationProblem;
  const base = {
    days: span,
    budgetUsd: paidBudgetUsd(),
    paidSpentToday: paidSpentToday(),
    locationProblem: loc && Date.now() - loc.at < 6 * 3_600_000 ? { key: loc.key, at: new Date(loc.at).toISOString() } : null,
  };
  if (!databaseConfigured() || !(await release117SchemaReady())) return { ...base, ready: false, rows: [] };
  const from = istDay(Date.now() - (span - 1) * 86_400_000);
  const rows = await query<{
    day: string;
    feature: string;
    provider: string;
    model: string;
    tier: KeyTier;
    calls: number;
    failures: number;
    input_tokens: string;
    output_tokens: string;
    thinking_tokens: string;
    cost_usd: string;
    list_cost_usd: string;
  }>(
    `select to_char(day, 'YYYY-MM-DD') as day, feature, provider, model, tier, calls, failures, input_tokens::text, output_tokens::text, thinking_tokens::text,
            cost_usd::text, list_cost_usd::text
       from app.llm_usage where day >= $1::date order by day desc, list_cost_usd desc`,
    [from],
  );
  return {
    ...base,
    ready: true,
    rows: rows.map((r) => ({
      day: r.day,
      feature: r.feature,
      provider: r.provider,
      model: r.model,
      tier: r.tier,
      calls: r.calls,
      failures: r.failures,
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      thinkingTokens: Number(r.thinking_tokens),
      costUsd: Number(r.cost_usd),
      listCostUsd: Number(r.list_cost_usd),
    })),
  };
}
