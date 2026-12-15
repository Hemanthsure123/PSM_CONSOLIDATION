import "server-only";
import { ensureAdminKeys } from "@/lib/admin/api-keys";
import type { GenerationConfig, Schema, Part } from "@google/generative-ai";
import { getGeminiForKey } from "@/lib/gemini";
import { env } from "@/lib/env";
import { llmContext, llmFeature } from "@/lib/llm/context";
import { isProModel } from "@/lib/llm/pricing";
import { chatPaidLeft, geminiUsage, isChatFeature, paidBudgetLeft, paidFeatureAllowed, recordLlmCall } from "@/lib/llm/usage";

/**
 * Round-robin Gemini key rotation — powers ALL Gemini analysis (resume
 * highlights, projects extraction, domain shortlisting) and the DSA
 * link-extraction step.
 *
 * The pool comes from GEMINI_API_KEYS (comma-separated) with the single
 * GEMINI_API_KEY as fallback. Keys are tried in rotation; a key that hits its
 * DAILY free-tier quota for a model is parked for that model (cooldown) so we stop wasting calls on it and
 * move to the next key. Because each candidate rotates to the next key, the
 * daily throughput of a whole run scales with the number of keys configured.
 * Per-minute 429s / 5xx are retried briefly on the SAME key. Best-effort: when
 * every key is exhausted it returns `null` and the caller degrades gracefully
 * (fails over to Groq / Mistral, or to annotation + text extraction).
 *
 * State lives on `globalThis` so the rotation cursor + cooldowns persist across
 * separate server-action invocations within the same server process (same
 * pattern as the Gemini / BigQuery client singletons).
 */

interface KeyState {
  key: string;
  /** Epoch ms until which this key is parked for EVERY model (dead / invalid key). */
  cooldownUntil: number;
  /**
   * Per-model parking (daily quota). Free-tier quotas are per model, so a key
   * that exhausted gemini-2.5-pro can still serve gemini-2.5-flash.
   */
  modelCooldown: Record<string, number>;
  /** Why each model is parked on this key — lets callers tell "rate limited" from "not served". */
  modelParkReason?: Record<string, GeminiFailureKind>;
  /** 1.17.0: a billing-enabled key (GEMINI_PAID_API_KEYS): metered against the daily budget. */
  paid?: boolean;
}

interface KeyPool {
  keys: KeyState[];
  cursor: number;
  signature: string;
}

/** Daily quota won't recover within a run — park the key for the rest of it. */
const DAILY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/** Upper bound on any single Gemini request when the caller sets none. */
const DEFAULT_TIMEOUT_MS = 120_000;

/** A model that is overloaded or too slow is skipped (on every key) for this long. */
const SATURATED_PARK_MS = 60_000;

const FALLBACK_MODELS = ["gemini-2.5-flash", "gemini-flash-lite-latest", "gemini-2.5-flash-lite"];

const globalForKeys = globalThis as unknown as { __geminiKeyPool?: KeyPool };

function getPool(): KeyPool {
  const free = env.gemini.apiKeys;
  const paid = env.gemini.paidKeys;
  const keys = [...free, ...paid];
  const signature = `${free.join("|")}#${paid.join("|")}`;
  const existing = globalForKeys.__geminiKeyPool;
  // Rebuild if the configured keys changed (e.g. env reloaded in dev).
  if (!existing || existing.signature !== signature) {
    // Keys that stay keep their cooldowns (an admin adding a key must not wake parked ones).
    const kept = new Map((existing?.keys ?? []).map((k) => [k.key, k]));
    globalForKeys.__geminiKeyPool = {
      keys: keys.map((key) => ({ ...(kept.get(key) ?? { key, cooldownUntil: 0, modelCooldown: {} }), paid: paid.includes(key) })),
      cursor: free.length ? (existing?.cursor ?? 0) % free.length : 0,
      signature,
    };
  }
  return globalForKeys.__geminiKeyPool!;
}

function modelChain(): string[] {
  const configured = env.gemini.model
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set([...configured, ...FALLBACK_MODELS]));
}

/**
 * 1.17.0: the order keys are tried in for one call. The free keys rotate round-robin (the cursor moves
 * one key per call); the paid keys go first for unattended automation and last for everything else
 * (the user's rule, 2026-12-05: "automation first, capped").
 */
function visitOrder(pool: KeyPool, feature?: string, prefer?: "paid" | "free-only"): KeyState[] {
  const free = pool.keys.filter((k) => !k.paid);
  const paid = pool.keys.filter((k) => k.paid);
  const n = free.length;
  const start = n ? pool.cursor % n : 0;
  if (n) pool.cursor = (start + 1) % n;
  const rotated = free.map((_, i) => free[(start + i) % n]);
  // "Ask the pool" (chat): candidate data goes to the paid key first (not used to train), free keys only as overflow.
  if (prefer === "paid") return [...paid, ...rotated];
  if (prefer === "free-only") return rotated;
  const automation = llmContext()?.automation || AUTOMATION_FEATURES.has(feature ?? "");
  return automation ? [...paid, ...rotated] : [...rotated, ...paid];
}

/** Features that always run unattended in the background (documents, call summaries, suggestions). */
const AUTOMATION_FEATURES = new Set(["prep_document", "rsa_document", "feedback_document", "call_summary", "suggestions", "screening_job"]);

/**
 * A paid key is used only within today's budget, and only for the cheaper Flash models: never Pro-class
 * models (unless a feature asks), and not gemini-3.5-flash ($1.50 / $9.00 per 1M, twice 3.8 Flash), so a
 * chain that starts with it moves to a cheaper model on the paid key (the free keys still serve it).
 */
function paidAllowed(state: KeyState, model: string, feature?: string): boolean {
  if (!state.paid) return true;
  if (!paidFeatureAllowed(llmFeature(feature))) return false;
  if (paidBudgetLeft() <= 0) return false;
  if (isChatFeature(llmFeature(feature)) && chatPaidLeft() <= 0) return false; // the chat's own daily cap in rupees
  if (/^gemini-3\.5-flash(?!-lite)/i.test(model)) return false;
  return !isProModel(model) || Boolean(llmContext()?.allowPaidPro);
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Quota that won't recover within a run: a per-DAY limit, or a model with no
 * free-tier allowance at all ("limit: 0"). Parks that key+model only.
 */
function isDailyQuotaError(err: unknown): boolean {
  return /PerDay|RequestsPerDay|GenerateRequestsPerDayPerProject|limit:\s*0\b/i.test(msgOf(err));
}

/**
 * The model is not served to this key (retired for new users, wrong name, not
 * enabled for the project). Parks that key+model only — other models still work.
 */
function isModelUnavailableError(err: unknown): boolean {
  return /\[404|no longer available|is not found for API version|not supported for generateContent/i.test(msgOf(err));
}

/**
 * A permanent problem with THIS key (bad/expired/unauthorized key, or billing
 * not enabled). Like a daily quota, retrying it is pointless — park the key so
 * subsequent candidates skip it. This also makes the DUMMY-key default fail fast
 * until real keys are added. Quota errors also mention "billing" ("check your
 * plan and billing details") — those are per-model limits, never a dead key.
 */
function isKeyDeadError(err: unknown): boolean {
  const m = msgOf(err);
  if (isLocationError(err)) return true;
  if (/quota/i.test(m)) return false;
  return /API_KEY_INVALID|api key not valid|api key expired|invalid api key|PERMISSION_DENIED|API keys are not supported|CONSUMER_INVALID|invalid authentication credentials|UNAUTHENTICATED|\[401|billing/i.test(
    m,
  );
}

/**
 * 1.17.0: "User location is not supported for the API use" — Google refuses this key from this server's
 * location (seen for the paid key from Render Singapore on 2026-12-05 while the free keys work). The key
 * is parked like a dead key, so the chain moves on to the next key instead of failing the call.
 */
function isLocationError(err: unknown): boolean {
  return /location is not supported/i.test(msgOf(err));
}

const gLoc = globalThis as unknown as { __geminiLocationProblem?: { key: string; at: number } };

/** Remembers (and logs once) that a key can't be used from here. */
function noteLocation(state: KeyState, err: unknown): void {
  if (!isLocationError(err)) return;
  const label = `…${state.key.slice(-4)}`;
  if (gLoc.__geminiLocationProblem?.key !== label) {
    console.warn(`[gemini] key ${label}${state.paid ? " (paid)" : ""} is refused from this server's location ("User location is not supported"); parked for 6 h, other keys used.`);
  }
  gLoc.__geminiLocationProblem = { key: label, at: Date.now() };
}

/** For the AI usage screen: a key Google refuses from this server's location in the last 6 hours. */
export function geminiLocationProblem(): { key: string; at: string } | null {
  const p = gLoc.__geminiLocationProblem;
  return p && Date.now() - p.at < DAILY_COOLDOWN_MS ? { key: p.key, at: new Date(p.at).toISOString() } : null;
}

function isRetryable(err: unknown): boolean {
  if (isDailyQuotaError(err) || isModelUnavailableError(err)) return false;
  return /\[429|\[503|\[500|fetch failed|ECONNRESET|ETIMEDOUT|overloaded|high demand/i.test(msgOf(err));
}

function retryDelayMs(err: unknown): number {
  const m = msgOf(err).match(/retry in ([\d.]+)s/i) || msgOf(err).match(/"retryDelay":\s*"(\d+)s"/);
  const s = m ? Number(m[1]) : 0;
  return Math.min(Number.isFinite(s) && s > 0 ? s : 3, 12) * 1000 + Math.random() * 300;
}

export interface GeminiGenOptions {
  systemInstruction?: string;
  schema?: Schema;
  temperature?: number;
  /** Pin the model chain for this call (default: GEMINI_MODEL + fallbacks). */
  models?: string[];
  /** Per-request timeout; long-context calls (whole repositories) need minutes. */
  timeoutMs?: number;
  /** Observe each failed key+model attempt (for diagnostics; the key is masked). */
  onError?: (info: { model: string; key: string; message: string }) => void;
  /** Raise for long structured answers so a big rubric is never cut off mid-JSON. */
  maxOutputTokens?: number;
  /**
   * How much the model thinks before answering. Omit = the model's default.
   * Gemini 3 takes a thinking level; Gemini 2.5 gets an equivalent token budget.
   */
  thinking?: "minimal" | "low" | "high";
  /** Key order for this call: "paid" = paid key first (chat), "free-only" = never the paid key. */
  preferKeys?: "paid" | "free-only";
  /** Fixed sampling seed: with temperature 0 the same input gives the same answer far more often (omit = random). */
  seed?: number;
  /** 1.17.0: what the call is for, in the usage meter (a surrounding llm context wins). */
  feature?: string;
  /**
   * Somebody is waiting ("Ask the pool"): one try per key and model with no sleeping in between, and a key that is over its
   * per-minute limit is left alone until the limit resets, so a busy minute costs milliseconds instead of half a minute.
   */
  quick?: boolean;
}

/** thinkingConfig for the model family (the SDK passes generationConfig through as-is). */
function thinkingConfig(modelName: string, level: "minimal" | "low" | "high") {
  // gemini-3.8-flash rejects MINIMAL with a 400 (measured 2026-12-12): its lowest level is LOW
  if (/^gemini-3\.8-flash(?!-lite)/i.test(modelName) && level === "minimal") return { thinkingLevel: "low" };
  // the "-latest" names point to a Gemini 3 model: a thinking budget is refused with a 400 (2026-12-14)
  if (/^gemini-(?:3|.*-latest$)/i.test(modelName)) return { thinkingLevel: level };
  // Gemini 2.5: "minimal" = no thinking budget at all (Flash-Lite thinks nothing by default anyway).
  return { thinkingBudget: level === "minimal" ? 0 : level === "low" ? 1024 : -1 };
}

type Parts = string | Array<string | Part>;

/** Call one key+model once, with bounded retries for transient blips only. */
async function generateOnce(
  apiKey: string,
  modelName: string,
  parts: Parts,
  opts: GeminiGenOptions,
  attempts = 2,
  paid = false,
): Promise<string> {
  const tier = paid ? "paid" : "free";
  const feature = llmFeature(opts.feature);
  const model = getGeminiForKey(apiKey).getGenerativeModel(
    {
      model: modelName,
      systemInstruction: opts.systemInstruction,
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: opts.schema,
        temperature: opts.temperature ?? 0.2,
        ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
        ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
        ...(opts.thinking ? { thinkingConfig: thinkingConfig(modelName, opts.thinking) } : {}),
      } as GenerationConfig,
    },
    // Always bounded: an overloaded model can otherwise hold a request open for
    // many minutes and stall whatever batch is waiting on it.
    { timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );

  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await model.generateContent(parts);
      // Tokens are billed even when the answer is then blocked: meter before reading the text.
      recordLlmCall({ provider: "gemini", model: modelName, tier, feature, ok: true, usage: geminiUsage(res.response.usageMetadata) });
      return res.response.text();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || i === attempts - 1) {
        recordLlmCall({ provider: "gemini", model: modelName, tier, feature, ok: false });
        throw err;
      }
      await new Promise((r) => setTimeout(r, retryDelayMs(err)));
    }
  }
  throw lastErr;
}

/**
 * Generate JSON text using the key pool in round-robin order. Returns the raw
 * JSON string, or `null` when no key is configured or every key/model failed.
 */
export async function geminiGenerateJson(parts: Parts, opts: GeminiGenOptions = {}): Promise<string | null> {
  await ensureAdminKeys();
  const pool = getPool();
  if (pool.keys.length === 0) return null;

  const models = opts.models?.length ? opts.models : modelChain();
  const now = Date.now();

  // Visit each key once: the free keys from the rotating cursor (true round-robin), the paid keys
  // first for automation and last otherwise (visitOrder).
  for (const state of visitOrder(pool, opts.feature, opts.preferKeys)) {
    if (state.cooldownUntil > now) continue; // parked (dead key) — skip
    state.modelCooldown ??= {}; // pools built before per-model parking existed (dev hot reload)

    for (const modelName of models) {
      if ((state.modelCooldown[modelName] ?? 0) > now) continue; // this model's quota is spent on this key
      if (!paidAllowed(state, modelName, opts.feature)) continue; // paid key: over today's budget, or a Pro model
      try {
        return await generateOnce(state.key, modelName, parts, opts, opts.quick ? 1 : 2, state.paid);
      } catch (err) {
        opts.onError?.({ model: modelName, key: `…${state.key.slice(-4)}`, message: msgOf(err).slice(0, 300) });
        if (isKeyDeadError(err)) {
          noteLocation(state, err);
          state.cooldownUntil = Date.now() + DAILY_COOLDOWN_MS;
          break; // this key is unusable — move to the next key
        }
        if (isDailyQuotaError(err) || isModelUnavailableError(err)) {
          state.modelCooldown[modelName] = Date.now() + DAILY_COOLDOWN_MS;
        } else if (opts.quick && isRateLimited(err)) {
          state.modelCooldown[modelName] = Date.now() + hintedDelayMs(err);
        }
        // Quota/transient/model-specific error — try the next model on the same key.
      }
    }
  }

  return null;
}

// ── Single-model call with classified failures (Assignment Evaluation) ───────

/**
 * Why a single-model call gave up:
 *  - "rate"        per-minute limit / temporary overload — Google is throttling us right now;
 *  - "quota"       daily quota or no free-tier allowance for this model on these keys;
 *  - "unavailable" the model isn't served to these keys (retired, wrong name) or no usable key;
 *  - "error"       the request itself failed (bad request, timeout, blocked output).
 */
export type GeminiFailureKind = "rate" | "quota" | "unavailable" | "error";

export type GeminiModelResult = { ok: true; text: string; key: string } | { ok: false; kind: GeminiFailureKind; detail: string };

/** Short park after a per-minute 429 when Google gives no retry hint. */
const RATE_PARK_MS = 30_000;

function isOverloaded(err: unknown): boolean {
  return /\[503|\[500|overloaded|high demand|UNAVAILABLE/i.test(msgOf(err));
}

function isRateLimited(err: unknown): boolean {
  return /\[429|RESOURCE_EXHAUSTED|rate limit|too many requests/i.test(msgOf(err));
}

/** The SDK aborts at opts.timeoutMs — a model that slow is saturated; move on rather than wait again. */
function isTimeout(err: unknown): boolean {
  return /aborted|timed? ?out|deadline exceeded/i.test(msgOf(err)) && !/ECONNRESET|fetch failed/i.test(msgOf(err));
}

function isNetwork(err: unknown): boolean {
  return /fetch failed|ECONNRESET|ETIMEDOUT|timed? ?out|aborted|socket hang up/i.test(msgOf(err));
}

function hintedDelayMs(err: unknown): number {
  const m = msgOf(err).match(/retry in ([\d.]+)s/i) || msgOf(err).match(/"retryDelay":\s*"(\d+)s"/);
  const s = m ? Number(m[1]) : 0;
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, 120_000) : RATE_PARK_MS;
}

/**
 * One JSON generation on ONE model, rotating round-robin over the key pool
 * with no sleeping: a rate-limited key is parked briefly and the next key is
 * tried at once; an overloaded model stops immediately (every key would see
 * the same overload). The failure kind tells the caller whether to fail over
 * to another provider (rate / quota) or not.
 */
export async function geminiJsonForModel(parts: Parts, model: string, opts: GeminiGenOptions = {}): Promise<GeminiModelResult> {
  await ensureAdminKeys();
  const pool = getPool();
  const n = pool.keys.length;
  if (n === 0) return { ok: false, kind: "unavailable", detail: "no Gemini API key configured" };

  const seen = new Set<GeminiFailureKind>();
  const details: string[] = [];
  let attempted = 0;

  for (const state of visitOrder(pool, opts.feature, opts.preferKeys)) {
    const now = Date.now();
    if (state.cooldownUntil > now) continue;
    if (!paidAllowed(state, model, opts.feature)) {
      seen.add("quota"); // the paid key is over today's budget (or not for Pro): like a spent quota
      continue;
    }
    state.modelCooldown ??= {};
    state.modelParkReason ??= {};
    if ((state.modelCooldown[model] ?? 0) > now) {
      seen.add(state.modelParkReason[model] ?? "quota");
      continue;
    }
    attempted++;
    const label = `…${state.key.slice(-4)}`;
    try {
      const text = await generateOnce(state.key, model, parts, opts, 1, state.paid);
      return { ok: true, text, key: label };
    } catch (err) {
      const msg = msgOf(err)
        .replace(/^\[GoogleGenerativeAI Error\]:\s*/, "")
        .replace(/^Error fetching from \S+:\s*/, "")
        .replace(/\s+/g, " ")
        .slice(0, 180);
      details.push(`${label}: ${msg}`);
      opts.onError?.({ model, key: label, message: msg });
      if (isKeyDeadError(err)) {
        noteLocation(state, err);
        state.cooldownUntil = Date.now() + DAILY_COOLDOWN_MS;
        continue;
      }
      if (isModelUnavailableError(err)) {
        state.modelCooldown[model] = Date.now() + DAILY_COOLDOWN_MS;
        state.modelParkReason[model] = "unavailable";
        seen.add("unavailable");
        continue;
      }
      if (isDailyQuotaError(err)) {
        state.modelCooldown[model] = Date.now() + DAILY_COOLDOWN_MS;
        state.modelParkReason[model] = "quota";
        seen.add("quota");
        continue;
      }
      if (isRateLimited(err)) {
        state.modelCooldown[model] = Date.now() + hintedDelayMs(err);
        state.modelParkReason[model] = "rate";
        seen.add("rate");
        continue;
      }
      if (isOverloaded(err) || isTimeout(err)) {
        seen.add("rate");
        // Model-wide overload / too slow right now: every key would see the same,
        // so park the model on all keys briefly — the next calls switch instantly.
        const until = Date.now() + SATURATED_PARK_MS;
        for (const k of pool.keys) {
          k.modelCooldown ??= {};
          k.modelParkReason ??= {};
          if ((k.modelCooldown[model] ?? 0) < until) {
            k.modelCooldown[model] = until;
            k.modelParkReason[model] = "rate";
          }
        }
        break;
      }
      seen.add("error");
      if (isNetwork(err)) continue; // a timeout on one key may not repeat on the next
      break; // bad request / blocked output — another key won't change it
    }
  }

  const kind: GeminiFailureKind = seen.has("rate")
    ? "rate"
    : seen.has("quota")
      ? "quota"
      : seen.has("error")
        ? "error"
        : "unavailable";
  return {
    ok: false,
    kind,
    detail: details.slice(-2).join(" | ") || (attempted ? "failed" : "every key is parked for this model"),
  };
}

/** "Ask the pool": can a free key / the paid key answer with one of these models? Keys out for hours count as no, a busy minute as yes. */
export function geminiKeysReady(models: string[]): { free: boolean; paid: boolean } {
  const soon = Date.now() + 10 * 60_000;
  const ok = (k: KeyState) => k.cooldownUntil <= soon && models.some((m) => (k.modelCooldown?.[m] ?? 0) <= soon);
  const { keys } = getPool();
  return { free: keys.some((k) => !k.paid && ok(k)), paid: keys.some((k) => k.paid && ok(k)) };
}

/** Keys that are configured and not parked as dead/invalid right now. */
export function geminiUsableKeyCount(): number {
  const now = Date.now();
  return getPool().keys.filter((k) => k.cooldownUntil <= now).length;
}

// ── Streaming text ("Ask the pool" chat answers) ─────────────────────────────

export type GeminiStreamEvent =
  | { type: "text"; text: string }
  | { type: "done"; model: string; key: string; paid: boolean };

/**
 * Streams a plain-text answer, token chunk by token chunk. Keys and models are tried in order until a
 * stream OPENS (quota, dead key, unavailable model, overload → next); once text has started flowing a
 * failure is thrown to the caller (the user already sees part of the answer). Usage is metered when
 * the stream ends. Pass opts.signal to stop generating (the user pressed Stop).
 */
export async function* geminiStreamText(
  parts: Parts,
  opts: GeminiGenOptions & { signal?: AbortSignal } = {},
): AsyncGenerator<GeminiStreamEvent> {
  await ensureAdminKeys();
  const pool = getPool();
  if (pool.keys.length === 0) throw new Error("no Gemini API key configured");
  const models = opts.models?.length ? opts.models : modelChain();
  const errors: string[] = [];

  for (const state of visitOrder(pool, opts.feature, opts.preferKeys)) {
    if (state.cooldownUntil > Date.now()) continue;
    state.modelCooldown ??= {};
    for (const modelName of models) {
      if ((state.modelCooldown[modelName] ?? 0) > Date.now()) continue;
      if (!paidAllowed(state, modelName, opts.feature)) continue;
      const tier = state.paid ? "paid" : "free";
      const feature = llmFeature(opts.feature);
      const model = getGeminiForKey(state.key).getGenerativeModel(
        {
          model: modelName,
          systemInstruction: opts.systemInstruction,
          generationConfig: {
            temperature: opts.temperature ?? 0.2,
            ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
            ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
            ...(opts.thinking ? { thinkingConfig: thinkingConfig(modelName, opts.thinking) } : {}),
          } as GenerationConfig,
        },
        { timeout: opts.timeoutMs ?? 60_000 },
      );
      let started = false;
      let written = 0;
      try {
        const res = await model.generateContentStream(parts, { signal: opts.signal });
        res.response.catch(() => {}); // a stopped answer rejects this too, and nobody is waiting for it any more
        for await (const chunk of res.stream) {
          if (opts.signal?.aborted) break;
          let text = "";
          try {
            text = chunk.text();
          } catch {
            text = ""; // a chunk with no text part (safety metadata)
          }
          if (!text) continue;
          started = true;
          written += text.length;
          yield { type: "text", text };
        }
        if (!opts.signal?.aborted) {
          const final = await res.response;
          recordLlmCall({ provider: "gemini", model: modelName, tier, feature, ok: true, usage: geminiUsage(final.usageMetadata) });
        } else {
          // stopped halfway: Google gives no count, but what was sent and written is billed (about 4 characters a token)
          const chars = JSON.stringify(parts).length + String(opts.systemInstruction ?? "").length;
          recordLlmCall({ provider: "gemini", model: modelName, tier, feature, ok: true, usage: { input: Math.ceil(chars / 4), cached: 0, output: Math.ceil(written / 4), thinking: 0 } });
        }
        yield { type: "done", model: modelName, key: `…${state.key.slice(-4)}`, paid: Boolean(state.paid) };
        return;
      } catch (err) {
        recordLlmCall({ provider: "gemini", model: modelName, tier, feature, ok: false });
        if (started || opts.signal?.aborted) throw err;
        errors.push(`${modelName}…${state.key.slice(-4)}: ${msgOf(err).slice(0, 160)}`);
        opts.onError?.({ model: modelName, key: `…${state.key.slice(-4)}`, message: msgOf(err).slice(0, 300) });
        if (isKeyDeadError(err)) {
          noteLocation(state, err);
          state.cooldownUntil = Date.now() + DAILY_COOLDOWN_MS;
          break;
        }
        if (isDailyQuotaError(err) || isModelUnavailableError(err)) state.modelCooldown[modelName] = Date.now() + DAILY_COOLDOWN_MS;
        else if (isRateLimited(err)) state.modelCooldown[modelName] = Date.now() + hintedDelayMs(err);
      }
    }
  }
  throw new Error(`every Gemini key/model failed: ${errors.slice(-2).join(" | ") || "all parked"}`);
}

// ── Embeddings ("Ask the pool" document search) ──────────────────────────────

export const EMBED_MODEL = "gemini-embedding-2";
export const EMBED_DIMS = 768;

/**
 * Gemini embedding 2 has no task parameter: the task is written into the text, and queries and documents must use
 * these two formats consistently (Google's documented pair for search).
 */
export const embedQueryText = (q: string) => `task: search result | query: ${q}`;
export const embedDocumentText = (title: string, text: string) => `title: ${title || "none"} | text: ${text}`;

/**
 * Embeds texts (already in one of the formats above) with Gemini embedding 2 at 768 dimensions (unit length), up to 100 per request. Free keys
 * first, then the paid key when the chat may use it (CHAT_PAID_KEY=on: paid key first).
 * Returns null when no key could do it. Usage is metered like any other call (feature "chat-embed").
 */
export async function geminiEmbed(texts: string[], feature = "chat-embed"): Promise<number[][] | null> {
  if (!texts.length) return [];
  await ensureAdminKeys();
  const pool = getPool();
  const now = Date.now();
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 100) {
    const batch = texts.slice(i, i + 100);
    let done: number[][] | null = null;
    for (const state of visitOrder(pool, feature, process.env.CHAT_PAID_KEY === "on" ? "paid" : undefined)) {
      if (state.cooldownUntil > now) continue;
      if (!paidAllowed(state, EMBED_MODEL, feature)) continue;
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${EMBED_MODEL}:batchEmbedContents`, {
          method: "POST",
          headers: { "x-goog-api-key": state.key, "content-type": "application/json" },
          body: JSON.stringify({
            requests: batch.map((t) => ({ model: `models/${EMBED_MODEL}`, content: { parts: [{ text: t.slice(0, 20_000) }] }, outputDimensionality: EMBED_DIMS })),
          }),
          signal: AbortSignal.timeout(30_000),
        });
        const body = (await res.json().catch(() => ({}))) as { embeddings?: Array<{ values: number[] }>; usageMetadata?: { promptTokenCount?: number }; error?: { message?: string } };
        if (!res.ok || !body.embeddings || body.embeddings.length !== batch.length) {
          const err = new Error(`[${res.status}] ${body.error?.message ?? "no embeddings"}`);
          recordLlmCall({ provider: "gemini", model: EMBED_MODEL, tier: state.paid ? "paid" : "free", feature, ok: false });
          if (isKeyDeadError(err)) state.cooldownUntil = Date.now() + DAILY_COOLDOWN_MS;
          continue;
        }
        recordLlmCall({
          provider: "gemini",
          model: EMBED_MODEL,
          tier: state.paid ? "paid" : "free",
          feature,
          ok: true,
          usage: { input: body.usageMetadata?.promptTokenCount ?? 0, cached: 0, output: 0, thinking: 0 },
        });
        done = body.embeddings.map((e) => e.values);
        break;
      } catch {
        // network / timeout: next key
      }
    }
    if (!done) return null;
    out.push(...done);
  }
  return out;
}
