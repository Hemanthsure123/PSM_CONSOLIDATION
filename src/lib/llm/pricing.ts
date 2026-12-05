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

/** Pro-class models cost several times Flash; the paid key serves them only when a feature asks. */
export function isProModel(model: string): boolean {
  return /pro/i.test(model) && !/flash/i.test(model);
}
