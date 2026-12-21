"use client";

import * as React from "react";
import { ArrowLeft, MoreHorizontal, PanelLeft, Pencil, Search, SquarePen, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { groupByAge, type Chat } from "./types";
import type { Chats } from "./use-chats";
import s from "./chat.module.css";

const row = "flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm leading-5 hover:bg-[var(--hover)]";

/** New chat, search, and every saved chat by age, each with rename and delete. */
export function ChatSidebar({ c, onClose, onPick, compact }: { c: Chats; onClose: () => void; onPick?: () => void; compact?: boolean }) {
  const [query, setQuery] = React.useState<string | null>(null);
  const [menu, setMenu] = React.useState<{ chat: Chat; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState<Chat | "all" | null>(null);

  const q = (query ?? "").trim().toLowerCase();
  const found = q ? c.chats.filter((x) => x.title.toLowerCase().includes(q) || x.msgs.some((m) => m.text.toLowerCase().includes(q))) : c.chats;
  const pick = (id: string | null) => {
    c.open(id);
    onPick?.();
  };

  return (
    <nav aria-label="Chats" className="flex h-full flex-col bg-[var(--side)]">
      <div className="flex h-14 shrink-0 items-center justify-between pl-5 pr-2">
        <span className="text-base font-semibold">{compact ? "Chats" : "Ask the pool"}</span>
        <button type="button" onClick={onClose} aria-label="Close sidebar" title="Close sidebar" className="rounded-lg p-2 text-[var(--soft)] hover:bg-[var(--hover)] hover:text-white">
          {compact ? <X className="h-5 w-5" /> : <PanelLeft className="h-5 w-5" />}
        </button>
      </div>

      <div className="shrink-0 px-2">
        <button type="button" onClick={() => pick(null)} className={row}>
          <SquarePen className="h-[18px] w-[18px]" /> New chat
        </button>
        {query === null ? (
          <button type="button" onClick={() => setQuery("")} className={row}>
            <Search className="h-[18px] w-[18px]" /> Search chats
          </button>
        ) : (
          <div className="flex items-center gap-3 rounded-lg bg-[var(--raised)] px-2.5 py-2 text-sm leading-5">
            <Search className="h-[18px] w-[18px] shrink-0 text-[var(--soft)]" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setQuery(null))}
              placeholder="Search chats"
              aria-label="Search chats"
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--faint)]"
            />
            <button type="button" onClick={() => setQuery(null)} aria-label="Clear search" className="text-[var(--soft)] hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      <div className={`${s.scroll} mt-4 flex-1 px-2 pb-4`} onScroll={() => setMenu(null)}>
        {c.loaded && !found.length ? <p className="px-2.5 text-sm leading-5 text-[var(--faint)]">{q ? "No chats match." : "Your chats will appear here."}</p> : null}
        {groupByAge(found).map((g) => (
          <section key={g.label} className="mb-4">
            <h2 className="px-2.5 pb-1.5 text-sm font-medium leading-5 text-[var(--faint)]">{g.label}</h2>
            <ul>
              {g.chats.map((x) => (
                <li key={x.id} className="group relative">
                  {renaming === x.id ? (
                    <input
                      autoFocus
                      defaultValue={x.title}
                      aria-label="Chat name"
                      onFocus={(e) => e.target.select()}
                      onBlur={(e) => {
                        if (renaming === x.id) c.rename(x.id, e.target.value);
                        setRenaming(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          e.currentTarget.value = x.title;
                          e.currentTarget.blur();
                        }
                      }}
                      className="w-full rounded-lg bg-[var(--raised)] px-2.5 py-2 text-sm leading-5 outline-none"
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => pick(x.id)}
                        aria-current={x.id === c.activeId ? "page" : undefined}
                        title={x.title}
                        className={cn("block w-full truncate rounded-lg py-2 pl-2.5 pr-9 text-left text-sm leading-5 group-hover:bg-[var(--hover)]", x.id === c.activeId && "bg-[var(--raised)] group-hover:bg-[var(--raised)]")}
                      >
                        {x.title}
                      </button>
                      <button
                        type="button"
                        aria-label={`Options for ${x.title}`}
                        aria-haspopup="menu"
                        onClick={(e) => {
                          const r = e.currentTarget.getBoundingClientRect();
                          setMenu({ chat: x, x: Math.min(r.left, window.innerWidth - 176), y: Math.min(r.bottom + 4, window.innerHeight - 110) });
                        }}
                        className={cn(
                          "absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--soft)] hover:text-white focus-visible:opacity-100 group-hover:opacity-100",
                          x.id === c.activeId || menu?.chat.id === x.id ? "opacity-100" : "opacity-100 lg:opacity-0",
                        )}
                      >
                        <MoreHorizontal className="h-4 w-4" />
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      <div className="shrink-0 border-t border-[var(--line)] p-2">
        <p className="px-2.5 py-2 text-[13px] leading-5 text-[var(--faint)]">Questions are saved for 90 days to improve the answers.</p>
        {c.chats.length ? (
          <button type="button" onClick={() => setConfirm("all")} className={cn(row, "text-[var(--soft)]")}>
            <Trash2 className="h-[18px] w-[18px]" /> Delete all chats
          </button>
        ) : null}
        {!compact ? (
          <a href="/" className={cn(row, "text-[var(--soft)]")}>
            <ArrowLeft className="h-[18px] w-[18px]" /> Back to Placements
          </a>
        ) : null}
      </div>

      {menu ? (
        <RowMenu
          at={menu}
          onClose={() => setMenu(null)}
          onRename={() => {
            setRenaming(menu.chat.id);
            setMenu(null);
          }}
          onDelete={() => {
            setConfirm(menu.chat);
            setMenu(null);
          }}
        />
      ) : null}
      {confirm ? (
        <ConfirmDelete
          title={confirm === "all" ? "Delete all chats?" : "Delete chat?"}
          text={confirm === "all" ? `This deletes all ${c.chats.length} chats from this browser.` : `This deletes “${confirm.title}”.`}
          onCancel={() => setConfirm(null)}
          onDelete={() => {
            if (confirm === "all") c.removeAll();
            else c.remove(confirm.id);
            setConfirm(null);
          }}
        />
      ) : null}
    </nav>
  );
}

function RowMenu({ at, onClose, onRename, onDelete }: { at: { x: number; y: number }; onClose: () => void; onRename: () => void; onDelete: () => void }) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    ref.current?.querySelector("button")?.focus();
  }, []);
  const item = "flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm leading-5 hover:bg-white/10";
  return (
    <div className="fixed inset-0 z-[70]" onClick={onClose}>
      <div
        ref={ref}
        role="menu"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const all = Array.from(ref.current?.querySelectorAll("button") ?? []);
            all[(all.indexOf(document.activeElement as HTMLButtonElement) + 1) % all.length]?.focus();
          }
        }}
        style={{ left: at.x, top: at.y }}
        className="fixed w-40 rounded-xl border border-[var(--line)] bg-[#353535] p-1.5 shadow-xl"
      >
        <button type="button" role="menuitem" onClick={onRename} className={item}>
          <Pencil className="h-4 w-4" /> Rename
        </button>
        <button type="button" role="menuitem" onClick={onDelete} className={cn(item, "text-[var(--danger)]")}>
          <Trash2 className="h-4 w-4" /> Delete
        </button>
      </div>
    </div>
  );
}

function ConfirmDelete({ title, text, onCancel, onDelete }: { title: string; text: string; onCancel: () => void; onDelete: () => void }) {
  const button = "rounded-full px-4 py-2 text-sm font-medium leading-5";
  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4"
      onClick={onCancel}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <div role="alertdialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()} className="w-full max-w-[420px] rounded-2xl bg-[var(--raised)] p-6 shadow-xl">
        <h2 className="text-lg font-semibold leading-6">{title}</h2>
        <p className="mt-3 break-words text-[15px] leading-6 text-[var(--soft)]">{text} You can’t undo this.</p>
        <div className="mt-6 flex justify-end gap-3">
          <button type="button" autoFocus onClick={onCancel} className={cn(button, "border border-[var(--line)] hover:bg-white/10")}>Cancel</button>
          <button type="button" onClick={onDelete} className={cn(button, "bg-[#c9322f] text-white hover:bg-[#b02a28]")}>Delete</button>
        </div>
      </div>
    </div>
  );
}
