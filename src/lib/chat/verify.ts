/**
 * "Ask the pool" — the faithfulness check, run on every answer after it has streamed.
 *
 *  - every number in the answer must appear in the evidence (cells, row counts), or be a percentage
 *    computable from two evidence numbers (a ÷ b × 100, within ±0.6), or appear in the question;
 *  - every citation [E#] must name a block that exists;
 *  - sentences that state a number should carry a citation;
 *  - LABEL BINDING: a number must belong to the label written next to it. "360 were selected" fails when the data
 *    says selected = 23 and 360 is the rejected count — the number exists, but under another label.
 * Pure functions (scripts/chat-verify-selftest.ts). A failure never hides the answer — the UI shows
 * "n numbers could not be checked" next to it, and the eval counts it.
 */
import { isGroups, type EvidenceBlock } from "./evidence";

export interface Verification {
  ok: boolean;
  numbersChecked: number;
  unsupported: string[];
  badCitations: string[];
  uncitedNumberSentences: number;
  citations: string[];
  /** Numbers written next to a label the data gives a different value ("360 next to "selected": data has 23"). */
  misbound: string[];
}

const NUM_RE = /(?<![\w.])(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)(\s*%)?/g;

export function parseNumber(s: string): number {
  return Number(s.replace(/,/g, ""));
}

/** Between sentences or lines; not after an initial ("A.P. Moller", "K. Ravi"). */
const SENTENCES = /(?<=(?:[a-z0-9%)"'”]{2}|[\])*])[.!?])\s+|\n+/i;

/** Calendar dates ("December 7th", "7 Dec", "2026-12-07") are not counts: blanked before numbers are checked. */
const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?`;
// a range of days ("this week (21-27 December 2026)") is a date too: its first day was read as a count (2026-12-26)
const DATE_RE = new RegExp(String.raw`\b\d{1,2}\s*[-–—]\s*\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}(?=[\s,.)]|$)|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}(?=[\s,.)]|$)|\b${MONTH}\s+\d{1,2}(?:st|nd|rd|th)?\b(?!\s*(?:profiles?|shares?|people|candidates|applications|rejections|selections|hires))|\b\d{4}-\d{2}(?:-\d{2})?\b|\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b`, "gi");
/** A year ("in 2026", "December 13, 2026", "2026 graduates") is not a count — unless it counts something ("2,026 profiles"). */
const YEAR_RE = /\b20[2-3]\d\b(?!\s*(?:profiles?|shares?|people|candidates|applications|rejections|selections|hires|reviews|interviews|requirements|openings))/gi;
export function withoutDates(text: string): string {
  return text.replace(DATE_RE, (m) => " ".repeat(m.length)).replace(YEAR_RE, (m) => " ".repeat(m.length));
}

const WORDS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
/** "Seven people were rejected" is checked like "7 people were rejected" (from two up, and only when something is counted). */
export function wordsToDigits(text: string): string {
  return text.replace(/\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)(?=\s+(?:[a-z-]+\s+){0,2}?(?:people|persons|candidates|students|companies|interviews|profiles|roles|hires|rejections|tests|assignments)\b)/gi, (w) => String(WORDS.indexOf(w.toLowerCase())));
}

function numbersIn(text: string): Array<{ raw: string; value: number; pct: boolean }> {
  const out: Array<{ raw: string; value: number; pct: boolean }> = [];
  for (const m of text.matchAll(NUM_RE)) {
    const value = parseNumber(m[1]);
    if (Number.isFinite(value)) out.push({ raw: m[0].trim(), value, pct: Boolean(m[2]) });
  }
  return out;
}

/** Numbers of a block's own definition ("internal score 80 or more", "shared_on gte 2026-09-14"): what was asked of the data. */
function definitionNumbers(b: EvidenceBlock): number[] {
  return numbersIn(withoutDates(`${b.title} ${b.describe}`)).map((n) => n.value);
}

/** "17 out of 23", "76 of 128", "147.4/230": the total, when one row of the evidence holds both numbers. */
function pairedInARow(text: string, blocks: EvidenceBlock[]): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(?:\/|(?:out\s+)?of\s+(?:the\s+|all\s+|its\s+|their\s+)?)\s*(\d[\d,]*(?:\.\d+)?)/gi)) {
    const a = parseNumber(m[1]);
    const b = parseNumber(m[2]);
    if (blocks.some((x) => x.rows.some((r) => { const v = Object.values(r).map(Number); return v.includes(a) && v.includes(b); }))) out.add(b); // the total; the part must still fit its own label
  }
  return out;
}

/** One row holding only numbers: a plain total, so "1 row" says nothing about the pool ("There is 1 graduate" for a total of 243). */
export function plainTotal(b: EvidenceBlock): boolean {
  return b.rows.length === 1 && b.total <= 1 && Object.values(b.rows[0]).every((v) => v === null || typeof v === "number" || (typeof v === "string" && /^-?[\d.]+$/.test(v)));
}

export function evidenceNumbers(blocks: EvidenceBlock[]): Set<number> {
  const set = new Set<number>();
  const add = (n: number) => {
    if (!Number.isFinite(n)) return;
    set.add(n);
    set.add(Math.round(n * 10) / 10);
    set.add(Math.round(n));
  };
  for (const b of blocks) {
    if (!plainTotal(b)) [b.total, b.rows.length].forEach(add);
    if (b.people !== undefined) add(b.people);
    definitionNumbers(b).forEach(add);
    for (const v of Object.values(b.totals ?? {})) add(v);
    for (const list of Object.values(b.counts ?? {})) {
      add(list.length);
      for (const [, n, p] of list) [n, p].forEach((x) => x !== undefined && add(x));
    }
    for (const r of b.rows) {
      for (const [k, v] of Object.entries(r)) {
        // ids and the search's internal score are not facts: digits from them must not make an invented number pass
        if (v === null || v === undefined || k === "uid" || k === "relevance") continue;
        if (typeof v === "number") add(v);
        else if (typeof v === "boolean") continue;
        else for (const n of numbersIn(Array.isArray(v) ? v.join(" ") : String(v))) add(n.value);
      }
    }
  }
  return set;
}

function derivablePct(p: number, nums: number[]): boolean {
  for (const b of nums) {
    if (!b) continue;
    for (const a of nums) {
      if (a > b) continue;
      if (Math.abs((a / b) * 100 - p) <= 0.6) return true;
    }
  }
  return false;
}

const PCT_COL = /pct|percent|rate|match|score|avg|average|relevance/i;

/**
 * Is this percentage really in the data? With a few tables, SOME pair of numbers gives almost any percentage, so "68% are rejected
 * before any interview" passed (it is 44%, 2026-12-14). It counts when the data holds it, when it is one number of a row out of
 * another of the same row, or a group's share of its column; anything else must show one of its two numbers in the same sentence.
 */
export function pctFromData(p: number, sentence: string, blocks: EvidenceBlock[]): boolean {
  const near = (x: number) => Number.isFinite(x) && Math.abs(x - p) <= 0.6;
  // "the other 68%": what is left over counts only when the sentence is about what is left over
  const rest = /\b(?:not|never|no|without|rest|remaining|other|others|fail(?:ed)?|un\w+)\b|n't\b/i.test(sentence.replace(new RegExp(`^[^]*?(?=.{0,30}(?<![\\d.])${escapeRe(String(p))} ?%)|(?<=(?<![\\d.])${escapeRe(String(p))} ?%.{25})[^]*$`, "g"), ""));
  const share = (a: number, b: number) => b > 0 && a >= 0 && a <= b && (near((a / b) * 100) || (rest && near(100 - (a / b) * 100)));
  const num = (v: unknown) => (v === null || v === undefined || v === "" || typeof v === "boolean" || Array.isArray(v) ? NaN : Number(v));
  const every: number[] = [];
  for (const b of blocks) {
    if (b.describe.includes(`${p}%`) || b.title.includes(`${p}%`)) return true;
    const cols = b.columns.filter((c) => c !== "uid" && b.rows.some((r) => Number.isFinite(num(r[c]))));
    const all = [...b.rows, ...(b.totals ? [b.totals as Record<string, unknown>] : [])];
    for (const r of all) {
      const plain: number[] = [];
      for (const [c, v] of Object.entries(r)) {
        if (typeof v === "string" && new RegExp(`(?<![\\d.])${escapeRe(String(p))}(?:\\.\\d+)? ?%`).test(v)) return true;
        const n = num(v);
        if (!Number.isFinite(n)) continue;
        if (PCT_COL.test(c)) {
          if (near(n) || (rest && near(100 - n))) return true;
        } else plain.push(n);
      }
      every.push(...plain);
      if (plain.some((x) => plain.some((y) => share(x, y)))) return true;
    }
    for (const c of cols) {
      if (PCT_COL.test(c)) continue;
      const grouped = isGroups(b);
      const vals = b.rows.filter((r) => !grouped || rest || (r[b.columns[0]] !== null && r[b.columns[0]] !== "")).map((r) => num(r[c])).filter(Number.isFinite);
      const whole = Number(b.totals?.[c]) || b.rows.map((r) => num(r[c])).filter(Number.isFinite).reduce((n, x) => n + x, 0);
      // one group, or the two or three biggest together
      const big = [...vals].sort((x, y) => y - x);
      if ([...vals, big[0] + big[1], big[0] + big[1] + big[2]].some((x) => Number.isFinite(x) && share(x, whole))) return true;
    }
    for (const list of Object.values(b.counts ?? {})) for (const [, n, q] of list) for (const x of [n, q]) if (x !== undefined) {
      every.push(x);
      if (share(x, b.total) || (b.people && share(x, b.people))) return true;
    }
    every.push(b.total, ...(b.people ? [b.people] : []));
  }
  const said = numbersIn(withoutDates(sentence)).filter((n) => !n.pct).map((n) => n.value).filter((n) => every.includes(n));
  return said.some((x) => every.some((y) => share(x, y) || share(y, x)));
}

/** A citation group: [E1], [E1, E5], [E1; E5], [E 2]. */
export const CITE_RE = /\[\s*E\s?\d+(?:\s*[,;&]\s*(?:and\s+)?E?\s?\d+)*\s*\]/g;

/** Every block id cited in the text, in order ("E1", "E5", …). */
export function citationIds(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(CITE_RE)) for (const n of m[0].matchAll(/\d+/g)) out.push(`E${n[0]}`);
  return out;
}

/** Words too generic to bind a number to ("shares were shared", "total applications"). */
const BIND_STOP = new Set(
  "shared share shares applied apply applications application total totals count counts rows row people person number numbers value values data overall about were with from that this have rate percent".split(" "),
);
const BIND_WINDOW = 40;
const BIND_LOOKBACK = 160;

interface Label {
  text: string;
  values: Set<number>;
  /** "row" = a text cell of a row (a group / name); "column" = a word of a numeric column's name. */
  kind: "row" | "column";
}

/** Labels of the cited blocks: each row's text cells (bound to that row's numbers) and each numeric column's name words. */
function labelsOf(blocks: EvidenceBlock[]): Label[] {
  const map = new Map<string, Label>();
  const add = (label: string, n: number, kind: Label["kind"]) => {
    const t = label.toLowerCase().replace(/\s+/g, " ").trim();
    // generic words are dropped only as COLUMN labels; a real group value ("shared", "applied") stays a label
    if (t.length < 3 || (kind === "column" && BIND_STOP.has(t)) || /^\d/.test(t) || t.length > 60) return;
    const cur = map.get(t) ?? { text: t, values: new Set<number>(), kind };
    if (kind === "row") cur.kind = "row";
    cur.values.add(n);
    map.set(t, cur);
  };
  for (const b of blocks) {
    if (b.rows.length < 2 && b.columns.length < 3) continue; // a one-row, one-number block can't be mislabelled
    for (const list of Object.values(b.counts ?? {})) for (const [v, n, p] of list) for (const x of [n, p]) if (x !== undefined) add(v, x, "row");
    const numCols = b.columns.filter((c) => b.rows.some((r) => typeof r[c] === "number" || (typeof r[c] === "string" && /^-?\d+(\.\d+)?$/.test(String(r[c])))));
    for (const r of b.rows) {
      const nums = numCols.map((c) => Number(r[c])).filter(Number.isFinite);
      for (const c of b.columns) {
        if (numCols.includes(c)) continue;
        const v = r[c];
        // the writer sees "Hired" for the code "selected": both names carry the same numbers
        if (typeof v === "string" && v.trim()) for (const n of nums) for (const name of v === "selected" ? [v, "hired"] : [v]) add(name, n, "row");
      }
      for (const c of numCols) {
        if (/pct|percent|rate$/.test(c)) continue; // "selection_rate 1.6" says nothing about "16 selections"
        const n = Number(r[c]);
        if (!Number.isFinite(n)) continue;
        // "rejections" is also written "rejection" ("107 interviews ended in a rejection", 2026-12-14). Openings are also called
        // positions or vacancies, and roles JDs or job posts: "35 available positions" for 35 open roles passed, because no
        // label was near the number (2026-12-26 chunk-1 leftover)
        for (const w of c.split("_")) if (w.length >= 4) for (const name of w === "selected" ? [w, "hired", "selection"] : w === "active" ? [w, "in company rounds", "in process"] : w === "openings" ? [w, "opening", "position", "vacancies", "vacancy"] : w === "roles" ? [w, "role", "jds", "job post", "job posting"] : /^[a-z]{5,}s$/.test(w) && !/ss$/.test(w) ? [w, w.slice(0, -1)] : [w]) add(name, n, "column");
      }
    }
  }
  return Array.from(map.values());
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Numbers in [sentence] written next to labels that hold other values. A number is flagged only when the labels within
 * BIND_WINDOW chars of it include one that disagrees and NONE that agrees ("23 were selected and 360 were rejected"
 * passes; "360 were selected" fails). Row labels (groups, names) decide; column-name words are used only when no row
 * label is near. Pure.
 */
/** Values of generic count columns ("total_shares", "count", "n", "people"): totals, never bound to a group label. */
function genericValues(blocks: EvidenceBlock[]): Set<number> {
  const out = new Set<number>();
  for (const b of blocks) {
    // in a long table (one label column + ONE measure, e.g. status → shares) every count belongs to its row's label
    const numeric = b.columns.filter((c) => b.rows.some((r) => typeof r[c] === "number" || /^-?\d+(\.\d+)?$/.test(String(r[c] ?? ""))));
    if (numeric.length < 2 && b.rows.length > 1) continue;
    for (const c of b.columns) {
      const words = c.split("_").filter(Boolean);
      if (!words.every((w) => w.length < 4 || BIND_STOP.has(w))) continue;
      for (const r of b.rows) {
        const n = Number(r[c]);
        if (r[c] !== null && r[c] !== "" && Number.isFinite(n)) out.add(n);
      }
    }
  }
  return out;
}

export function misboundNumbers(sentence: string, blocks: EvidenceBlock[], skip: Set<number>): string[] {
  // a document search lists people with text snippets: there are no group → number pairs to bind
  const labels = labelsOf(blocks.filter((b) => b.tool !== "search"));
  if (!labels.length) return [];
  // "A and B have 44 and 46 respectively" pairs by ORDER, not distance: the existence check still covers its numbers
  if (/\brespectively\b/i.test(sentence)) return [];
  const generic = genericValues(blocks);
  let text = withoutDates(sentence).replace(CITE_RE, (m) => " ".repeat(m.length));
  const lower = text.toLowerCase();
  const found: Array<{ label: Label; start: number; end: number }> = [];
  for (const l of labels) {
    // "no_show" matches "no-show(s)" / "no show"
    const spell = (t: string) => t.split(/[\s_-]+/).map((w) => (w === "/" ? "(?:/|or|and|&)" : escapeRe(w))).join(String.raw`[\s_-]+`);
    // "Resume / profile screening" is also written "resume or profile screening", "resume screening"
    const two = /^(\S+) \/ (\S+) (.+)$/.exec(l.text);
    const body = two ? `(?:${[l.text, `${two[1]} ${two[3]}`, `${two[2]} ${two[3]}`].map(spell).join("|")})` : spell(l.text);
    // "rejected" is also said as "reject(s) / rejection(s) / rejecting", "cleared" as "clear(s) / clearing"
    const stem = l.kind === "row" && /^[a-z]{4,}ed$/.test(l.text) ? `${escapeRe(l.text.slice(0, -2))}(?:ed|s|ing|ions?)?` : `${body}(?:s|es)?`;
    const re = new RegExp(`(?<![a-z0-9])${stem}(?![a-z0-9])`, "g");
    for (const m of lower.matchAll(re)) found.push({ label: l, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  if (!found.length) return [];
  // digits inside a label ("Technical round 1", "Tier-1") are part of its name, not numbers
  for (const f of found) text = text.slice(0, f.start) + " ".repeat(f.end - f.start) + text.slice(f.end);
  // round names the cited table doesn't label by ("cleared Technical round 1 and round 2"): the digit is a name there too
  text = text.replace(/\b(?:rounds?|tr|batch|jd|tier)[ -]?\d\b(?:\s*(?:,|and|&)\s*\d\b(?!\s*(?:people|profiles|interviews|candidates)))*/gi, (m) => " ".repeat(m.length));
  // the products "Edge 1.0" and "Edge 2.0" are names too (2026-12-26: "in the sheet: Academy assessed, Edge 2.0" next to
  // "on hold" was flagged as a wrong count)
  text = text.replace(/\bedge [12]\.0\b/gi, (m) => " ".repeat(m.length));
  const paired = pairedInARow(text, blocks);
  // "for 17 more, no mentor is recorded": the group without a name
  const unnamed = new Set<number>();
  if (/\b(?:recorded|blank|missing|unknown|unassigned|without)\b/i.test(text))
    for (const b of blocks) for (const r of b.rows) if (b.columns.length > 1 && (r[b.columns[0]] === null || r[b.columns[0]] === "")) for (const c of b.columns.slice(1)) if (r[c] !== null && r[c] !== "") unnamed.add(Number(r[c]));
  const out: string[] = [];
  for (const m of text.matchAll(NUM_RE)) {
    if (m[2]) continue; // percentages: checked by derivablePct
    const value = parseNumber(m[1]);
    const at = m.index ?? 0;
    const end = at + m[0].length;
    if (!Number.isFinite(value) || skip.has(value) || unnamed.has(value) || generic.has(value) || paired.has(value) || (value >= 2000 && value <= 2100 && !/[.,]/.test(m[1]))) continue;
    // one end of a range ("44–46") spans two groups by design
    if (/\d\s*[–—-]\s*$/.test(text.slice(Math.max(0, at - 4), at)) || /^\s*[–—-]\s*\d/.test(text.slice(end, end + 4))) continue;
    // a salary ("7 to 20 LPA") is not a count
    if (/^\s*(?:(?:to|and|–|-)\s*\d+(?:\.\d+)?\s*)?(?:lpa|lakhs?)\b/i.test(text.slice(end, end + 20))) continue;
    const near = found.filter((f) => (f.end <= at ? at - f.end : f.start >= end ? f.start - end : 0) <= BIND_WINDOW);
    const rows = near.filter((f) => f.label.kind === "row");
    const pool = rows.length ? rows : near;
    if (!pool.length || pool.some((f) => f.label.values.has(value))) continue;
    // "the 2 dropped at resume screening had scores of 94 and 74 (average 84), while those at TR1…": the label the
    // number belongs to is the closest one BEFORE it, even when the next clause's label happens to be nearer
    const before = found.filter((f) => f.label.kind === "row" && f.end <= at && at - f.end <= BIND_LOOKBACK).sort((a, b) => b.end - a.end)[0];
    if (before?.label.values.has(value)) continue;
    const dist = (f: (typeof near)[number]) => (f.end <= at ? at - f.end : f.start - end);
    const worst = pool.slice().sort((a, b) => dist(a) - dist(b))[0];
    out.push(`${m[1]} next to "${worst.label.text}" (the data has ${Array.from(worst.label.values).slice(0, 3).join(" / ")})`);
  }
  return out;
}

/**
 * "86 people were rejected" when the data says 86 interviews and 54 people: the number is there, but it doesn't count people.
 * Only when a cited result holds both counts and nothing cited has that many people.
 */
export function rowsCalledPeople(sentence: string, blocks: EvidenceBlock[]): string[] {
  const isPeople = (c: string) => /people|persons|candidates/.test(c);
  const out: string[] = [];
  // a number never ends in a comma, here and in the checks below: "profiles sent 82, people 61" (a line made from the data)
  // is 82 profiles and 61 people, not "82 people" (2026-12-26: that line was flagged as a wrong count)
  for (const m of withoutDates(sentence).matchAll(/(?<![\w.])(\d(?:[\d,]*\d)?)\s+(?:(?!of\b|out\b|and\b|from\b)[a-z-]+\s+){0,2}?(?:people|persons|candidates)\b/gi)) {
    const v = parseNumber(m[1]);
    let wrong = "";
    let right = false;
    for (const b of blocks) {
      if (b.people === v || Object.values(b.counts ?? {}).some((l) => l.some(([, n, p]) => (p ?? n) === v))) right = true;
      const peopleCols = b.columns.filter(isPeople);
      for (const r of [...b.rows, ...(b.totals ? [b.totals as Record<string, unknown>] : [])]) {
        const hit = b.columns.filter((c) => r[c] !== null && r[c] !== "" && Number(r[c]) === v);
        if (!hit.length) continue;
        // one profile per person (or a hire: nobody is hired twice in a list) → the count is people too
        const most = Math.max(...b.columns.filter((c) => !isPeople(c)).map((c) => Number(r[c])).filter(Number.isFinite));
        if (!peopleCols.length || hit.some((c) => isPeople(c) || /selected|hired/.test(c)) || peopleCols.some((c) => Number(r[c]) === most)) right = true;
        else wrong = hit[0];
      }
    }
    // the length of a list of closest matches is our own cut-off, not a number of people
    if (v > 1 && blocks.length && blocks.every((b) => b.tool === "search") && blocks.some((b) => b.truncated && b.total === v) && !blocks.some((b) => b.describe.includes(`In all, ${v} people`)))
      out.push(`${m[1]} people (that is only how many closest matches are listed, not a count)`);
    if (wrong && !right) out.push(`${m[1]} people (the data has ${m[1]} as "${wrong.replace(/_/g, " ")}", not a number of people: use the people column)`);
  }
  // "the 60 people currently in the pipeline" when 60 is how many already have a result
  for (const m of withoutDates(sentence).matchAll(/(?<![\w.])(\d(?:[\d,]*\d)?)\s+(?:[a-z-]+\s+){0,2}?(?:people|persons|candidates|profiles)\b[^.;:()\d]{0,20}?\b(?:currently|now|still|right now)\b[^.;:()\d]{0,30}?\b(?:pipeline|process|rounds?|waiting|interviewing)\b/gi)) {
    const v = parseNumber(m[1]);
    const cols = blocks.flatMap((b) => [...b.rows, ...(b.totals ? [b.totals as Record<string, unknown>] : [])].flatMap((r) => b.columns.filter((c) => r[c] !== null && r[c] !== "" && Number(r[c]) === v)));
    if (cols.length && cols.every((c) => /with_a_result|rejected|cleared|interviewed|held/.test(c))) out.push(`${m[1]} people now in process (the data has ${m[1]} as "${cols[0].replace(/_/g, " ")}")`);
  }
  // "12 were rejected and one is still active" when the data's own "still active" count says 0
  const active = blocks.flatMap((b) => b.columns.filter((c) => /still_active|^active$|active_(?:profiles|shares|people)/.test(c)).flatMap((c) => b.rows.map((r) => Number(r[c]))));
  if (active.length)
    for (const m of withoutDates(sentence).matchAll(/(?<![\w.])(\d[\d,]*|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:[a-z]+\s+){0,2}?(?:is|are|remains?)\s+(?:still\s+|currently\s+)?active\b/gi)) {
      const w = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].indexOf(m[1].toLowerCase());
      const v = w >= 0 ? w : parseNumber(m[1]);
      if (!active.includes(v) && active.reduce((sum, n) => sum + n, 0) !== v) out.push(`${m[1]} still active (the data has ${active.slice(0, 3).join(" / ")})`);
    }
  // "17 people rejected out of 23" when 23 are interviews: both sides of the pair must be people
  for (const m of withoutDates(sentence).matchAll(/(?<![\w.])\d(?:[\d,]*\d)?\s+(?:[a-z-]+\s+){0,2}?(?:people|persons|candidates)\b[^.;:()\d]{0,40}?\b(?:out of|of)\s+(?:the\s+|all\s+)?(\d[\d,]*)(?!\s*(?:[a-z-]+\s+)?(?:interviews?|rejections?|results?|profiles?|rounds?|companies|roles?|%|\.\d))/gi)) {
    const v = parseNumber(m[1]);
    const withPeople = blocks.filter((b) => b.columns.some(isPeople));
    if (!withPeople.length || blocks.some((b) => b.people === v || b.total === v)) continue;
    const has = (b: EvidenceBlock, c: string) => [...b.rows, ...(b.totals ? [b.totals as Record<string, unknown>] : [])].some((r) => r[c] !== null && r[c] !== "" && Number(r[c]) === v);
    if (withPeople.some((b) => b.columns.some((c) => isPeople(c) && has(b, c)))) continue;
    const col = withPeople.flatMap((b) => b.columns.filter((c) => has(b, c)))[0];
    if (col) out.push(`out of ${m[1]} people (the data has ${m[1]} as "${col.replace(/_/g, " ")}", not a number of people)`);
  }
  // "10 companies" when every row of the cited lists belongs to one of 9
  for (const m of withoutDates(sentence).matchAll(/(?<![\w.])(\d(?:[\d,]*\d)?)\s+(?:(?!of\b|out\b|and\b|from\b)[a-z-]+\s+){0,2}?companies\b/gi)) {
    const v = parseNumber(m[1]);
    const lists = blocks.filter((b) => b.counts?.company && b.rows.length >= b.total);
    if (lists.length !== blocks.length || !lists.length) continue;
    const most = Math.max(...lists.map((b) => b.counts!.company.length));
    if (v > most) out.push(`${m[1]} companies (the list has ${most} different companies)`);
  }
  return out;
}

/** One letter missing, added or changed. */
function oneLetterOff(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.length === b.length ? a.slice(i + 1) === b.slice(i + 1) : a.length < b.length ? a.slice(i) === b.slice(i + 1) : a.slice(i + 1) === b.slice(i);
}

/** A person's name is written as in the data: "Menakshi R" for "Meenakshi R" (a backup AI, 2026-12-14) is put right. Pure. */
export function rightNames(line: string, blocks: EvidenceBlock[], question = ""): string {
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
  const names = new Map<string, string>();
  for (const b of blocks) if (b.columns.includes("name")) for (const r of b.rows.slice(0, 200)) if (r.name) names.set(norm(String(r.name)), String(r.name).replace(/\s+/g, " ").trim());
  if (!names.size) return line;
  const words = Array.from(line.matchAll(/[A-Za-z][A-Za-z.'’]*/g)).map((m) => ({ t: m[0], at: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  const fixes: Array<[number, number, string]> = [];
  for (const [key, name] of names) {
    const n = key.split(" ").length;
    if (key.length < 8) continue;
    for (let i = 0; i + n <= words.length; i++) {
      const [a, z] = [words[i], words[i + n - 1]];
      if (!/^[A-Z]/.test(a.t) || !/^ *(?:[A-Za-z.'’]+ +)*[A-Za-z.'’]* *$/.test(line.slice(a.at, z.end))) continue;
      const said = norm(line.slice(a.at, z.end));
      if (said === key || names.has(said) || said[0] !== key[0] || !oneLetterOff(said, key) || norm(question).includes(said)) continue;
      if (!fixes.some(([s, e]) => a.at < e && z.end > s)) fixes.push([a.at, z.end - (z.t.endsWith(".") ? 1 : 0), name]);
    }
  }
  return fixes.sort((a, b) => b[0] - a[0]).reduce((t, [s, e, name]) => t.slice(0, s) + name + t.slice(e), line);
}

const ROUND_WORDS: Array<[RegExp, RegExp]> = [
  ...[1, 2, 3, 4].map((n): [RegExp, RegExp] => [new RegExp(`\\b(?:TR ?-?${n}|technical round ${n})\\b`, "i"), new RegExp(`technical round ${n}\\b`, "i")]),
  [/\bHR\b/, /\bhr\b/i],
  [/\bresume (?:\/ ?profile )?screening\b/i, /resume/i],
  [/\bonline (?:assessment|test)\b/i, /online/i],
  [/\bassignment\b/i, /assignment/i],
  [/\bmanagerial\b/i, /managerial/i],
];

/** "Asha Rao (TR1)" when no round is recorded for that person: the name stays, the made-up round goes (2026-12-14). Pure. */
export function withoutWrongRounds(line: string, blocks: EvidenceBlock[]): string {
  if (!/\(/.test(line)) return line;
  const cols = ["round", "last_round", "drop_stage"];
  const of = new Map<string, string>();
  for (const b of blocks) if (b.columns.includes("name") && b.columns.some((c) => cols.includes(c))) for (const r of b.rows) if (r.name) of.set(String(r.name).replace(/\s+/g, " ").trim(), `${of.get(String(r.name).replace(/\s+/g, " ").trim()) ?? ""} ${Object.values(r).join(" ")}`);
  let out = line;
  for (const [name, text] of of) {
    out = out.replace(new RegExp(`(${escapeRe(name)}(?:\\*\\*)?)(\\s*\\(([^()]*)\\))`, "g"), (all, who: string, _p: string, said: string) => {
      const rounds = ROUND_WORDS.filter(([re]) => re.test(said));
      return rounds.length && !rounds.some(([, inData]) => inData.test(text)) ? who : all;
    });
  }
  return out;
}

/** Capitalised words an answer may use without the data holding them. */
const COMMON_CAPITALS = new Set(
  (
    "the this these those there their they here what which who why how when where most only also none none out over across among total all any each some many more less " +
    "people person profiles profile companies company interviews interview round rounds technical resume online assessment assignment managerial culture offline drive " +
    "telephonic hr screening academy nxtwave hubspot mentor mentors track tracks selected rejected hired waiting result results applications application applied data " +
    "show ask next you could would should follow focus check review send prepare keep mind note strong idle open closed hold stage stages funnel trend shows lpa ctc dsa " +
    "january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday today yesterday " +
    "week month year our we your in at on for of to by from with and or but not no yes one two three four five six seven eight nine ten first second third " +
    "fullstack frontend backend aiml intern internship role roles job jobs openings opening pool candidates candidate students student internal score scores marks " +
    "what to do next why could ask main backup busy answer table below full list chart sent shared process waiting update updates latest recent nothing found records recorded " +
    "summary overview key keep in mind where closest matches highest lowest best top average rate share percentage"
  ).split(/\s+/),
);

/**
 * A weaker backup writer (Mistral, Groq) once named companies that are nowhere in our data ("Accenture", "Infosys", 2026-12-15). For
 * those writers every capitalised name in a sentence must appear in the evidence or the question. Gemini is not held to this
 * (its plain capitals would trip it); its sentences still pass every other check.
 */
export function unknownNames(sentence: string, blocks: EvidenceBlock[], question = ""): string[] {
  const corpus = ` ${question} ${blocks.map((b) => `${b.title} ${b.describe} ${b.columns.join(" ")} ${b.rows.map((r) => Object.values(r).join(" ")).join(" ")}`).join(" ")} `.toLowerCase();
  const text = withoutLinks(sentence).replace(CITE_RE, " ");
  const names = Array.from(text.matchAll(/(?<![\w.'’-])([A-Z][A-Za-z0-9&.'’-]{2,})/g)).map((m) => m[1].replace(/[.'’-]+$/, ""));
  return Array.from(new Set(names.filter((n) => n.length > 2 && !COMMON_CAPITALS.has(n.toLowerCase()) && !PLAIN_CAPITALS.has(n.toLowerCase()) && !corpus.includes(n.toLowerCase())))).map((n) => `"${n}" is not in the data`);
}

/** Words with a capital that are no skill. */
const PLAIN_CAPITALS = new Set("their the they this built used developed worked experience project projects resume skills api apis rest github git web app application system platform based using link engineer developer intern internship certification certifications university college".split(" "));

/**
 * Document search: "Asha's resume lists Docker, alongside LangGraph and Pinecone" when only someone else's text in the same list has
 * LangGraph (2026-12-14). Looks at a line about one person: a name with a capital that their own text lacks and another person's has.
 */
export function notTheirs(line: string, blocks: EvidenceBlock[]): { name: string; terms: string[]; id: string; word?: string } | null {
  const all = blocks.filter((x) => x.tool === "search" && x.columns.includes("snippet"));
  const b = all[0];
  if (!b) return null;
  const rows = all.flatMap((x) => x.rows); // two searches for one question: a person's text is in both
  // a person's marks, rounds … in another block are theirs too
  const elsewhere = blocks.filter((x) => !all.includes(x)).flatMap((x) => x.rows).map((r) => Object.values(r).join(" ")).join(" ");
  const low = line.toLowerCase();
  const names = Array.from(new Set(rows.map((r) => String(r.name ?? "")).filter((n) => n && low.includes(n.toLowerCase()))));
  if (names.length !== 1) return null;
  const squeeze = (t: string) => t.toLowerCase().replace(/[^a-z0-9+#]+/g, "");
  const textOf = (mine: boolean) => squeeze(rows.filter((r) => (String(r.name) === names[0]) === mine).map((r) => `${r.section ?? ""} ${r.snippet ?? ""}`).join(" "));
  const [own, others] = [textOf(true) + squeeze(elsewhere), textOf(false)];
  // the words the search looked for: claiming one for this person needs it in their own text, whoever else has it ("COBOL", 2026-12-15)
  const sought = (/exact words \(([^)]+)\)/.exec(b.describe)?.[1] ?? "").split(",").map((w) => squeeze(w)).filter((w) => w.length > 2);
  const negative = /\b(?:not|no|never|without|doesn't|does not|lacks?)\b/i.test(line);
  const said = line.replace(CITE_RE, " ").split(names[0]).join(" ");
  const terms = Array.from(new Set(Array.from(said.matchAll(/(?<![\w.])[A-Z][A-Za-z0-9+#.-]{2,}/g)).map((m) => m[0].replace(/[.,-]+$/, ""))))
    .filter((t) => !PLAIN_CAPITALS.has(t.toLowerCase()))
    .filter((t) => {
      const s = squeeze(t).replace(/(?<=[a-z]{3})s$/, "");
      return s.length > 2 && !own.includes(s) && (others.includes(s) || (!negative && sought.includes(s)));
    });
  return terms.length ? { name: names[0], terms, id: b.id, word: all.length === 1 && b.rows.some((r) => String(r.name) === names[0] && (r.has_keyword === true || r.has_keyword === "true")) ? /exact words \(([^,)]+)\)/.exec(b.describe)?.[1] : undefined } : null;
}

/**
 * "19 profiles were sent" when 19 is the number of different PEOPLE (23 profiles; 2026-12-15): a count of people never becomes
 * profiles. Only when the number is in a people column and in no other column of the cited blocks.
 */
export function peopleCalledProfiles(sentence: string, blocks: EvidenceBlock[]): string[] {
  const out: string[] = [];
  const isPeople = (c: string) => /(?:^|_)(?:people|persons|candidates|students)(?:_|$)|^different_people/.test(c);
  for (const m of withoutDates(sentence).matchAll(/(?<![\w.])(\d(?:[\d,]*\d)?)\s+(?:(?!of\b|out\b|and\b)[a-z-]+\s+){0,2}?(profiles?|shares?|applications?)\b/gi)) {
    const v = parseNumber(m[1]);
    const cols = blocks.flatMap((b) => [...b.rows, ...(b.totals ? [b.totals as Record<string, unknown>] : [])].flatMap((r) => b.columns.filter((c) => r[c] !== null && r[c] !== "" && Number(r[c]) === v)));
    if (cols.length && cols.every(isPeople) && !blocks.some((b) => b.total === v)) out.push(`${m[1]} is a number of people, not of ${m[2]}`);
  }
  return out;
}

/** "34 profiles were rejected" when 34 is the number of COMPANIES in a list by company (2026-12-14). */
export function groupsCalledRows(sentence: string, blocks: EvidenceBlock[]): string[] {
  const out: string[] = [];
  for (const m of withoutDates(sentence).matchAll(/(?<![\w.])(\d(?:[\d,]*\d)?)\s+(?:(?!of\b|out\b|and\b|from\b|different\b)[a-z-]+\s+){0,2}?(people|persons|candidates|profiles|applications|applicants|rejections|selections|hires|interviews|reviews|shares)\b/gi)) {
    const v = parseNumber(m[1]);
    const b = blocks.find((x) => isGroups(x) && x.total === v);
    if (!b || b.people === v || b.columns[0].startsWith(m[2].toLowerCase().replace(/s$/, ""))) continue;
    if (blocks.some((x) => (x !== b && (x.total === v || x.people === v)) || [...x.rows, ...(x.totals ? [x.totals as Record<string, unknown>] : [])].some((r) => Object.values(r).some((c) => c !== null && c !== "" && Number(c) === v)))) continue;
    out.push(`${m[1]} is the number of different ${b.columns[0].replace(/_/g, " ")} values, not of ${m[2]}`);
  }
  return out;
}

const NONE_OF: Array<[RegExp, RegExp]> = [
  [/\bappl(?:ied|y)\b/, /applied|^applications$/],
  [/\b(?:reached|had|got|attended|given|gave)\s+(?:an?\s+|any\s+|the\s+)?interviews?\b|\binterviewed\b/, /interviewed|^interviews(?:_held)?$/],
  [/\b(?:selected|hired)\b/, /^(?:people_)?(?:selected|hired)$/],
  [/\brejected\b/, /^(?:people_)?rejected$|^rejections$/],
  [/\b(?:sent|shared)\b/, /^(?:profiles|people)_(?:sent|shared)$|^shares$/],
];

/**
 * "No one applied to L&T" when the cited total says 2. Only plain totals (one-row results) are compared, and only when the
 * sentence sets no limit of its own ("no one was selected this month" can be true beside an all-time total).
 */
export function falseNone(sentence: string, blocks: EvidenceBlock[]): string[] {
  const out: string[] = [];
  const s = sentence.replace(CITE_RE, " ").replace(/\*\*/g, "").replace(/\b(?:from|in|of) (?:our|the) (?:pool|people|academy)\b/gi, " ");
  const totals = blocks.filter((b) => b.rows.length === 1 && b.total <= 1);
  for (const m of s.matchAll(/\b(?:no one|nobody|none|no (?:people|candidates|profiles))\b([^.;:()\u2014]*)/gi)) {
    const said = m[1].split(/\b(?:but|however|although|though|while|because)\b/i)[0].toLowerCase();
    if (/\d|\b(?:this|last|today|yesterday|tomorrow|since|before|after|until|week|month|more|other|else|with|without|whose|who|that|except|round|stage|for|above|under|during|both)\b/.test(said)) continue;
    for (const [verb, col] of NONE_OF) {
      if (!verb.test(said)) continue;
      const hits = totals.flatMap((b) => b.columns.filter((c) => col.test(c) && b.rows[0][c] !== null && b.rows[0][c] !== "").map((c) => [c, Number(b.rows[0][c])] as const));
      if (hits.length && hits.every(([, n]) => n > 0)) out.push(`no one ${said.match(verb)![0]} (the data has ${hits[0][0].replace(/_/g, " ")} = ${hits[0][1]})`);
    }
  }
  return out;
}

/** "Applications peaked in October with 2,127" when November had 2,523: over time, a peak must be the highest value of its line. */
export function wrongPeak(sentence: string, blocks: EvidenceBlock[]): string[] {
  if (!/\bpeak(?:ed|ing|s)?\b|\bhighest (?:volume|number|month|point)\b/i.test(sentence)) return [];
  const values = numbersIn(withoutDates(sentence)).filter((n) => !n.pct).map((n) => n.value);
  const out: string[] = [];
  for (const b of blocks) {
    if (b.rows.length < 3 || !/_month$|^month$/.test(b.columns[0] ?? "")) continue;
    for (const v of values) {
      const cols = b.columns.slice(1).filter((c) => b.rows.some((r) => Number(r[c]) === v));
      if (!cols.length) continue;
      const max = (c: string) => Math.max(...b.rows.map((r) => Number(r[c])).filter(Number.isFinite));
      if (!cols.some((c) => max(c) === v) && !values.some((x) => cols.some((c) => max(c) === x))) out.push(`${v} is not the peak (the highest is ${max(cols[0])})`);
    }
  }
  return out;
}

/** Links carry digits that are no facts: "[Open resume](https://…/2024/…)" is checked as "Open resume". */
export const withoutLinks = (t: string) => t.replace(/\[([^\]]*)\]\((https?:[^)\s]+)\)/g, "$1").replace(/https?:\/\/\S+/g, " ");

export function verifyAnswer(written: string, blocks: EvidenceBlock[], question = ""): Verification {
  const answer = wordsToDigits(withoutLinks(written));
  const ids = new Set(blocks.map((b) => b.id));
  const cited = citationIds(answer);
  const badCitations = Array.from(new Set(cited.filter((c) => !ids.has(c))));
  // numbers: ignore citation ids, list markers ("1."), and markdown headings
  const text = withoutDates(answer)
    .replace(CITE_RE, " ")
    .replace(/^\s*\d+[.)]\s+/gm, " ")
    .replace(/\bE\d+\b/g, " ");
  const nums = numbersIn(text);
  const ev = evidenceNumbers(blocks);
  const qNums = new Set(numbersIn(question).map((n) => n.value));
  const evList = Array.from(ev).filter((n) => n >= 0).slice(0, 600);
  // "45 vs 68, 23 fewer": a difference of two evidence numbers written in the SAME sentence is checkable
  const diffs = new Set<number>();
  for (const sen of text.split(SENTENCES)) {
    const inEv = numbersIn(sen).filter((n) => !n.pct && ev.has(n.value)).map((n) => n.value);
    for (const a of inEv) for (const b of inEv) if (a > b) diffs.add(Math.round((a - b) * 100) / 100);
  }
  const unsupported: string[] = [];
  for (const n of nums) {
    if (qNums.has(n.value) || n.pct) continue; // percentages: sentence by sentence, below
    if (ev.has(n.value)) continue;
    if (!n.pct && n.value <= 100 && /\.\d/.test(n.raw) && derivablePct(n.value, evList)) continue;
    if (!n.pct && diffs.has(n.value)) continue;
    unsupported.push(n.raw);
  }
  // sentences with a number but no citation
  const sentences = answer.split(SENTENCES).filter((s) => s.trim());
  // label binding, per sentence, against the blocks it cites (all blocks when it cites none)
  const skip = new Set<number>([...qNums, ...blocks.flatMap((b) => [b.total, b.people ?? b.total, b.rows.length, ...definitionNumbers(b), ...Object.values(b.totals ?? {})])]);
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const misbound: string[] = [];
  for (const sen of sentences) {
    const ids = citationIds(sen);
    const scope = ids.length ? ids.map((id) => byId.get(id)).filter((b): b is EvidenceBlock => !!b) : blocks;
    for (const n of numbersIn(withoutDates(sen).replace(CITE_RE, " "))) if (n.pct && !qNums.has(n.value) && n.value !== 100 && n.value !== 0 && !pctFromData(n.value, sen, scope)) unsupported.push(n.raw);
    misbound.push(...misboundNumbers(sen, scope, skip), ...rowsCalledPeople(sen, scope), ...peopleCalledProfiles(sen, scope), ...groupsCalledRows(sen, scope), ...falseNone(sen, scope), ...wrongPeak(sen, scope));
  }
  const uncited = sentences.filter((s) => /\d/.test(s.replace(CITE_RE, "")) && !citationIds(s).length && !/^\s*\|/.test(s)).length;
  return {
    ok: unsupported.length === 0 && badCitations.length === 0 && misbound.length === 0,
    numbersChecked: nums.length,
    unsupported: Array.from(new Set(unsupported)).slice(0, 10),
    badCitations,
    uncitedNumberSentences: uncited,
    citations: Array.from(new Set(cited)),
    misbound: Array.from(new Set(misbound)).slice(0, 10),
  };
}
