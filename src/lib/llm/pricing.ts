/**
 * Gemini paid-tier (Standard) prices, USD per 1M tokens, from Google's pricing page (read 2026-12-05,
 * aistudio.google.com/docs/pricing). Output includes thinking tokens. Free-tier calls cost nothing;
 * list prices are still worked out for them so a day's usage can be read as "what it would cost".
 *
 * Gemini 3.6 / 3.8 Flash have introductory prices until 2026-12-31 and double from 2027-01-01.
 * Models not listed fall back by family (flash-lite, flash, pro) so a new model never reads as free.
 */

export interface Price {
  input: number;
  output: number;
  cached: number;
  /** Prompts above 200k tokens (Pro only). */
  longInput?: number;
  longOutput?: number;
}

const INTRO_END = Date.UTC(2027, 0, 1) - 330 * 60_000; // 2027-01-01 00:00 IST

function intro(at: number): Price {
  return at < INTRO_END ? { input: 0.75, output: 3.75, cached: 0.075 } : { input: 1.5, output: 7.5, cached: 0.15 };
}

const TABLE: Array<[RegExp, (at: number) => Price]> = [
  // Embeddings: input only (published text price; conservative for embedding 2).
  [/^gemini-embedding/, () => ({ input: 0.2, output: 0, cached: 0.2 })],
  [/^gemini-3\.[68]-flash(?!-lite)/, intro],
  [/^gemini-3\.7-flash(?!-lite)/, intro],
  [/^gemini-3\.5-flash-lite/, () => ({ input: 0.3, output: 2.5, cached: 0.03 })],
  [/^gemini-3\.5-flash/, () => ({ input: 1.5, output: 9, cached: 0.15 })],
  [/^gemini-3-flash/, () => ({ input: 0.5, output: 3, cached: 0.05 })],
  [/^gemini-3\.1-flash-lite/, () => ({ input: 0.25, output: 1.5, cached: 0.025 })],
  [/^gemini-3\.1-pro/, () => ({ input: 2, output: 12, cached: 0.2, longInput: 4, longOutput: 18 })],
  [/^gemini-4-(carbon|argon)/, () => ({ input: 4, output: 20, cached: 0.2 })],
  [/^gemini-4-neon/, () => ({ input: 3, output: 15, cached: 0.15 })],
  [/^gemini-4-hydrogen/, () => ({ input: 1.5, output: 7.5, cached: 0.075 })],
  [/^gemini-2\.5-flash-lite/, () => ({ input: 0.1, output: 0.4, cached: 0.01 })],
  [/^gemini-2\.5-flash/, () => ({ input: 0.3, output: 2.5, cached: 0.03 })],
  [
    /^gemini-2\.5-pro/,
    () => ({
      input: 1.25,
      output: 10,
      cached: 0.125,
      longInput: 2.5,
      longOutput: 15,
    }),
  ],
  // Families, for models not listed above.
  [/flash-lite/, () => ({ input: 0.3, output: 2.5, cached: 0.03 })],
  [/flash/, intro],
  [/pro/, () => ({ input: 2, output: 12, cached: 0.2, longInput: 4, longOutput: 18 })],
];

export function geminiPrice(model: string, at = Date.now()): Price {
  const m = model.toLowerCase().replace(/^models\//, "");
  for (const [re, price] of TABLE) if (re.test(m)) return price(at);
  return { input: 2, output: 12, cached: 0.2 };
}

export interface TokenUse {
  input: number;
  cached: number;
  /** Visible answer tokens. */
  output: number;
  thinking: number;
}

/** USD for one call: cached input at the cached rate, output and thinking at the output rate. */
export function geminiCost(model: string, use: TokenUse, at = Date.now()): number {
  const p = geminiPrice(model, at);
  const long = use.input > 200_000;
  const inRate = long && p.longInput ? p.longInput : p.input;
  const outRate = long && p.longOutput ? p.longOutput : p.output;
  const fresh = Math.max(0, use.input - use.cached);
  return (fresh * inRate + use.cached * p.cached + (use.output + use.thinking) * outRate) / 1_000_000;
}

/**
 * OpenAI and Mistral list prices, USD per 1M tokens (read 2026-12-06: openai.com/api/pricing,
 * docs.mistral.ai). Our OpenAI / Mistral keys are free allowances, so these are "what it would cost"
 * (the AI usage view's list cost), never money spent. Unknown models fall back by family.
 * Claude (Anthropic) is a paid key: its list cost is also what was really spent (usage.ts).
 */
const CHAT_TABLE: Array<[RegExp, Price]> = [
  [/^gpt-5\.5/, { input: 5, output: 30, cached: 0.5 }],
  [/^gpt-5\.4-mini/, { input: 0.75, output: 4.5, cached: 0.075 }],
  [/^gpt-5\.4-nano/, { input: 0.2, output: 1.25, cached: 0.02 }],
  [/^gpt-5\.4/, { input: 2.5, output: 15, cached: 0.25 }],
  [/^(gpt-|o\d).*mini/, { input: 0.75, output: 4.5, cached: 0.075 }],
  [/^gpt-/, { input: 5, output: 30, cached: 0.5 }],
  [/^ministral-8b/, { input: 0.15, output: 0.15, cached: 0.015 }],
  [/^ministral-14b/, { input: 0.2, output: 0.2, cached: 0.02 }],
  [/^ministral-3b/, { input: 0.1, output: 0.1, cached: 0.01 }],
  [/^mistral-small/, { input: 0.1, output: 0.3, cached: 0.01 }],
  [/^mistral-medium/, { input: 0.4, output: 2, cached: 0.04 }],
  [/^mistral-large/, { input: 2, output: 6, cached: 0.2 }],
  // Anthropic Claude (paid key, real spend), read 2026-12-15. "cached" = cache reads. Haiku 5.5's
  // price is for prompts up to 100K tokens ($0.50 / $2.50 above; résumé prompts stay well under).
  // Opus 5 / 4.8 are the server-side refusal fallbacks of Opus 5.5.
  [/^claude-opus-5-5/, { input: 4, output: 20, cached: 0.2 }],
  [/^claude-sonnet-5-5/, { input: 2, output: 10, cached: 0.1 }],
  [/^claude-haiku-5-5/, { input: 0.1, output: 0.5, cached: 0.01 }],
  [/^claude-sonnet-5/, { input: 2, output: 10, cached: 0.2 }],
  [/^claude-opus/, { input: 5, output: 25, cached: 0.5 }],
  [/^claude-sonnet/, { input: 3, output: 15, cached: 0.3 }],
  [/^claude-haiku/, { input: 1, output: 5, cached: 0.1 }],
];

export function chatPrice(model: string): Price {
  const m = model.toLowerCase();
  for (const [re, price] of CHAT_TABLE) if (re.test(m)) return price;
  return { input: 1, output: 4, cached: 0.1 };
}

/** One call's cost split into input and output (output includes thinking), USD at list price. */
export function costSplit(provider: string, model: string, use: TokenUse, at = Date.now()): { input: number; output: number } {
  const gemini = provider === "gemini";
  const p = gemini ? geminiPrice(model, at) : chatPrice(model);
  const long = gemini && use.input > 200_000;
  const inRate = long && p.longInput ? p.longInput : p.input;
  const outRate = long && p.longOutput ? p.longOutput : p.output;
  const fresh = Math.max(0, use.input - use.cached);
  return {
    input: (fresh * inRate + use.cached * p.cached) / 1_000_000,
    output: ((use.output + use.thinking) * outRate) / 1_000_000,
  };
}

/** Pro-class models cost several times Flash; the paid key serves them only when a feature asks. */
export function isProModel(model: string): boolean {
  return /pro/i.test(model) && !/flash/i.test(model);
}
