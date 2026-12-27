import "server-only";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

/**
 * Measurement hooks for scripts/eval-chat.ts. Each is off unless its variable is set, and none is set in the app:
 * - CHAT_CAPTURE=<file.jsonl>: every writer prompt is appended as {key, question, deep, correction, system, prompt}, so
 *   another model (for example Opus) can write answers from exactly the evidence and rules the free-key writer got.
 * - CHAT_WRITER_FILE=<map.json>: the writer returns those texts ({key: text}) instead of calling a model. A prompt that is
 *   not in the map fails as "unavailable", so the code composer writes that answer, and the run logs "[replay] miss".
 * - CHAT_PLAN_CACHE=<file.jsonl>: planner replies are stored and reused, so a replay (or a CHAT_WRITER=code run) plans
 *   every question the same way as the run that filled the cache, and every arm gets the same evidence.
 * Keys leave out what changes between runs while the evidence stays the same: today's date, the text of earlier answers
 * (a replay's earlier answers come from another writer), the people and companies those answers named, and a correction.
 */
export const hashKey = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 16);

export const captureOn = (): boolean => !!process.env.CHAT_CAPTURE;
export const replayOn = (): boolean => !!process.env.CHAT_WRITER_FILE;

export function captureWriter(row: { key: string; question: string; deep: boolean; correction: boolean; system: string; prompt: string }): void {
  const file = process.env.CHAT_CAPTURE;
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify(row)}\n`, "utf8");
  } catch (err) {
    console.warn(`[capture] ${(err as Error).message}`);
  }
}

let replayMap: { file: string; texts: Record<string, string> } | undefined;

/** The replayed text for a writer key, or undefined (no map, or a key the map doesn't hold). */
export function replayText(key: string): string | undefined {
  const file = process.env.CHAT_WRITER_FILE;
  if (!file) return undefined;
  if (replayMap?.file !== file) replayMap = { file, texts: JSON.parse(readFileSync(file, "utf8")) as Record<string, string> };
  const text = replayMap.texts[key];
  return typeof text === "string" && text.trim() ? text : undefined;
}

type CachedPlan = { raw: string; backup?: boolean };
let planCache: { file: string; plans: Map<string, CachedPlan> } | undefined;

function plansIn(file: string): Map<string, CachedPlan> {
  if (planCache?.file === file) return planCache.plans;
  const plans = new Map<string, CachedPlan>();
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as { key: string } & CachedPlan;
        plans.set(o.key, { raw: o.raw, backup: o.backup });
      } catch {
        // a line cut off by a stopped run: skip it
      }
    }
  }
  planCache = { file, plans };
  return plans;
}

export function cachedPlan(key: string): CachedPlan | undefined {
  const file = process.env.CHAT_PLAN_CACHE;
  return file ? plansIn(file).get(key) : undefined;
}

export function savePlan(key: string, raw: string, backup?: boolean): void {
  const file = process.env.CHAT_PLAN_CACHE;
  if (!file) return;
  const plans = plansIn(file);
  if (plans.has(key)) return;
  plans.set(key, { raw, backup });
  try {
    appendFileSync(file, `${JSON.stringify({ key, raw, backup })}\n`, "utf8");
  } catch (err) {
    console.warn(`[plan-cache] ${(err as Error).message}`);
  }
}
