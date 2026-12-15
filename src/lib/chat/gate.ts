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
import { citationIds, evidenceNumbers, notTheirs, rightNames, unknownNames, verifyAnswer, withoutWrongRounds, wordsToDigits } from "./verify";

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

/** "The companies did not write down why": saying that no reason is recorded needs no source. */
const NO_REASON = /\b(?:not|n't|no|never|nothing|without)\b[^.]{0,60}\b(?:record(?:ed|s)?|wr(?:ite|ote|itten)|reasons?|say|says|said|noted?|explain(?:ed)?|why|data)\b/i;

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
    .replace(/\bthe evidence\b/gi, "the data");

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
  ) {
    this.interviewsOnly = asksInterviewsOnly(question);
    this.whyRejected = asksWhyRejected(question);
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
      // a suggested question states no facts: one with a figure in it is left out; and questions alone are no answer
      if (this.inQuestions && (!this.started || /\d{2,}|%/.test(u.replace(/\b20\d\d\b/g, "")))) {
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
