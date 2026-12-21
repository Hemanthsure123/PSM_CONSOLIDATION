"use client";

import * as React from "react";
import { ArrowDown, ArrowUp, Square } from "lucide-react";
import { cn } from "@/lib/utils";
import { allowanceText } from "./allowance";
import { AssistantMessage, UserMessage } from "./message";
import { SourcesPanel } from "./sources-panel";
import type { Chats } from "./use-chats";
import s from "./chat.module.css";

const EXAMPLES = [
  "What should we do this week to increase placements?",
  "Which interviews are coming up?",
  "Why are our people not getting selected for 8 LPA+ companies?",
  "Who has worked with Kafka?",
];
const MAX = 1200;

function Composer({ c, compact, autoFocus }: { c: Chats; compact?: boolean; autoFocus?: boolean }) {
  const [text, setText] = React.useState("");
  const ref = React.useRef<HTMLTextAreaElement>(null);
  React.useEffect(() => {
    if (autoFocus && window.matchMedia("(pointer: fine)").matches) ref.current?.focus();
  }, [autoFocus, c.activeId]);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);
  const submit = () => {
    if (!text.trim() || c.busy) return;
    c.send(text);
    setText("");
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onClick={() => ref.current?.focus()}
      className={cn("flex cursor-text items-end gap-2 rounded-[28px] bg-[var(--raised)]", compact ? "py-1.5 pl-4 pr-1.5" : "py-2.5 pl-5 pr-2.5")}
    >
      <textarea
        ref={ref}
        rows={1}
        value={text}
        onChange={(e) => setText(e.target.value.slice(0, MAX))}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
        placeholder="Ask anything about the pool"
        aria-label="Your question"
        className={`${s.scroll} flex-1 resize-none bg-transparent py-1.5 leading-6 outline-none placeholder:text-[var(--faint)]`}
      />
      {c.busy ? (
        <button type="button" onClick={c.stop} aria-label="Stop" title="Stop" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-black hover:bg-[#e3e3e3]">
          <Square className="h-3.5 w-3.5 fill-current" />
        </button>
      ) : (
        <button type="submit" disabled={!text.trim()} aria-label="Send" title="Send" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-black hover:bg-[#e3e3e3] disabled:bg-[#5d5d5d] disabled:text-[var(--raised)]">
          <ArrowUp className="h-5 w-5" strokeWidth={2.25} />
        </button>
      )}
    </form>
  );
}

/** "12 asked today · about 140 messages left today", with the rupee cap on hover. */
function Allowance({ c, compact, className }: { c: Chats; compact?: boolean; className?: string }) {
  const a = c.allowance ? allowanceText(c.allowance, compact) : null;
  if (!a?.text) return null;
  return (
    <span title={a.title} className={cn("tabular-nums", className)}>
      {a.text}
    </span>
  );
}

/** The open conversation: messages in one centred column, the question box under them, sources at the side. */
export function ChatView({ c, header, compact }: { c: Chats; header: React.ReactNode; compact?: boolean }) {
  const msgs = c.active?.msgs ?? [];
  const scroller = React.useRef<HTMLDivElement>(null);
  const lastTurn = React.useRef<HTMLDivElement>(null);
  const [away, setAway] = React.useState(false);
  const [sources, setSources] = React.useState<{ index: number; focus: { id: string; at: number } | null } | null>(null);

  // the newest question sits at the top and its answer grows below it, so a long answer is read from its first line
  const toLastQuestion = () => {
    const el = scroller.current;
    const turn = lastTurn.current;
    if (el && turn) el.scrollTop += turn.getBoundingClientRect().top - el.getBoundingClientRect().top;
  };
  const measure = () => {
    const el = scroller.current;
    if (el) setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 80);
  };
  React.useLayoutEffect(() => {
    setSources(null);
    toLastQuestion();
  }, [c.activeId, c.loaded]);
  React.useLayoutEffect(() => {
    if (c.busy) toLastQuestion();
  }, [c.busy]);
  React.useLayoutEffect(measure, [msgs]);

  // question + answer pairs; the last one is at least as tall as the window
  const turns: number[][] = [];
  msgs.forEach((m, i) => (m.role === "user" || !turns.length ? turns.push([i]) : turns[turns.length - 1].push(i)));

  const onSources = React.useCallback((index: number, id?: string) => setSources((x) => (!id && x?.index === index ? null : { index, focus: id ? { id, at: Date.now() } : null })), []);
  const closeSources = React.useCallback(() => setSources(null), []);
  const panelMsg = sources ? msgs[sources.index] : undefined;
  React.useEffect(() => {
    if (!sources) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      closeSources();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [sources, closeSources]);

  const column = cn("mx-auto w-full", compact ? "px-4" : "max-w-[800px] px-4 sm:px-6");
  const empty = c.loaded && !msgs.length;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        {header}
        {empty ? (
          <div className={`${s.scroll} flex flex-1 flex-col`}>
            <div className={cn(column, "my-auto pb-[12vh] pt-6", compact && "pb-6")}>
              <h1 className={cn("text-center font-normal leading-9", compact ? "text-xl" : "text-[28px]")}>What do you want to know?</h1>
              <div className="mt-7">
                <Composer c={c} compact={compact} autoFocus />
                <p className="min-h-6 pt-2 text-center text-xs leading-4 text-[var(--soft)]">
                  <Allowance c={c} compact={compact} />
                </p>
              </div>
              <ul className="mt-5">
                {EXAMPLES.map((q) => (
                  <li key={q} className="border-t border-[var(--line)] first:border-t-0">
                    <button type="button" onClick={() => c.send(q)} className="w-full px-5 py-3 text-left text-[15px] leading-6 text-[var(--soft)] hover:text-white">{q}</button>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : (
          <>
            <div
              ref={scroller}
              className={`${s.scroll} flex-1 [container-type:size]`}
              onScroll={measure}
            >
              <div className={column}>
                {turns.map((turn, t) => {
                  const isLast = t === turns.length - 1;
                  return (
                    <div key={t} ref={isLast ? lastTurn : undefined} className={cn("space-y-6 pb-10 pt-4", isLast && "min-h-[100cqh]")}>
                      {turn.map((i) =>
                        msgs[i].role === "user" ? (
                          <UserMessage key={i} m={msgs[i]} index={i} canEdit={!c.busy} onEdit={c.edit} />
                        ) : (
                          <AssistantMessage key={i} m={msgs[i]} index={i} last={i === msgs.length - 1} onAsk={c.send} onRetry={c.retry} onFeedback={c.feedback} onSources={onSources} />
                        ),
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
            <div className={cn(column, "relative shrink-0")}>
              {away ? (
                <button
                  type="button"
                  onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" })}
                  aria-label="Scroll to the end"
                  className="absolute -top-12 left-1/2 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full border border-[var(--line)] bg-[var(--bg)] hover:bg-[var(--raised)]"
                >
                  <ArrowDown className="h-5 w-5" />
                </button>
              ) : null}
              <Composer c={c} compact={compact} autoFocus />
              <p className="py-2 text-center text-xs leading-4 text-[var(--soft)]">
                {compact ? "Check important numbers in Sources." : "Answers can be wrong. Check important numbers in Sources."}
                <Allowance c={c} compact={compact} className={compact ? "ml-1.5" : "block sm:ml-1.5 sm:inline"} />
              </p>
            </div>
          </>
        )}
      </div>
      {panelMsg && sources ? <SourcesPanel m={panelMsg} focus={sources.focus} onClose={closeSources} overlay={compact} /> : null}
    </div>
  );
}
