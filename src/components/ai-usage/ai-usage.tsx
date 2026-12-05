"use client";

import * as React from "react";
import { RefreshCw } from "lucide-react";
import { getAiUsage } from "@/actions/ai-usage";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Notice } from "@/components/ui/notice";
import { Panel } from "@/components/ui/panel";
import { Segmented } from "@/components/ui/segmented";
import { Stat, StatGrid } from "@/components/ui/stat";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { UsageReport, UsageRow } from "@/lib/llm/usage";

const FEATURE_LABEL: Record<string, string> = {
  screening_job: "Screening jobs (app / sheet automation)",
  domain_screening: "Domain shortlisting (website)",
  resume_analysis: "Resume analysis (website)",
  project_review: "Project reviews",
  resume_links: "Resume links",
  resume_reading: "Resume reading",
  assignment_evaluation: "Assignment evaluation",
  academy_evaluation: "Academy bucketing",
  bucketing: "Candidate bucketing",
  experience_screening: "Experience analysis",
  qa_screening: "QA screening",
  zaggle_screening: "Zaggle SDE 1",
  benchmark_screening: "Benchmark projects",
  sample_profiles: "Sample profiles",
  jd_autofill: "JD autofill",
  trust_review: "Trust review",
  prep_document: "Prep documents",
  prep_research: "Prep research (Google Search)",
  rsa_document: "RSA documents",
  call_summary: "Call summaries",
  feedback_document: "Feedback documents",
  suggestions: "Suggestions",
  other: "Other",
};

const usd = (n: number) => (n >= 1 ? `$${n.toFixed(2)}` : n > 0 ? `$${n.toFixed(4)}` : "$0");
const tok = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n));

interface Group {
  key: string;
  calls: number;
  failures: number;
  input: number;
  output: number;
  cost: number;
  list: number;
}

function group(rows: UsageRow[], by: (r: UsageRow) => string): Group[] {
  const m = new Map<string, Group>();
  for (const r of rows) {
    const k = by(r);
    const g = m.get(k) ?? {
      key: k,
      calls: 0,
      failures: 0,
      input: 0,
      output: 0,
      cost: 0,
      list: 0,
    };
    g.calls += r.calls;
    g.failures += r.failures;
    g.input += r.inputTokens;
    g.output += r.outputTokens + r.thinkingTokens;
    g.cost += r.costUsd;
    g.list += r.listCostUsd;
    m.set(k, g);
  }
  return [...m.values()].sort((a, b) => b.list - a.list || b.calls - a.calls);
}

/**
 * AI usage (1.17.0): what every feature's LLM calls used per day — calls, input and output tokens
 * (thinking included), what the paid Gemini key was charged and what the same calls would cost at paid
 * prices. Today's paid spend against the daily budget is at the top.
 */
export function AiUsage() {
  const [days, setDays] = React.useState(7);
  const [data, setData] = React.useState<UsageReport | null>(null);
  const [error, setError] = React.useState("");
  const [loading, setLoading] = React.useState(false);

  const load = React.useCallback(async (d: number) => {
    setLoading(true);
    setError("");
    const r = await getAiUsage(d);
    setLoading(false);
    if (r.ok) setData(r.data);
    else setError(r.error);
  }, []);

  React.useEffect(() => {
    void load(days);
  }, [days, load]);

  const rows = data?.rows ?? [];
  const byDay = group(rows, (r) => r.day).sort((a, b) => b.key.localeCompare(a.key));
  const byFeature = group(rows, (r) => r.feature);
  const byModel = group(rows, (r) => `${r.provider} · ${r.model} · ${r.tier}`);
  const total = byDay.reduce(
    (s, d) => ({
      list: s.list + d.list,
      cost: s.cost + d.cost,
      calls: s.calls + d.calls,
    }),
    { list: 0, cost: 0, calls: 0 },
  );
  const daysWithUse = byDay.length || 1;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          value={days}
          onChange={setDays}
          ariaLabel="Range"
          options={[
            { value: 1, label: "Today" },
            { value: 7, label: "7 days" },
            { value: 30, label: "30 days" },
          ]}
        />
        <Button type="button" variant="outline" size="sm" onClick={() => void load(days)} disabled={loading}>
          <RefreshCw className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"} /> Refresh
        </Button>
      </div>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {data && !data.ready ? <Notice tone="warning">Usage is recorded once migration 026 is applied. Today&apos;s paid spend is still tracked.</Notice> : null}
      {data?.locationProblem ? (
        <Notice tone="warning">
          Google refuses Gemini key {data.locationProblem.key} from this server&apos;s location (&quot;User location is not supported&quot;). It is parked and the free keys are
          used instead. Google&apos;s forum reports this for paid keys called from Singapore servers.
        </Notice>
      ) : null}
      {data ? (
        <StatGrid cols={4}>
          <Stat
            label="Paid key today"
            value={`${usd(data.paidSpentToday)} of ${usd(data.budgetUsd)}`}
            tone={data.paidSpentToday >= data.budgetUsd ? "danger" : data.paidSpentToday >= data.budgetUsd * 0.8 ? "warning" : "default"}
            hint="Stops for the day at the budget (IST)"
          />
          <Stat label="Paid key charged" value={usd(total.cost)} hint={`In the last ${days === 1 ? "day" : `${days} days`}`} />
          <Stat label="At paid prices" value={usd(total.list)} hint={`What every call would cost · ${usd(total.list / daysWithUse)} a day`} />
          <Stat label="Calls" value={total.calls.toLocaleString("en-IN")} hint="Gemini, OpenAI and Mistral" />
        </StatGrid>
      ) : null}
      {data?.ready && !rows.length ? <EmptyState title="No calls recorded yet" description="Calls appear here within a minute of being made." /> : null}
      {rows.length ? (
        <>
          <Panel title="By feature" description="Output includes thinking tokens (billed like output).">
            <UsageTable groups={byFeature} label={(k) => FEATURE_LABEL[k] ?? k} />
          </Panel>
          <Panel title="By day">
            <UsageTable groups={byDay} label={(k) => k} />
          </Panel>
          <Panel title="By model and key">
            <UsageTable groups={byModel} label={(k) => k} />
          </Panel>
        </>
      ) : null}
    </div>
  );
}

function UsageTable({ groups, label }: { groups: Group[]; label: (k: string) => string }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead className="text-right">Calls</TableHead>
          <TableHead className="text-right">Failed</TableHead>
          <TableHead className="text-right">Input</TableHead>
          <TableHead className="text-right">Output</TableHead>
          <TableHead className="text-right">Paid key</TableHead>
          <TableHead className="text-right">At paid prices</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {groups.map((g) => (
          <TableRow key={g.key}>
            <TableCell className="font-medium">{label(g.key)}</TableCell>
            <TableCell className="text-right tabular-nums">{g.calls.toLocaleString("en-IN")}</TableCell>
            <TableCell className="text-right tabular-nums">{g.failures ? g.failures.toLocaleString("en-IN") : "—"}</TableCell>
            <TableCell className="text-right tabular-nums">{tok(g.input)}</TableCell>
            <TableCell className="text-right tabular-nums">{tok(g.output)}</TableCell>
            <TableCell className="text-right tabular-nums">{usd(g.cost)}</TableCell>
            <TableCell className="text-right tabular-nums">{usd(g.list)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
