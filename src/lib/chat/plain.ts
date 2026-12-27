import { headerWords, plainLabel } from "./words";

/**
 * "Ask the pool" V1 — short forms explained the first time an answer uses them, by code, so a new team member can read
 * any answer whatever model wrote it: "TR1" → "TR1 (the company's first technical interview)". Only words with one fixed
 * meaning here; no numbers are added. Each answer explains each word once. Pure (selftested).
 */

const TERMS: Array<{ re: RegExp; say: string; done: RegExp }> = [
  { re: /\bTR ?-?1\b(?! ?\()/, say: "the company's first technical interview", done: /first technical/i },
  { re: /\bTR ?-?2\b(?! ?\()/, say: "the company's second technical interview", done: /second technical/i },
  { re: /\bMR\b(?! ?\()/, say: "managerial round", done: /managerial/i },
  { re: /\bOA\b(?! ?\()/, say: "the company's online test", done: /online (?:test|assessment)/i },
  { re: /\bCTC\b(?! ?\()/, say: "the yearly pay of the role", done: /yearly pay|cost to company/i },
  { re: /\bLPA\b\+?(?! ?\()/, say: "lakh rupees a year", done: /lakhs? (?:rupees )?(?:a|per) (?:year|annum)/i },
  { re: /\bno[- ]shows?\b(?! ?\()/i, say: "did not turn up", done: /did not (?:turn up|attend)|didn't (?:turn up|attend)/i },
];

/** Explains each short form once per answer. Call apply() on each piece of text in order. */
export class Explainer {
  private said = new Set<number>();
  private seen = "";

  apply(chunk: string): string {
    let out = chunk;
    TERMS.forEach((t, i) => {
      if (this.said.has(i)) return;
      // already explained by the writer, or inside a link / a person's bold name: leave it
      if (t.done.test(this.seen) || t.done.test(out)) {
        if (t.re.test(this.seen + out)) this.said.add(i);
        return;
      }
      const m = t.re.exec(out);
      if (!m) return;
      const before = out.slice(0, m.index);
      // not inside a link, a bold name or brackets, and not as a unit after a number ("17-20 CTC")
      const open = (before.match(/\(/g)?.length ?? 0) > (before.match(/\)/g)?.length ?? 0);
      if (open || /\[[^\]]*$/.test(before) || /\*\*[^*]*$/.test(before.replace(/\*\*[^*]*\*\*/g, "")) || (i === 4 && /\d\s*$/.test(before))) return;
      // our OWN rounds ("Edge 2.0 · TR-2 cleared", "Bucket A TR-1 Medium hire", "internal TR1") are not the company's (2026-12-25)
      if (i <= 1 && /\b(?:internal|edge(?: [12]\.0)?|bucket [a-e]|our own|mock|academy stage|internal assessment stage)\b[^.\n]{0,40}$/i.test(before)) return;
      // … or named right after it ("cleared the TR-2 round in Bucket A", 2026-12-26)
      if (i <= 1 && /^[^.\n?]{0,30}\b(?:in|at|of) (?:bucket [a-e]|edge(?: [12]\.0)?|our own|internal)\b/i.test(out.slice(m.index + m[0].length))) return;
      out = `${before}${m[0]} (${t.say})${out.slice(m.index + m[0].length)}`;
      this.said.add(i);
    });
    this.seen += out;
    return out;
  }
}

/** A later part of the same answer: short forms already explained above lose their explanation. Pure. */
export function withoutRepeats(text: string, above: string): string {
  let out = text;
  for (const t of TERMS) if (t.done.test(above)) out = out.split(` (${t.say})`).join("");
  return out;
}

/** Codes and column names that must never reach a person ("in_process", "count_distinct", "uid"). */
const CODE = /(?<![\w/.#=?&-])([a-z]+(?:_[a-z0-9]+)+|uid|count_distinct)(?![\w/.(-])/g;
const URLISH = /(\]\([^)]*\)|https?:\/\/\S+|`[^`]*`)/;

/** A database code in plain words: "in_process" → "in company rounds", "shared_month" → "month sent". Pure. */
export function plainCodes(text: string): string {
  // links and code spans keep their underscores
  return text
    .split(URLISH)
    .map((piece, i) =>
      i % 2
        ? piece
        : piece.replace(CODE, (code: string) => {
            if (code === "uid") return "user ID";
            if (code === "count_distinct") return "different";
            const label = plainLabel(code);
            const generic = code.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
            // short forms keep their capitals: "average role pay LPA", not "avg role pay lpa" (2026-12-27 leftover)
            return label !== generic && !/_/.test(label) ? label.toLowerCase() : headerWords(code);
          }),
    )
    .join("");
}
