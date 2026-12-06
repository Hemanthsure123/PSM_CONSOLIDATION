"use client";

import * as React from "react";
import { History, Loader2, Sparkles, Table2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import { Field } from "@/components/ui/field";
import { SettingList, SettingRow } from "@/components/ui/setting-row";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Notice } from "@/components/ui/notice";
import { cn } from "@/lib/utils";
import { listSubsheets, readSubsheet } from "@/actions/sheets";
import {
  LESSONS_MAX,
  batchCounts,
  batchPeople,
  detectBatchColumns,
  type BatchColumns,
  type BatchCounts,
  type BatchPerson,
  type SignalCount,
} from "@/lib/domain-batches";
import { formatDuration, formatUsd, readCallUsage, type CallUsage } from "@/lib/llm/run-usage";

/**
 * "Earlier batches" — for batch 2, 3, …: read the company's decisions on the batches already sent,
 * learn what it takes forward, and leave out (or flag) anyone sent before. The lessons are shown for
 * review and can be edited; only what is in the box is used by the screening.
 */

export interface BatchLearningValue {
  on: boolean;
  /** The lessons the screening reads ("" = none yet). */
  lessons: string;
  /** Everyone in the earlier batches, with the company's decision. */
  people: BatchPerson[];
  /** Leave out candidates already sent in an earlier batch (they're listed in the complete CSV). */
  skipSent: boolean;
  batches: string[];
}

export const NO_BATCH_LEARNING: BatchLearningValue = { on: false, lessons: "", people: [], skipSent: true, batches: [] };

interface Tab {
  name: string;
  headers: string[];
  rowCount: number;
  selected: boolean;
  cols: BatchColumns;
}

interface Learned {
  read: { passed: number; rejected: number; failed: number };
  separating: (SignalCount & { lift: number })[];
  model: { mustHave: string[]; preferred: string[]; redFlags: string[]; summary: string } | null;
  modelError: string;
  usage: CallUsage | null;
}

const SAMPLE = 15;

export function BatchLearning({
  value,
  onChange,
  candidateSheetUrl,
  candidateTabs,
  domain,
  mandatory,
  disabled,
}: {
  value: BatchLearningValue;
  onChange: (v: BatchLearningValue) => void;
  candidateSheetUrl: string;
  /** The tabs being screened now — never an "earlier batch" of the same sheet. */
  candidateTabs: string[];
  domain: string;
  mandatory: string;
  disabled: boolean;
}) {
  const [url, setUrl] = React.useState("");
  const [tabs, setTabs] = React.useState<Tab[]>([]);
  const [busy, setBusy] = React.useState<"" | "tabs" | "read" | "learn">("");
  const [error, setError] = React.useState("");
  const [counts, setCounts] = React.useState<BatchCounts | null>(null);
  const [learned, setLearned] = React.useState<Learned | null>(null);
  const sheetUrl = url.trim() || candidateSheetUrl.trim();
  const sameSheet = sheetUrl === candidateSheetUrl.trim();
  const set = (patch: Partial<BatchLearningValue>) => onChange({ ...value, ...patch });

  const loadTabs = async () => {
    setError("");
    setBusy("tabs");
    const res = await listSubsheets(sheetUrl);
    setBusy("");
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setTabs(
      res.data.subsheets.map((s) => ({
        name: s.name,
        headers: s.headers,
        rowCount: s.rowCount,
        // Tabs that look like a batch are pre-selected, never the tabs being screened now.
        selected: /batch|jd/i.test(s.name) && !(sameSheet && candidateTabs.includes(s.name)),
        cols: detectBatchColumns(s.headers),
      })),
    );
  };

  const updateTab = (name: string, patch: Partial<Tab>) => setTabs((prev) => prev.map((t) => (t.name === name ? { ...t, ...patch } : t)));
  const toggleDecision = (t: Tab, col: string) =>
    updateTab(t.name, {
      cols: {
        ...t.cols,
        decisionColumns: t.cols.decisionColumns.includes(col)
          ? t.cols.decisionColumns.filter((c) => c !== col)
          : t.headers.filter((h) => h === col || t.cols.decisionColumns.includes(h)),
      },
    });

  const chosen = tabs.filter((t) => t.selected && !(sameSheet && candidateTabs.includes(t.name)));

  /** Read the chosen tabs and classify everyone; then learn from a sample of each group. */
  const readAndLearn = async () => {
    setError("");
    setLearned(null);
    setBusy("read");
    const people: BatchPerson[] = [];
    for (const t of chosen) {
      const res = await readSubsheet(sheetUrl, t.name);
      if (!res.ok) {
        setBusy("");
        setError(`${t.name}: ${res.error}`);
        return;
      }
      people.push(...batchPeople(t.name, res.data.rows, t.cols));
    }
    const c = batchCounts(people);
    setCounts(c);
    const batches = chosen.map((t) => t.name);
    onChange({ ...value, people, batches });
    if (!c.passed && !c.rejected) {
      setBusy("");
      setError("No company decision was found in the chosen columns — check the decision columns of each tab.");
      return;
    }
    setBusy("learn");
    const sample = (screening: "passed" | "rejected") =>
      people
        .filter((p) => p.screening === screening && p.resumeUrl)
        .slice(0, SAMPLE)
        .map((p) => ({ group: screening, resumeUrl: p.resumeUrl, furthest: p.furthest, feedback: p.feedback }));
    try {
      const res = await fetch("/api/domain/batches/learn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain, mandatory, batches, counts: c, people: [...sample("passed"), ...sample("rejected")] }),
      });
      const data = (await res.json().catch(() => ({}))) as { result?: Learned & { lessons: string }; usage?: unknown; error?: string };
      if (!res.ok || !data.result) {
        setError(data.error || `The server answered HTTP ${res.status}.`);
        return;
      }
      setLearned({ ...data.result, usage: readCallUsage(data.usage) });
      onChange({ ...value, people, batches, lessons: data.result.lessons });
    } catch {
      setError("Can't reach the app's server — check that it's running.");
    } finally {
      setBusy("");
    }
  };

  return (
    <Panel
      title="Earlier batches"
      description="For batch 2 onwards: learn from what the company decided on the batches already sent."
      icon={<History />}
    >
      <SettingList>
        <SettingRow
          id="dom-batches"
          icon={<Sparkles />}
          title="Learn from the company's decisions on earlier batches"
          description="Reads who the company took forward and who it rejected, and screens this batch the same way."
          info={
            <>
              Pick the company sheet&apos;s earlier batch tabs. Each person is classified by the company&apos;s decision columns:
              taken forward at resume screening (even if an interview went badly later), rejected at screening, or no decision
              yet. Up to {SAMPLE} resumes of each group are read; the program counts checkable signals in both (an internship,
              each required technology in projects, a live project, GitHub, coding profiles, quantified results), and one model
              call names what the company seems to want, using its own feedback where the sheet has it. You review and can edit
              the lessons below; only what is in the box is used. Everyone already sent is recognised by phone, user id or full
              name.
            </>
          }
          checked={value.on}
          onCheckedChange={(on) => set({ on })}
          disabled={disabled}
        >
          <div className="space-y-4">
            <Field
              label="Company sheet with the earlier batches"
              htmlFor="dom-batch-url"
              optional
              hint={candidateSheetUrl ? "Leave empty to use the candidate sheet above." : "The Google Sheet the earlier batches were shared in."}
            >
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input id="dom-batch-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={candidateSheetUrl || "https://docs.google.com/spreadsheets/d/…"} />
                <Button variant="outline" className="shrink-0" onClick={loadTabs} disabled={!sheetUrl || busy !== "" || disabled}>
                  {busy === "tabs" ? <Loader2 className="animate-spin" /> : <Table2 />}
                  {busy === "tabs" ? "Reading…" : "Load tabs"}
                </Button>
              </div>
            </Field>

            {tabs.length ? (
              <div className="space-y-2">
                <p className="text-[13px] font-medium">Earlier batch tabs and the company&apos;s decision columns</p>
                <ul className="space-y-2">
                  {tabs.map((t, i) => {
                    const screeningNow = sameSheet && candidateTabs.includes(t.name);
                    const candidates = t.headers.filter((h) => h.trim());
                    return (
                      <li key={t.name} className={cn("rounded-lg border px-3 py-2.5", screeningNow && "opacity-60")}>
                        <label className="flex cursor-pointer items-center gap-2 text-[13px]">
                          <input
                            type="checkbox"
                            checked={t.selected && !screeningNow}
                            disabled={screeningNow || disabled}
                            onChange={(e) => updateTab(t.name, { selected: e.target.checked })}
                          />
                          <span className="font-medium">{t.name}</span>
                          <span className="tabular-nums text-muted-foreground">· {t.rowCount} rows</span>
                          {screeningNow ? <Badge variant="secondary">being screened now</Badge> : null}
                        </label>
                        {t.selected && !screeningNow ? (
                          <div className="mt-2 space-y-2">
                            <div className="flex flex-wrap gap-1.5">
                              {candidates.map((h) => {
                                const on = t.cols.decisionColumns.includes(h);
                                return (
                                  <button
                                    key={h}
                                    type="button"
                                    onClick={() => toggleDecision(t, h)}
                                    className={cn(
                                      "rounded-full border px-2 py-0.5 text-xs transition-colors",
                                      on ? "border-primary bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted",
                                    )}
                                    aria-pressed={on}
                                    title={on ? "A company decision column — click to ignore it" : "Click to read it as a company decision column"}
                                  >
                                    {h}
                                  </button>
                                );
                              })}
                            </div>
                            <div className="grid gap-2 sm:grid-cols-3">
                              {(
                                [
                                  ["phoneColumn", "Phone"],
                                  ["resumeColumn", "Resume link"],
                                  ["feedbackColumn", "Company feedback"],
                                ] as const
                              ).map(([key, label]) => (
                                <Field key={key} label={label} htmlFor={`dom-batch-${i}-${key}`}>
                                  <NativeSelect
                                    id={`dom-batch-${i}-${key}`}
                                    value={t.cols[key]}
                                    onChange={(e) => updateTab(t.name, { cols: { ...t.cols, [key]: e.target.value } })}
                                    className="h-8 text-[13px]"
                                  >
                                    <option value="">None</option>
                                    {candidates.map((h) => (
                                      <option key={h} value={h}>
                                        {h}
                                      </option>
                                    ))}
                                  </NativeSelect>
                                </Field>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                <Button onClick={readAndLearn} disabled={!chosen.length || busy !== "" || disabled || !domain.trim()}>
                  {busy === "read" || busy === "learn" ? <Loader2 className="animate-spin" /> : <Sparkles />}
                  {busy === "read" ? "Reading the decisions…" : busy === "learn" ? "Reading resumes and learning…" : "Learn what the company wants"}
                </Button>
                {!domain.trim() ? <p className="text-xs text-muted-foreground">Enter the domain first.</p> : null}
              </div>
            ) : null}

            {error ? <Notice tone="warning">{error}</Notice> : null}

            {counts ? (
              <p className="text-[13px] tabular-nums text-muted-foreground">
                <strong className="font-medium text-foreground">{counts.sent} sent earlier</strong> · {counts.passed} taken forward at screening ·{" "}
                {counts.rejected} rejected at screening
                {counts.rejectedInInterview ? ` · ${counts.rejectedInInterview} of those taken forward rejected later in an interview` : ""}
                {counts.pending + counts.unknown ? ` · ${counts.pending + counts.unknown} without a decision` : ""}
              </p>
            ) : null}

            {learned ? (
              <div className="space-y-2 rounded-lg bg-muted/50 px-3 py-2.5 text-[13px]">
                <p className="text-muted-foreground">
                  Read {learned.read.passed} resumes taken forward and {learned.read.rejected} rejected
                  {learned.read.failed ? ` (${learned.read.failed} couldn't be read)` : ""}
                  {learned.usage ? ` · ${formatUsd(learned.usage.costUsd)} · ${formatDuration(learned.usage.ms)}` : ""}.
                </p>
                {learned.separating.length ? (
                  <table className="w-full text-xs tabular-nums">
                    <thead>
                      <tr className="text-left text-muted-foreground">
                        <th className="py-1 font-medium">Signal (counted in the resumes)</th>
                        <th className="py-1 text-right font-medium">Taken forward</th>
                        <th className="py-1 text-right font-medium">Rejected</th>
                      </tr>
                    </thead>
                    <tbody>
                      {learned.separating.slice(0, 8).map((s) => (
                        <tr key={s.signal} className="border-t border-border/60">
                          <td className="py-1">{s.signal}</td>
                          <td className="py-1 text-right">
                            {s.passed}/{s.passedOf}
                          </td>
                          <td className="py-1 text-right">
                            {s.rejected}/{s.rejectedOf}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="text-xs text-muted-foreground">No checkable signal separates the two groups clearly (too few resumes, or they look alike).</p>
                )}
                {learned.modelError ? <p className="text-xs text-warning">The model&apos;s reading: {learned.modelError}</p> : null}
              </div>
            ) : null}

            {value.people.length || value.lessons ? (
              <Field
                label="What the company wants (used in the screening)"
                htmlFor="dom-batch-lessons"
                hint="Edit freely — only this text is used. Clear it to screen without it."
                aside={
                  <span className={cn("tabular-nums", value.lessons.length > LESSONS_MAX && "font-medium text-destructive")}>
                    {value.lessons.length}/{LESSONS_MAX}
                  </span>
                }
              >
                <Textarea id="dom-batch-lessons" rows={7} value={value.lessons} onChange={(e) => set({ lessons: e.target.value })} disabled={disabled} />
              </Field>
            ) : null}

            {value.people.length ? (
              <label className="flex cursor-pointer items-start gap-2 text-[13px]">
                <input type="checkbox" className="mt-0.5" checked={value.skipSent} onChange={(e) => set({ skipSent: e.target.checked })} disabled={disabled} />
                <span>
                  Leave out the {value.people.length} people already sent in {value.batches.join(", ") || "the earlier batches"}
                  <span className="block text-xs text-muted-foreground">
                    They&apos;re listed in the complete CSV as &ldquo;Sent in an earlier batch&rdquo; with the company&apos;s decision. Off: they&apos;re
                    screened and marked in the &ldquo;Sent In Earlier Batch&rdquo; column.
                  </span>
                </span>
              </label>
            ) : null}
          </div>
        </SettingRow>
      </SettingList>
    </Panel>
  );
}
