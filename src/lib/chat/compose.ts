/**
 * "Ask the pool" V1 — the answer written by code, from the data alone, with no AI model.
 *
 * Used when no writer model can answer (every free key busy, a backup model's words failed the checks twice), and when
 * CHAT_WRITER=code. It is the floor under every answer: whatever model is plugged in, or none, the person still gets a
 * correct, readable answer in plain words — the direct answer first, then what each table shows, then the splits and the
 * facts that matter. Every number comes from a row; nothing is guessed. Pure (selftested).
 */
import { cell, isGroups, peopleIn, safeLead, type EvidenceBlock } from "./evidence";
import { missingFacts, topLine, type KeyFact } from "./key-facts";
import { DIM_PREFIX } from "./dimensions";
import { headerWords, plainWord } from "./words";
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

/** A share column ("placed_pct_of_profiles_sent", "pct_of_rejections", "match_pct"): its value is a percent (2026-12-27). */
const isPct = (c: string) => /(?:^|_)(?:pct|percent|percentage)(?:_|$)/.test(c);
/** "placed_pct_of_profiles_sent" → "placed out of profiles sent", "pct_of_rejections" → "of rejections". */
const pctWords = (c: string) => c.replace(/_(?:pct|percent|percentage)_of_/, " out of ").replace(/(?:^|_)(?:pct|percent|percentage)(?:_|$)/, " ").replace(/_/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
/** "1 placements" → "1 placement", "1 rejected profiles" → "1 rejected profile" ("1 people" is one()'s). */
const singular = (w: string) => w.replace(/\b([a-z]{3,}?)(ies|s)\b/, (m, stem: string, end: string) => (/(?:ss|us|is)$/.test(m) ? m : end === "ies" ? `${stem}y` : stem));
/**
 * A number with its own label after it, the way the number check reads it: "156 rejected profiles", "2.2% placed out of
 * profiles sent". A share always carries its % sign (2026-12-27: "2.2 placed pct of profiles sent" next to "382 rejected"
 * was read as a count of rejections), and a year is never "2,027".
 */
function fig(c: string, v: unknown): string {
  if (isPct(c)) {
    const w = pctWords(c);
    return `${num(v)}%${w ? ` ${w}` : ""}`;
  }
  const w = headerWords(c).replace(/ %$/, "");
  return `${/(?:^|_)(?:yog|year)(?:_|$)/.test(c) ? String(v) : val(c, v)} ${Number(v) === 1 ? singular(w) : w}`;
}

/**
 * What the code-written head (recipeHead) already printed: its numbers, its words and the blocks it cites. The body under a
 * head says only what the head did not (2026-12-27: it dumped every block again, row counts and share columns included,
 * which repeated the head's numbers and tripped the number check in 13 code-written answers).
 */
interface Printed {
  nums: Set<number>;
  text: string;
  ids: Set<string>;
}
const unaccent = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function printedBy(head: string): Printed {
  const plain = unaccent(head.replace(/\*\*/g, "")).replace(/(\d),(?=\d)/g, "$1");
  return {
    nums: new Set(Array.from(plain.matchAll(/(?<![\w.])\d+(?:\.\d+)?(?!\w)/g), (m) => Number(m[0]))),
    text: plain.toLowerCase(),
    ids: new Set(Array.from(head.matchAll(/\bE\d+\b/g), (m) => m[0])),
  };
}
const NOTHING: Printed = { nums: new Set(), text: "", ids: new Set() };
/** The head names this text: every word of 3+ letters of it is in the head ("Résumé / profile screening", a person's name). */
function named(p: Printed, s: string): boolean {
  const t = unaccent(s.toLowerCase()).trim();
  if (!p.text || t.length < 2) return false;
  const words = t.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  return words.length ? words.every((w) => p.text.includes(w)) : p.text.includes(t);
}
/** The head gave this cell: a number it printed, or a text it names. */
const gave = (p: Printed, c: string, v: unknown) => (isNum(v) ? p.nums.has(Number(v)) : named(p, val(c, v)));

/** "Profiles sent 26, hired 1, rejected 12" for a one-row block; under a head, only the cells it did not give. */
function oneRow(b: EvidenceBlock, p: Printed): string {
  const r = b.rows[0];
  // numbers first ("23 people hired"), words after a label ("where it stands: in company rounds"); under a head a zero is one
  // it chose not to say ("0 other status", "0 on hold, 0 role closed, 0 no show" left after the head took the rest)
  const zero = (c: string) => p !== NOTHING && isNum(r[c]) && Number(r[c]) === 0;
  // "hired_pct" next to a "hired" count the head printed from this table is the same fact again (2026-12-27: r12 said "3 in
  // company rounds" in the head and "3.7% in company rounds" under it)
  const base = (c: string) => c.replace(/_(?:pct|percent|percentage)$/, "");
  const shareOfGiven = (c: string) => p.ids.has(b.id) && isPct(c) && base(c) !== c && b.columns.includes(base(c)) && isNum(r[base(c)]) && gave(p, base(c), r[base(c)]);
  const parts = b.columns.filter((c) => c !== "uid" && r[c] !== null && r[c] !== undefined && r[c] !== "" && !/^https?:/.test(String(r[c])) && !gave(p, c, r[c]) && !zero(c) && !shareOfGiven(c)).map((c) => (isNum(r[c]) ? fig(c, r[c]) : `${headerWords(c)}: ${val(c, r[c])}`));
  return parts.length ? `**${b.title}:** ${parts.slice(0, 8).join(", ")} [${b.id}].` : "";
}

/**
 * A total a window put on every row ("rejected_in_all", "profiles_sent" next to each round's rejections): said once, not on
 * every line. Only when its name says so, or when it is at least the sum of another count over 3 or more rows, so the same
 * count in each group by chance ("5 sent" to each of two companies) is never read as a total.
 */
function isTotal(b: EvidenceBlock, c: string): boolean {
  const v = Number(b.rows[0][c]);
  if (isPct(c) || b.rows.length < 2 || !b.rows.every((r) => isNum(r[c]) && Number(r[c]) === v)) return false;
  if (/(?:^|_)(?:all|total|overall)(?:_|$)/.test(c)) return true;
  if (b.rows.length < 3 || b.truncated) return false;
  return b.columns.slice(1).some((x) => x !== c && !isPct(x) && b.rows.every((r) => isNum(r[x])) && b.rows.reduce((s, r) => s + Number(r[x]), 0) <= v);
}

/** One bullet per group, the biggest first; under a head that cites the table, only the groups it did not give. */
function groups(b: EvidenceBlock, p: Printed): string {
  const [g, ...rest] = b.columns;
  const numeric = rest.filter((c) => b.rows.some((r) => isNum(r[c])));
  const whole = numeric.filter((c) => isTotal(b, c));
  const nums = numeric.filter((c) => !whole.includes(c));
  // the other words of a row belong to its name: "Edge (2.0 + 1.0), Technical round 1", not four lines all called "Edge (2.0 + 1.0)"
  const words = rest.filter((c) => !numeric.includes(c) && b.rows.some((r) => r[c] !== null && r[c] !== undefined && String(r[c]).trim() !== "" && !/^https?:/.test(String(r[c])))).slice(0, 2);
  const group = (r: Record<string, unknown>) => (String(r[g] ?? "").trim() ? label(g, r[g]) : "Not recorded");
  const name = (r: Record<string, unknown>) => [group(r), ...words.map((c) => (r[c] === null || r[c] === undefined || /^https?:/.test(String(r[c])) ? "" : cell(label(c, r[c]), 60)))].filter(Boolean).join(", ");
  // a group the head named with its first number ("résumé / profile screening: 156") is not said again
  const told = (r: Record<string, unknown>) => p.ids.has(b.id) && named(p, group(r)) && nums.slice(0, 1).every((c) => !isNum(r[c]) || p.nums.has(Number(r[c])));
  const left = b.rows.filter((r) => !told(r));
  const rows = left.slice(0, MAX_ROWS);
  const all = whole.filter((c) => !p.nums.has(Number(b.rows[0][c]))).map((c) => fig(c, b.rows[0][c]));
  if (!rows.length && !all.length) return "";
  // each number before its own label ("156 rejections, 86 different people"): the checks read a number with the words after it
  // under a head, a zero after a row's first number is left out ("Euler Motors: 8 profiles sent", not "..., 0 hired, 0
  // rejected", which read as nobody hired in the month; 2026-12-27: r13, n018)
  const lines = rows.map((r) => `* ${name(r)}: ${nums.slice(0, 4).map((c, i) => (!isNum(r[c]) ? `no ${headerWords(c)}` : i > 0 && p !== NOTHING && Number(r[c]) === 0 ? "" : fig(c, r[c]))).filter(Boolean).join(", ")} [${b.id}]`);
  // no count of the rows left out: "…and 8 more" was read as 8 of something (2026-12-27)
  const more = rows.length && (left.length > rows.length || b.truncated) ? "\n* …and the rest in the table below" : "";
  return [`**${b.title}**`, ...lines].join("\n") + more + (all.length ? `\nIn all: ${all.join(", ")} [${b.id}].` : "");
}

/** What one row of a list of people is, for "(24 people, 25 placements)": a person can be in a list twice. */
function rowsAre(b: EvidenceBlock): string {
  const t = `${b.title} ${b.columns.join(" ")}`.toLowerCase();
  if (/\b(?:hired|hires?|placed|placements?)\b|hired_/.test(t)) return "placements";
  if (/\bappl(?:y|ied|ications?)\b|applied_/.test(t)) return "applications";
  if (/\b(?:interviews?|rounds?)\b|interview_on/.test(t)) return "rounds";
  if (/\bmatch(?:es|ed)?\b/.test(t)) return "matches";
  if (/\breview(?:s|ed)?\b/.test(t)) return "reviews";
  if (/\b(?:sent|shared|profiles?|shortlist\w*)\b|shared_|share_status/.test(t)) return "profiles";
  if (/\bresumes?\b|resume_url/.test(t)) return "résumé files";
  return "entries";
}

/** People: name first, then what makes the line useful; under a head, only the people it did not name. */
function people(b: EvidenceBlock, p: Printed): string {
  const cols = PERSON_COLS.filter((c) => b.columns.includes(c));
  const left = b.rows.filter((r) => !named(p, String(r.name ?? "")));
  const rows = left.slice(0, MAX_PEOPLE);
  if (!rows.length) return "";
  // the same columns on every line: the first five with a value in any shown row (a cap after dropping blanks gave one line
  // its month and the next its mentor instead)
  const has = (v: unknown) => !(v === null || v === "" || v === undefined);
  const shown = cols.filter((c) => rows.some((r) => has(r[c]))).slice(0, 5);
  const lines = rows.map((r) => {
    const bits = shown.map((c) => (!has(r[c]) ? "" : isNum(r[c]) ? fig(c, r[c]) : val(c, r[c]))).filter(Boolean);
    return `* **${String(r.name ?? "").trim()}**${bits.length ? `: ${bits.join(", ")}` : ""} [${b.id}]`;
  });
  // different people, never rows: 25 hires of 24 people is "24 people, 25 placements" (2026-12-27). A cut list has no count.
  const n = b.people ?? (b.rows.length >= b.total && !b.truncated ? peopleIn(b.rows) : undefined);
  const said = n !== undefined && p.nums.has(n) && (n === b.total || p.nums.has(b.total));
  const count = n === undefined || said ? "" : ` (${num(n)} ${n === 1 ? "person" : "people"}${n !== b.total ? `, ${num(b.total)} ${b.total === 1 ? singular(rowsAre(b)) : rowsAre(b)}` : ""})`;
  const more = left.length > rows.length || b.total > b.rows.length || b.truncated ? "\nThe full list is in the table below." : "";
  return `**${b.title}**${count}\n${lines.join("\n")}${more}`;
}

/** Document search: the closest matches, with what their own text says. */
function found(b: EvidenceBlock): string {
  const rows = b.rows.slice(0, 6);
  const lines = rows.map((r) => `* **${String(r.name ?? "").trim()}**: ${cell(r.snippet ?? r.text ?? "", 160)} [${b.id}]`);
  return `**Closest matches in the documents**\n${lines.join("\n")}`;
}

function blockText(b: EvidenceBlock, p: Printed): string {
  if (b.error) return "";
  // under a head, an empty table is one the head read or chose to leave out: "nothing found" again is only noise
  if (!b.rows.length) return p !== NOTHING ? "" : `**${b.title}:** nothing found [${b.id}].`;
  if (b.tool === "search") return p.ids.has(b.id) ? "" : found(b);
  if (b.columns.includes("name")) return people(b, p);
  if (b.rows.length === 1) return oneRow(b, p);
  if (isGroups(b) || b.rows.length > 1) return groups(b, p);
  return "";
}

/** "In all: 374 rejections, 153 different people [E1]." from the totals code worked out for a grouped table. */
function totalLine(b: EvidenceBlock): string {
  const t = Object.entries(b.totals ?? {}).filter(([, v]) => Number.isFinite(v));
  if (!t.length || b.rows.length < 2) return "";
  return `In all: ${t.slice(0, 3).map(([c, v]) => `${num(v)} ${headerWords(c)}`).join(", ")} [${b.id}].`;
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

/**
 * The whole answer, written by code from the evidence. Pure. [head] is the code-written first lines shown above it
 * (recipeHead): then the head is the direct answer, so no other first line is written, and the body gives only the tables,
 * groups, people and numbers the head did not (2026-12-27).
 */
export function composeAnswer(question: string, intent: Intent, blocks: EvidenceBlock[], facts: KeyFact[] = [], head = ""): string {
  const usable = blocks.filter((b) => !b.error);
  if (!usable.length) return "I couldn't work this one out from the data. Please ask it again, or in other words.";
  const p = head.trim() ? printedBy(head) : NOTHING;
  const total = p === NOTHING ? totalLine(usable[0]) : "";
  const lead0 = p === NOTHING ? topLine(question, usable) || safeLead(usable) : "";
  const lead = p !== NOTHING ? "" : lead0 || total || (usable[0].tool === "search" ? `These are the closest matches in the documents [${usable[0].id}].` : `Here is what the data shows for your question [${usable[0].id}].`);
  const defs = definitionsAsked(question);
  const body = usable
    .filter((b) => !b.title.startsWith(DIM_PREFIX))
    // a one-row table the first line already gave is not said twice
    .filter((b) => !(b.rows.length === 1 && lead && lead.includes(`[${b.id}]`)))
    .map((b) => blockText(b, p))
    .filter((t) => t && !(lead && lead.includes(t.replace(/^\*\*|\*\*:?/g, "").slice(0, 40))))
    .slice(0, MAX_BLOCKS);
  let text = [...defs, lead, ...(lead0 && total ? [total] : []), ...body].filter(Boolean).join("\n\n");
  // a fact the head already gives is not added again
  const add = missingFacts(head ? `${head}\n\n${text}` : text, facts);
  if (add) text = text ? `${text}\n\n${add}` : add;
  const next = nextQuestions(usable, intent);
  return one(`${text ? `${text}\n\n` : ""}**You could ask next**\n${next.map((q) => `* ${q}`).join("\n")}`);
}
