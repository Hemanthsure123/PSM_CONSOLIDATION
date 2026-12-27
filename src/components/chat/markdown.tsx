"use client";

import * as React from "react";
import { AnswerChart } from "./answer-chart";
import { safeLink, plainWords, type Evidence } from "./types";
import s from "./chat.module.css";

/** A small, safe markdown subset drawn through React, never as HTML: headings, paragraphs, lists, tables, bold, sources. */

type Block = { type: "p" | "ul" | "ol" | "h" | "table"; lines: string[] };

const ASK_NEXT = /^(you (could|can|might) ask next|next questions?)\b/i;

/** Splits an answer into its text and the follow-up questions it ends with. Pure. */
export function parseAnswer(text: string, streaming = false): { blocks: Block[]; next: string[] } {
  // while streaming, hold back a half-written source mark ("[E1") or bold mark until it closes
  const clean = streaming ? text.replace(/\[[^\]]{0,12}$/, "").replace(/\*\*[^*\n]*$/, (m) => m.slice(2)) : text;
  const blocks: Block[] = [];
  const next: string[] = [];
  let inNext = false;
  for (const raw of clean.split("\n")) {
    const line = raw.trimEnd();
    const inline = /^\s*(?:\*\*)?(?:you (?:could|can|might) ask next)(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+)$/i.exec(line);
    const heading = /^\s*(?:#+\s*)?\*\*([^*]+?)\*\*:?\s*$/.exec(line) ?? /^\s*#+\s+(.+)$/.exec(line);
    const item = /^\s*[*•-]\s+(.*)$/.exec(line);
    const num = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const last = blocks[blocks.length - 1];
    // a note about the answer itself, written after the follow-up questions
    if (/^The (?:main AI is busy|AI stopped before)\b/.test(line)) {
      blocks.push({ type: "p", lines: [line] });
      inNext = false;
    } else if (inline) {
      inNext = true;
      next.push(...inline[1].split(/(?<=\?)\s+|\s*;\s*/));
    } else if (heading || ASK_NEXT.test(line.trim())) {
      const title = (heading?.[1] ?? line).trim().replace(/:$/, "");
      inNext = ASK_NEXT.test(title);
      if (!inNext) blocks.push({ type: "h", lines: [title] });
    } else if (inNext && line.trim()) next.push((item ?? num)?.[1] ?? line);
    else if (item || num) {
      const type = item ? "ul" : "ol";
      if (last?.type === type) last.lines.push((item ?? num)![1]);
      else blocks.push({ type, lines: [(item ?? num)![1]] });
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      if (last?.type === "table") last.lines.push(line);
      else blocks.push({ type: "table", lines: [line] });
    } else if (line.trim()) {
      if (last?.type === "p" && last.lines.length) last.lines.push(line);
      else blocks.push({ type: "p", lines: [line] });
    } else if (last?.type === "p") blocks.push({ type: "p", lines: [] });
  }
  return {
    blocks: blocks.filter((b) => b.lines.length),
    next: next.map((q) => q.replace(/\*\*/g, "").replace(/^[-*•\s]+/, "").trim()).filter((q) => q.length > 5).slice(0, 4),
  };
}

// _italic_ (the "How I counted: ..." line under the direct answer, 2026-12-26): only between word edges, so snake_case stays
// text; no lookbehind (older Safari cannot parse it), the left edge is checked where it is drawn
const INLINE = /(\[[^\]\n]{1,80}\]\(https?:\/\/[^)\s]+\)|\*\*[^*]+\*\*|`[^`]+`|\[\s*E\s?\d+(?:\s*[,;&]\s*(?:and\s+)?E?\s?\d+)*\s*\]|_(?=[^\s_])[^_\n]{1,599}[^_\s]_(?![\w_]))/g;

function Inline({ text, onSource }: { text: string; onSource: (id: string) => void }) {
  return (
    <>
      {text.replace(/\s+(?=\[\s*E\s?\d)/g, "").split(INLINE).map((p, i, all) => {
        if (!p) return null;
        const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(p);
        if (link) return safeLink(link[2]) ? <a key={i} href={link[2]} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4 hover:text-white">{link[1]}</a> : <React.Fragment key={i}>{link[1]}</React.Fragment>;
        if (p.startsWith("**") && p.endsWith("**")) return <strong key={i}>{plainWords(p.slice(2, -2))}</strong>;
        if (p.startsWith("`") && p.endsWith("`") && p.length > 2) return <code key={i} className="rounded bg-[var(--raised)] px-1 py-0.5 text-[0.875em]">{p.slice(1, -1)}</code>;
        if (p.length > 4 && p.startsWith("_") && p.endsWith("_") && !/\w$/.test(all[i - 1] ?? "")) return <em key={i} className="text-[var(--soft)]">{plainWords(p.slice(1, -1))}</em>;
        if (/^\[\s*E/.test(p))
          return (
            <span key={i} className="whitespace-nowrap">
              {"\u2060"}
              {Array.from(p.matchAll(/\d+/g)).map((m) => (
                <button
                  key={m[0]}
                  type="button"
                  onClick={() => onSource(`E${m[0]}`)}
                  aria-label={`Show source ${m[0]}`}
                  className="ml-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--raised)] px-[5px] align-[2px] text-[11px] leading-none text-[var(--soft)] transition-colors hover:bg-[var(--text)] hover:text-black"
                >
                  {m[0]}
                </button>
              ))}
            </span>
          );
        return <React.Fragment key={i}>{plainWords(p)}</React.Fragment>;
      })}
    </>
  );
}

function PipeTable({ lines, onSource }: { lines: string[]; onSource: (id: string) => void }) {
  const rows = lines.map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim())).filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c)));
  const [head, ...body] = rows;
  return (
    <div className="overflow-x-auto">
      <table className={s.table}>
        <thead>
          <tr>{head.map((c, i) => <th key={i}><Inline text={c} onSource={onSource} /></th>)}</tr>
        </thead>
        <tbody>
          {body.map((r, i) => (
            <tr key={i}>{r.map((c, j) => <td key={j}><Inline text={c} onSource={onSource} /></td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Charts by the block of text they follow: the first one that cites the chart's table, two charts at most. Pure. */
export function placeCharts(blocks: Block[], tables: Evidence[], streaming = false): Map<number, Evidence[]> {
  const out = new Map<number, Evidence[]>();
  const left = new Map(tables.filter((t) => t.chart).map((t) => [t.id, t]));
  let n = 0;
  // while streaming, the last block is still being written: its chart waits until the next one starts
  blocks.slice(0, streaming ? -1 : undefined).forEach((b, i) => {
    for (const m of b.lines.join(" ").matchAll(/\[\s*E[^\]]*\]/g))
      for (const d of m[0].matchAll(/\d+/g)) {
        const t = left.get(`E${d[0]}`);
        if (!t || n >= 2) continue;
        left.delete(t.id);
        n++;
        out.set(i, [...(out.get(i) ?? []), t]);
      }
  });
  return out;
}

export function AnswerText({ blocks, tables, streaming, onSource }: { blocks: Block[]; tables: Evidence[]; streaming?: boolean; onSource: (id: string) => void }) {
  const charts = React.useMemo(() => placeCharts(blocks, tables, streaming), [blocks, tables, streaming]);
  const draw = (b: Block) => {
        if (b.type === "h") return <h3>{b.lines[0]}</h3>;
        if (b.type === "table") return <PipeTable lines={b.lines} onSource={onSource} />;
        if (b.type === "p") return <p><Inline text={b.lines.join(" ")} onSource={onSource} /></p>;
        const List = b.type;
        return (
          <List>
            {b.lines.map((l, j) => (
              <li key={j}><Inline text={l} onSource={onSource} /></li>
            ))}
          </List>
        );
  };
  return (
    <div className={`${s.prose} break-words`}>
      {blocks.map((b, i) => (
        <React.Fragment key={i}>
          {draw(b)}
          {charts.get(i)?.map((t) => <AnswerChart key={t.id} c={t.chart!} />)}
        </React.Fragment>
      ))}
    </div>
  );
}
