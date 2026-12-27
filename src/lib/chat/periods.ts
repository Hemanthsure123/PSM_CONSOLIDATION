/**
 * "Ask the pool" — the one reader for the period a question is about (2026-12-26).
 *
 * Before this, router.ts periodOf() read days and weeks and recipes.ts monthsOf() read month names, and neither read a day range
 * ("1-15 Dec"), a since-date ("since 1 Nov"), a quarter ("Q4"), a month range ("Oct to Dec") or a half ("first half of
 * December"): "hires before December" counted December's hires, "placements from Oct to Dec" went to the AI planner and "how
 * many offers in Q4" counted every month. Every recipe and plan now reads the period here, so the same words always mean the
 * same days, whoever writes the answer:
 *  - from / to: ISO days in IST, both included;
 *  - label: the period in plain words, for the answer to name ("1-15 December 2026", "since 1 November 2026");
 *  - during: the same words with their preposition ("from 1 to 15 December 2026", "in December 2026");
 *  - months: the calendar months it touches (only the months named, for a list such as "Oct and Dec");
 *  - exact: true when the period cuts into a month, so only a day column (shared_on, applied_on, outcome_on, interview_on)
 *    can answer it; when false, the month columns (shared_month, hired_month, ...) answer it exactly.
 * Pure, no imports (selftested in scripts/chat-periods-selftest.ts).
 */

export const MONTH_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ABBR = MONTH_FULL.map((m) => m.slice(0, 3).toLowerCase());

export interface MonthAsked {
  /** YYYY-MM, as in shared_month / hired_month / applied_month */
  ym: string;
  /** "December 2026" */
  label: string;
  /** "Dec", as in requirements.crp_month */
  crp: string;
  year: number;
}
/** The month m (0-11, may run over into the year before or after) of year y. */
export const monthAt = (y: number, m: number): MonthAsked => {
  const d = new Date(Date.UTC(y, m, 1));
  const yy = d.getUTCFullYear();
  const mm = d.getUTCMonth();
  return { ym: `${yy}-${String(mm + 1).padStart(2, "0")}`, label: `${MONTH_FULL[mm]} ${yy}`, crp: MONTH_FULL[mm].slice(0, 3), year: yy };
};

export type PeriodKind = "day" | "days" | "week" | "month" | "months" | "list" | "since" | "until" | "all";
export interface PeriodAsked {
  /** first day, ISO, IST, included */
  from: string;
  /** last day, ISO, IST, included */
  to: string;
  /** "1-15 December 2026", "December 2026", "since 1 November 2026", "so far" */
  label: string;
  /** "from 1 to 15 December 2026", "in December 2026", "since 1 November 2026", "so far" */
  during: string;
  /** the calendar months it touches, in order (a list keeps only the months named; "so far" and open starts give none) */
  months: MonthAsked[];
  /** the period cuts into a month: only day columns answer it exactly */
  exact: boolean;
  kind: PeriodKind;
  /** the words it was read from, exactly as typed */
  said: string;
}

/** Today in India, YYYY-MM-DD. */
export const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
/** The start of an open period ("till 15 Dec", "before December"): earlier than any record. */
export const OPEN_START = "2000-01-01";

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const at = (y: number, m: number, d: number) => iso(Date.UTC(y, m, d));
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
const addDays = (s: string, n: number) => iso(Date.parse(`${s}T00:00:00Z`) + n * DAY);
const parts = (s: string) => ({ y: Number(s.slice(0, 4)), m: Number(s.slice(5, 7)) - 1, d: Number(s.slice(8, 10)) });
const dayWords = (s: string) => `${parts(s).d} ${MONTH_FULL[parts(s).m]} ${parts(s).y}`;

/**
 * The question in lower case without accents, the same length as typed, so a match's place is its place in the question and
 * `said` can be cut from what was typed.
 */
const flat = (q: string) =>
  q
    .split("")
    .map((c) => (c.normalize("NFD")[0] ?? c).toLowerCase().slice(0, 1) || c)
    .join("")
    .replace(/[–—]/g, "-")
    .replace(/’/g, "'");

/** Optimal string alignment distance (one swap of neighbours counts as one edit): "decemebr" is 1 from "december". */
function osa(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}

const NAMES = /^(?:jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)$/;
/** Long names a typo is read for. Not march, may, june, july or april: "marks", "match", "may" and "jun(k)" are other words. */
const FUZZY: Array<[string, number]> = [["january", 2], ["february", 2], ["august", 1], ["september", 2], ["october", 2], ["november", 2], ["december", 2]];
/** Words before "may" / "mar" that make them a month ("in may", "since mar"), not "how many may apply". */
const DATE_BEFORE = /^(?:in|during|for|of|since|from|till|until|untill|upto|before|after|between|by|on)$/;
const JOIN = /^(?:to|and|or|vs|till|until|thru|through|-|&)$/;

/** The month (0-11) a word names, or -1: a name, a short form or a misspelt long name ("decemeber", "novmber", "octobr"). */
function monthWord(w: string): number {
  if (NAMES.test(w)) return ABBR.indexOf(w.slice(0, 3));
  if (w.length < 5 || !/^[a-z]+$/.test(w)) return -1;
  for (const [full, max] of FUZZY) if (w[0] === full[0] && osa(w, full) <= max) return ABBR.indexOf(full.slice(0, 3));
  return -1;
}

interface Token {
  m: number;
  start: number;
  end: number;
  /** a year written right after it ("dec 2026", "dec'26"), else 0 */
  year: number;
  /** where the year ends, else `end` */
  yearEnd: number;
}
/** Every month word in the question, with the year written after it. "may" and "mar" count only where a date is meant. */
function monthTokens(s: string): Token[] {
  const out: Token[] = [];
  const words = Array.from(s.matchAll(/[a-z]+|\d+|-|&/g));
  words.forEach((w, i) => {
    const word = w[0];
    if (!/^[a-z]+$/.test(word)) return;
    const m = monthWord(word);
    if (m < 0) return;
    if (word === "may" || word === "mar") {
      const prev = words[i - 1]?.[0] ?? "";
      const next = words[i + 1]?.[0] ?? "";
      const dated = DATE_BEFORE.test(prev) || /^20\d\d$/.test(next) || (/^\d{1,2}$/.test(prev) && Number(prev) <= 31) || (JOIN.test(prev) && out.length > 0);
      if (!dated) return;
    }
    const start = w.index ?? 0;
    const end = start + word.length;
    const y = /^(?:\s*,?\s*-?\s*(20\d\d)(?!\d)|\s*'\s?(\d\d)(?!\d))/.exec(s.slice(end));
    const year = y ? Number(y[1] ?? `20${y[2]}`) : 0;
    out.push({ m, start, end, year, yearEnd: y ? end + y[0].length : end });
  });
  return out;
}

/** A year said for the whole question ("in 2026"), not a batch ("2027 batch", "batch of 2026", "graduating in 2026"). */
function questionYear(s: string): number {
  for (const y of s.matchAll(/\b(20\d\d)\b/g)) {
    const before = s.slice(0, y.index).slice(-24);
    const after = s.slice((y.index ?? 0) + 4, (y.index ?? 0) + 24);
    if (/^\s*(?:batch|yog|pass ?-?outs?|graduates?|grads?)\b/.test(after) || /\b(?:batch|yog|class|pass ?-?outs?)\s*(?:of\s*)?$|\bgraduat\w*\s*(?:in\s*)?$/.test(before)) continue;
    return Number(y[1]);
  }
  return 0;
}

/** The year a month without one means: the latest such month up to now ("december" in January 2027 is December 2026). */
function yearFor(m: number, own: number, all: number, today: string): number {
  if (own) return own;
  if (all) return all;
  const t = parts(today);
  return m > t.m ? t.y - 1 : t.y;
}

const SO_FAR = /\bso far\b|\boverall\b|\btill (?:now|date|today)\b|\buntil (?:now|today)\b|\bup ?to (?:now|today|date)\b|\bas of (?:now|today)\b|\bto date\b|\bin all\b|\ball[- ]time\b|\bever since (?:the )?(?:start|beginning)\b|\bsince (?:the )?(?:start|beginning)\b/;
const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, sixty: 60, ninety: 90 };
const ORD: Record<string, number> = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4 };

/**
 * The period a question is about, or null when it names none. One period per question: the most specific words win (a day range
 * before a month, a month range before a month list); "so far" / "overall" alone give the whole record (kind "all").
 */
export function periodAsked(question: string, today: string = istToday()): PeriodAsked | null {
  const s = flat(question);
  const said = (a: number, b: number) => question.slice(a, b).trim();
  const t = parts(today);
  const toks = monthTokens(s);
  const yAll = questionYear(s);
  const tokAt = (i: number) => toks.find((k) => k.start === i);
  // a month word's alternation, from the words found in this question (typos included)
  const words = Array.from(new Set(toks.map((k) => s.slice(k.start, k.end)))).sort((a, b) => b.length - a.length);
  const MW = words.length ? `(?:${words.join("|")})` : "(?!x)x";
  const D = "(\\d{1,2})(?:st|nd|rd|th)?";
  const Y = "(?:\\s*,?\\s*-?\\s*20\\d\\d(?!\\d)|\\s*'\\s?\\d\\d(?!\\d))?";
  const SEP = "\\s*(?:-|to|till|until|untill|thru|through|and|&)\\s*";
  const month = (k: Token) => ({ m: k.m, y: yearFor(k.m, k.year, yAll, today) });
  const find = (re: RegExp) => {
    const r = re.exec(s);
    return r ? { r, a: r.index, b: r.index + r[0].length } : null;
  };
  /** the month token whose word starts at or after `from` inside a match */
  const tokIn = (a: number, b: number, nth = 0) => toks.filter((k) => k.start >= a && k.end <= b)[nth];
  const clampDay = (y: number, m: number, d: number) => Math.min(Math.max(d, 1), lastDay(y, m));
  const between = (r: RegExpExecArray, i: number) => /between/.test(r[i] ?? "");
  const usedAnd = (text: string) => /\s(?:and|&)\s/.test(` ${text} `);

  // 1. a day range across two months: "15 nov to 10 dec", "from nov 15 till dec 10"
  for (const re of [new RegExp(`\\b(between\\s+|from\\s+)?${D}\\s*(?:of\\s+)?${MW}\\b${Y}${SEP}${D}\\s*(?:of\\s+)?${MW}\\b${Y}`), new RegExp(`\\b(between\\s+|from\\s+)?${MW}\\s+${D}\\b${Y}${SEP}${MW}\\s+${D}\\b${Y}`)]) {
    const f = find(re);
    if (!f || (usedAnd(f.r[0]) && !between(f.r, 1))) continue;
    const k1 = tokIn(f.a, f.b, 0);
    const k2 = tokIn(f.a, f.b, 1);
    if (!k1 || !k2) continue;
    const e = month(k2);
    const b0 = month(k1);
    const y1 = k1.year || yAll || (b0.m > e.m ? e.y - 1 : e.y);
    const d1 = clampDay(y1, k1.m, Number(f.r[2]));
    const d2 = clampDay(e.y, e.m, Number(f.r[3]));
    return days(at(y1, k1.m, d1), at(e.y, e.m, d2), said(f.a, f.b), today);
  }
  // 2. a day range in one month: "1-15 dec", "between 5 and 20 november", "5th to 20th nov", "dec 1 to 15", "december 1-15"
  for (const [re, dayFirst] of [
    [new RegExp(`\\b(between\\s+|from\\s+)?${D}${SEP}${D}\\s*(?:of\\s+)?(?:the\\s+)?${MW}\\b${Y}`), true],
    [new RegExp(`\\b(between\\s+|from\\s+)?${MW}${Y}\\s+${D}${SEP}${D}\\b(?!\\s*(?:st|nd|rd|th)?\\s*(?:lpa|l\\b|%|lakhs?|k\\b|people|students|candidates|profiles|compan))`), false],
  ] as Array<[RegExp, boolean]>) {
    const f = find(re);
    if (!f || (usedAnd(f.r[0]) && !between(f.r, 1))) continue;
    const k = tokIn(f.a, f.b);
    if (!k) continue;
    const { m, y } = month(k);
    const [x, z] = [Number(f.r[2]), Number(f.r[3])].sort((p, q) => p - q);
    if (x < 1 || z > 31 || (!dayFirst && x === z)) continue;
    return days(at(y, m, clampDay(y, m, x)), at(y, m, clampDay(y, m, z)), said(f.a, f.b), today);
  }
  // 3. a half, a week or a fortnight of a month: "first half of december", "2nd half of nov", "last week of november"
  {
    const MR = `(?:${MW}\\b${Y}|(this|current|last|previous|past)\\s+month)`;
    const f = find(new RegExp(`\\b(first|1st|second|2nd|third|3rd|fourth|4th|last|latter)\\s+(half|week|fortnight)\\s+(?:of\\s+)?(?:the\\s+)?${MR}`)) ?? find(new RegExp(`\\b${MW}\\b${Y}\\s+(first|1st|second|2nd|last)\\s+(half|week|fortnight)\\b`));
    if (f) {
      const r = f.r;
      const k = tokIn(f.a, f.b);
      const rel = r[3];
      const which = (r[1] ?? "").toLowerCase();
      const unit = (r[2] ?? "").toLowerCase();
      const mm = k ? month(k) : rel ? (/this|current/.test(rel) ? { m: t.m, y: t.y } : { m: (t.m + 11) % 12, y: t.m ? t.y : t.y - 1 }) : null;
      if (mm) {
        const end = lastDay(mm.y, mm.m);
        const n = ORD[which] ?? 0;
        const last = /last|latter/.test(which);
        const [a, b] = unit === "half" ? (n === 1 ? [1, 15] : [16, end]) : unit === "fortnight" ? (n === 1 ? [1, 14] : [15, end]) : last ? [end - 6, end] : [Math.min(1 + 7 * (n - 1), end), Math.min(7 * n, end)];
        if ((unit !== "week" || n || last) && (unit === "week" || n <= 2 || last)) return days(at(mm.y, mm.m, a), at(mm.y, mm.m, b), said(f.a, f.b), today);
      }
    }
  }
  // 4. since / after a day: "since 1 nov", "from 10th dec", "after 15 nov", "starting dec 5"
  {
    const f = find(new RegExp(`\\b(since|from|after|starting(?:\\s+from)?|beginning(?:\\s+from)?|(?<!\\bjob\\s)post|on or after)\\s+(?:the\\s+)?${D}\\s*(?:of\\s+)?${MW}\\b${Y}`)) ?? find(new RegExp(`\\b(since|from|after|starting(?:\\s+from)?|beginning(?:\\s+from)?|(?<!\\bjob\\s)post|on or after)\\s+${MW}\\s+${D}\\b(?!\\s*(?:-|to)\\b)${Y}`));
    if (f) {
      const k = tokIn(f.a, f.b)!;
      const { m, y } = month(k);
      const d = clampDay(y, m, Number(f.r[2]));
      const after = /^(?:after|post)$/.test(f.r[1]);
      const from = addDays(at(y, m, d), after ? 1 : 0);
      return since(from, today, after ? `after ${dayWords(at(y, m, d))}` : `since ${dayWords(from)}`, said(f.a, f.b));
    }
  }
  // 5. up to / before a day: "till 15 dec", "until dec 15", "before 10th november", "by 20 dec"
  {
    const f = find(new RegExp(`\\b(till|until|untill|upto|up\\s+to|through|thru|before|by|on or before)\\s+(?:the\\s+)?${D}\\s*(?:of\\s+)?${MW}\\b${Y}`)) ?? find(new RegExp(`\\b(till|until|untill|upto|up\\s+to|through|thru|before|by|on or before)\\s+${MW}\\s+${D}\\b${Y}`));
    if (f) {
      const k = tokIn(f.a, f.b)!;
      const { m, y } = month(k);
      const d = at(y, m, clampDay(y, m, Number(f.r[2])));
      const before = f.r[1] === "before";
      return until(before ? addDays(d, -1) : d, today, `${before ? "before" : "up to"} ${dayWords(d)}`, said(f.a, f.b));
    }
  }
  // 6. one day: "on 5 dec", "on dec 5", "5th december"
  {
    const f = find(new RegExp(`\\bon\\s+(?:the\\s+)?${D}\\s*(?:of\\s+)?${MW}\\b${Y}`)) ?? find(new RegExp(`\\bon\\s+${MW}\\s+${D}\\b${Y}`)) ?? find(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)\\s+(?:of\\s+)?${MW}\\b${Y}`));
    if (f) {
      const k = tokIn(f.a, f.b)!;
      const { m, y } = month(k);
      const d = at(y, m, clampDay(y, m, Number(f.r[1])));
      return days(d, d, said(f.a, f.b), today);
    }
  }
  // 7. a range of months: "oct to dec", "oct-dec", "from october through december", "between oct and dec"
  {
    const f = find(new RegExp(`\\b(between\\s+|from\\s+)?${MW}\\b${Y}${SEP}${MW}\\b${Y}`));
    if (f && !(usedAnd(f.r[0]) && !between(f.r, 1))) {
      const k1 = tokIn(f.a, f.b, 0)!;
      const k2 = tokIn(f.a, f.b, 1)!;
      if (k1 && k2 && k1.m !== k2.m) {
        const e = month(k2);
        const y1 = k1.year || yAll || (k1.m > e.m ? e.y - 1 : e.y);
        return monthsSpan(y1, k1.m, e.y, e.m, said(f.a, f.b), today);
      }
    }
  }
  // 8. since / after a month: "since november", "after october", "from oct onwards", "starting this month"
  {
    const MR = `(?:${MW}\\b${Y}|(this|current|last|previous|past)\\s+month)`;
    const f =
      // "by job post this month" is a job post, not "after this month" (2026-12-27 probe)
      find(new RegExp(`\\b(since|after|starting(?:\\s+from)?|beginning(?:\\s+from)?|(?<!\\bjob\\s)post)\\s+(?:the\\s+)?(?:(?:start|beginning)\\s+of\\s+)?${MR}`)) ??
      find(new RegExp(`\\b(from)\\s+(?:the\\s+)?(?:(?:start|beginning)\\s+of\\s+)?${MR}\\s+(?=onwards?\\b|on\\b|till (?:now|date|today)\\b|until (?:now|today)\\b|to date\\b|up ?to (?:now|today)\\b)(?:onwards?|on|till (?:now|date|today)|until (?:now|today)|to date|up ?to (?:now|today))`));
    if (f) {
      const k = tokIn(f.a, f.b);
      const rel = f.r[2];
      const mm = k ? month(k) : rel ? (/this|current/.test(rel) ? { m: t.m, y: t.y } : { m: (t.m + 11) % 12, y: t.m ? t.y : t.y - 1 }) : null;
      if (mm) {
        const after = /^(?:after|post)$/.test(f.r[1]);
        const first = after ? monthAt(mm.y, mm.m + 1) : monthAt(mm.y, mm.m);
        const from = `${first.ym}-01`;
        return since(from, today, after ? `after ${monthAt(mm.y, mm.m).label}` : `since ${first.label}`, said(f.a, f.b));
      }
    }
  }
  // 9. up to / before a month: "till november", "before december", "until the end of october", "before this month"
  {
    const MR = `(?:${MW}\\b${Y}|(this|current|last|previous|past)\\s+month)`;
    const f = find(new RegExp(`\\b(till|until|untill|upto|up\\s+to|through|thru|before|by)\\s+(?:the\\s+)?(?:end\\s+of\\s+)?${MR}`));
    if (f) {
      const k = tokIn(f.a, f.b);
      const rel = f.r[2];
      const mm = k ? month(k) : rel ? (/this|current/.test(rel) ? { m: t.m, y: t.y } : { m: (t.m + 11) % 12, y: t.m ? t.y : t.y - 1 }) : null;
      if (mm) {
        const before = f.r[1] === "before";
        const last = before ? monthAt(mm.y, mm.m - 1) : monthAt(mm.y, mm.m);
        const end = at(last.year, Number(last.ym.slice(5, 7)) - 1, lastDay(last.year, Number(last.ym.slice(5, 7)) - 1));
        return until(end, today, before ? `before ${monthAt(mm.y, mm.m).label}` : `up to ${last.label}`, said(f.a, f.b));
      }
    }
  }
  // 10. quarters, by the calendar (Q1 = January to March): "q4", "q3 2026", "last quarter", "this quarter", "second quarter"
  {
    const f = find(/\bq\s?([1-4])\b(?:\s*(?:of\s+)?(?:fy\s*)?(20\d\d)\b)?/) ?? find(/\b(first|1st|second|2nd|third|3rd|fourth|4th)\s+quarter\b(?:\s+of\s+(20\d\d)\b)?/) ?? find(/\b(this|current|last|previous|past)\s+quarter\b/);
    if (f) {
      const g = f.r[1].toLowerCase();
      const cur = Math.floor(t.m / 3);
      let qn: number;
      let y: number;
      if (/^(?:this|current)$/.test(g)) [qn, y] = [cur, t.y];
      else if (/^(?:last|previous|past)$/.test(g)) [qn, y] = cur ? [cur - 1, t.y] : [3, t.y - 1];
      else {
        qn = (/^\d$/.test(g) ? Number(g) : ORD[g]) - 1;
        y = f.r[2] ? Number(f.r[2]) : yAll || (qn > cur ? t.y - 1 : t.y);
      }
      const p = monthsSpan(y, qn * 3, y, qn * 3 + 2, said(f.a, f.b), today);
      const span = `${MONTH_FULL[qn * 3]} to ${MONTH_FULL[qn * 3 + 2]}`;
      return { ...p, label: `Q${qn + 1} ${y} (${span})`, during: `in Q${qn + 1} ${y} (${span})` };
    }
  }
  // 10b. halves of a year (H1 = January to June): "h1 2026", "h2", "first half of 2026", "second half of this year". A half of
  // a month ("first half of december") is section 3's (2026-12-27 leftover: halves of a year went to the AI planner)
  {
    // "h1 last year", "first half of last year" (group 3) are the year before
    const f = find(/\bh\s?([12])\b(?:\s*(?:of\s+)?(?:fy\s*)?(20\d\d)\b|\s*(?:of\s+)?(?:last|previous)\s+(year)\b)?/) ?? find(/\b(first|1st|second|2nd)\s+half\s+of\s+(?:(?:the|this|current)\s+year\b|(20\d\d)\b|(?:last|previous)\s+(year)\b)/);
    if (f) {
      const hn = /^(?:1|first|1st)$/i.test(f.r[1]) ? 0 : 1;
      const y = f.r[2] ? Number(f.r[2]) : f.r[3] ? t.y - 1 : yAll || (hn > Math.floor(t.m / 6) ? t.y - 1 : t.y);
      const p = monthsSpan(y, hn * 6, y, hn * 6 + 5, said(f.a, f.b), today);
      const span = `${MONTH_FULL[hn * 6]} to ${MONTH_FULL[hn * 6 + 5]}`;
      return { ...p, label: `H${hn + 1} ${y} (${span})`, during: `in H${hn + 1} ${y} (${span})` };
    }
  }
  // 11. the last few days, weeks or months: "last 30 days", "past 2 weeks", "last 3 months" (months: whole months up to this one)
  {
    const f = find(/\b(?:last|past|previous)\s+(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|sixty|ninety)\s+(days?|weeks?|months?)\b/);
    if (f) {
      const n = /^\d+$/.test(f.r[1]) ? Number(f.r[1]) : NUM_WORDS[f.r[1]];
      if (n > 0) {
        if (/^month/.test(f.r[2])) {
          const p = monthsSpan(monthAt(t.y, t.m - n + 1).year, (t.m - n + 1 + 120) % 12, t.y, t.m, said(f.a, f.b), today);
          return n === 1 ? p : { ...p, label: `the last ${n} months (${p.label})`, during: `in the last ${n} months (${p.label})` };
        }
        const len = /^week/.test(f.r[2]) ? n * 7 : n;
        const p = days(addDays(today, -(len - 1)), today, said(f.a, f.b), today);
        const unit = /^week/.test(f.r[2]) ? (n === 1 ? "week" : "weeks") : n === 1 ? "day" : "days";
        return { ...p, label: `the last ${n === 1 ? "" : `${n} `}${unit} (${p.label})`, during: `in the last ${n === 1 ? "" : `${n} `}${unit} (${p.label})` };
      }
    }
  }
  // 12. days and weeks around today (router.ts periodOf's words; weeks start on Monday)
  {
    const tt = Date.parse(`${today}T00:00:00Z`);
    const monday = tt - ((new Date(tt).getUTCDay() + 6) % 7) * DAY;
    const later = /\b(?:later (?:in|this|during) (?:the |this )?week|rest of (?:the |this )?week|remaining days of (?:the |this )?week|later this week)\b/.exec(s);
    if (later) return rel(iso(tt + DAY), iso(Math.max(monday + 6 * DAY, tt + DAY)), "later this week", said(later.index, later.index + later[0].length));
    const hit = /\b(today|tonight|tomorrow|tomm?orr?ow|tmrw|yesterday|(this|next|last|past|coming|current) week)\b/.exec(s);
    if (hit) {
      const w = hit[1].replace(/^(?:tomm?orr?ow|tmrw)$/, "tomorrow");
      const shift = /next|coming/.test(w) ? 7 : /last|past/.test(w) ? -7 : 0;
      const [a, b, name] = /today|tonight/.test(w) ? [iso(tt), iso(tt), "today"] : w === "tomorrow" ? [iso(tt + DAY), iso(tt + DAY), "tomorrow"] : w === "yesterday" ? [iso(tt - DAY), iso(tt - DAY), "yesterday"] : [iso(monday + shift * DAY), iso(monday + (shift + 6) * DAY), `${/next|coming/.test(w) ? "next" : /last|past/.test(w) ? "last" : "this"} week`];
      return rel(a, b, name, said(hit.index, hit.index + hit[0].length));
    }
  }
  // 12b. since a weekday: "since monday", "since last fri" = from the last such day up to today; said on that same day it is the
  // one a week before (today alone would be "today"), unless "this monday". Only "since": "from monday" / "after monday" can
  // mean the days ahead (2026-12-27 leftover)
  {
    const f = find(/\bsince\s+(?:last\s+|(this\s+(?:past\s+)?))?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b/);
    if (f) {
      const tt = Date.parse(`${today}T00:00:00Z`);
      const want = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(f.r[2].slice(0, 3).toLowerCase());
      const from = iso(tt - ((new Date(tt).getUTCDay() - want + 7) % 7 || (f.r[1] ? 0 : 7)) * DAY);
      return since(from, today, `since ${dayWords(from)}`, said(f.a, f.b));
    }
  }
  // 13. this / last / next month
  {
    const f = find(/\b(this|current|last|previous|past|next|coming)\s+month\b/);
    if (f) {
      const shift = /next|coming/.test(f.r[1]) ? 1 : /last|previous|past/.test(f.r[1]) ? -1 : 0;
      const mm = monthAt(t.y, t.m + shift);
      return monthsSpan(mm.year, Number(mm.ym.slice(5, 7)) - 1, mm.year, Number(mm.ym.slice(5, 7)) - 1, said(f.a, f.b), today);
    }
  }
  // 14. this / last year (calendar years)
  {
    const f = find(/\b(this|current|last|previous)\s+year\b/);
    if (f) {
      const y = /this|current/.test(f.r[1]) ? t.y : t.y - 1;
      const p = monthsSpan(y, 0, y, 11, said(f.a, f.b), today);
      return { ...p, label: String(y), during: `in ${y}` };
    }
  }
  // 15. month names: one is that month, more are a list ("oct and nov", "november vs december"); "in" before one is kept in `said`
  if (toks.length) {
    const seen = new Map<string, MonthAsked>();
    for (const k of toks) {
      const mm = month(k);
      const ma = monthAt(mm.y, mm.m);
      if (!seen.has(ma.ym)) seen.set(ma.ym, ma);
    }
    const months = Array.from(seen.values()).sort((a, b) => a.ym.localeCompare(b.ym));
    const first = toks[0];
    const lead = /\b(?:in|during|for|of)\s+$/.exec(s.slice(0, first.start));
    const start = lead ? lead.index : first.start;
    const last = toks[toks.length - 1];
    if (months.length === 1) {
      const m0 = Number(months[0].ym.slice(5, 7)) - 1;
      return monthsSpan(months[0].year, m0, months[0].year, m0, said(start, first.yearEnd), today);
    }
    const label = listLabel(months);
    return { from: `${months[0].ym}-01`, to: endOf(months[months.length - 1]), label, during: `in ${label}`, months, exact: false, kind: "list", said: said(start, last.yearEnd) };
  }
  // 15b. a year on its own, led by in / during / for ("placements in 2026"); a batch year is not a period ("in 2026 batch",
  // "graduating in 2026", "class of 2027") (2026-12-26 probe: "placements in 2026" counted every year and said "so far")
  {
    // "2026-27" is an academic year, not the calendar year 2026: left to the planner
    const f = find(/\b(?:in|during|for)\s+(?:the\s+(?:calendar\s+)?year\s+)?(20\d\d)\b(?!\s*[-/]\s*\d)(?!\s*(?:batch|yog|pass ?-?outs?|graduates?|grads?|students?|learners?|candidates?|freshers?)\b)/);
    if (f && !/\b(?:graduat\w*|pass(?:ing|ed)? ?-?out\w*|batch|class)\s*$/.test(s.slice(0, f.a))) {
      const y = Number(f.r[1]);
      const p = monthsSpan(y, 0, y, 11, said(f.a, f.b), today);
      return { ...p, label: String(y), during: `in ${y}` };
    }
  }
  // 16. the whole record: "so far", "overall", "till date"
  const all = SO_FAR.exec(s);
  if (all) return { from: OPEN_START, to: today, label: "so far", during: "so far", months: [], exact: false, kind: "all", said: said(all.index, all.index + all[0].length) };
  return null;
}

const endOf = (m: MonthAsked) => `${m.ym}-${String(lastDay(m.year, Number(m.ym.slice(5, 7)) - 1)).padStart(2, "0")}`;
/** "October and November 2026", "October, November and December 2026", "December 2025 and January 2026" */
function listLabel(ms: MonthAsked[]): string {
  const oneYear = ms.every((m) => m.year === ms[0].year);
  const names = ms.map((m) => (oneYear ? MONTH_FULL[Number(m.ym.slice(5, 7)) - 1] : m.label));
  const joined = names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return oneYear ? `${joined} ${ms[0].year}` : joined;
}
/** The months from `from` to `to` (at most the last 24, so an open start lists no ancient months). */
function monthsBetween(from: string, to: string): MonthAsked[] {
  const a = parts(from);
  const b = parts(to);
  const n = (b.y - a.y) * 12 + (b.m - a.m);
  if (n < 0) return [];
  const out: MonthAsked[] = [];
  for (let i = Math.max(0, n - 23); i <= n; i++) out.push(monthAt(a.y, a.m + i));
  return out;
}
/** The period cuts into a month: it starts after the 1st, or ends before the month's last day and before today. */
function cuts(from: string, to: string, today: string): boolean {
  const a = parts(from);
  const b = parts(to);
  return a.d !== 1 || (b.d !== lastDay(b.y, b.m) && to < today);
}
/** Whole months, y1-m1 to y2-m2 (one month gives kind "month"). */
function monthsSpan(y1: number, m1: number, y2: number, m2: number, said: string, today: string): PeriodAsked {
  const a = monthAt(y1, m1);
  const b = monthAt(y2, m2);
  const months = monthsBetween(`${a.ym}-01`, `${b.ym}-01`);
  if (months.length <= 1) return { from: `${a.ym}-01`, to: endOf(a), label: a.label, during: `in ${a.label}`, months: [a], exact: false, kind: "month", said };
  const label = a.year === b.year ? `${MONTH_FULL[Number(a.ym.slice(5, 7)) - 1]} to ${b.label}` : `${a.label} to ${b.label}`;
  void today;
  return { from: `${a.ym}-01`, to: endOf(b), label, during: `from ${label}`, months, exact: false, kind: "months", said };
}
/** Days, both included: "1-15 December 2026", "15 November to 10 December 2026", "5 December 2026". */
function days(from: string, to: string, said: string, today: string): PeriodAsked {
  const [a, b] = from <= to ? [from, to] : [to, from];
  const pa = parts(a);
  const pb = parts(b);
  const one = a === b;
  const label = one ? dayWords(a) : pa.y === pb.y && pa.m === pb.m ? `${pa.d}-${pb.d} ${MONTH_FULL[pb.m]} ${pb.y}` : pa.y === pb.y ? `${pa.d} ${MONTH_FULL[pa.m]} to ${dayWords(b)}` : `${dayWords(a)} to ${dayWords(b)}`;
  const during = one ? `on ${label}` : pa.y === pb.y && pa.m === pb.m ? `from ${pa.d} to ${pb.d} ${MONTH_FULL[pb.m]} ${pb.y}` : `from ${label}`;
  return { from: a, to: b, label, during, months: monthsBetween(a, b), exact: cuts(a, b, today), kind: one ? "day" : "days", said };
}
/** Days around today, named as said: "this week (21-27 December 2026)". */
function rel(from: string, to: string, name: string, said: string): PeriodAsked {
  const p = days(from, to, said, from);
  const label = `${name} (${p.label})`;
  return { ...p, label, during: label, kind: from === to ? "day" : "week", exact: true };
}
function since(from: string, today: string, label: string, said: string): PeriodAsked {
  const to = from > today ? from : today;
  return { from, to, label, during: label, months: monthsBetween(from, to), exact: cuts(from, to, today), kind: "since", said };
}
function until(to: string, today: string, label: string, said: string): PeriodAsked {
  return { from: OPEN_START, to, label, during: label, months: monthsBetween(OPEN_START, to), exact: cuts(OPEN_START, to, today), kind: "until", said };
}

/** Months a question names, in the order of the year, with where each is named (recipes.ts monthsOf / monthsInOrder read these). */
export function monthsNamed(question: string, today: string = istToday()): Array<{ month: MonthAsked; at: number }> {
  const s = flat(question);
  const yAll = questionYear(s);
  const out: Array<{ month: MonthAsked; at: number }> = [];
  for (const k of monthTokens(s)) {
    const ma = monthAt(yearFor(k.m, k.year, yAll, today), k.m);
    if (!out.some((x) => x.month.ym === ma.ym)) out.push({ month: ma, at: k.start });
  }
  return out.sort((a, b) => a.month.ym.localeCompare(b.month.ym));
}

// ---------------------------------------------------------------------------------------------------------------------------
// SQL for a period (2026-12-26): one builder per kind of column, so every recipe filters a period the same way
// ---------------------------------------------------------------------------------------------------------------------------

/** The whole months inside the period (up to today), and the months it only cuts into. */
export function monthCover(p: PeriodAsked, today: string = istToday()): { full: [string, string] | null; partial: string[] } {
  if (p.kind === "all") return { full: null, partial: [] };
  const a = parts(p.from);
  const b = parts(p.to);
  const firstFull = a.d === 1 ? p.from.slice(0, 7) : monthAt(a.y, a.m + 1).ym;
  const lastWhole = b.d === lastDay(b.y, b.m) || p.to >= today;
  const lastFull = lastWhole ? p.to.slice(0, 7) : monthAt(b.y, b.m - 1).ym;
  const partial = [a.d !== 1 ? p.from.slice(0, 7) : "", !lastWhole ? p.to.slice(0, 7) : ""].filter((x, i, xs) => x && xs.indexOf(x) === i);
  return { full: firstFull <= lastFull ? [firstFull, lastFull] : null, partial };
}
const q = (s: string) => `'${s}'`;
/**
 * The SQL test for a period on a table with a day column and its YYYY-MM month column. Whole months are tested on the month
 * column, so a row with only a month (a hire before late November 2026 has no day) still counts when its month is inside; the
 * months the period cuts into are tested on the day column. A list tests the months named, a whole-record period nothing.
 */
export function periodSql(p: PeriodAsked, dayCol: string, monthCol: string, today: string = istToday()): string {
  if (p.kind === "all") return "true";
  if (p.kind === "list") return `${monthCol} in (${p.months.map((m) => q(m.ym)).join(", ")})`;
  const { full, partial } = monthCover(p, today);
  const whole = full ? (full[0] === full[1] ? `${monthCol} = ${q(full[0])}` : `${monthCol} between ${q(full[0])} and ${q(full[1])}`) : "";
  const cut = partial.length ? `${dayCol} between ${q(p.from)} and ${q(p.to)}` : "";
  return whole && cut ? `(${whole} or ${cut})` : whole || cut || "false";
}
/** Rows in the months the period cuts into that have no day, so they can't be placed inside or outside it ("" when none can be). */
export function undatedSql(p: PeriodAsked, dayCol: string, monthCol: string, today: string = istToday()): string {
  const { partial } = monthCover(p, today);
  if (p.kind === "all" || p.kind === "list" || !partial.length) return "";
  return `${dayCol} is null and ${monthCol} in (${partial.map(q).join(", ")})`;
}
/** A CRPs-master test (requirements, crp_month 'Dec' + crp_year): roles are listed by month, so a period counts every month it touches. */
export function crpSql(p: PeriodAsked, start: string): string {
  if (p.kind === "all") return "true";
  if (p.kind === "list" || p.kind === "month") return p.months.length === 1 ? `crp_month = ${q(p.months[0].crp)} and crp_year = ${p.months[0].year}` : `(${p.months.map((m) => `(crp_month = ${q(m.crp)} and crp_year = ${m.year})`).join(" or ")})`;
  return `${start} between ${q(`${p.from.slice(0, 7)}-01`)} and ${q(`${p.to.slice(0, 7)}-01`)}`;
}
/** The months a CRP count covers, in words, when the period is day-level: "December 2026", "November and December 2026". */
export function crpMonthsWords(p: PeriodAsked): string {
  if (!p.months.length) return "";
  if (p.months.length > 3) return `${p.months[0].label} to ${p.months[p.months.length - 1].label}`;
  return listLabel(p.months);
}
