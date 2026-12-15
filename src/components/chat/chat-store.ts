import type { Chat } from "./types";

/**
 * Chat history, kept in THIS browser (IndexedDB: localStorage's 5 MB would fill after a few dozen answers with their
 * tables). Nothing is sent to a server. When IndexedDB is blocked (private window) the chats live until the tab closes.
 */
const DB = "ask-the-pool";
const STORE = "chats";

let opening: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  const db = await open();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/** Every saved chat. An answer that was cut off when the tab closed is shown as stopped, not as still running. */
export async function loadChats(): Promise<Chat[]> {
  const all = ((await run("readonly", (s) => s.getAll())) ?? []) as Chat[];
  return all.map((c) => ({
    ...c,
    msgs: c.msgs.map((m) => (m.streaming ? { ...m, streaming: false, status: undefined, error: m.text ? undefined : "This answer was interrupted." } : m)),
  }));
}

export async function saveChat(c: Chat): Promise<void> {
  await run("readwrite", (s) => s.put(c));
}

export async function deleteChat(id: string): Promise<void> {
  await run("readwrite", (s) => s.delete(id));
}

export async function deleteAllChats(): Promise<void> {
  await run("readwrite", (s) => s.clear());
}
