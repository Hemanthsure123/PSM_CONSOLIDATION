/**
 * "Ask the pool" — answer rules worked out by code from the data itself (2026-12-25), so they hold for every model:
 *  - a rate on fewer than 5 chances is not given as a percentage ("100%" was 2 of 2 on 14 Dec);
 *  - groups are compared with their sizes, and a small difference is called small ("71.61 vs 69.88" was put forward as THE
 *    finding on 14 Dec);
 *  - a "why" answer uses several kinds of evidence, not one.
 * Each rule becomes one plain note for the writer, naming the block and the exact values. Pure (selftested).
 * 2026-12-26: the notes are written as facts about the data, not orders: writers copied "give the counts, not a percentage"
 * and "Do not say this about any other row" into answers word for word, and a fact copied word for word is still true.
 */
import type { EvidenceBlock } from "./evidence";

/** The fewest chances a rate is given on. */
export const MIN_RATE_BASE = 5;
/** Under this share of the larger value, two averages are "about the same". */
const SMALL_GAP = 0.1;

const isNum = (v: unknown) => typeof v === "number" || (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v.trim()));
const num = (v: unknown) => Number(String(v ?? "").replace(/,/g, ""));
const RATE = /(?:_pct|_percent|_rate|^pct|^percent|^rate)$|^(?:pct|percent|rate)_/;
const AVG = /^(?:avg|average|median|mean)_/;
/** The count a rate is a share of: people, decisions, profiles … (the first one in the row). */
const BASE = /^(?:people(?:_with_a_decision)?|company_decisions|decisions|profiles(?:_sent)?|people_sent|sent|shares|applications|interviews|reviews|chances|total|n|count|different_people)$/;
const words = (c: string) => c.replace(/_/g, " ").replace(/\bpct\b/, "%").replace(/\blpa\b/, "LPA").trim();

/** The text column that names each row (group or person), if any. */
function labelColumn(b: EvidenceBlock): string | undefined {
  return b.columns.find((c) => c !== "uid" && b.rows.some((r) => r[c] !== null && r[c] !== undefined && !isNum(r[c])));
}

export function answerRules(blocks: EvidenceBlock[], question: string, hasRecipeNotes = false): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.error || b.rows.length < 2 || b.rows.length > 60) continue;
    const label = labelColumn(b);
    if (!label) continue;
    const base = b.columns.find((c) => BASE.test(c) && b.rows.every((r) => r[c] === null || isNum(r[c])));
    const rates = b.columns.filter((c) => RATE.test(c) && b.rows.some((r) => isNum(r[c])));
    // 1. rates on too few chances
    let fewSaid = false;
    if (base && rates.length) {
      const few = b.rows.filter((r) => isNum(r[base]) && num(r[base]) < MIN_RATE_BASE && rates.some((c) => isNum(r[c])));
      if (few.length) {
        const names = few.slice(0, 5).map((r) => `${String(r[label])} (${num(r[base])})`).join(", ");
        // "only … every other row has 5 or more": a writer once added a second, bigger row to the list (a row of 19; 2026-12-25)
        const rest = b.rows.length - few.length;
        const one = few.length === 1;
        // the block id after the first clause, not "In [E2], …" first: a fact copied word for word then still reads well
        out.push(`Only ${names}${few.length > 5 ? ` and ${few.length - 5} more` : ""} ${one ? "has" : "have"} fewer than ${MIN_RATE_BASE} ${words(base)} [${b.id}]: too few for a percentage or a comparison, so ${one ? "its result is a count" : "their results are counts"}${rest ? `; every other ${words(label)} has ${MIN_RATE_BASE} or more` : ""}.`);
        fewSaid = true;
      }
    }
    // 2. groups compared on an average: sizes first, and a small gap is small
    const avgs = b.columns.filter((c) => AVG.test(c) && b.rows.filter((r) => isNum(r[c])).length >= 2);
    if (avgs.length && b.rows.length <= 8 && label !== "name") {
      // kept as an order on purpose: as a plain fact ("Group sizes: …") writers stopped giving the sizes (2026-12-26 eval);
      // a copy of it is caught by the gate's NOTE_LEAK
      if (base) out.push(`When you compare the groups in [${b.id}], say each group's size: ${b.rows.map((r) => `${String(r[label])} ${num(r[base]).toLocaleString("en-IN")} ${words(base)}`).join(", ")}.`);
      // a group under 5 has averages that compare with nothing (2026-12-26: a 1-person group's 24-point gap was called small)
      const small = base ? b.rows.filter((r) => isNum(r[base]) && num(r[base]) < MIN_RATE_BASE) : [];
      if (small.length && !fewSaid)
        out.push(`Only ${small.slice(0, 5).map((r) => `${String(r[label])} (${num(r[base!])})`).join(", ")}${small.length > 5 ? ` and ${small.length - 5} more` : ""} ${small.length === 1 ? "has" : "have"} fewer than ${MIN_RATE_BASE} ${words(base!)} [${b.id}]: too few for ${small.length === 1 ? "its" : "their"} averages to be compared with the other groups.`);
      for (const c of avgs) {
        const vals = b.rows.filter((r) => isNum(r[c])).map((r) => ({ g: String(r[label]), v: num(r[c]), n: base && isNum(r[base]) ? num(r[base]) : Infinity }));
        // "about the same" only when every group compared is big enough to compare (2026-12-26: said of 38 vs 60, and next to a 1-person group)
        if (vals.length < 2 || vals.some((x) => x.n < MIN_RATE_BASE)) continue;
        const hi = vals.reduce((a, x) => (x.v > a.v ? x : a));
        const lo = vals.reduce((a, x) => (x.v < a.v ? x : a));
        if (hi.v <= 0) continue;
        const gap = (hi.v - lo.v) / hi.v;
        if (gap < SMALL_GAP) out.push(`The ${words(c)} is about the same in every group [${b.id}] (${hi.g} ${hi.v} vs ${lo.g} ${lo.v}): a gap that small explains little on its own, so it is not a reason.`);
      }
    }
  }
  // 4. "which companies hired …": a short list is named in full (the writer gave only the top one of 16, 2026-12-25)
  // plural only: "which company has the most …" wants the top one, and the full list read as clutter (2026-12-26)
  const asksList = /^\s*(?:which|what|list|name|show(?: me)?|give(?: me)?)\b[^?]{0,25}\b(?:companies|roles|colleges|tracks|mentors)\b/i.test(question);
  const first = blocks.find((b) => !b.error && b.rows.length);
  const what = first && labelColumn(first);
  if (!hasRecipeNotes && asksList && first && what && what !== "name" && first.rows.length >= 2 && first.rows.length <= 20) {
    out.push(`Name every ${words(what)} in [${first.id}] (${first.rows.length} rows) with its number, not only the top one.`);
  }
  // 3. a why answer: several kinds of evidence (a recipe says which ones itself)
  if (!hasRecipeNotes && /\bwhy\b|\breasons?\b|\bwhat (?:makes|separates)\b/i.test(question) && blocks.filter((b) => !b.error && b.rows.length).length >= 2) {
    out.push(`A why answer: use the different kinds of evidence the blocks give (where people are rejected, how groups differ, what our own reviews say), each with its block, and say what is not recorded. One real person from a block makes a good example.`);
  }
  return Array.from(new Set(out)).slice(0, 6);
}
