import "server-only";
import { hasProviderKeys, pooledChatJson } from "@/lib/key-pool";

/**
 * "Ask the pool" — the last steps when Gemini can't answer. The order is: the free Gemini keys → the paid
 * Gemini key up to CHAT_DAILY_INR a day (CHAT_PAID_KEY=after-free) → Groq's free model (answers only) → Mistral's free models.
 *
 * Measured 2026-12-14: Groq's gpt-oss-120b is a strong, very fast writer, but our one key may use 8,000 tokens a minute, so it
 * fits one answer a minute and never a plan (12,600 tokens). Mistral (2026-12-13): Ministral 14B and 8B answer on all our keys,
 * 2 requests a minute each, so about 20 a minute together; Mistral Small / Medium allow 0 requests on the free plan.
 *
 * Ministral is a weaker writer, but every sentence still passes the same checks against the data before it is shown.
 * CHAT_MISTRAL=off / CHAT_GROQ=off switch a step off; CHAT_MISTRAL=only and CHAT_GROQ=only skip Gemini (to test that step).
 */
const MODELS = (process.env.CHAT_MISTRAL_MODELS || "ministral-14b-latest,ministral-8b-latest").split(",").map((m) => m.trim()).filter(Boolean);
const GROQ_MODEL = process.env.CHAT_GROQ_MODEL || "openai/gpt-oss-120b";
/** About 4 characters a token, and the answer needs room too: a longer prompt is refused by Groq's per-minute limit. */
const GROQ_MAX_CHARS = 26_000;

/**
 * CHAT_MODEL=provider:model — one chosen model plans and writes every answer (V1: the system must hold up whatever model
 * is plugged in, e.g. CHAT_MODEL=mistral:ministral-8b-latest or CHAT_MODEL=gemini:gemini-2.5-flash). Unset: the usual
 * chain of free models. The checks against the data, the splits and the code-made facts are the same for every model.
 */
export function chosenModel(): { provider: "gemini" | "mistral"; model: string } | null {
  const m = /^(gemini|mistral):\s*(\S+)$/i.exec((process.env.CHAT_MODEL ?? "").trim());
  return m ? { provider: m[1].toLowerCase() as "gemini" | "mistral", model: m[2] } : null;
}
/** The Gemini models to use instead of the usual list, when CHAT_MODEL chose one. */
export const geminiChoice = (): string[] | null => (chosenModel()?.provider === "gemini" ? [chosenModel()!.model] : null);
/** Skip Gemini for the plan. */
export const mistralOnly = () => process.env.CHAT_MISTRAL === "only" || chosenModel()?.provider === "mistral";
/** Skip Gemini for the answer. */
export const geminiOff = () => mistralOnly() || process.env.CHAT_GROQ === "only";
export const mistralReady = () => process.env.CHAT_MISTRAL !== "off" && hasProviderKeys("mistral");
const groqReady = () => process.env.CHAT_GROQ !== "off" && !mistralOnly() && hasProviderKeys("groq");
export const backupReady = () => groqReady() || mistralReady();
/** Its answers carry a note and are never kept in the cache. */
export const isWeakBackup = (model?: string) => /stral/i.test(model ?? "");

interface Ask {
  system: string;
  user: string;
  json: boolean;
  temperature: number;
}

/** The first Mistral model that answers. Throws when none does. */
export async function askMistral(req: Ask): Promise<{ text: string; model: string }> {
  const errors: string[] = [];
  const chosen = chosenModel();
  for (const model of chosen?.provider === "mistral" ? [chosen.model] : MODELS) {
    try {
      // the only model in use (CHAT_MISTRAL=only, or CHAT_MODEL=mistral:…) waits for a free key instead of failing: nowhere else to go
      const { text } = await pooledChatJson("mistral", model, { system: req.system, user: req.user, temperature: req.temperature, plainText: !req.json, timeoutMs: 25_000, singleRound: !mistralOnly(), maxWaitMs: mistralOnly() ? 40_000 : undefined, feature: "chat" });
      return { text, model };
    } catch (err) {
      errors.push(err instanceof Error ? err.message.slice(0, 160) : String(err));
    }
  }
  throw new Error(`Mistral is unavailable too: ${errors.join(" | ")}`);
}

/** An answer when Gemini is out: Groq when the question fits its limit, else Mistral. */
export async function askBackupWriter(req: Ask): Promise<{ text: string; model: string }> {
  if (groqReady() && req.system.length + req.user.length <= GROQ_MAX_CHARS) {
    try {
      const { text } = await pooledChatJson("groq", GROQ_MODEL, { system: req.system, user: req.user, temperature: req.temperature, plainText: true, reasoningEffort: "low", timeoutMs: 15_000, singleRound: true, feature: "chat" });
      return { text: plainMarks(text), model: GROQ_MODEL };
    } catch (err) {
      if (process.env.CHAT_DEBUG) console.warn(`[chat] groq: ${(err as Error)?.message?.slice(0, 200)}`);
    }
  }
  if (!mistralReady()) throw new Error("the backup AI is unavailable");
  return askMistral(req);
}

/** gpt-oss writes typographic spaces, hyphens and 【E1】: the checks read plain ones. */
function plainMarks(t: string): string {
  return t.replace(/[\u200b-\u200d\u2060\ufeff]/g, "").replace(/(\d) %/g, "$1%").replace(/[   ]/g, " ").replace(/[‐‑]/g, "-").replace(/【\s*(E\d+(?:\s*,\s*E\d+)*)[^】]*】/g, "[$1]");
}
