import "server-only";
import Anthropic, {
  APIConnectionError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  ContentTooLargeError,
  NotFoundError,
  OverloadedError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
} from "@anthropic-ai/sdk";
import { env } from "@/lib/env";
import { ChatPoolError } from "@/lib/key-pool";
import { llmFeature } from "@/lib/llm/context";
import type { TokenUse } from "@/lib/llm/pricing";
import { recordLlmCall } from "@/lib/llm/usage";

/**
 * Anthropic Claude as an optional, paid judge (Domain Shortlisting). One key (ANTHROPIC_API_KEY), no pool:
 * failures are thrown as ChatPoolError so the caller's escalation logic treats Claude like the pooled
 * providers in key-pool.ts:
 *   429 rate limit / 529 overloaded / 401 / 402 / 403 → "exhausted", throttled (capacity or key problem: go elsewhere)
 *   404 (unknown model)                              → "model"
 *   413 / stop_reason model_context_window_exceeded  → "context"
 *   400 / 422 / refusal                              → "request" (the request itself failed)
 *   network, timeout, 5xx, max_tokens, empty answer  → "exhausted", not throttled (a plain failure)
 *
 * The request: system prompt, then the résumé (PDF document block, or image block) before the user
 * text, structured outputs (output_config.format json_schema), adaptive thinking with an effort level
 * (default "high"; Opus 5.5 would otherwise run "medium"), no temperature / top_p / top_k (400 on these
 * models). Streamed (finalMessage) so long thinking never hits an HTTP timeout. Server-side refusal
 * fallbacks ("default", beta server-side-fallback-2026-07-01) on the models that take them.
 *
 * Usage: every attempt is metered under the call's feature as provider "anthropic", tier "paid" (real
 * spend), priced in pricing.ts. With a fallback, each model that ran is metered at its own price; a
 * declined attempt counts as a failure with its tokens.
 */

export const ANTHROPIC_DEFAULT_MODEL = "claude-opus-5-5";

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AnthropicJsonOptions {
  model: string;
  system: string;
  user: string;
  /** The résumé itself (base64): a PDF as a document block, an image as an image block. */
  pdf?: { mimeType: string; data: string } | null;
  /** JSON Schema the answer must match (e.g. strictJsonSchema(...) from key-pool.ts). */
  jsonSchema: Record<string, unknown>;
  /** Whole call, retries included. */
  timeoutMs: number;
  /** Usage-meter label (a surrounding llm context wins, as for the other providers). */
  feature: string;
  effort?: AnthropicEffort;
}

/** Room for adaptive thinking at high effort plus the JSON answer; streamed, so no HTTP timeout risk. */
const MAX_TOKENS = 64_000;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export function hasAnthropicKey(): boolean {
  return env.anthropic.apiKey.length > 0;
}

/**
 * Models that take server-side `fallbacks` (Opus 5.5 / 5, Sonnet 5.5, Fable / Mythos 5.x). Haiku 5.5 has
 * none (a list is a 400), and older models do not need it.
 */
export function supportsServerFallback(model: string): boolean {
  return /^claude-(opus-5|sonnet-5-5|fable-5|mythos-5)/i.test(model);
}

const g = globalThis as unknown as { __anthropicClient?: { key: string; client: Anthropic } };

function client(apiKey: string): Anthropic {
  const hit = g.__anthropicClient;
  if (hit && hit.key === apiKey) return hit.client;
  // The key is passed explicitly: the server must never pick up a developer's `ant auth login` profile.
  // One SDK retry: a rate limit should reach the caller's escalation quickly, not wait out backoffs.
  const created = new Anthropic({ apiKey, maxRetries: 1 });
  g.__anthropicClient = { key: apiKey, client: created };
  return created;
}

/** An SDK error (or anything thrown) → the ChatPoolError the domain router understands. Pure. */
export function anthropicPoolError(err: unknown, model: string): ChatPoolError {
  if (err instanceof ChatPoolError) return err;
  const label = `anthropic/${model}`;
  const detail = (err instanceof Error ? err.message : String(err)).slice(0, 160);
  // Most specific first: OverloadedError is a subclass of InternalServerError; the connection
  // errors (timeouts included) and the abort are subclasses of APIError.
  if (err instanceof RateLimitError) return new ChatPoolError(`${label}: rate limited (${detail})`, "exhausted", true);
  if (err instanceof OverloadedError) return new ChatPoolError(`${label}: overloaded (${detail})`, "exhausted", true);
  if (err instanceof NotFoundError) return new ChatPoolError(`${label}: model unavailable (${detail})`, "model");
  if (err instanceof ContentTooLargeError) return new ChatPoolError(`${label}: prompt too large for the model`, "context");
  if (err instanceof AuthenticationError || err instanceof PermissionDeniedError || err instanceof PaymentRequiredError) {
    // A dead or unfunded key: like a fully parked pool in key-pool.ts (throttled, so the caller moves on).
    return new ChatPoolError(`${label}: key refused (${detail})`, "exhausted", true);
  }
  if (err instanceof BadRequestError || err instanceof UnprocessableEntityError) {
    return new ChatPoolError(`${label}: request rejected (${detail})`, "request");
  }
  if (err instanceof APIUserAbortError || err instanceof APIConnectionError) {
    return new ChatPoolError(`${label}: no answer in time / connection failed (${detail})`, "exhausted", false);
  }
  if (err instanceof APIError) {
    // An error inside the stream arrives as a plain APIError (status 200 or unset): branch on its type.
    if (err.type === "rate_limit_error" || err.type === "overloaded_error") {
      return new ChatPoolError(`${label}: ${err.type} (${detail})`, "exhausted", true);
    }
    if (err.type === "not_found_error") return new ChatPoolError(`${label}: model unavailable (${detail})`, "model");
    if (err.type === "invalid_request_error") return new ChatPoolError(`${label}: request rejected (${detail})`, "request");
  }
  return new ChatPoolError(`${label}: ${detail}`, "exhausted", false);
}

/** The usage fields read here (a structural slice of the SDK's BetaUsage, so tests can build one). */
export interface AnthropicUsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  output_tokens_details?: { thinking_tokens: number } | null;
  iterations?: Array<{
    type: string;
    model?: string | null;
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  }> | null;
}

export interface AnthropicAttempt {
  model: string;
  /** The attempt whose message was returned (the others ran and declined). */
  served: boolean;
  use: TokenUse;
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * A response's usage → one metered attempt per model that ran. Input counts every prompt token
 * (uncached + cache reads + cache writes; cache writes priced as input), `cached` the cache reads;
 * output_tokens includes thinking, split out when the API reports it. With a server-side fallback,
 * usage.iterations is the per-attempt record (top-level usage covers only the served attempt). Pure.
 */
export function anthropicAttempts(usage: AnthropicUsageLike, servedModel: string, requestedModel: string): AnthropicAttempt[] {
  const thinkingTop = n(usage.output_tokens_details?.thinking_tokens);
  const split = (output: number, thinking: number) => {
    const t = Math.min(thinking, output);
    return { output: output - t, thinking: t };
  };
  const iters = (usage.iterations ?? []).filter((e) => e.type === "message" || e.type === "fallback_message");
  if (iters.length <= 1) {
    const cached = n(usage.cache_read_input_tokens);
    return [
      {
        model: servedModel,
        served: true,
        use: {
          input: n(usage.input_tokens) + cached + n(usage.cache_creation_input_tokens),
          cached,
          ...split(n(usage.output_tokens), thinkingTop),
        },
      },
    ];
  }
  return iters.map((e, i) => {
    const last = i === iters.length - 1;
    const cached = n(e.cache_read_input_tokens);
    return {
      model: (e.model || (e.type === "message" ? requestedModel : servedModel)).slice(0, 80),
      served: last,
      use: {
        input: n(e.input_tokens) + cached + n(e.cache_creation_input_tokens),
        cached,
        ...split(n(e.output_tokens), last ? thinkingTop : 0),
      },
    };
  });
}

/** The document / image block for the résumé (base64 without line breaks, as the API requires). */
function fileBlock(file: { mimeType: string; data: string }, model: string): Anthropic.Beta.Messages.BetaContentBlockParam {
  const data = file.data.replace(/\s+/g, "");
  const mime = (file.mimeType || "application/pdf").toLowerCase();
  if (mime === "application/pdf") return { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
  if (IMAGE_TYPES.has(mime)) {
    return { type: "image", source: { type: "base64", media_type: mime as "image/jpeg" | "image/png" | "image/gif" | "image/webp", data } };
  }
  throw new ChatPoolError(`anthropic/${model}: unsupported file type ${mime}`, "request");
}

/**
 * One structured-output judgement from Claude. Returns the JSON text of the final text block; throws
 * ChatPoolError (see the header for the mapping). Never logs the key.
 */
export async function anthropicJson(opts: AnthropicJsonOptions): Promise<{ text: string }> {
  const model = opts.model || ANTHROPIC_DEFAULT_MODEL;
  const feature = llmFeature(opts.feature);
  const apiKey = env.anthropic.apiKey;
  if (!apiKey) throw new ChatPoolError("anthropic: no API key configured", "exhausted", true);

  const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = [];
  if (opts.pdf?.data) content.push(fileBlock(opts.pdf, model));
  content.push({ type: "text", text: opts.user });

  const fallback = supportsServerFallback(model);
  let message: Anthropic.Beta.Messages.BetaMessage;
  try {
    const stream = client(apiKey).beta.messages.stream(
      {
        model,
        max_tokens: MAX_TOKENS,
        system: opts.system,
        messages: [{ role: "user", content }],
        thinking: { type: "adaptive" },
        output_config: { effort: opts.effort ?? "high", format: { type: "json_schema", schema: opts.jsonSchema } },
        ...(fallback ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
      },
      // The signal bounds the whole call (the SDK's retry included); timeout bounds each attempt.
      { timeout: opts.timeoutMs, signal: AbortSignal.timeout(opts.timeoutMs) },
    );
    message = await stream.finalMessage();
  } catch (err) {
    recordLlmCall({ provider: "anthropic", model, tier: "paid", feature, ok: false });
    throw anthropicPoolError(err, model);
  }

  // Billed whatever the outcome: meter every attempt before reading the answer.
  const refused = message.stop_reason === "refusal";
  for (const a of anthropicAttempts(message.usage, message.model || model, model)) {
    recordLlmCall({ provider: "anthropic", model: a.model, tier: "paid", feature, ok: a.served && !refused, usage: a.use });
  }

  const label = `anthropic/${message.model || model}`;
  if (refused) {
    const category = message.stop_details?.category ?? "unspecified";
    throw new ChatPoolError(`${label}: declined (refusal, category ${category})`, "request");
  }
  if (message.stop_reason === "max_tokens") {
    throw new ChatPoolError(`${label}: answer cut off at max_tokens`, "exhausted", false);
  }
  if (message.stop_reason === "model_context_window_exceeded") {
    throw new ChatPoolError(`${label}: prompt too large for the model`, "context");
  }
  let text = "";
  for (const block of message.content) if (block.type === "text") text = block.text;
  if (!text.trim()) throw new ChatPoolError(`${label}: empty response`, "exhausted", false);
  return { text };
}
