/**
 * Self-test for the optional Claude judge (src/lib/llm/anthropic.ts): key detection, SDK error → ChatPoolError
 * mapping, usage → metered attempts (thinking, cache reads, server-side fallback iterations), Claude prices, and
 * the usage meter keeping Claude's spend out of the paid Gemini budget. Pure: no network, no database, no key.
 * ANTHROPIC_API_KEY is removed from this process first, so nothing here can ever spend money.
 *   npx tsx scripts/anthropic-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { APIConnectionTimeoutError, APIError, APIUserAbortError } from "@anthropic-ai/sdk";
import { ChatPoolError } from "@/lib/key-pool";
import {
  ANTHROPIC_DEFAULT_MODEL,
  anthropicAttempts,
  anthropicJson,
  anthropicPoolError,
  hasAnthropicKey,
  supportsServerFallback,
} from "@/lib/llm/anthropic";
import { collectLlmUsage } from "@/lib/llm/context";
import { chatPrice, costSplit } from "@/lib/llm/pricing";
import { paidSpentToday, recordLlmCall } from "@/lib/llm/usage";

delete process.env.ANTHROPIC_API_KEY;

let passed = 0;
const tests: [string, () => void | Promise<void>][] = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

const apiError = (status: number, type: string) =>
  APIError.generate(status, { type: "error", error: { type, message: "made-up" } }, "made-up", new Headers());

function expectKind(err: ChatPoolError, kind: ChatPoolError["kind"], throttled = false) {
  assert.ok(err instanceof ChatPoolError);
  assert.equal(err.kind, kind, err.message);
  assert.equal(err.throttled, throttled, err.message);
}

test("key: absent without ANTHROPIC_API_KEY, present (trimmed, unquoted) with one", () => {
  assert.equal(hasAnthropicKey(), false);
  process.env.ANTHROPIC_API_KEY = "   ";
  assert.equal(hasAnthropicKey(), false);
  process.env.ANTHROPIC_API_KEY = '"made-up-not-a-key"';
  assert.equal(hasAnthropicKey(), true);
  delete process.env.ANTHROPIC_API_KEY;
  assert.equal(hasAnthropicKey(), false);
});

test("no key: anthropicJson throws 'exhausted' + throttled before any network call", async () => {
  await assert.rejects(
    anthropicJson({ model: ANTHROPIC_DEFAULT_MODEL, system: "s", user: "u", jsonSchema: { type: "object" }, timeoutMs: 1_000, feature: "selftest" }),
    (err: unknown) => {
      expectKind(err as ChatPoolError, "exhausted", true);
      return true;
    },
  );
});

test("default model and server-side fallback support", () => {
  assert.equal(ANTHROPIC_DEFAULT_MODEL, "claude-opus-5-5");
  assert.ok(supportsServerFallback("claude-opus-5-5"));
  assert.ok(supportsServerFallback("claude-sonnet-5-5"));
  assert.ok(supportsServerFallback("claude-opus-5"));
  assert.ok(!supportsServerFallback("claude-haiku-5-5"), "Haiku 5.5 has no server-side fallback");
  assert.ok(!supportsServerFallback("claude-opus-4-8"));
});

test("errors: rate limit / overload → exhausted+throttled; 404 → model; 413 → context; 400 → request", () => {
  const m = "claude-opus-5-5";
  expectKind(anthropicPoolError(apiError(429, "rate_limit_error"), m), "exhausted", true);
  expectKind(anthropicPoolError(apiError(529, "overloaded_error"), m), "exhausted", true);
  expectKind(anthropicPoolError(apiError(404, "not_found_error"), m), "model");
  expectKind(anthropicPoolError(apiError(413, "request_too_large"), m), "context");
  expectKind(anthropicPoolError(apiError(400, "invalid_request_error"), m), "request");
  expectKind(anthropicPoolError(apiError(422, "invalid_request_error"), m), "request");
  for (const s of [401, 402, 403]) expectKind(anthropicPoolError(apiError(s, "authentication_error"), m), "exhausted", true);
  expectKind(anthropicPoolError(apiError(500, "api_error"), m), "exhausted", false);
  expectKind(anthropicPoolError(apiError(503, "api_error"), m), "exhausted", false);
});

test("errors: in-stream errors (no status) by type; timeouts, aborts and anything else are plain failures", () => {
  const m = "claude-opus-5-5";
  const inStream = (type: string) => new APIError(undefined, { type: "error", error: { type } }, "made-up", undefined, type as never);
  expectKind(anthropicPoolError(inStream("overloaded_error"), m), "exhausted", true);
  expectKind(anthropicPoolError(inStream("rate_limit_error"), m), "exhausted", true);
  expectKind(anthropicPoolError(inStream("not_found_error"), m), "model");
  expectKind(anthropicPoolError(inStream("api_error"), m), "exhausted", false);
  expectKind(anthropicPoolError(new APIConnectionTimeoutError(), m), "exhausted", false);
  expectKind(anthropicPoolError(new APIUserAbortError(), m), "exhausted", false);
  expectKind(anthropicPoolError(new Error("boom"), m), "exhausted", false);
  const own = new ChatPoolError("x", "context");
  assert.equal(anthropicPoolError(own, m), own, "a ChatPoolError passes through unchanged");
});

test("usage: one attempt — cache reads count as input and as cached, thinking split out of output", () => {
  const [a, ...rest] = anthropicAttempts(
    { input_tokens: 2_000, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 1_500, output_tokens_details: { thinking_tokens: 1_200 } },
    "claude-opus-5-5",
    "claude-opus-5-5",
  );
  assert.equal(rest.length, 0);
  assert.deepEqual(a, { model: "claude-opus-5-5", served: true, use: { input: 2_500, cached: 500, output: 300, thinking: 1_200 } });
  // No thinking breakdown: all output is billed as output; nulls read as 0.
  const [b] = anthropicAttempts({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: null, iterations: null }, "m", "m");
  assert.deepEqual(b.use, { input: 10, cached: 0, output: 5, thinking: 0 });
});

test("usage: server-side fallback — each model that ran is its own attempt, only the last is served", () => {
  const attempts = anthropicAttempts(
    {
      input_tokens: 3_000,
      output_tokens: 800,
      output_tokens_details: { thinking_tokens: 600 },
      iterations: [
        { type: "message", model: null, input_tokens: 3_000, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        { type: "fallback_message", model: "claude-opus-5", input_tokens: 3_000, output_tokens: 800, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ],
    },
    "claude-opus-5",
    "claude-opus-5-5",
  );
  assert.deepEqual(
    attempts.map((a) => [a.model, a.served, a.use.output, a.use.thinking]),
    [
      ["claude-opus-5-5", false, 40, 0],
      ["claude-opus-5", true, 200, 600],
    ],
  );
});

test("prices: Opus 5.5 $4/$20 (cache reads $0.20), Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50; fallback models priced", () => {
  assert.deepEqual(chatPrice("claude-opus-5-5"), { input: 4, output: 20, cached: 0.2 });
  assert.deepEqual([chatPrice("claude-sonnet-5-5").input, chatPrice("claude-sonnet-5-5").output], [2, 10]);
  assert.deepEqual([chatPrice("claude-haiku-5-5").input, chatPrice("claude-haiku-5-5").output], [0.1, 0.5]);
  assert.deepEqual([chatPrice("claude-opus-5").input, chatPrice("claude-opus-5").output], [5, 25]);
  assert.deepEqual([chatPrice("claude-opus-4-8").input, chatPrice("claude-opus-4-8").output], [5, 25]);
  // 1M fresh input + 1M cached + 0.5M answer + 0.5M thinking on Opus 5.5 = $4 + $0.20 + $20.
  const split = costSplit("anthropic", "claude-opus-5-5", { input: 2_000_000, cached: 1_000_000, output: 500_000, thinking: 500_000 });
  assert.ok(Math.abs(split.input - 4.2) < 1e-9, String(split.input));
  assert.ok(Math.abs(split.output - 20) < 1e-9, String(split.output));
});

test("meter: Claude calls land in the run's tally at Claude prices and never in the paid Gemini budget", async () => {
  const before = paidSpentToday();
  const { tally, done } = collectLlmUsage(async () => {
    recordLlmCall({ provider: "anthropic", model: "claude-opus-5-5", tier: "paid", feature: "selftest", ok: true, usage: { input: 1_000_000, cached: 0, output: 0, thinking: 0 } });
    recordLlmCall({ provider: "anthropic", model: "claude-opus-5-5", tier: "paid", feature: "selftest", ok: false });
  });
  await done;
  assert.equal(tally.calls, 1);
  assert.equal(tally.failures, 1);
  assert.deepEqual(tally.models, ["anthropic/claude-opus-5-5"]);
  assert.ok(Math.abs(tally.inputCostUsd - 4) < 1e-9, String(tally.inputCostUsd));
  assert.equal(paidSpentToday(), before, "Claude spend must not eat the paid Gemini key's budget");
});

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log(`✓ ${name}`);
    } catch (err) {
      process.exitCode = 1;
      console.error(`✗ ${name}\n  ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`${passed} of ${tests.length} anthropic tests passed`);
})();
