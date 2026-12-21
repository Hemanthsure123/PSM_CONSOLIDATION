"use client";

import * as React from "react";
import { deleteAllChats, deleteChat, loadChats, saveChat } from "./chat-store";
import type { AllowanceInfo } from "./allowance";
import { titleFrom, type Chat, type ChatState, type Evidence, type Msg, type SourceAge, type Verification } from "./types";

/**
 * All conversations and the open one. Each answer streams into its own chat, so switching chats while one is being
 * written is fine. Streams from POST /api/chat with fetch (not EventSource), so the sign-in header goes along.
 */
export interface Chats {
  loaded: boolean;
  chats: Chat[];
  active: Chat | null;
  activeId: string | null;
  busy: boolean;
  /** Messages left today; null until known. */
  allowance: AllowanceInfo | null;
  open: (id: string | null) => void;
  send: (question: string) => void;
  /** Replaces the question at this index and asks again from there. */
  edit: (index: number, question: string) => void;
  /** Asks the last question again. */
  retry: () => void;
  stop: () => void;
  rename: (id: string, title: string) => void;
  remove: (id: string) => void;
  removeAll: () => void;
  feedback: (index: number, value: "up" | "down") => void;
}

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export function useChats(opts: { initialId?: () => string | null; onOpen?: (id: string | null) => void }): Chats {
  const [chats, setChats] = React.useState<Chat[]>([]);
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [loaded, setLoaded] = React.useState(false);
  const chatsRef = React.useRef<Chat[]>([]);
  const activeRef = React.useRef<string | null>(null);
  const streams = React.useRef(new Map<string, AbortController>());
  const optsRef = React.useRef(opts);
  optsRef.current = opts;

  const commit = React.useCallback((next: Chat[]) => {
    chatsRef.current = next;
    setChats(next);
  }, []);

  const open = React.useCallback((id: string | null) => {
    activeRef.current = id;
    setActiveId(id);
    optsRef.current.onOpen?.(id);
  }, []);

  // load, and reload when the window is focused again (chats made in another tab or in the corner chat)
  React.useEffect(() => {
    let alive = true;
    const load = async (first: boolean) => {
      const saved = await loadChats();
      if (!alive) return;
      const running = chatsRef.current.filter((c) => streams.current.has(c.id));
      const ids = new Set(running.map((c) => c.id));
      const list = saved.length || first ? [...running, ...saved.filter((c) => !ids.has(c.id))] : chatsRef.current;
      commit(list);
      if (first) {
        const want = optsRef.current.initialId?.() ?? null;
        if (want && !activeRef.current && list.some((c) => c.id === want)) {
          activeRef.current = want;
          setActiveId(want);
        }
        setLoaded(true);
      }
    };
    void load(true);
    const onFocus = () => void load(false);
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [commit]);

  const update = React.useCallback(
    (id: string, fn: (c: Chat) => Chat, save = false) => {
      const next = chatsRef.current.map((c) => (c.id === id ? fn(c) : c));
      commit(next);
      const c = next.find((x) => x.id === id);
      if (save && c) void saveChat(c);
    },
    [commit],
  );

  const ask = React.useCallback(
    async (question: string, before: Msg[], chatId: string | null) => {
      const now = Date.now();
      const id = chatId ?? newId();
      const msgs: Msg[] = [...before, { role: "user", text: question }, { role: "assistant", text: "", streaming: true }];
      if (!chatId) {
        commit([{ id, title: titleFrom(question), createdAt: now, updatedAt: now, msgs }, ...chatsRef.current]);
        open(id);
      }
      update(id, (c) => ({ ...c, msgs, updatedAt: now }), true);

      const patch = (fn: (m: Msg) => Msg) => update(id, (c) => ({ ...c, msgs: [...c.msgs.slice(0, -1), fn(c.msgs[c.msgs.length - 1])] }));
      const history: Array<{ q: string; a: string }> = [];
      let state: ChatState | undefined;
      for (let i = 0; i < before.length - 1; i++) {
        if (before[i].role === "user" && before[i + 1].role === "assistant" && before[i + 1].text) history.push({ q: before[i].text, a: before[i + 1].text });
      }
      for (const m of before) if (m.state) state = m.state;

      const ctrl = new AbortController();
      streams.current.set(id, ctrl);
      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question, history: history.slice(-6), state }),
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) {
          const j = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(j.error ?? `The server answered ${res.status}. Please try again.`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let cut: number;
          while ((cut = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            const data = frame
              .split("\n")
              .filter((l) => l.startsWith("data: "))
              .map((l) => l.slice(6))
              .join("\n");
            if (!data) continue;
            let e: { type: string; [k: string]: unknown };
            try {
              e = JSON.parse(data);
            } catch {
              continue;
            }
            if (e.type === "status") patch((m) => ({ ...m, status: e.text as string }));
            else if (e.type === "evidence") patch((m) => ({ ...m, evidence: e.blocks as Evidence[] }));
            else if (e.type === "clarify") patch((m) => ({ ...m, clarify: { question: e.question as string, options: e.options as string[] } }));
            else if (e.type === "token") patch((m) => ({ ...m, text: m.text + (e.text as string) }));
            else if (e.type === "replace") patch((m) => ({ ...m, text: e.text as string }));
            else if (e.type === "verification") patch((m) => ({ ...m, verification: e.verification as Verification }));
            else if (e.type === "done") patch((m) => ({ ...m, answerId: e.id as string, state: e.state as ChatState, sources: e.sources as SourceAge[] | undefined }));
            else if (e.type === "error") patch((m) => ({ ...m, error: e.message as string }));
          }
        }
      } catch (err) {
        const stopped = (err as Error).name === "AbortError";
        patch((m) => ({ ...m, error: stopped ? (m.text ? undefined : "You stopped this answer.") : (err as Error).message || "The connection dropped. Please try again." }));
      } finally {
        // a newer question in the same chat may already have taken over (edit while writing)
        if (streams.current.get(id) === ctrl) streams.current.delete(id);
        update(id, (c) => ({ ...c, updatedAt: Date.now(), msgs: c.msgs.map((m, i) => (i === c.msgs.length - 1 ? { ...m, streaming: false, status: undefined } : m)) }), true);
      }
    },
    [commit, open, update],
  );

  const current = () => chatsRef.current.find((c) => c.id === activeRef.current) ?? null;
  const isBusy = () => !!activeRef.current && streams.current.has(activeRef.current);

  const send = React.useCallback(
    (question: string) => {
      const q = question.trim();
      if (!q || isBusy()) return;
      const c = current();
      void ask(q, c?.msgs ?? [], c?.id ?? null);
    },
    [ask],
  );

  const edit = React.useCallback(
    (index: number, question: string) => {
      const c = current();
      const q = question.trim();
      if (!c || !q || isBusy()) return;
      // a chat still named after its first question follows that question
      if (index === 0 && c.title === titleFrom(c.msgs[0].text)) update(c.id, (x) => ({ ...x, title: titleFrom(q) }));
      void ask(q, c.msgs.slice(0, index), c.id);
    },
    [ask, update],
  );

  const retry = React.useCallback(() => {
    const c = current();
    if (!c || isBusy()) return;
    const i = c.msgs.map((m) => m.role).lastIndexOf("user");
    if (i >= 0) void ask(c.msgs[i].text, c.msgs.slice(0, i), c.id);
  }, [ask]);

  const stop = React.useCallback(() => {
    if (activeRef.current) streams.current.get(activeRef.current)?.abort();
  }, []);

  const rename = React.useCallback((id: string, title: string) => update(id, (c) => ({ ...c, title: title.trim().slice(0, 100) || c.title }), true), [update]);

  const remove = React.useCallback(
    (id: string) => {
      streams.current.get(id)?.abort();
      commit(chatsRef.current.filter((c) => c.id !== id));
      void deleteChat(id);
      if (activeRef.current === id) open(null);
    },
    [commit, open],
  );

  const removeAll = React.useCallback(() => {
    streams.current.forEach((s) => s.abort());
    commit([]);
    void deleteAllChats();
    open(null);
  }, [commit, open]);

  const feedback = React.useCallback(
    (index: number, value: "up" | "down") => {
      const c = current();
      const id = c?.msgs[index]?.answerId;
      if (!c) return;
      update(c.id, (x) => ({ ...x, msgs: x.msgs.map((m, i) => (i === index ? { ...m, feedback: value } : m)) }), true);
      if (id) void fetch("/api/chat/feedback", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, value }) }).catch(() => {});
    },
    [update],
  );

  // messages left today: read on open, when the window is focused again, and after each answer (a second later, once it is logged)
  const [allowance, setAllowance] = React.useState<AllowanceInfo | null>(null);
  const writing = chats.some((c) => c.msgs[c.msgs.length - 1]?.streaming);
  React.useEffect(() => {
    if (writing) return;
    let alive = true;
    const read = () =>
      void fetch("/api/chat/allowance")
        .then((r) => (r.ok ? r.json() : null))
        .then((a: AllowanceInfo | null) => alive && a && setAllowance(a))
        .catch(() => {});
    const timer = setTimeout(read, 1000);
    window.addEventListener("focus", read);
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener("focus", read);
    };
  }, [writing]);

  const active = chats.find((c) => c.id === activeId) ?? null;
  return { loaded, chats, active, activeId, busy: !!active?.msgs[active.msgs.length - 1]?.streaming, allowance, open, send, edit, retry, stop, rename, remove, removeAll, feedback };
}
