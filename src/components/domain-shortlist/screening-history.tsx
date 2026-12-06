"use client";

import * as React from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { Segmented } from "@/components/ui/segmented";
import { Stat, StatGrid } from "@/components/ui/stat";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDuration, formatTokens, formatUsd } from "@/lib/llm/run-usage";
import type { Metric, ScreeningEvals, Verdict } from "@/lib/screening-evals";

/**
 * "Screening accuracy": the screening history (migration 027) against what PSM sent and what the
 * company decided — is the app picking the profiles companies take forward? Read when opened;
 * aggregates only (no names, phone numbers or user ids reach the browser).
 */

type Loaded = { ready: false } | ({ ready: true; days: number; note?: string } & ScreeningEvals);

const PERIODS = [30, 90, 180] as const;

const VERDICT: Record<Verdict, { label: string; variant: "success" | "warning" | "secondary" }> = {
  good: { label: "On target", variant: "success" },
  "needs work": { label: "Below target", variant: "warning" },
  "too few": { label: "Too few yet", variant: "secondary" },
  "no data": { label: "No data yet", variant: "secondary" },
};

const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${Math.round(v * 100)}%`);
const auc = (v: number | null | undefined) => (v === null || v === undefined ? "—" : v.toFixed(2));

function MetricStat({ label, m, format, what }: { label: string; m: Metric; format: (v: number | null) => string; what: string }) {
  const v = VERDICT[m.verdict];
  const ci = m.ci && m.value !== null ? ` · 95% range ${pct(m.ci[0])}–${pct(m.ci[1])}` : "";
  return (
    <div title={`${what}${m.target ? ` Target ${m.target}.` : ""}`}>
      <Stat
        label={label}
        value={format(m.value)}
        tone={m.verdict === "good" ? "success" : m.verdict === "needs work" ? "warning" : "default"}
        hint={
          <span className="flex flex-wrap items-center gap-1.5">
            <Badge variant={v.variant}>{v.label}</Badge>
            <span>
              {m.target ? `target ${m.target} · ` : ""}n = {m.n}
              {ci}
            </span>
          </span>
        }
      />
    </div>
  );
}

export function ScreeningHistory() {
  const [days, setDays] = React.useState<(typeof PERIODS)[number]>(90);
  const [data, setData] = React.useState<Loaded | null>(null);
  const [error, setError] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [open, setOpen] = React.useState(false);

  const load = React.useCallback(async (d: number) => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/evals/screening?days=${d}`, { cache: "no-store" });
      const body = (await res.json().catch(() => ({}))) as Loaded & { error?: string };
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setData(body);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (open) void load(days);
  }, [open, days, load]);

  const s = data && data.ready ? data.summary : null;
  return (
    <details
      className="group rounded-xl border bg-card shadow-surface"
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-5 py-3.5 hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
        <span className="font-display text-[15px] font-semibold tracking-[-0.01em]">Screening accuracy (screening history)</span>
        <span className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <span className="hidden sm:inline">Are we sending the profiles companies take forward?</span>
          <ChevronDown className="h-4 w-4 transition-transform duration-150 group-open:rotate-180" aria-hidden />
        </span>
      </summary>
      <div className="space-y-4 border-t px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-3xl text-xs text-muted-foreground">
            Every run is saved with each candidate&apos;s rank and scores. The company&apos;s decisions come in from the
            company sheets (hourly) and from the earlier batches&apos; tabs whenever a next batch is screened with
            &ldquo;Earlier batches&rdquo; on — so these numbers fill in as companies decide.
          </p>
          <div className="flex items-center gap-2">
            <Segmented ariaLabel="Period" size="sm" value={days} onChange={(d) => setDays(d)} options={PERIODS.map((d) => ({ value: d, label: `${d} days` }))} />
            <Button type="button" variant="outline" size="sm" onClick={() => void load(days)} disabled={loading}>
              <RefreshCw className={loading ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} aria-hidden /> Refresh
            </Button>
          </div>
        </div>

        {error ? <Notice tone="danger">{error}</Notice> : null}
        {data && !data.ready ? (
          <Notice tone="info">The screening history isn&apos;t set up on this server yet (database migration 027). Runs aren&apos;t being saved until it is.</Notice>
        ) : null}
        {data && data.ready && data.note ? <Notice tone="warning">{data.note}</Notice> : null}
        {loading && !data ? <p className="text-sm text-muted-foreground">Reading the screening history…</p> : null}

        {s && data && data.ready ? (
          s.runs === 0 ? (
            <p className="text-sm text-muted-foreground">No screening runs saved in the last {data.days} days yet.</p>
          ) : (
            <>
              <StatGrid cols={4}>
                <Stat label="Runs" value={s.runs} hint={`${s.screened.toLocaleString("en-IN")} résumés screened`} />
                <Stat label="Shortlisted by the app" value={s.shortlisted} hint={`${s.sent} sent · ${s.decided} decided by the company`} />
                <Stat label="Model cost" value={formatUsd(s.totalCostUsd)} hint={`${formatTokens(s.totalInputTokens)} in · ${formatTokens(s.totalOutputTokens)} out`} />
                <Stat
                  label="Per résumé"
                  value={s.costPerResume.value === null ? "—" : formatUsd(s.costPerResume.value)}
                  hint={s.msPerResume.value === null ? "" : `median ${formatDuration(s.msPerResume.value)} to screen one`}
                />
              </StatGrid>

              <div>
                <h4 className="mb-2 text-[13px] font-medium">Did the company take forward what we sent?</h4>
                <StatGrid cols={3}>
                  <MetricStat label="Passed the company's first filter" m={s.passRate} format={pct} what="Of the sent candidates the company decided on, the share it moved past its résumé screen / first round." />
                  <MetricStat label="…of the app's picks" m={s.passRateAppPicks} format={pct} what="The same, for sent candidates the app had shortlisted." />
                  <MetricStat label="…of people added by hand" m={s.passRateHumanAdded} format={pct} what="The same, for sent candidates the app had not shortlisted (added in the manual review)." />
                </StatGrid>
              </div>

              <div>
                <h4 className="mb-2 text-[13px] font-medium">Does the app rank the right people higher?</h4>
                <StatGrid cols={4}>
                  <MetricStat label="Ranking (rank score)" m={s.aucRankScore} format={auc} what="Inside one run: how often an advanced candidate had a higher rank score than a rejected one (0.50 = chance, 1.00 = perfect)." />
                  <MetricStat label="Ranking (domain fit)" m={s.aucDomainScore} format={auc} what="The same for the domain-fit score alone." />
                  <MetricStat label="App picks that were sent" m={s.precision} format={pct} what="Of the app's shortlist, the share PSM sent (runs with recorded sends only)." />
                  <MetricStat label="Sends the app had picked" m={s.recall} format={pct} what="Of the candidates PSM sent, the share the app had shortlisted." />
                </StatGrid>
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                <div>
                  <h4 className="mb-2 text-[13px] font-medium">Pass rate by domain-fit band (should rise with the band)</h4>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Domain fit</TableHead>
                        <TableHead className="text-right">Decided</TableHead>
                        <TableHead className="text-right">Passed</TableHead>
                        <TableHead className="text-right">Pass rate</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {s.calibration.map((b) => (
                        <TableRow key={b.band}>
                          <TableCell>{b.band}</TableCell>
                          <TableCell className="text-right tabular-nums">{b.decided}</TableCell>
                          <TableCell className="text-right tabular-nums">{b.passed}</TableCell>
                          <TableCell className="text-right tabular-nums">{pct(b.rate)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <div>
                  <h4 className="mb-2 text-[13px] font-medium">Must-haves and model reliability</h4>
                  <StatGrid cols={3}>
                    <MetricStat label="Met must-haves: passed" m={s.mandatoryPass.meets} format={pct} what="Pass rate of sent candidates the app said meet every must-have." />
                    <MetricStat label="Missed must-haves: passed" m={s.mandatoryPass.misses} format={pct} what="Pass rate of sent candidates the app said miss a must-have (should be lower)." />
                    <MetricStat label="Scored by a fallback model" m={s.fallbackShare} format={pct} what="Résumés scored by a model other than the run's main one (rate limits). Mixed models make scores less comparable." />
                  </StatGrid>
                </div>
              </div>

              <div>
                <h4 className="mb-2 text-[13px] font-medium">Runs</h4>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Day</TableHead>
                        <TableHead>Company · role</TableHead>
                        <TableHead>Batch</TableHead>
                        <TableHead>Ranking</TableHead>
                        <TableHead className="text-right">Screened</TableHead>
                        <TableHead className="text-right">Shortlisted</TableHead>
                        <TableHead className="text-right">Sent (app picks)</TableHead>
                        <TableHead className="text-right">Passed / decided</TableHead>
                        <TableHead className="text-right">Ranking</TableHead>
                        <TableHead className="text-right">Cost</TableHead>
                        <TableHead className="text-right">Time</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.runs.map((r) => (
                        <TableRow key={r.id}>
                          <TableCell className="whitespace-nowrap tabular-nums">{r.runDay}</TableCell>
                          <TableCell className="max-w-[280px]">
                            <span className="block truncate font-medium" title={r.runName}>
                              {[r.company, r.role].filter(Boolean).join(" · ") || r.runName || "—"}
                            </span>
                            <span className="block text-[11px] text-muted-foreground">
                              {r.source === "automation" ? "Sheet automation" : "Web"}
                              {r.runBy && r.runBy !== "web" && r.runBy !== "automation" ? ` · ${r.runBy}` : ""}
                            </span>
                          </TableCell>
                          <TableCell className="tabular-nums">{r.batchNo ?? "—"}</TableCell>
                          <TableCell className="whitespace-nowrap text-xs">{r.internalFirst === false ? "Best résumé first" : r.internalFirst ? "Assessed first" : "—"}</TableCell>
                          <TableCell className="text-right tabular-nums">{r.screened}</TableCell>
                          <TableCell className="text-right tabular-nums">{r.shortlisted}</TableCell>
                          <TableCell className="text-right tabular-nums">{r.sent ? `${r.sent} (${r.sentShortlisted})` : "—"}</TableCell>
                          <TableCell className="text-right tabular-nums">{r.decided ? `${r.passed} / ${r.decided} (${pct(r.passRate)})` : "—"}</TableCell>
                          <TableCell className="text-right tabular-nums" title={r.aucPairs ? `${r.aucPairs} advanced–rejected pairs` : ""}>
                            {auc(r.auc)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums" title={r.costPerResume === null ? "" : `${formatUsd(r.costPerResume)} per résumé`}>
                            {formatUsd(r.costUsd)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{r.runMs ? formatDuration(r.runMs) : "—"}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  Costs are list prices for the model calls (free keys spend nothing). Below-target verdicts need at least 10
                  decided cases; with fewer, the number is shown but not judged.
                </p>
              </div>
            </>
          )
        ) : null}
      </div>
    </details>
  );
}
