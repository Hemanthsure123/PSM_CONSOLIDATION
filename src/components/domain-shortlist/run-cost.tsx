"use client";

import { Clock, Coins } from "lucide-react";
import { formatDuration, formatTokens, formatUsd, type RunUsage } from "@/lib/llm/run-usage";

/**
 * A run's model usage and time: input tokens and their cost, output tokens (with reasoning) and
 * theirs, the total, the time taken and the per-resume average. Costs are list prices — what the
 * calls would cost on a paid key; the free keys spend nothing (the AI usage page shows real spend).
 */
export function RunCost({ usage, ms, resumes }: { usage: RunUsage; ms: number; resumes: number }) {
  const out = usage.outputTokens + usage.thinkingTokens;
  const perResume = resumes ? usage.costUsd / resumes : 0;
  const cells: { label: string; value: string; hint: string }[] = [
    { label: "Input", value: `${formatTokens(usage.inputTokens)} tokens`, hint: formatUsd(usage.inputCostUsd) },
    { label: "Output", value: `${formatTokens(out)} tokens`, hint: `${formatUsd(usage.outputCostUsd)}${usage.thinkingTokens ? ` · ${formatTokens(usage.thinkingTokens)} reasoning` : ""}` },
    { label: "Total cost", value: formatUsd(usage.costUsd), hint: resumes ? `${formatUsd(perResume)} per resume` : "" },
    { label: "Time taken", value: formatDuration(ms), hint: resumes ? `${(ms / 1000 / resumes).toFixed(1)} s per resume (in parallel)` : "" },
  ];
  return (
    <div className="rounded-xl border bg-card px-4 py-3 shadow-surface">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
        <span className="flex items-center gap-1.5 font-medium">
          <Coins className="h-4 w-4 text-muted-foreground" aria-hidden /> Model usage and time
        </span>
        <span className="text-xs text-muted-foreground">
          {usage.calls} model call{usage.calls === 1 ? "" : "s"} over {usage.requests} request{usage.requests === 1 ? "" : "s"}
          {usage.cachedRequests ? ` · ${usage.cachedRequests} answered from the cache (free)` : ""}
          {usage.failures ? ` · ${usage.failures} failed call${usage.failures === 1 ? "" : "s"} retried` : ""} · list prices, USD
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {cells.map((c) => (
          <div key={c.label}>
            <dt className="flex items-center gap-1 text-xs text-muted-foreground">
              {c.label === "Time taken" ? <Clock className="h-3.5 w-3.5" aria-hidden /> : null}
              {c.label}
            </dt>
            <dd className="text-sm font-semibold tabular-nums">{c.value}</dd>
            {c.hint ? <dd className="text-xs tabular-nums text-muted-foreground">{c.hint}</dd> : null}
          </div>
        ))}
      </dl>
    </div>
  );
}
