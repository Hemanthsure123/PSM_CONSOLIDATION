/**
 * "Ask the pool" — nothing wrong is ever shown. The answer still streams, but one sentence (or line) at a time, and each
 * one is checked against the evidence BEFORE it reaches the screen: a number that isn't in the data, or sits next to
 * the wrong label, stops that sentence. (Until 2026-12-13 the answer was shown first and corrected afterwards.)
 *
 *  - a sentence that fails is left out;
 *  - when the FIRST sentence fails, nothing is shown and the engine asks the writer once more with the problems listed;
 *  - a sentence that leans on a left-out one ("This suggests…") goes with it;
 *  - a heading waits for its first good line, so no heading is left empty.
 * Pure (selftested).
 */
import type { EvidenceBlock } from "./evidence";
import { plainDate } from "./words";
import { CITE_RE, citationIds, evidenceNumbers, notTheirs, rightNames, unknownNames, verifyAnswer, withoutWrongRounds, wordsToDigits } from "./verify";

/** End of a sentence ("…hired [E1]. "), not an initial ("K. Ravi", "A.P. Moller"). */
const SENTENCE_END = /(?:[a-z0-9%)"'”]{2}|[\])*])[.!?]["')*”]*\s+/g;
const HEADING = /^\s*(?:#{1,4}\s.*|\*\*[^*]+\*\*:?\s*|[^.!?]*:\s*)$/;

/** Opens by pointing at the sentence before it. */
const LEANS = /^\s*(?:[-*]\s+)?(?:this|these|those|that|such|it|they|so|therefore|which|however|but|also|in contrast|as a result)\b/i;

/** Our own assessments, named in a sentence. */
const OWN_EXAMS = /\binternal (?:[a-z]+ )?(?:scores?|assessments?|marks?|tests?|exams?|mocks?|rounds?|feedback)\b|\bmock (?:rounds?|interviews? (?:scores?|feedback|results?))\b/i;

/** "How did X's interviews go?", "who has TR1 this week": company interviews only. A "why" question may use our marks as a clue. */
export function asksInterviewsOnly(question: string): boolean {
  return /\binterview|\b(?:tr|technical|hr|managerial|final) ?-?(?:round)? ?\d?\b.*\bround|\btr ?-?\d\b/i.test(question) && !/\b(?:internal|marks?|scores?|assess|mock|exam|why|reason|improve|better|prepare|compare|increase|more people|should)/i.test(question);
}

/** "Why do companies reject our people?": nobody wrote the reasons down, so a guess must not be offered as one. */
export function asksWhyRejected(question: string): boolean {
  return /\bwhy\b|\breasons?\b/i.test(question) && /\breject|\bdrop|\blos[et]|\blosing|\bnot (?:getting |being |able to )?(?:select|shortlist|hir|clear|convert|crack)|\bfail/i.test(question);
}
/** "may" in small letters only: "May 2026" is a month. */
const GUESS = /\b(?:[Ll]ikely|[Pp]robably|[Pp]erhaps|[Pp]resumably|[Pp]ossibly|may|might|could (?:be|have|not))\b/;

/** A writer note copied into the answer word for word ("When you compare the groups in [E5], say each group's size: …", 2026-12-26). */
const NOTE_LEAK = /\b(?:in|from|of) \[E\d+\],\s+(?:say|give|name|list|write|use|show|do not|don't|never)\b|^\W*when you (?:compare|list|name|write|show|give)\b/i;
/** "The companies did not write down why": saying that no reason is recorded needs no source. */
const NO_REASON = /\b(?:not|n't|no|never|nothing|without)\b[^.]{0,60}\b(?:record(?:ed|s)?|wr(?:ite|ote|itten)|reasons?|say|says|said|noted?|explain(?:ed)?|why|data)\b/i;
/** The mark of an empty block copied as if it were a value: "Examples: (nothing found) [E5]" (2026-12-26 review). */
const NOTHING_FOUND = /\(nothing found\)|^\W*[^:\n]{1,60}:\W*nothing found\W*(?:\[[^\]\n]*\]\W*)*$/i;

/** The words of a line, to compare it with the head and the notes: no citations or bold marks, small letters, plain numbers. */
function wordsOf(t: string): string[] {
  const s = wordsToDigits(t.replace(CITE_RE, " ").replace(/\*\*/g, "")).toLowerCase().replace(/(\p{L})['’](\p{L})/gu, "$1$2");
  return (s.match(/[\p{L}\p{N}]+(?:[.,]\p{N}+)*/gu) ?? []).map((w) => (/^\d[\d,]*(?:\.\d+)?$/.test(w) ? w.replace(/,/g, "") : w));
}

/** A name in a line: a bold span, or a capital letter after its first word ("Nimbus Labs", "Academy", "TR1"). */
function hasName(u: string): boolean {
  if (/\*\*[^*\n]+\*\*/.test(u)) return true;
  const ws = u.replace(CITE_RE, " ").replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)?/, "").split(/\s+/).filter(Boolean);
  return ws.slice(1).some((w) => /^["'(“]?\p{Lu}/u.test(w) && w !== "I");
}

/** The code-written head, line by line and sentence by sentence, and its titles ("**Profiles we sent, by product**"). */
interface HeadIndex {
  lines: Array<{ key: string; words: Set<string> }>;
  titles: Set<string>;
}
function headIndex(head: string): HeadIndex {
  const lines: HeadIndex["lines"] = [];
  const titles = new Set<string>();
  const add = (t: string) => {
    const w = wordsOf(t);
    if (w.length) lines.push({ key: w.join(" "), words: new Set(w) });
  };
  for (const u of splitUnits(head, true).units) add(u);
  for (const l of head.split("\n")) {
    add(l);
    const bare = l.replace(CITE_RE, "").trim();
    const title = /^(?:#{1,4}\s+)?\*\*([^*\n]+)\*\*(?:\s*\([^)\n]*\))?:?\s*$/.exec(bare)?.[1];
    if (title) titles.add(wordsOf(title).join(" "));
    if (bare && HEADING.test(bare)) titles.add(wordsOf(bare).join(" "));
  }
  titles.delete("");
  return { lines, titles };
}

/**
 * The line only says again what the head says: a line of 6+ words with a number or a name, made of the head's words (all
 * of them, or 80% of its own words from one line of the head), or a shorter one that is a line of the head word for word.
 * 2026-12-26 review: the writer copied the head (given to it in a note) into its own text in 7 answers.
 */
function copiesHead(u: string, ix: HeadIndex): boolean {
  const w = wordsOf(u);
  // a two-word list line ("- Quillon: 19") counts when it is a line of the head word for word (2026-12-26: 17 of a head's
  // 25 "company: count" lines were listed again under it, because only lines of 3+ words were checked)
  const shortItem = w.length === 2 && /^\s*(?:[-*•]|\d+[.)])\s/.test(u) && /\d/.test(u.replace(CITE_RE, " "));
  const key = w.join(" ");
  // a sentence of the head word for word, even with no number or name after its first word (2026-12-26 eval: "SalesDuo did
  // not write down why, so the company's reason is not recorded" twice in one answer)
  if (w.length >= 6 && ix.lines.some((h) => h.key === key)) return true;
  if ((w.length < 3 && !shortItem) || !(/\d/.test(u.replace(CITE_RE, " ")) || hasName(u))) return false;
  const own = Array.from(new Set(w));
  return ix.lines.some((h) => h.key === key || (w.length >= 6 && own.filter((x) => h.words.has(x)).length >= 0.8 * own.length));
}

/** A heading that is one of the head's own ("**Profiles we sent, by product**" twice). */
function repeatsHeadTitle(u: string, ix: HeadIndex): boolean {
  if (!ix.titles.size) return false;
  const bold = /\*\*([^*\n]+)\*\*/.exec(u)?.[1];
  return ix.titles.has(wordsOf(u.replace(/:\s*$/, "")).join(" ")) || (!!bold && ix.titles.has(wordsOf(bold).join(" ")));
}

/** The answer without the lines that only say the head again: for text the gate never saw (a backup's line, the answer code put together). */
export function withoutHeadCopies(text: string, head: string): string {
  if (!head.trim() || !text.trim()) return text;
  const ix = headIndex(head);
  const GONE = "\u0000"; // a whole line that was left out, so its heading can go with it
  let out = "";
  let label = "";
  let changed = false;
  for (const u of splitUnits(text, true).units) {
    const copy = !!u.trim() && !/^\s*\|/.test(u) && (HEADING.test(u) ? repeatsHeadTitle(u, ix) : copiesHead(u, ix));
    if (!copy) {
      out += label && u.trim() ? label + u.replace(/^\s+/, "") : u;
      label = "";
      continue;
    }
    changed = true;
    // the rest of a bullet keeps the bullet's start
    label = u.endsWith("\n") ? "" : (/^\s*[-*]\s+(?:\*\*[^*\n]+\*\*:?\s*)?/.exec(u)?.[0] ?? "");
    if (u.endsWith("\n")) out += out && !out.endsWith("\n") ? "\n" : `${GONE}\n`;
  }
  if (!changed) return text;
  // a heading whose own lines all went, or with nothing at all under it, goes too
  const lines = out.split("\n");
  const isHeading = (l: string) => !!l.trim() && l !== GONE && /^\s*(?:#{1,4}\s.*|\*\*[^*]+\*\*:?|[^.!?|]*:)\s*$/.test(l);
  const kept = lines.filter((l, i) => {
    if (l === GONE) return false;
    if (!isHeading(l)) return true;
    let j = i + 1;
    let gone = false;
    for (; j < lines.length && lines[j] === GONE; j++) gone = true;
    if (!lines.slice(j).some((x) => x.trim() && x !== GONE)) return false;
    return !(gone && (!lines[j].trim() || isHeading(lines[j])));
  });
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** An order word at the start of a clause of a note: "…: give the counts", "Do not say this", "…, never present it". */
const ORDER = new Set(["say", "give", "use", "name", "list", "write", "do", "dont", "never", "mention", "leave", "add", "explain", "show", "tell", "avoid", "present", "quote", "compare", "end", "begin", "cite", "copy", "describe", "treat", "lead", "include", "skip", "answer", "repeat", "keep", "put", "start", "go", "call", "offer", "make", "state", "talk", "pick", "follow"]);
const CLAUSE_WORD = new Set(["and", "or", "then", "but", "so", "also", "please", "just", "always"]);
interface NoteWord { w: string; order: boolean; content: boolean }

/** A writer note as words: numbers, names and quoted examples are content (an answer may share them); clause-start verbs are orders. */
function noteWords(note: string): NoteWord[] {
  const s = note.replace(CITE_RE, " ").replace(/\*\*/g, "").replace(/(\p{L})['’](\p{L})/gu, "$1$2");
  const quoted: Array<[number, number]> = [];
  for (const m of s.matchAll(/"[^"\n]*"|“[^”\n]*”/g)) quoted.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  // suggested lines for the answer ("things to do: show these skills on the résumé …", "for example: run the tool …") are
  // content too, up to the end of their sentence or bracket: an answer that uses them follows the note
  for (const m of s.matchAll(/\b(?:for example|for instance|e\.g\.|such as|things? to do\b[^:.]*:|to do\b[^:.]*:)/gi)) {
    const from = (m.index ?? 0) + m[0].length;
    const stop = s.slice(from).search(/\.(?:\s|$)|\)/);
    quoted.push([from - 1, stop < 0 ? s.length : from + stop]);
  }
  const out: NoteWord[] = [];
  let end = 0;
  for (const m of s.matchAll(/[\p{L}\p{N}]+(?:[.,]\p{N}+)*/gu)) {
    const at = m.index ?? 0;
    const raw = m[0];
    const w = raw.toLowerCase();
    const prev = out[out.length - 1];
    const clause = !prev || /[.:;,!?(]/.test(s.slice(end, at)) || CLAUSE_WORD.has(prev.w);
    const content = /^\d/.test(raw) || (!clause && /^\p{Lu}/u.test(raw) && raw !== "I") || quoted.some(([a, b]) => at > a && at < b);
    // "did not write down why" is a fact, "Do not say this" an order: only the clause's first word (or the one after "never")
    out.push({ w, order: !content && ORDER.has(w) && (clause || prev?.w === "never"), content });
    end = at + raw.length;
  }
  // "never present it": the word after "never" is an order too ("Do not say" is caught by its "do")
  for (let i = 0; i + 1 < out.length; i++) if (out[i].w === "never" && !out[i].content && ORDER.has(out[i + 1].w)) out[i].order = out[i + 1].order = true;
  return out;
}

/** The line shares a run of 6+ words of a note's instruction with it (not just its facts, names or numbers). */
function copiesNote(u: string, notes: NoteWord[][]): boolean {
  const w = wordsOf(u);
  if (w.length < 6) return false;
  for (const n of notes)
    for (let j = 0; j < n.length; j++) {
      if (n[j].content) continue;
      for (let i = 0; i < w.length; i++) {
        if (w[i] !== n[j].w || (i > 0 && j > 0 && w[i - 1] === n[j - 1].w && !n[j - 1].content)) continue; // only from the start of a run
        let k = 0;
        let order = false;
        while (i + k < w.length && j + k < n.length && !n[j + k].content && w[i + k] === n[j + k].w) {
          order ||= n[j + k].order;
          k++;
        }
        if (k >= 6 && order) return true;
      }
    }
  return false;
}

export function splitUnits(buffer: string, final = false): { units: string[]; rest: string } {
  const units: string[] = [];
  let rest = buffer;
  for (;;) {
    const nl = rest.indexOf("\n");
    SENTENCE_END.lastIndex = 0;
    const m = SENTENCE_END.exec(rest);
    const dot = m ? m.index + m[0].length : -1;
    const cut = nl >= 0 && (dot < 0 || nl + 1 <= dot) ? nl + 1 : dot;
    if (cut <= 0) break;
    units.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (final && rest) {
    units.push(rest);
    rest = "";
  }
  return { units, rest };
}

/** The reader sees tables and charts, not "evidence". */
const tidy = (t: string) =>
  t
    .replace(/\b(\d+(?:\.\d+)?)(?: to | ?[-–] ?)\1 LPA\b/g, "$1 LPA")
    .replace(/(?<![\w/.-])(20\d\d-\d\d-\d\d)(?![\w/-])/g, (d) => plainDate(d) ?? d) // "2026-12-02" → "2 Dec 2026" // "8 to 8 LPA"
    .replace(/\b(table|list) (?:provided |available |shown )?in (?:the )?(?:provided )?(?:evidence|data provided)\b/gi, "$1 below")
    .replace(/\b(?:the )?provided (?:evidence|data)\b/gi, "the data")
    .replace(/\bthe evidence\b/gi, "the data")
    // a column's short forms read out as words: "0 hired pct", "8 avg pay … lpa" (2026-12-26 review)
    .replace(/(?<![\w/.-])(\d+(?:\.\d+)?) ((?:[a-z]+ ){0,3}?)pct(?![\w/-])/g, (_m, n: string, w: string) => `${n}%${w ? ` ${w.trim()}` : ""}`)
    .replace(/(?<![\w/.-])([a-z]+) pct(?![\w/-])/g, "$1 share")
    .replace(/(?<![\w/.-])avg(?![\w/-])/g, "average")
    .replace(/(?<![\w/.-])Avg(?![\w/-])/g, "Average")
    .replace(/(?<![\w/.-])lpa(?![\w/-])/g, "LPA");

/** The data has no gender: a person is their name or "they", whatever the writer guessed from the name. */
export function noGender(t: string): string {
  const cap = (src: string, w: string) => (/^[A-Z]/.test(src) ? w[0].toUpperCase() + w.slice(1) : w);
  return t
    .replace(/\b(?:he or she|she or he|he\/she|she\/he)\b/gi, (m) => cap(m, "they"))
    .replace(/\b(he|she) (also |then |still |now |later )?(has|is|was|does|doesn't|hasn't|isn't|wasn't)\b/gi, (_m, p: string, mid: string | undefined, v: string) =>
      `${cap(p, "they")} ${mid ?? ""}${({ has: "have", is: "are", was: "were", does: "do", "doesn't": "don't", "hasn't": "haven't", "isn't": "aren't", "wasn't": "weren't" } as Record<string, string>)[v.toLowerCase()]}`)
    .replace(/\b(he|she)\b/gi, (m) => cap(m, "they"))
    .replace(/\b(himself|herself)\b/gi, (m) => cap(m, "themselves"))
    .replace(/\bhim\b/gi, (m) => cap(m, "them"))
    .replace(/\b(his|her)\b/gi, (m) => cap(m, "their"));
}

/** Our own review notes told as the company's: "our internal reviews show that the company often chose stronger candidates". */
const REVIEWS_AS_COMPANY = /\b(?:our|internal|shortlisting) (?:own |internal )?reviews?\b[^.]{0,90}\b(?:the )?compan(?:y|ies)\b[^.]{0,25}\b(?:chose|chooses?|preferred|prefers?|rejected|rejects?|noted|found|felt|said|wanted)\b/i;

export class AnswerGate {
  private buffer = "";
  private held = "";
  private started = false;
  private lastDropped = false;
  /** "*   **Zaggle:** " of a left-out sentence: the rest of that bullet still needs it. */
  private label = "";
  private inQuestions = false;
  /** A backup writer (not Gemini): every name it writes must be in the data. */
  strict = false;
  private shown = "";
  private inWhy = false;
  private readonly aboutToday: boolean;
  private readonly interviewsOnly: boolean;
  private readonly whyRejected: boolean;
  private readonly numbers: Set<number>;
  private readonly companyRounds: Set<string>;
  private readonly head: HeadIndex | null;
  private readonly notes: NoteWord[][];
  readonly dropped: string[] = [];
  readonly problems: string[] = [];
  /** The first sentence failed: stop and rewrite. */
  leadFailed = false;

  constructor(
    private readonly blocks: EvidenceBlock[],
    private readonly question: string,
    /** The second writing: a bad first sentence is dropped like any other instead of asking again. */
    private readonly lastTry = false,
    /** A first sentence made from the data itself, used when the writer's own one failed twice. */
    private readonly safeLead = "",
    /** The answer is one complete list of this many people: the first sentence may not give another number of people. */
    private readonly listSize?: number,
    /** What is shown above the writer's text (the code-written head) and what the writer was told (its notes): neither is said again. */
    extra: { head?: string; notes?: string[] } = {},
  ) {
    this.interviewsOnly = asksInterviewsOnly(question);
    this.whyRejected = asksWhyRejected(question);
    this.head = extra.head?.trim() ? headIndex(extra.head) : null;
    this.notes = (extra.notes ?? []).filter((n) => n.trim()).map(noteWords);
    this.numbers = evidenceNumbers(blocks);
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    this.aboutToday = /\btoday\b/i.test(question) || blocks.some((b) => `${b.title} ${b.describe}`.includes(plainDate(day) ?? day) || b.describe.includes(day) || b.rows.some((r) => Object.values(r).some((v) => String(v ?? "").startsWith(day))));
    this.companyRounds = new Set(blocks.filter((b) => b.describe.includes("REAL company interviews")).map((b) => b.id));
  }

  push(text: string): string {
    this.buffer += text;
    const out = this.drain(false);
    this.shown += out;
    return tidy(out);
  }

  end(): string {
    return tidy(this.drain(true));
  }

  private drain(final: boolean): string {
    if (this.leadFailed) return "";
    const { units, rest } = splitUnits(this.buffer, final);
    this.buffer = rest;
    let out = "";
    for (let u of units) {
      // a company's own online test is not an "internal" one
      const cites = citationIds(u);
      if (cites.length && cites.every((c) => this.companyRounds.has(c))) u = u.replace(/\binternal ((?:online )?(?:assessments?|tests?|rounds?))\b/gi, "$1");
      // a mistyped number ("3,35 people" for 335)
      u = u.replace(/(?<![\d.,])\d{1,3}(?:,\d+)+(?![\d.]*\d)/g, (m) => (/^\d{1,3}(?:,\d{2,3})*,\d{3}$/.test(m) || !this.numbers.has(Number(m.replace(/,/g, ""))) ? m : Number(m.replace(/,/g, "")).toLocaleString("en-IN")));
      u = withoutWrongRounds(rightNames(noGender(u), this.blocks, this.question), this.blocks);
      // "13 people cleared TR2 today": the count is of all time, nothing in the data is about today
      if (!this.aboutToday && !this.inQuestions && /\d/.test(u)) u = u.replace(/^(\W*)Today, (\W*)(\w)/, (_m, a: string, b: string, c: string) => `${a}${b}${c.toUpperCase()}`).replace(/ today(?=[\s.,;:*[]|$)/gi, "");
      if (!u.trim()) {
        if (this.held) this.held += u;
        else if (this.started) out += u;
        continue;
      }
      if (/^\s*\|/.test(u)) continue; // tables are drawn from the database, never typed by the model
      // an instruction to the writer copied into the answer, or the mark of an empty block given as a value (2026-12-26 review)
      if (NOTE_LEAK.test(u) || NOTHING_FOUND.test(u) || (this.notes.length && copiesNote(u, this.notes))) {
        this.dropped.push(u.trim());
        continue;
      }
      // the head (written by code above this text) said again: a heading of its own is never held, a copied line is left out
      if (this.head && (HEADING.test(u) ? repeatsHeadTitle(u, this.head) : copiesHead(u, this.head))) {
        this.dropped.push(u.trim());
        if (HEADING.test(u)) continue;
        const bullet = /^\s*[-*]\s+(?:\*\*[^*\n]+\*\*:?\s*)?/.exec(u)?.[0];
        if (u.endsWith("\n")) this.label = "";
        else if (bullet) this.label = bullet;
        if (u.endsWith("\n") && out && !out.endsWith("\n")) out += "\n";
        continue;
      }
      const askNext = /^\W*you could ask next\W*$/i.test(u); // also without ** around it
      if (askNext || (HEADING.test(u) && !/\d/.test(u.replace(/\bTR\d\b/g, "")))) {
        // a label left without a line under it goes when the next label comes
        if (/^\s*\*\*[^*]+\*\*:?\s*$/.test(this.held) && /^\s*(?:\*\*|\W*you could)/i.test(u)) this.held = "";
        // "The data suggests these likely reasons:" promises reasons nobody recorded
        if (this.whyRejected && !askNext && GUESS.test(u)) u = "**What the data shows**\n";
        if (askNext) {
          this.inQuestions = true;
          this.held += "**You could ask next**\n";
          continue;
        }
        this.held += u;
        if (/could ask next/i.test(u)) this.inQuestions = true;
        this.inWhy = /^\W*why\b/i.test(u);
        continue;
      }
      // everyone is named right here, so there is no other list to look at
      if (this.started && this.listSize && this.listSize <= 30 && /^\W*(?:the )?full list is in the table below\b[^.]*\.?\s*$/i.test(u)) continue;
      // a suggested question states no facts: one with a figure in it is left out; and questions alone are no answer, unless
      // the code-written head above is the answer (2026-12-26: the writer only said the head again, so its questions went and
      // the answer got a "Here is what the data shows" line put together by code in their place)
      if (this.inQuestions && ((!this.started && !this.head) || /\d{2,}|%/.test(u.replace(/\b20\d\d\b/g, "")))) {
        this.dropped.push(u.trim());
        continue;
      }
      // a reason needs its source: "companies reject quickly when core skills are weak" is a guess, however sure it sounds (2026-12-14)
      if (this.inWhy && !this.inQuestions && !citationIds(u).length && !NO_REASON.test(u)) {
        this.dropped.push(u.trim());
        this.problems.push("a reason without a source");
        this.lastDropped = true;
        continue;
      }
      if (this.whyRejected && !this.inQuestions && GUESS.test(u)) {
        this.dropped.push(u.trim());
        this.lastDropped = true;
        continue;
      }
      if (!this.inQuestions && this.started && REVIEWS_AS_COMPANY.test(u)) {
        this.dropped.push(u.trim());
        this.lastDropped = true;
        continue;
      }
      // asked about company interviews: our own exams don't belong in the answer
      if (this.interviewsOnly && OWN_EXAMS.test(u)) {
        this.dropped.push(u.trim());
        continue;
      }
      if (this.lastDropped && LEANS.test(u)) {
        this.dropped.push(u.trim());
        continue;
      }
      const other = notTheirs(u, this.blocks);
      if (other) {
        // a skill from somebody else's resume: the person stays, what was wrongly said about them goes
        this.problems.push(`${other.terms.join(", ")} is not in ${other.name}'s own text`);
        this.dropped.push(u.trim());
        // one word was searched and it is in this person's own text: that much is true
        if (!other.word || !this.started) continue;
        u = `${/^\s*[-*•]\s+/.exec(u)?.[0] ?? "* "}**${other.name}**: their documents mention ${other.word} [${other.id}].\n`;
      }
      const v = verifyAnswer(u, this.blocks, this.question);
      if (this.strict && !this.inQuestions) {
        const odd = unknownNames(u, this.blocks, this.question);
        if (odd.length) {
          v.ok = false;
          v.misbound.push(...odd);
        }
      }
      const said = !this.started && this.listSize ? /(?<![\w.])(\d+)\s+(?:[a-z-]+\s+){0,2}?(?:people|persons|candidates|students)\b/i.exec(wordsToDigits(u)) : null;
      if (said && Number(said[1]) !== this.listSize) {
        v.ok = false;
        v.misbound.push(`${said[1]} people (the list has ${this.listSize} people${(this.listSize ?? 0) <= 30 ? ": name all of them" : ""})`);
      }
      this.lastDropped = !v.ok;
      if (!v.ok) {
        const why = [...v.unsupported.map((n) => `${n} is not in the evidence`), ...v.misbound, ...v.badCitations.map((c) => `[${c}] does not exist`)];
        this.problems.push(...why);
        if (!this.started && !this.lastTry) {
          this.leadFailed = true;
          return "";
        }
        this.dropped.push(u.trim());
        const bullet = /^\s*[-*]\s+(?:\*\*[^*\n]+\*\*:?\s*)?/.exec(u)?.[0];
        if (u.endsWith("\n")) this.label = "";
        else if (bullet) this.label = bullet;
        if (!this.started && this.safeLead) {
          out += `${this.safeLead}\n\n`;
          this.held = "";
          this.started = true;
        }
        if (u.endsWith("\n") && out && !out.endsWith("\n")) out += "\n";
        continue;
      }
      // the same remark twice ("17 … where no mentor is recorded. Keep in mind: for 17 more, no mentor is recorded.")
      const again = /^\W*keep in mind\W*\s*for (\d+) more\b/i.exec(u)?.[1];
      if (again && new RegExp(`(?<![\\d.])${again}\\b[^.]{0,60}\\brecorded`, "i").test(this.shown + out)) continue;
      out += this.held + this.label + u;
      this.label = "";
      this.held = "";
      this.started = true;
    }
    return out;
  }
}
