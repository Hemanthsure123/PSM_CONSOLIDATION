"use server";

import { llmUsageReport, type UsageReport } from "@/lib/llm/usage";
import type { ActionResult } from "@/lib/types";

/** The website's AI usage screen (1.17.0): calls, tokens and cost per day, feature and model. No keys. */
export async function getAiUsage(days = 14): Promise<ActionResult<UsageReport>> {
  try {
    return { ok: true, data: await llmUsageReport(Number(days) || 14) };
  } catch (err) {
    console.error("[ai-usage] report failed:", err instanceof Error ? err.message.slice(0, 200) : err);
    return {
      ok: false,
      error: "The usage couldn't be read right now. Try again.",
    };
  }
}
