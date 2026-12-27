"use client";

import * as React from "react";
import { Check, Copy, CornerDownRight, Pencil, RotateCw, ThumbsDown, ThumbsUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { AnswerText, parseAnswer } from "./markdown";
import { DataTable } from "./data-table";
import { cellText, readAt, sourceName, usedTables, visibleColumns, type Evidence, type Msg } from "./types";
import s from "./chat.module.css";

const iconButton = "rounded-lg p-1.5 text-[var(--soft)] transition-colors hover:bg-[var(--raised)] hover:text-white";

function CopyButton({ text, className }: { text: string; className?: string }) {
  const [done, setDone] = React.useState(false);
  return (
    <button
      type="button"
      aria-label={done ? "Copied" : "Copy"}
      title={done ? "Copied" : "Copy"}
      className={cn(iconButton, className)}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        }, () => {});
      }}
    >
      {done ? <Check className="h-[18px] w-[18px]" /> : <Copy className="h-[18px] w-[18px]" />}
    </button>
  );
}

export const UserMessage = React.memo(function UserMessage({ m, index, canEdit, onEdit }: { m: Msg; index: number; canEdit: boolean; onEdit: (index: number, text: string) => void }) {
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(m.text);
  const save = () => {
    if (!draft.trim()) return;
    setEditing(false);
    onEdit(index, draft);
  };
  if (editing)
    return (
      <div className="rounded-3xl bg-[var(--raised)] px-4 py-3">
        <textarea
          autoFocus
          value={draft}
          rows={Math.min(8, draft.split("\n").length + Math.floor(draft.length / 70))}
          onChange={(e) => setDraft(e.target.value.slice(0, 1200))}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              save();
            }
          }}
          aria-label="Edit your question"
          className="w-full resize-none bg-transparent outline-none"
        />
        <div className="mt-2 flex justify-end gap-2 text-sm font-medium">
          <button type="button" onClick={() => setEditing(false)} className="rounded-full bg-[var(--bg)] px-4 py-1.5 hover:bg-[var(--hover)]">Cancel</button>
          <button type="button" onClick={save} disabled={!draft.trim()} className="rounded-full bg-white px-4 py-1.5 text-black hover:bg-[#e3e3e3] disabled:opacity-40">Send</button>
        </div>
      </div>
    );
  return (
    <div className="group flex flex-col items-end">
      <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-3xl bg-[var(--raised)] px-5 py-2.5 leading-6 sm:max-w-[70%]">{m.text}</p>
      <div className="mt-1 flex opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
        <CopyButton text={m.text} />
        {canEdit ? (
          <button type="button" aria-label="Edit" title="Edit" className={iconButton} onClick={() => { setDraft(m.text); setEditing(true); }}>
            <Pencil className="h-[18px] w-[18px]" />
          </button>
        ) : null}
      </div>
    </div>
  );
});

/** The engine's progress lines, in everyday words. */
const STATUS: Array<[RegExp, string]> = [
  [/plan|fix/i, "Thinking"],
  [/quer|read/i, "Looking through the data"],
  [/writ/i, "Writing the answer"],
  [/check/i, "Checking the numbers"],
];
const statusText = (t?: string) => STATUS.find(([re]) => t && re.test(t))?.[1] ?? "Thinking";

const NONE: Evidence[] = [];
/** Columns that make a block a list worth showing under the answer. */
const LIST_LABELS = ["name", "company", "role", "skill", "product", "mentor", "track", "college", "stage", "round", "drop_stage"];
/** Does the text already name every row of this list? */
const namesAll = (text: string, b: Evidence) => b.rows.every((r) => text.includes(cellText(r[visibleColumns(b)[0]])));

export const AssistantMessage = React.memo(function AssistantMessage({
  m,
  index,
  last,
  onAsk,
  onRetry,
  onFeedback,
  onSources,
}: {
  m: Msg;
  index: number;
  last: boolean;
  onAsk: (q: string) => void;
  onRetry: () => void;
  onFeedback: (index: number, v: "up" | "down") => void;
  onSources: (index: number, id?: string) => void;
}) {
  const { blocks, next } = React.useMemo(() => parseAnswer(m.text, m.streaming), [m.text, m.streaming]);
  const tables = React.useMemo(() => (m.streaming ? NONE : usedTables(m)), [m]);
  // the list behind the answer is shown right here when it is the only table, or when the text points to it: a list of
  // companies counts as much as a list of people ("the full list is in the table below" with no table: 2026-12-25)
  const points = /\btable below\b|\bfull list\b|\bin the table\b/i.test(m.text);
  const lists = tables
    .filter((b) => b.tool !== "search" && !b.chart && b.rows.length >= 4 && (tables.length === 1 || (points && LIST_LABELS.some((c) => b.columns.includes(c)))))
    .sort((a, b) => Number(b.columns.includes("name")) - Number(a.columns.includes("name")) || b.rows.length - a.rows.length);
  const list = lists.find((b) => !namesAll(m.text, b)) ?? null;
  const stale = (m.sources ?? []).filter((x) => x.stale);
  // marks and reviews change only when someone acts: the sheets we keep reading say how fresh the answer is
  const oldest = (m.sources ?? []).filter((x) => x.at && /sheet|schedule|HubSpot/.test(x.source)).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!))[0];
  const options = m.clarify?.options ?? [];
  const warn = !m.streaming && m.verification && !m.verification.ok;
  const plain = m.text.replace(/\s*\[\s*E[^\]]*\]/g, "").replace(/\*\*/g, "");
  return (
    <div>
      {blocks.length ? <AnswerText blocks={blocks} tables={m.evidence ?? NONE} streaming={m.streaming} onSource={(id) => onSources(index, id)} /> : null}
      {m.streaming && !blocks.length ? <p className={`${s.waiting} inline-block`} role="status">{statusText(m.status)}</p> : null}
      {m.error ? (
        <p className="mt-3 text-[var(--soft)] first:mt-0">
          {m.error}{" "}
          {last ? <button type="button" onClick={onRetry} className="text-white underline underline-offset-4">Try again</button> : null}
        </p>
      ) : null}
      {list ? <div className="mt-5"><DataTable b={list} limit={10} /></div> : null}
      {options.length && last ? (
        <div className="mt-4 flex flex-col items-start gap-2">
          {options.map((o) => (
            <button key={o} type="button" onClick={() => onAsk(o)} className="rounded-full border border-[var(--line)] px-4 py-1.5 text-left text-[15px] leading-6 hover:bg-[var(--raised)]">{o}</button>
          ))}
        </div>
      ) : null}
      {warn ? (
        <p className="mt-4 text-sm text-[var(--warn)]">
          Some numbers here could not be confirmed.{" "}
          <button type="button" onClick={() => onSources(index)} className="underline underline-offset-4 hover:text-white">See which</button>
        </p>
      ) : null}
      {!m.streaming && stale.length ? (
        <p className="mt-4 text-sm text-[var(--warn)]">Part of this may be out of date: {stale.map((x) => `${sourceName(x.source)} was last read ${readAt(x.at)}`).join("; ")}.</p>
      ) : null}
      {!m.streaming && m.text ? (
        <div className="-ml-1.5 mt-2 flex flex-wrap items-center">
          <CopyButton text={plain} />
          <button type="button" aria-label="Good answer" title="Good answer" aria-pressed={m.feedback === "up"} onClick={() => onFeedback(index, "up")} className={iconButton}>
            <ThumbsUp className={cn("h-[18px] w-[18px]", m.feedback === "up" && "fill-current text-white")} />
          </button>
          <button type="button" aria-label="Bad answer" title="Bad answer" aria-pressed={m.feedback === "down"} onClick={() => onFeedback(index, "down")} className={iconButton}>
            <ThumbsDown className={cn("h-[18px] w-[18px]", m.feedback === "down" && "fill-current text-white")} />
          </button>
          {last ? (
            <button type="button" aria-label="Ask again" title="Ask again" onClick={onRetry} className={iconButton}>
              <RotateCw className="h-[18px] w-[18px]" />
            </button>
          ) : null}
          {tables.length ? (
            <button type="button" onClick={() => onSources(index)} className="ml-1 rounded-lg px-2 py-1 text-sm text-[var(--soft)] hover:bg-[var(--raised)] hover:text-white">
              {tables.length === 1 ? "Source" : `${tables.length} sources`}
            </button>
          ) : null}
          {tables.length && oldest ? <span className="px-2 text-sm text-[var(--faint)]">Data as of {readAt(oldest.at)}</span> : null}
        </div>
      ) : null}
      {last && !m.streaming && next.length ? (
        <ul className="mt-4">
          {next.map((q) => (
            <li key={q} className="border-t border-[var(--line)] first:border-t-0">
              <button type="button" onClick={() => onAsk(q)} className="flex w-full items-start gap-3 py-2.5 text-left text-[15px] leading-6 text-[var(--soft)] hover:text-white">
                <CornerDownRight className="mt-1 h-4 w-4 shrink-0" />
                {q}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
});
