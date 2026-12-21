"use client";

import * as React from "react";
import { PanelLeft, SquarePen } from "lucide-react";
import { cn } from "@/lib/utils";
import { ChatSidebar } from "./chat-sidebar";
import { ChatView } from "./chat-view";
import { useChats } from "./use-chats";
import s from "./chat.module.css";

const fromUrl = () => new URLSearchParams(window.location.search).get("c");
const iconButton = "rounded-lg p-2 text-[var(--soft)] hover:bg-[var(--raised)] hover:text-white";

/** "Ask the pool" full screen (/ask). The open chat is in the address (?c=…), so reload and Back work. */
export function ChatPage() {
  const skipUrl = React.useRef(false);
  const c = useChats({
    initialId: fromUrl,
    onOpen: (id) => {
      if (skipUrl.current || fromUrl() === id) return;
      window.history.pushState(null, "", id ? `/ask?c=${encodeURIComponent(id)}` : "/ask");
    },
  });
  const [side, setSide] = React.useState(true); // desktop column
  const [drawer, setDrawer] = React.useState(false); // small screens
  const { open } = c;

  React.useEffect(() => {
    void fetch("/api/chat").catch(() => {}); // loads the data context, so the first question doesn't wait for it
    const back = () => {
      skipUrl.current = true;
      open(fromUrl());
      skipUrl.current = false;
    };
    const keys = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        open(null);
      }
    };
    window.addEventListener("popstate", back);
    window.addEventListener("keydown", keys);
    return () => {
      window.removeEventListener("popstate", back);
      window.removeEventListener("keydown", keys);
    };
  }, [open]);
  React.useEffect(() => {
    document.title = c.active ? `${c.active.title} · Ask the pool` : "Ask the pool";
  }, [c.active]);

  const header = (
    <header className="flex h-14 shrink-0 items-center gap-1 px-3">
      <button type="button" onClick={() => setDrawer(true)} aria-label="Open sidebar" className={cn(iconButton, "lg:hidden")}>
        <PanelLeft className="h-5 w-5" />
      </button>
      {!side ? (
        <button type="button" onClick={() => setSide(true)} aria-label="Open sidebar" title="Open sidebar" className={cn(iconButton, "hidden lg:block")}>
          <PanelLeft className="h-5 w-5" />
        </button>
      ) : null}
      <button type="button" onClick={() => open(null)} aria-label="New chat" title="New chat" className={cn(iconButton, side && "lg:hidden")}>
        <SquarePen className="h-5 w-5" />
      </button>
      <p className={cn("min-w-0 truncate px-2 text-base", side && "lg:hidden")}>{c.active?.title ?? "Ask the pool"}</p>
    </header>
  );

  return (
    <main className={`${s.root} fixed inset-0 flex`}>
      {side ? (
        <div className="hidden w-[260px] shrink-0 lg:block">
          <ChatSidebar c={c} onClose={() => setSide(false)} />
        </div>
      ) : null}
      {drawer ? (
        <div className="fixed inset-0 z-50 lg:hidden" onKeyDown={(e) => e.key === "Escape" && setDrawer(false)}>
          <div className="absolute inset-0 bg-black/60" onClick={() => setDrawer(false)} aria-hidden />
          <div className="absolute inset-y-0 left-0 w-[280px] max-w-[85vw]">
            <ChatSidebar c={c} onClose={() => setDrawer(false)} onPick={() => setDrawer(false)} />
          </div>
        </div>
      ) : null}
      <ChatView c={c} header={header} />
    </main>
  );
}
