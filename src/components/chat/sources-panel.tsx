"use client";

import * as React from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { DataTable } from "./data-table";
import { downloadCsv, readAt, sourceName, usedTables, type Evidence, type Msg } from "./types";
import s from "./chat.module.css";

/** The tables an answer was written from: opened by "Sources" or by a number in the text. */
export function SourcesPanel({ m, focus, onClose, overlay }: { m: Msg; focus: { id: string; at: number } | null; onClose: () => void; overlay?: boolean }) {
  const refs = React.useRef<Record<string, HTMLElement | null>>({});
  React.useEffect(() => {
    if (focus) refs.current[focus.id]?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [focus]);
  const v = m.verification;
  const problems = v && !v.ok ? [...v.unsupported.map((n) => `${n} was not found in the data.`), ...(v.misbound ?? []), ...v.badCitations.map((c) => `Source ${c} does not exist.`)] : [];
  return (
    <aside
      aria-label="Sources"
      className={cn("flex flex-col bg-[var(--bg)] text-[15px] leading-6", overlay ? "absolute inset-0 z-30" : "fixed inset-0 z-40 lg:static lg:w-[440px] lg:shrink-0 lg:border-l lg:border-[var(--line)] xl:w-[520px]")}
    >
      <header className="flex h-14 shrink-0 items-center justify-between pl-5 pr-3">
        <h2 className="text-base font-semibold">Sources</h2>
        <button type="button" onClick={onClose} aria-label="Close sources" className="rounded-lg p-2 text-[var(--soft)] hover:bg-[var(--raised)] hover:text-white">
          <X className="h-5 w-5" />
        </button>
      </header>
      <div className={`${s.scroll} flex-1 px-5 pb-10`}>
        {m.sources?.length ? (
          <ul className="pb-4 text-sm text-[var(--soft)]">
            {m.sources.map((x) => (
              <li key={x.source} className={x.stale ? "text-[var(--warn)]" : undefined}>{sourceName(x.source)}: read {readAt(x.at)}</li>
            ))}
          </ul>
        ) : null}
        {v ? (
          <div className="pb-5 text-sm text-[var(--soft)]">
            {v.ok ? (
              v.numbersChecked ? <p>All {v.numbersChecked} numbers in this answer were checked against the tables below.</p> : null
            ) : (
              <>
                <p className="text-[var(--warn)]">Please double-check these parts of the answer:</p>
                <ul className="mt-1 list-disc pl-5">{problems.map((p, i) => <li key={i}>{p}</li>)}</ul>
              </>
            )}
          </div>
        ) : null}
        {usedTables(m).map((b) => (
          <Source key={b.id} b={b} marked={focus?.id === b.id} refEl={(el) => (refs.current[b.id] = el)} />
        ))}
      </div>
    </aside>
  );
}

function Source({ b, marked, refEl }: { b: Evidence; marked: boolean; refEl: (el: HTMLElement | null) => void }) {
  const [how, setHow] = React.useState(false);
  const link = "text-[var(--soft)] underline-offset-4 hover:text-white hover:underline";
  return (
    <section ref={refEl} className="scroll-mt-2 border-t border-[var(--line)] py-5 first:border-t-0 first:pt-0">
      <div className="mb-2 flex items-baseline gap-3">
        <span className={cn("inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px]", marked ? "bg-white text-black" : "bg-[var(--raised)] text-[var(--soft)]")}>{b.id.replace(/^E/, "")}</span>
        <h3 className="min-w-0 flex-1 font-semibold">{b.title}</h3>
        <span className="shrink-0 text-sm text-[var(--faint)]">{b.error ? "" : `${b.total.toLocaleString("en-IN")}${b.truncated ? "+" : ""} ${b.total === 1 ? "row" : "rows"}`}</span>
      </div>
      {b.error ? <p className="text-sm text-[var(--danger)]">This table could not be read.</p> : b.rows.length ? <DataTable b={b} limit={10} /> : <p className="text-sm text-[var(--soft)]">Nothing found.</p>}
      <div className="mt-3 flex gap-5 text-sm">
        {b.rows.length ? (
          <button type="button" onClick={() => downloadCsv(b)} className={link}>Download CSV</button>
        ) : null}
        <button type="button" onClick={() => setHow((x) => !x)} aria-expanded={how} className={link}>{how ? "Hide query" : "Show query"}</button>
      </div>
      {how ? (
        <div className="mt-3 text-[13px] leading-5 text-[var(--soft)]">
          <p>{b.describe}</p>
          {b.sql ? <pre className={`${s.scroll} mt-2 max-h-56 whitespace-pre-wrap break-words rounded-lg bg-[var(--side)] p-3 font-mono text-xs`}>{b.sql.length > 6000 ? `${b.sql.slice(0, 6000)}…` : b.sql}</pre> : null}
        </div>
      ) : null}
    </section>
  );
}
