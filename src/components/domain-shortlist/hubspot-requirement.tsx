"use client";

import * as React from "react";
import { Building2, Check, ExternalLink, Loader2, Sparkles, Undo2, X } from "lucide-react";
import { getHubspotRequirement, listHubspotRequirements } from "@/actions/hubspot";
import type { DomainFields } from "@/components/domain-shortlist/jd-autofill";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { BRIEF_MAX, MANDATORY_ITEMS_MAX, MANDATORY_MAX } from "@/lib/domain-autofill-rules";
import type { HubspotRequirementDto } from "@/lib/hubspot/requirements";
import { parseMandatory } from "@/lib/mandatory-items";

interface Props {
  current: DomainFields;
  onApply: (next: DomainFields) => void;
  /** The requirement applied: its company, role, CRPs key and job id (for the screening history). */
  onPick?: (req: { key: string; company: string; role: string; jobId: string }) => void;
  /** Hands everything ticked, as one text, to the JD draft. */
  onDraft?: (text: string) => void;
  disabled?: boolean;
}

interface Item {
  key: string;
  company: string;
  role: string;
  crpMonth: string | null;
}

/** Adds [items] to a comma list, skipping ones already there (case aside). */
function addToList(list: string, items: string[]): string {
  const have = list
    .split(/[,\n;]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const extra = items.filter((i) => !have.includes(i.trim().toLowerCase()));
  if (!extra.length) return list;
  const base = list.trim().replace(/[,;]\s*$/, "");
  return base ? `${base}, ${extra.join(", ")}` : extra.join(", ");
}

/** Keeps [text] within [max] characters, cutting at the last separator before the limit. */
function fit(text: string, max: number, sep: RegExp): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const at = Math.max(...[...cut.matchAll(sep)].map((m) => m.index ?? -1), -1);
  return (at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd() + "…";
}

/** Adds a sentence block to the brief once. */
function addBlock(text: string, block: string): string {
  if (!block.trim() || text.includes(block.trim())) return text;
  return text.trim() ? `${text.trim()}\n${block.trim()}` : block.trim();
}

/**
 * "From HubSpot" (1.16.0): pick a recent CRPs requirement and see what its HubSpot deal says it
 * needs — the Mandatory and Optional Technologies Required, the Other Technologies, the Profiling &
 * Shortlisting Remarks and the Nurturing Team Remarks. Nothing is used unless ticked and applied:
 * mandatory technologies go to Mandatory skills (the first few), optional ones and remarks to What defines it.
 * "Draft the fields from this" hands everything ticked to the JD draft instead (remarks often hold the whole JD). Undo
 * puts the fields back. The server reads HubSpot with GET only; the browser never sees its key.
 */
export function HubspotRequirement({ current, onApply, onPick, onDraft, disabled }: Props) {
  const [open, setOpen] = React.useState(false);
  const [q, setQ] = React.useState("");
  const [items, setItems] = React.useState<Item[] | null>(null);
  const [configured, setConfigured] = React.useState(true);
  const [loadingList, setLoadingList] = React.useState(false);
  const [picked, setPicked] = React.useState<HubspotRequirementDto | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");
  const [use, setUse] = React.useState({ mandatory: true, optional: false, other: false, shortlisting: false, nurturing: false });
  const [undo, setUndo] = React.useState<DomainFields | null>(null);
  const [clipped, setClipped] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    let live = true;
    setLoadingList(true);
    const t = setTimeout(async () => {
      const r = await listHubspotRequirements(q);
      if (!live) return;
      setLoadingList(false);
      if (r.ok) {
        setItems(r.data.items);
        setConfigured(r.data.configured);
      } else setError(r.error);
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [open, q]);

  const pick = async (key: string) => {
    setLoading(true);
    setError("");
    setPicked(null);
    const r = await getHubspotRequirement(key);
    setLoading(false);
    if (!r.ok) return setError(r.error);
    setPicked(r.data);
    setUse({
      mandatory: r.data.mandatoryTech.length > 0,
      optional: r.data.optionalTech.length > 0,
      other: Boolean(r.data.otherTech),
      shortlisting: Boolean(r.data.shortlistingRemarks),
      nurturing: Boolean(r.data.nurturingRemarks),
    });
  };

  const apply = () => {
    if (!picked) return;
    setUndo(current);
    let mandatory = current.mandatory;
    let definesIt = current.definesIt;
    if (use.mandatory) {
      // A HubSpot deal often ticks ten tools as mandatory: the first few stay must-haves, the rest are still looked for.
      const room = Math.max(0, MANDATORY_ITEMS_MAX - parseMandatory(mandatory).length);
      const known = new Set(parseMandatory(mandatory).flatMap((i) => [i.label, ...i.options]).map((s) => s.toLowerCase()));
      const extra = picked.mandatoryTech.filter((t) => !known.has(t.trim().toLowerCase()));
      mandatory = addToList(mandatory, extra.slice(0, room));
      if (extra.length > room) definesIt = addBlock(definesIt, `Also wanted: ${extra.slice(room).join(", ")}.`);
    }
    if (use.optional && picked.optionalTech.length) definesIt = addBlock(definesIt, `Good to have: ${picked.optionalTech.join(", ")}.`);
    if (use.other && picked.otherTech) definesIt = addBlock(definesIt, `Also: ${picked.otherTech}.`);
    if (use.shortlisting && picked.shortlistingRemarks) definesIt = addBlock(definesIt, `Shortlisting remarks: ${picked.shortlistingRemarks}`);
    if (use.nurturing && picked.nurturingRemarks) definesIt = addBlock(definesIt, `Company remarks: ${picked.nurturingRemarks}`);
    // The brief and the mandatory list have fixed limits; a long remark is cut to fit, and the panel says so.
    const briefFit = fit(definesIt, BRIEF_MAX, /[.\n]/g);
    const mandatoryFit = fit(mandatory, MANDATORY_MAX, /,/g);
    setClipped(briefFit !== definesIt || mandatoryFit !== mandatory);
    onApply({ domainName: current.domainName.trim() ? current.domainName : picked.role || picked.company, definesIt: briefFit, mandatory: mandatoryFit });
    onPick?.({ key: picked.key, company: picked.company, role: picked.role, jobId: picked.jobId });
  };

  /** Everything ticked as one text for the JD draft: a long remark (often the whole JD) is read, not cut. */
  const draftFrom = () => {
    if (!picked || !onDraft) return;
    const parts = [
      picked.role ? `Role: ${picked.role}` : "",
      use.mandatory && picked.mandatoryTech.length ? `Required technologies: ${picked.mandatoryTech.join(", ")}` : "",
      use.shortlisting && picked.shortlistingRemarks ? `Job description and shortlisting remarks:\n${picked.shortlistingRemarks}` : "",
      use.nurturing && picked.nurturingRemarks ? `Remarks about the company's need:\n${picked.nurturingRemarks}` : "",
      use.optional && picked.optionalTech.length ? `Good to have: ${picked.optionalTech.join(", ")}` : "",
      use.other && picked.otherTech ? `Good to have: ${picked.otherTech}` : "",
    ];
    onPick?.({ key: picked.key, company: picked.company, role: picked.role, jobId: picked.jobId });
    onDraft(parts.filter(Boolean).join("\n\n"));
  };

  const anyTicked = Object.values(use).some(Boolean);

  return (
    <div className="rounded-lg border border-dashed bg-muted/30">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0 flex-1 basis-72">
          <p className="flex items-center gap-2 text-sm font-medium">
            <Building2 className="h-4 w-4 text-primary" aria-hidden /> From HubSpot
          </p>
          <p className="text-xs text-muted-foreground">
            The requirement&apos;s mandatory and optional technologies and its remarks, straight from HubSpot (read-only). Use only what you tick.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {undo ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                onApply(undo);
                setUndo(null);
                setClipped(false);
              }}
            >
              <Undo2 className="h-4 w-4" /> Undo
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? <X className="h-4 w-4" /> : <Building2 className="h-4 w-4" />}
            {open ? "Close" : "Pick a requirement"}
          </Button>
        </div>
      </div>
      {open ? (
        <div className="space-y-3 border-t px-4 py-3">
          {!configured ? <Notice tone="warning">HubSpot isn&apos;t connected on this server.</Notice> : null}
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a company or role (last 4 months of CRPs)" aria-label="Search requirements" />
          {loadingList && !items ? <p className="text-xs text-muted-foreground">Loading requirements…</p> : null}
          {items && !picked ? (
            <ul className="max-h-60 divide-y overflow-auto rounded-md border bg-card text-sm">
              {items.length ? (
                items.slice(0, 60).map((i) => (
                  <li key={i.key}>
                    <button type="button" className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-muted/50" onClick={() => void pick(i.key)} disabled={loading}>
                      <span className="min-w-0">
                        <span className="font-medium">{i.company}</span>
                        <span className="text-muted-foreground"> · {i.role || "Role not set"}</span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">{i.crpMonth ?? ""}</span>
                    </button>
                  </li>
                ))
              ) : (
                <li className="px-3 py-2 text-xs text-muted-foreground">No requirement with a HubSpot link matches.</li>
              )}
            </ul>
          ) : null}
          {loading ? (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading HubSpot…
            </p>
          ) : null}
          {error ? <Notice tone="danger">{error}</Notice> : null}
          {picked ? (
            <div className="space-y-3 rounded-lg border bg-card px-4 py-3 text-[13px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium">
                  {picked.company} · {picked.role || "Role not set"} {picked.crpMonth ? <span className="text-muted-foreground">· {picked.crpMonth}</span> : null}
                </p>
                <div className="flex items-center gap-2">
                  {picked.dealUrl ? (
                    <a className="inline-flex items-center gap-1 text-xs text-primary hover:underline" href={picked.dealUrl} target="_blank" rel="noreferrer noopener">
                      Open in HubSpot <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : null}
                  <Button type="button" variant="ghost" size="sm" onClick={() => setPicked(null)}>
                    Pick another
                  </Button>
                </div>
              </div>
              {clipped ? <Notice tone="info">Shortened to fit the field limits ({BRIEF_MAX} characters for What defines it, {MANDATORY_MAX} for Mandatory skills). Use &ldquo;Draft the fields from this&rdquo; instead: it reads all of it.</Notice> : null}
              {picked.error ? <Notice tone="warning">HubSpot couldn&apos;t be read for this deal: {picked.error}</Notice> : null}
              <Choice
                label="Mandatory technologies → Mandatory skills"
                checked={use.mandatory}
                onChange={(v) => setUse((u) => ({ ...u, mandatory: v }))}
                disabled={!picked.mandatoryTech.length}
              >
                <Chips items={picked.mandatoryTech} empty="None set in HubSpot." />
              </Choice>
              <Choice label="Optional technologies → What defines it (good to have)" checked={use.optional} onChange={(v) => setUse((u) => ({ ...u, optional: v }))} disabled={!picked.optionalTech.length}>
                <Chips items={picked.optionalTech} empty="None set in HubSpot." />
              </Choice>
              {picked.otherTech ? (
                <Choice label="Other technologies → What defines it" checked={use.other} onChange={(v) => setUse((u) => ({ ...u, other: v }))}>
                  <p>{picked.otherTech}</p>
                </Choice>
              ) : null}
              <Choice
                label="Profiling & shortlisting remarks → What defines it"
                checked={use.shortlisting}
                onChange={(v) => setUse((u) => ({ ...u, shortlisting: v }))}
                disabled={!picked.shortlistingRemarks}
              >
                <p className="whitespace-pre-wrap leading-relaxed">{picked.shortlistingRemarks || "None in HubSpot."}</p>
              </Choice>
              <Choice label="Nurturing team remarks → What defines it" checked={use.nurturing} onChange={(v) => setUse((u) => ({ ...u, nurturing: v }))} disabled={!picked.nurturingRemarks}>
                <p className="whitespace-pre-wrap leading-relaxed">{picked.nurturingRemarks || "None in HubSpot."}</p>
              </Choice>
              <p className="text-xs text-muted-foreground">
                {picked.fetchedAt ? `Read from HubSpot ${new Date(picked.fetchedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}.` : "Not read from HubSpot yet."} &ldquo;Draft the fields from this&rdquo; reads
                everything ticked and shows a draft to check. Nothing changes until you apply; Undo puts the fields back.
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button type="button" size="sm" variant={onDraft ? "outline" : "default"} onClick={apply} disabled={!anyTicked || disabled}>
                  <Check className="h-4 w-4" /> Apply word for word
                </Button>
                {onDraft ? (
                  <Button type="button" size="sm" onClick={draftFrom} disabled={!anyTicked || disabled}>
                    <Sparkles className="h-4 w-4" /> Draft the fields from this
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Choice({ label, checked, onChange, disabled, children }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: React.ReactNode }) {
  const id = React.useId();
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <Checkbox id={id} checked={checked && !disabled} onCheckedChange={onChange} disabled={disabled} />
        {label}
      </label>
      <div className="min-w-0 pl-[26px]">{children}</div>
    </div>
  );
}

function Chips({ items, empty }: { items: string[]; empty: string }) {
  if (!items.length) return <p className="text-muted-foreground">{empty}</p>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((t) => (
        <Badge key={t} variant="outline">
          {t}
        </Badge>
      ))}
    </div>
  );
}
