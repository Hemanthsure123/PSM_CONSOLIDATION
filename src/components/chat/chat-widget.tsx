"use client";

import * as React from "react";
import { Maximize2, MessageCircle, PanelLeft, SquarePen, X } from "lucide-react";
import { ChatSidebar } from "./chat-sidebar";
import { ChatView } from "./chat-view";
import { useChats } from "./use-chats";
import s from "./chat.module.css";

const LAST = "ask-the-pool-open";
const iconButton = "rounded-lg p-2 text-[var(--soft)] hover:bg-[var(--raised)] hover:text-white";

/** The corner chat on every screen: the same conversations as the full page (/ask), in a small window. */
export function ChatWidget() {
  const [opened, setOpened] = React.useState(false);
  const [ever, setEver] = React.useState(false);
  return (
    <>
      {!opened ? (
        <button
          type="button"
          onClick={() => {
            setEver(true);
            setOpened(true);
          }}
          aria-label="Ask the pool"
          title="Ask the pool"
          className="fixed bottom-5 right-5 z-40 flex h-12 w-12 items-center justify-center rounded-full bg-[#212121] text-white shadow-overlay hover:bg-[#303030]"
        >
          <MessageCircle className="h-[22px] w-[22px]" />
        </button>
      ) : null}
      {ever ? <Panel hidden={!opened} onClose={() => setOpened(false)} /> : null}
    </>
  );
}

/** Stays mounted while closed, so an answer keeps being written. */
function Panel({ hidden, onClose }: { hidden: boolean; onClose: () => void }) {
  const c = useChats({
    initialId: () => sessionStorage.getItem(LAST),
    onOpen: (id) => (id ? sessionStorage.setItem(LAST, id) : sessionStorage.removeItem(LAST)),
  });
  const [list, setList] = React.useState(false);
  React.useEffect(() => {
    void fetch("/api/chat").catch(() => {});
  }, []);
  React.useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hidden, onClose]);

  const header = (
    <header className="flex h-14 shrink-0 items-center gap-0.5 px-2">
      <button type="button" onClick={() => setList(true)} aria-label="Chats" title="Chats" className={iconButton}>
        <PanelLeft className="h-5 w-5" />
      </button>
      <p className="min-w-0 flex-1 truncate px-1.5 text-[15px]">{c.active?.title ?? "Ask the pool"}</p>
      <button type="button" onClick={() => c.open(null)} aria-label="New chat" title="New chat" className={iconButton}>
        <SquarePen className="h-5 w-5" />
      </button>
      <a href={c.activeId ? `/ask?c=${encodeURIComponent(c.activeId)}` : "/ask"} aria-label="Open full screen" title="Open full screen" className={`${iconButton} hidden sm:block`}>
        <Maximize2 className="h-[18px] w-[18px]" />
      </a>
      <button type="button" onClick={onClose} aria-label="Close" title="Close" className={iconButton}>
        <X className="h-5 w-5" />
      </button>
    </header>
  );

  return (
    <section
      role="dialog"
      aria-label="Ask the pool"
      hidden={hidden}
      className={`${s.root} fixed inset-0 z-50 overflow-hidden !text-[15px] !leading-[1.65] shadow-overlay sm:inset-auto sm:bottom-5 sm:right-5 sm:h-[min(82vh,700px)] sm:w-[440px] sm:rounded-2xl ${hidden ? "" : "flex"}`}
    >
      <ChatView c={c} header={header} compact />
      {list ? (
        <div className="absolute inset-0 z-40">
          <ChatSidebar c={c} compact onClose={() => setList(false)} onPick={() => setList(false)} />
        </div>
      ) : null}
    </section>
  );
}
