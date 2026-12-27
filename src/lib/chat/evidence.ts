/**
 * "Ask the pool" — evidence: tool results labelled [E1], [E2] … for the answer model and for the UI.
 *
 * The model sees each block as a compact pipe-separated table (≤ PROMPT_ROWS rows; the rest is
 * summarised), so prompts stay small and fast. The UI gets the full rows (≤ UI_ROWS) to draw a real
 * table with a CSV download — numbers in tables come from the database, never from the model.
 */

import type { ChartSpec } from "./chart";
import { plainWord } from "./words";

export interface EvidenceBlock {
  id: string;
  title: string;
  /** Plain description of how it was computed ("count of shares by drop_stage where …"). */
  describe: string;
  sql: string;
  tool: "query" | "sql" | "person" | "company" | "search" | "placement" | "interviews" | "summary" | "overview";
  columns: string[];
  rows: Record<string, unknown>[];
  /** Everything that matches, also beyond the rows listed here. */
  total: number;
  /** Lists of people: how many different people that is. */
  people?: number;
  truncated: boolean;
  chart?: ChartSpec;
  error?: string;
  /** Complete lists of people: how many rows each company / round / result has, counted here ("A.P. Moller 6, Calix 2"). */
  counts?: Record<string, Array<[string, number, number?]>>;
  /** Sums over ALL rows of additive measures (counts / sums by group), computed here, not by the model. */
  totals?: Record<string, number>;
}

export const PROMPT_ROWS = 40;
export const UI_ROWS = 200;
const CELL_MAX = 90;
/** Columns whose TEXT is the evidence (a 90-character cut would hide what the answer must read). */
const LONG_CELL: Record<string, number> = { snippet: 900, text: 450, company_brief: 450, reason: 220, interview_process: 220, reasons: 220 };

export function cell(v: unknown, max = CELL_MAX): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map((x) => cell(x, max)).join("; ");
  if (typeof v === "object") return JSON.stringify(v).slice(0, max);
  const s = String(v).replace(/\s+/g, " ").replace(/\|/g, "/").trim();
  // a link is for the screen ("Open resume"), never for the writer: long S3 addresses would only cost tokens and get mangled
  if (/^https?:\/\//i.test(s)) return "(link)";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function columnsOf(rows: Record<string, unknown>[], fallback: string[] = []): string[] {
  if (fallback.length) return fallback;
  const set = new Set<string>();
  for (const r of rows.slice(0, 20)) for (const k of Object.keys(r)) set.add(k);
  return Array.from(set);
}

/** One row per company / round / month …: the number of rows says how many GROUPS there are, nothing about what is counted in them. */
export function isGroups(b: EvidenceBlock): boolean {
  return /\bgroup by\b[^()]*$/i.test(b.sql) && !b.columns.includes("name") && b.columns.length > 1;
}

export function blockForPrompt(b: EvidenceBlock): string {
  const group = isGroups(b) ? b.columns[0].replace(/_/g, " ") : "";
  if (b.error) return `[${b.id}] ${b.title} — FAILED: ${b.error}`;
  const people = b.people !== undefined && b.people !== b.total ? ` (${b.people} different people)` : "";
  const head = `[${b.id}] ${b.title} — ${b.describe} — ${group ? `one row per ${group}${b.rows.length < b.total ? ` (there are ${b.total} of them, the top ${b.rows.length} listed; ${b.total} is NOT a count of ${b.columns[b.columns.length - 1].replace(/_/g, " ")}: use TOTALS)` : `, ${b.total} in all`}` : b.rows.length < b.total ? `${b.total} IN ALL${people}, the first ${b.rows.length} listed` : `${b.total}${b.truncated ? "+" : ""} row${b.total === 1 ? "" : "s"}${people}`}${b.chart ? " — the user SEES A CHART of these numbers: say only what stands out, do not list them" : ""}`;
  if (!b.rows.length) return `${head}\n(nothing found)`;
  const totals = b.totals && Object.keys(b.totals).length ? `\nTOTALS over all rows: ${Object.entries(b.totals).map(([k, v]) => `${k} = ${v}`).join(", ")}` : "";
  const counts = b.counts ? `\nCOUNTS in this list: ${Object.entries(b.counts).map(([c, list]) => `by ${c.replace(/_/g, " ")}${c === "company" ? ` (${list.length} different companies)` : ""}: ${list.map(([v, n, p]) => `${plainWord(c, v) ?? cell(v)} = ${p !== undefined ? `${p} people (${n} rows)` : n}`).join(", ")}`).join(" · ")}` : "";
  const trend = b.chart?.kind === "line" ? `\n${trendOf(b.chart.points, b.chart.note, b.chart.unit)}` : "";
  const shown = b.rows.slice(0, PROMPT_ROWS);
  const grouped = !b.columns.includes("name") && b.rows.length > 1;
  const lines = [b.columns.join(" | "), ...shown.map((r) => b.columns.map((c, i) => (grouped && i === 0 && (r[c] === null || r[c] === "") ? "(not recorded)" : "") || (plainWord(c, r[c]) ?? cell(r[c], LONG_CELL[c]))).join(" | "))];
  if (grouped && b.truncated && b.rows.length <= shown.length) lines.push("(CUT here: more groups exist, also with the same number as the last one. Never say these are all.)");
  else if (b.rows.length > shown.length || b.truncated) lines.push(`(showing ${shown.length} of ${b.total}${b.truncated ? "+" : ""} rows; the user sees the full table)`);
  return `${head}${totals}${counts}${trend}\n${lines.join("\n")}`;
}

/** Grouped results: the group nobody filled in ("mentor: blank, 17") is no answer to "which one has most", so it goes last. Pure. */
export function blankGroupLast(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (rows.length < 2 || "name" in rows[0]) return rows;
  const first = Object.keys(rows[0])[0];
  const blank = (r: Record<string, unknown>) => r[first] === null || r[first] === "";
  return rows.some(blank) ? [...rows.filter((r) => !blank(r)), ...rows.filter(blank)] : rows;
}

/** What a line really does ("highest Nov 2026 = 2523; fell in Sep 2026"), so "grew every month" is never made up. Pure. */
export function trendOf(points: Array<{ label: string; value: number }>, note?: string, unit?: string): string {
  const done = note && points.length > 2 ? points.slice(0, -1) : points;
  const by = [...done].sort((a, b) => b.value - a.value);
  const fell = done.filter((p, i) => i > 0 && p.value < done[i - 1].value).map((p) => p.label);
  return `TREND${unit ? ` of ${unit}` : ""}: highest ${by[0].label} = ${by[0].value}; lowest ${by[by.length - 1].label} = ${by[by.length - 1].value}; ${fell.length ? `fell in ${fell.slice(0, 8).join(", ")}; rose or stayed level in every other step` : "never fell"}.${note ? ` ${note}` : ""}`;
}

const COUNTED = ["company", "round", "round_type", "last_round", "result", "status", "drop_stage", "mentor", "track", "prep"];
/** Counts per company / round / result of a COMPLETE list of people, so the writer never counts rows itself. Pure. */
export function countsOf(rows: Record<string, unknown>[], columns: string[], total: number): EvidenceBlock["counts"] {
  // people, or the roles of companies ("React roles": 11 roles at 9 companies)
  const roles = !columns.includes("name") && columns.includes("company") && columns.includes("role");
  if ((!columns.includes("name") && !roles) || rows.length < 3 || rows.length < total) return undefined;
  const out: NonNullable<EvidenceBlock["counts"]> = {};
  for (const c of COUNTED) {
    if (!columns.includes(c)) continue;
    const by = new Map<string, number>();
    for (const r of rows) if (r[c] != null && r[c] !== "") by.set(String(r[c]), (by.get(String(r[c])) ?? 0) + 1);
    // one person can be in a list twice (two companies, two rounds): say how many people too when that differs
    const people = (v: string) => (roles ? by.get(v)! : 0) || new Set(rows.filter((r) => String(r[c] ?? "") === v).map((r) => r.uid ?? r.name)).size;
    if (by.size && by.size < rows.length && by.size <= 15)
      out[c] = Array.from(by)
        .sort((a, b) => b[1] - a[1])
        .map(([v, n]) => (people(v) === n ? [v, n] : [v, n, people(v)]));
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * How many different people a list holds, by uid when every row has one, else by name: a person hired by two companies is
 * two rows and one person (2026-12-27: "(25 people)" was written over 25 hires of 24 people). Undefined for a table of
 * groups. Only for a complete list: the caller checks that nothing was cut. Pure.
 */
export function peopleIn(rows: Record<string, unknown>[]): number | undefined {
  if (!rows.length || !("name" in rows[0])) return undefined;
  const byUid = "uid" in rows[0] && rows.every((r) => r.uid !== null && r.uid !== undefined && r.uid !== "");
  const keys = new Set(rows.map((r) => (byUid ? String(r.uid) : String(r.name ?? "").trim().toLowerCase())).filter(Boolean));
  return keys.size || undefined;
}

/** True when a query's own LIMIT cut the list ("top 3"): its rows are not everything. Pure. */
export function cutByLimit(sql: string, rows: number): boolean {
  const m = /\blimit (\d+)\s*$/i.exec(sql) ?? /\bfetch first (\d+) rows with ties\s*$/i.exec(sql);
  return !!m && rows > 0 && rows >= Number(m[1]);
}

/** Totals of additive measures over every row (only when the result is complete). Pure. */
export function totalsOf(rows: Record<string, unknown>[], additive: string[], truncated: boolean): Record<string, number> | undefined {
  if (!additive.length || truncated || rows.length < 2) return undefined;
  const out: Record<string, number> = {};
  for (const a of additive) {
    let sum = 0;
    for (const r of rows) {
      const n = Number(r[a]);
      if (Number.isFinite(n)) sum += n;
    }
    out[a] = Math.round(sum * 100) / 100;
  }
  return out;
}

export function evidenceForPrompt(blocks: EvidenceBlock[]): string {
  return blocks.length ? blocks.map(blockForPrompt).join("\n\n") : "(no evidence: no query was run)";
}

/** The company overview's one row: how many profiles we sent and what came of them. */
export function overviewOf(blocks: EvidenceBlock[]): { id: string; company: string; row: Record<string, number> } | undefined {
  const all = blocks.filter((b) => b.tool === "company" && b.rows.length === 1 && b.columns.includes("profiles_sent"));
  if (all.length !== 1) return undefined;
  const row = Object.fromEntries(Object.entries(all[0].rows[0]).map(([k, v]) => [k, Number(v)]));
  return row.profiles_sent > 0 ? { id: all[0].id, company: all[0].title.split(":")[0], row } : undefined;
}

/** "We sent 6 profiles to Calix: none hired, 4 rejected, 2 still active [E2]." */
export function overviewLead(blocks: EvidenceBlock[]): string {
  const o = overviewOf(blocks);
  if (!o) {
    const none = blocks.filter((b) => b.tool === "company" && b.rows.length === 1 && b.columns.includes("profiles_sent"));
    return none.length === 1 && Number(none[0].rows[0].profiles_sent) === 0 ? `We have not sent any profile to ${none[0].title.split(":")[0]} yet [${none[0].id}].` : "";
  }
  const n = (k: string) => o.row[k] || 0;
  // in the company's rounds and sent with no reply yet, apart, when the overview has them (2026-12-27); "still active" otherwise
  const split = "in_company_rounds" in o.row || "sent_no_reply_yet" in o.row;
  const words: Array<[string, string]> = [
    ["rejected", "rejected"],
    ...(split ? ([["in_company_rounds", "in the company's rounds now"], ["sent_no_reply_yet", "sent with no reply yet"]] as Array<[string, string]>) : ([["still_active", "still active"]] as Array<[string, string]>)),
    ["on_hold", "on hold"],
    ["role_closed_without_result", "closed by the company before a result"],
    ["no_show", "no-show"],
  ];
  const parts = [n("selected") ? `${n("selected")} hired` : "none hired", ...words.filter(([k]) => n(k)).map(([k, w]) => `${n(k)} ${w}`)];
  // a person sent for two roles is one person: said next to the profiles, so "33 people" is never read for 28 (2026-12-27)
  const people = n("people") && n("people") < n("profiles_sent") ? `, ${n("people")} different people (some went for more than one role)` : "";
  return `We sent ${n("profiles_sent")} ${n("profiles_sent") === 1 ? "profile" : "profiles"} to ${o.company}${people}: ${parts.join(", ")} [${o.id}].`;
}

/** "Placement rate: 4.7% (23 of 493)" from a one-row block with a percentage and the two numbers it is made of. Pure. */
export function rateOf(b: EvidenceBlock): string {
  if (b.error || b.rows.length !== 1) return "";
  const r = b.rows[0];
  const pc = b.columns.find((c) => /pct|percent|rate/.test(c) && Number.isFinite(Number(r[c])));
  if (!pc) return "";
  const p = Number(r[pc]);
  const nums = b.columns.filter((c) => c !== pc && !/pct|percent|rate/.test(c)).map((c) => ({ c, v: Number(r[c]) })).filter((x) => Number.isFinite(x.v) && x.v > 0);
  // the pair closest to the rate, not the first one near it: 4.8% of a pool of 500 is 24 people hired, and the first pair
  // within 0.6 points was 25 placements of 500 (2026-12-27: "Placed of pool: 4.8% (25 of 500)" was wrong)
  let best: { a: number; w: number; gap: number } | null = null;
  for (const a of nums) for (const w of nums) {
    const gap = Math.abs((a.v / w.v) * 100 - p);
    if (a !== w && a.v <= w.v && gap <= 0.6 && (!best || gap < best.gap)) best = { a: a.v, w: w.v, gap };
  }
  if (best) return `${pc.replace(/_/g, " ").replace(/\b(pct|percent|percentage)\b/, "").replace(/\s+/g, " ").trim().replace(/^./, (x) => x.toUpperCase())}: ${p}% (${best.a.toLocaleString("en-IN")} of ${best.w.toLocaleString("en-IN")}) [${b.id}].`;
  return "";
}

/** A true first sentence made from the data alone, for when the writer's own was stopped twice ("" = nothing simple to say). */
export function safeLead(blocks: EvidenceBlock[]): string {
  const o = overviewLead(blocks);
  if (o) return o;
  const b = blocks.find((x) => !x.error && x.rows.length);
  if (!b || b.tool === "search") return "";
  const title = b.title.replace(/[.:]\s*$/, "");
  if (b.columns.includes("name")) return b.people !== undefined ? `${title}: ${b.people} ${b.people === 1 ? "person" : "people"} [${b.id}].` : "";
  // "Orrin 3, Tamsel 2, Vireo 1 (not recorded: 17)"
  const [group, count, ...more] = b.columns;
  if (b.rows.length > 1 && count && more.every((c) => b.rows.every((r) => Number(r[c]) === Number(r[count]))) && !b.truncated && b.rows.length >= b.total && b.rows.every((r) => Number.isFinite(Number(r[count])))) {
    const named = b.rows.filter((r) => r[group] !== null && r[group] !== "");
    const blank = b.rows.find((r) => r[group] === null || r[group] === "");
    if (named.length && named.length <= 8) return `${title}: ${named.map((r) => `${plainWord(group, r[group]) ?? cell(r[group])} ${Number(r[count]).toLocaleString("en-IN")}`).join(", ")}${blank ? ` (not recorded: ${Number(blank[count]).toLocaleString("en-IN")})` : ""} [${b.id}].`;
  }
  const rate = rateOf(b);
  if (rate) return rate;
  const nums = b.rows.length === 1 ? b.columns.filter((c) => b.rows[0][c] !== null && Number.isFinite(Number(b.rows[0][c]))) : [];
  // a role's card (texts with a number in them) is no total: "what they asked for: 10" says nothing
  if (!nums.length || nums.length > 4 || b.columns.some((c) => !nums.includes(c) && b.rows[0][c] !== null && b.rows[0][c] !== "")) return "";
  const say = (c: string) => `${c.replace(/_/g, " ").replace(/\b(pct|percent|percentage)\b/, "share")} ${Number(b.rows[0][c]).toLocaleString("en-IN")}${/pct|percent|rate/.test(c) ? "%" : ""}`;
  return nums.length === 1 && !/pct|percent|rate/.test(nums[0]) ? `${title}: ${Number(b.rows[0][nums[0]]).toLocaleString("en-IN")} [${b.id}].` : `${title}: ${nums.map(say).join(", ")} [${b.id}].`;
}

/** What the browser receives (no truncation of numbers; rows capped for payload size). */
export function publicBlock(b: EvidenceBlock) {
  return {
    id: b.id,
    title: b.title,
    describe: b.describe,
    sql: b.sql,
    tool: b.tool,
    columns: b.columns,
    rows: b.rows.slice(0, UI_ROWS),
    total: b.total,
    people: b.people,
    chart: b.chart,
    truncated: b.truncated || b.rows.length > UI_ROWS,
    error: b.error,
    totals: b.totals,
    counts: b.counts,
  };
}

export type PublicEvidence = ReturnType<typeof publicBlock>;
