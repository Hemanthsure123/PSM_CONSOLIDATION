/**
 * "Ask the pool" V1 — the answer written by code, from the data alone, with no AI model.
 *
 * Used when no writer model can answer (every free key busy, a backup model's words failed the checks twice), and when
 * CHAT_WRITER=code. It is the floor under every answer: whatever model is plugged in, or none, the person still gets a
 * correct, readable answer in plain words — the direct answer first, then what each table shows, then the splits and the
 * facts that matter. Every number comes from a row; nothing is guessed. Pure (selftested).
 */
import { cell, isGroups, safeLead, type EvidenceBlock } from "./evidence";
import { missingFacts, topLine, type KeyFact } from "./key-facts";
import { DIM_PREFIX } from "./dimensions";
import { plainHeader, plainWord } from "./words";
import type { Intent } from "./planner";
import { definitionsAsked } from "./intents";

const MAX_BLOCKS = 4;
const MAX_ROWS = 8;
const MAX_PEOPLE = 12;
/** Columns worth a mention next to a person's name, in this order. */
const PERSON_COLS = ["company", "role", "round", "result", "status", "share_status", "interview_on", "drop_stage", "track", "mentor", "internal_score", "match_pct", "hired_month", "via", "on_date"];

const num = (v: unknown) => Number(v).toLocaleString("en-IN");
const isNum = (v: unknown) => v !== null && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v));
const val = (c: string, v: unknown) => plainWord(c, v) ?? (isNum(v) ? num(v) : cell(v, 80));
/** A group's name as it is: the year 2027 stays "2027", never "2,027". */
const label = (c: string, v: unknown) => plainWord(c, v) ?? cell(v, 80);
/** "1 people placed" → "1 person placed". */
const one = (t: string) => t.replace(/(^|[^\d,.])1 (?:different )?people\b/g, "$11 person").replace(/(^|[^\d,.])1 ([a-z]+) people\b/g, "$11 $2 person");

/** "Profiles sent 26, hired 1, rejected 12" for a one-row block. */
function oneRow(b: EvidenceBlock): string {
  const r = b.rows[0];
  // numbers first ("23 people hired"), words after a label ("where it stands: in company rounds")
  const parts = b.columns.filter((c) => c !== "uid" && r[c] !== null && r[c] !== "" && !/^https?:/.test(String(r[c]))).map((c) => (isNum(r[c]) ? `${val(c, r[c])}${/_pct$|pct$|percent/.test(c) ? "%" : ""} ${plainHeader(c).toLowerCase().replace(/ %$/, "")}` : `${plainHeader(c).toLowerCase()}: ${val(c, r[c])}`));
  return parts.length ? `**${b.title}:** ${parts.slice(0, 8).join(", ")} [${b.id}].` : "";
}

/** One bullet per group, the biggest first. */
function groups(b: EvidenceBlock): string {
  const [g, ...rest] = b.columns;
  const nums = rest.filter((c) => b.rows.some((r) => isNum(r[c])));
  const rows = b.rows.slice(0, MAX_ROWS);
  // each number before its own label ("156 rejections, 86 different people"): the checks read a number with the words after it
  const lines = rows.map((r) => `* ${String(r[g] ?? "").trim() ? label(g, r[g]) : "Not recorded"}: ${nums.slice(0, 4).map((c) => (isNum(r[c]) ? `${num(r[c])}${/_pct$|pct$|percent/.test(c) ? "%" : ""} ${plainHeader(c).toLowerCase().replace(/ %$/, "")}` : `no ${plainHeader(c).toLowerCase()}`)).join(", ")} [${b.id}]`);
  const more = b.rows.length > rows.length || b.truncated ? `\n* …and ${b.total > rows.length ? `${b.total - rows.length} more` : "more"} in the table below` : "";
  return `**${b.title}**\n${lines.join("\n")}${more}`;
}

/** People: name first, then what makes the line useful. */
function people(b: EvidenceBlock): string {
  const cols = PERSON_COLS.filter((c) => b.columns.includes(c));
  const rows = b.rows.slice(0, MAX_PEOPLE);
  const lines = rows.map((r) => {
    const bits = cols.map((c) => (r[c] === null || r[c] === "" || r[c] === undefined ? "" : val(c, r[c]))).filter(Boolean).slice(0, 4);
    return `* **${String(r.name ?? "").trim()}**${bits.length ? `: ${bits.join(", ")}` : ""} [${b.id}]`;
  });
  const n = b.people ?? b.total;
  const head = `**${b.title}** (${num(n)} ${n === 1 ? "person" : "people"}${b.people !== undefined && b.total !== b.people ? `, ${num(b.total)} rows` : ""})`;
  const more = b.total > rows.length ? "\nThe full list is in the table below." : "";
  return `${head}\n${lines.join("\n")}${more}`;
}

/** Document search: the closest matches, with what their own text says. */
function found(b: EvidenceBlock): string {
  const rows = b.rows.slice(0, 6);
  const lines = rows.map((r) => `* **${String(r.name ?? "").trim()}**: ${cell(r.snippet ?? r.text ?? "", 160)} [${b.id}]`);
  return `**Closest matches in the documents**\n${lines.join("\n")}`;
}

function blockText(b: EvidenceBlock): string {
  if (b.error) return "";
  if (!b.rows.length) return `**${b.title}:** nothing found [${b.id}].`;
  if (b.tool === "search") return found(b);
  if (b.columns.includes("name")) return people(b);
  if (b.rows.length === 1) return oneRow(b);
  if (isGroups(b) || b.rows.length > 1) return groups(b);
  return "";
}

/** "In all: 374 rejections, 153 different people [E1]." from the totals code worked out for a grouped table. */
function totalLine(b: EvidenceBlock): string {
  const t = Object.entries(b.totals ?? {}).filter(([, v]) => Number.isFinite(v));
  if (!t.length || b.rows.length < 2) return "";
  return `In all: ${t.slice(0, 3).map(([c, v]) => `${num(v)} ${plainHeader(c).toLowerCase()}`).join(", ")} [${b.id}].`;
}

/** Next questions that fit what was shown (no numbers in them). */
function nextQuestions(blocks: EvidenceBlock[], intent: Intent): string[] {
  const cols = new Set(blocks.flatMap((b) => b.columns));
  const out: string[] = [];
  if (cols.has("company") && !cols.has("name")) out.push("Who are the people behind these numbers?");
  if (cols.has("name") && !cols.has("round")) out.push("Which of them have company interviews coming up?");
  if (cols.has("round") || cols.has("drop_stage")) out.push("Why are people rejected at that round?");
  if (!blocks.some((b) => b.title.startsWith(DIM_PREFIX)) && intent !== "list") out.push("Split this by company and by track");
  out.push("What should we do next to get more of them hired?");
  return Array.from(new Set(out)).slice(0, 2);
}

/** The whole answer, written by code from the evidence. Pure. */
export function composeAnswer(question: string, intent: Intent, blocks: EvidenceBlock[], facts: KeyFact[] = []): string {
  const usable = blocks.filter((b) => !b.error);
  if (!usable.length) return "I couldn't work this one out from the data. Please ask it again, or in other words.";
  const total = totalLine(usable[0]);
  const lead0 = topLine(question, usable) || safeLead(usable);
  const lead = lead0 || total || (usable[0].tool === "search" ? `These are the closest matches in the documents [${usable[0].id}].` : `Here is what the data shows for your question [${usable[0].id}].`);
  const defs = definitionsAsked(question);
  const body = usable
    .filter((b) => !b.title.startsWith(DIM_PREFIX))
    // a one-row table the first line already gave is not said twice
    .filter((b) => !(b.rows.length === 1 && lead.includes(`[${b.id}]`)))
    .slice(0, MAX_BLOCKS)
    .map(blockText)
    .filter((t) => t && !lead.includes(t.replace(/^\*\*|\*\*:?/g, "").slice(0, 40)));
  let text = [...defs, lead, ...(lead0 && total ? [total] : []), ...body].join("\n\n");
  const add = missingFacts(text, facts);
  if (add) text += `\n\n${add}`;
  const next = nextQuestions(usable, intent);
  return one(`${text}\n\n**You could ask next**\n${next.map((q) => `* ${q}`).join("\n")}`);
}
