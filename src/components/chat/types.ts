/** "Ask the pool" chat UI — shared types and small pure helpers. */
import type { ChartSpec } from "@/lib/chat/chart";
import { plainDate, plainHeader, plainWord } from "@/lib/chat/words";

export interface Evidence {
  id: string;
  title: string;
  describe: string;
  sql: string;
  tool: string;
  columns: string[];
  rows: Record<string, unknown>[];
  total: number;
  truncated: boolean;
  error?: string;
  totals?: Record<string, number>;
  /** Different people in a list. */
  people?: number;
  chart?: ChartSpec;
}

/** One place the answer's data comes from and when it was last read. */
export interface SourceAge {
  source: string;
  at: string | null;
  stale: boolean;
}

export interface Verification {
  ok: boolean;
  numbersChecked: number;
  unsupported: string[];
  badCitations: string[];
  misbound?: string[];
}

/** Who and what the conversation is about, returned by the engine and sent back with the next question. */
export interface ChatState {
  people: Array<{ uid: string; name: string }>;
  companies: string[];
  listed?: Array<{ uid: string; name: string }>;
  listedCompanies?: string[];
}

export interface Msg {
  role: "user" | "assistant";
  text: string;
  status?: string;
  evidence?: Evidence[];
  clarify?: { question: string; options: string[] };
  verification?: Verification;
  sources?: SourceAge[];
  /** Id of the answer, for feedback. */
  answerId?: string;
  /** State after this answer: editing an earlier question goes back to it. */
  state?: ChatState;
  error?: string;
  streaming?: boolean;
  feedback?: "up" | "down";
}

export interface Chat {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  msgs: Msg[];
}

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(cellText).join("; ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Database codes in words: "in_process" → "in process". */
export const plainWords = (t: string) => t.replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, (w) => w.replace(/_/g, " "));

/** A cell as shown on screen (the CSV keeps the raw value). */
export function cellShown(v: unknown, column = ""): string {
  if (v === null || v === undefined || v === "") return "–";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number" && /year|yog/.test(column)) return String(v);
  if (typeof v === "number") return v.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  const word = plainWord(column, v);
  if (word) return word;
  const t = cellText(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return plainDate(t) ?? t;
  return /^[a-z0-9_]+$/.test(t) && t.includes("_") ? plainWords(t).replace(/^./, (x) => x.toUpperCase()) : /^[a-z]+$/.test(t) ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

/** Only links to where our files live open from an answer (no link the model could make up to elsewhere). */
export function safeLink(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && /(^|\.)(amazonaws\.com|drive\.google\.com|docs\.google\.com)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

const HIDDEN = new Set(["uid", "relevance", "has_keyword", "job_id"]);
/** Column titles in plain words ("resume_url" → "Resume"). */
const TITLES: Record<string, string> = { resume_url: "Resume", via: "How", on_date: "Date" };
/** Columns worth reading (ids and search scores stay in the CSV). */
export function visibleColumns(b: Evidence): string[] {
  const cols = b.columns.filter((c) => !HIDDEN.has(c));
  return cols.length ? cols : b.columns;
}

const WORDS: Record<string, string> = { ctc: "CTC", yog: "grad year", tr1: "TR1", tr2: "TR2", crp: "CRP", pct: "%", id: "ID", lpa: "LPA", dsa: "DSA" };
export function columnLabel(c: string): string {
  if (TITLES[c]) return TITLES[c];
  const known = plainHeader(c);
  if (known.toLowerCase() !== c.replace(/_/g, " ").toLowerCase()) return known;
  const s = c
    .split("_")
    .map((w) => WORDS[w] ?? w)
    .join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The tables an answer really used: those it cites, else all that have rows. */
export function usedTables(m: Msg): Evidence[] {
  const all = m.evidence ?? [];
  const cited = new Set(Array.from(m.text.matchAll(/\[\s*E[^\]]*\]/g)).flatMap((x) => Array.from(x[0].matchAll(/\d+/g)).map((n) => `E${n[0]}`)));
  const used = all.filter((b) => cited.has(b.id));
  return used.length ? used : all.filter((b) => b.rows.length);
}

const SOURCE_WORDS: Record<string, string> = { "pool sheet": "Pool sheet", "company sheets": "Company sheets", "interview schedule": "Interview schedule", "CRP sheet": "CRP sheet" };
export const sourceName = (x: string) => SOURCE_WORDS[x] ?? x.charAt(0).toUpperCase() + x.slice(1);

/** "4:05 PM" today, "12 Dec, 4:05 PM" on another day (IST). */
export function readAt(at: string | null, now = Date.now()): string {
  if (!at) return "not read yet";
  const zone = { timeZone: "Asia/Kolkata" } as const;
  const day = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...zone });
  const time = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", ...zone });
  return day(Date.parse(at)) === day(now) ? time : `${day(Date.parse(at))}, ${time}`;
}

export function toCsv(b: Evidence): string {
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [b.columns.map(esc).join(","), ...b.rows.map((r) => b.columns.map((c) => esc(cellText(r[c]))).join(","))].join("\n");
}

export function downloadCsv(b: Evidence) {
  const blob = new Blob(["﻿" + toCsv(b)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${b.title.replace(/[^\w-]+/g, "_").slice(0, 60) || b.id}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** A chat is named after its first question. */
export function titleFrom(question: string): string {
  const q = question.replace(/\s+/g, " ").trim();
  const t = q.charAt(0).toUpperCase() + q.slice(1);
  return t.length > 60 ? `${t.slice(0, 57).trimEnd()}…` : t;
}

/** "Today", "Yesterday", "Previous 7 days", "Previous 30 days", "Older" — in this order, empty groups left out. */
export function groupByAge(chats: Chat[], now = Date.now()): Array<{ label: string; chats: Chat[] }> {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const today = midnight.getTime();
  const day = 86_400_000;
  const groups = [
    { label: "Today", from: today },
    { label: "Yesterday", from: today - day },
    { label: "Previous 7 days", from: today - 7 * day },
    { label: "Previous 30 days", from: today - 30 * day },
    { label: "Older", from: -Infinity },
  ].map((g) => ({ ...g, chats: [] as Chat[] }));
  for (const c of [...chats].sort((a, b) => b.updatedAt - a.updatedAt)) groups.find((g) => c.updatedAt >= g.from)!.chats.push(c);
  return groups.filter((g) => g.chats.length).map(({ label, chats: list }) => ({ label, chats: list }));
}
