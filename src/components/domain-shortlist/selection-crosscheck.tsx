"use client";

import * as React from "react";
import { ClipboardCheck, Download, Eye } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import { Field } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { Notice } from "@/components/ui/notice";
import { toCsv } from "@/lib/utils";
import { crossCheck, parseSelection, secondLook, type CrossCheck } from "@/lib/domain-crosscheck";
import type { DomainCandidateOutcome } from "@/lib/types";

/**
 * "Best of all available" checks on a finished run:
 *  - Second look: candidates left out who deserve a manual look before the list goes out;
 *  - Final selection cross-check: paste the profiles the team picked by hand (phones, user ids or
 *    full names) and see each pick's rank and concerns, and the stronger profiles not picked.
 */

const who = (c: DomainCandidateOutcome, showNames: boolean) => (showNames && c.name ? `${c.name} (${c.phone || c.id})` : c.phone || c.userId || c.name || c.id);

export function SecondLookNotice({ candidates, showNames }: { candidates: DomainCandidateOutcome[]; showNames: boolean }) {
  const list = React.useMemo(() => secondLook(candidates), [candidates]);
  if (!list.length) return null;
  return (
    <Notice tone="info" title={`${list.length} left-out candidate${list.length === 1 ? "" : "s"} worth a second look before sending`}>
      <ul className="mt-1 space-y-1">
        {list.slice(0, 8).map(({ candidate, reason }) => (
          <li key={`${candidate.id}-${candidate.resumeUrl}`} className="text-[13px]">
            <a href={candidate.resumeUrl} target="_blank" rel="noreferrer" className="font-medium text-primary hover:underline">
              {who(candidate, showNames)}
            </a>{" "}
            — {reason}
          </li>
        ))}
      </ul>
      {list.length > 8 ? <p className="mt-1 text-xs">The complete CSV lists all {list.length} under &ldquo;Cross-check Suggestion&rdquo;.</p> : null}
    </Notice>
  );
}

export function SelectionCrossCheck({ candidates, csvNames, fileDate }: { candidates: DomainCandidateOutcome[]; csvNames: boolean; fileDate: string }) {
  const [text, setText] = React.useState("");
  const [check, setCheck] = React.useState<CrossCheck | null>(null);

  const run = () => setCheck(crossCheck(candidates, parseSelection(text)));

  const download = () => {
    if (!check) return;
    const headers = ["Type", "Pasted", "Rank", "Phone", ...(csvNames ? ["Name"] : []), "In Run's Shortlist", "Domain Score", "Rank Score", "Concerns / Why", "Resume"];
    const rows: Record<string, string>[] = [
      ...check.picks.map((p) => ({
        Type: p.candidate ? "Team pick" : "Team pick — not found in this run",
        Pasted: p.token,
        Rank: p.candidate?.rank ? String(p.candidate.rank) : "",
        Phone: p.candidate?.phone ?? "",
        Name: p.candidate?.name ?? "",
        "In Run's Shortlist": p.candidate ? (p.candidate.shortlisted ? "Yes" : "No") : "",
        "Domain Score": p.candidate ? String(p.candidate.domainScore) : "",
        "Rank Score": typeof p.candidate?.rankScore === "number" ? String(p.candidate.rankScore) : "",
        "Concerns / Why": p.concerns.join("\n"),
        Resume: p.candidate?.resumeUrl ?? "",
      })),
      ...check.swaps.map(({ out, in: c, why }) => ({
        Type: "Clear swap — send instead",
        Pasted: out.phone ?? "",
        Rank: c.rank ? String(c.rank) : "",
        Phone: c.phone ?? "",
        Name: c.name,
        "In Run's Shortlist": c.shortlisted ? "Yes" : "No",
        "Domain Score": String(c.domainScore),
        "Rank Score": typeof c.rankScore === "number" ? String(c.rankScore) : "",
        "Concerns / Why": why,
        Resume: c.resumeUrl,
      })),
      ...check.considerInstead.map(({ candidate: c, why }) => ({
        Type: "Consider instead",
        Pasted: "",
        Rank: c.rank ? String(c.rank) : "",
        Phone: c.phone ?? "",
        Name: c.name,
        "In Run's Shortlist": c.shortlisted ? "Yes" : "No",
        "Domain Score": String(c.domainScore),
        "Rank Score": typeof c.rankScore === "number" ? String(c.rankScore) : "",
        "Concerns / Why": why,
        Resume: c.resumeUrl,
      })),
    ];
    const blob = new Blob(["﻿" + toCsv(headers, rows)], { type: "text/csv;charset=utf-8;" });
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = href;
    a.download = `psm_crosscheck_${fileDate}.csv`;
    a.click();
    URL.revokeObjectURL(href);
  };

  return (
    <Panel
      title="Cross-check the final selection"
      description="Are the profiles you picked by hand the best of everyone who applied?"
      icon={<ClipboardCheck />}
      actions={
        check ? (
          <Button size="sm" variant="outline" onClick={download}>
            <Download /> Cross-check CSV
          </Button>
        ) : null
      }
    >
      <div className="space-y-3">
        <Field
          label="The profiles you picked"
          htmlFor="dom-crosscheck"
          hint="One per line: phone number, user id or full name."
          info="Each pick is found in this run (phone first, then user id, then the full name) and shown with its rank and any concern. Profiles the run ranks above your weakest pick, or that are in the run's shortlist and weren't picked, are listed as “consider instead”."
        >
          <Textarea id="dom-crosscheck" rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder={"98xxxxxx01\n98xxxxxx02\n…"} />
        </Field>
        <Button onClick={run} disabled={!text.trim()}>
          <Eye /> Cross-check
        </Button>

        {check ? (
          <div className="space-y-3">
            <Notice tone={check.swaps.length ? "danger" : check.considerInstead.length || check.picks.some((p) => p.concerns.length) ? "warning" : "success"}>
              {check.verdict}
            </Notice>
            {check.matched ? (
              <p className="text-xs text-muted-foreground">
                {check.inTopN} of {check.matched} matched picks ({Math.round((check.inTopN / check.matched) * 100)}%) are inside the run&apos;s top{" "}
                {check.matched} — the best-of-all target is 70% or more.
              </p>
            ) : null}
            {check.swaps.length ? (
              <div className="rounded-lg border border-destructive/30 bg-destructive-soft/40 px-3 py-2">
                <p className="mb-1 text-[13px] font-medium text-destructive">Clear swaps — replace before sending</p>
                <ul className="space-y-1">
                  {check.swaps.map(({ out, in: inn }) => (
                    <li key={`${out.id}>${inn.id}`} className="text-[13px]">
                      <a href={out.resumeUrl} target="_blank" rel="noreferrer" className="font-medium hover:underline">
                        {who(out, true)}
                      </a>{" "}
                      <span className="text-muted-foreground">
                        ({out.rank === 0 ? out.outcomeReason || "dropped by the run" : `fit ${out.domainScore}, under the bar`})
                      </span>{" "}
                      →{" "}
                      <a href={inn.resumeUrl} target="_blank" rel="noreferrer" className="font-medium text-primary hover:underline">
                        {who(inn, true)}
                      </a>{" "}
                      <span className="text-muted-foreground">
                        (rank #{inn.rank}, fit {inn.domainScore}, every gate cleared)
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="py-1.5 pr-3 font-medium">Pick</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Rank</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Fit</th>
                    <th className="py-1.5 font-medium">Concerns</th>
                  </tr>
                </thead>
                <tbody>
                  {check.picks.map((p) => (
                    <tr key={p.token} className="border-t align-top">
                      <td className="py-1.5 pr-3">
                        {p.candidate ? (
                          <a href={p.candidate.resumeUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                            {who(p.candidate, true)}
                          </a>
                        ) : (
                          <span className="text-muted-foreground">{p.token}</span>
                        )}
                        {p.candidate?.shortlisted ? (
                          <Badge variant="highlight" className="ml-1.5">
                            in shortlist
                          </Badge>
                        ) : null}
                      </td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{p.candidate?.rank || "—"}</td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{p.candidate?.domainScore ?? "—"}</td>
                      <td className="py-1.5 text-muted-foreground">{p.candidate ? p.concerns.join(" · ") || "None" : "Not found in this run"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {check.considerInstead.length ? (
              <div>
                <p className="mb-1 text-[13px] font-medium">Consider instead, or cross-check</p>
                <ul className="space-y-1">
                  {check.considerInstead.map(({ candidate, why }) => (
                    <li key={`${candidate.id}-${candidate.resumeUrl}`} className="text-[13px]">
                      <a href={candidate.resumeUrl} target="_blank" rel="noreferrer" className="font-medium text-primary hover:underline">
                        {who(candidate, true)}
                      </a>{" "}
                      <span className="text-muted-foreground">— {why}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
