/**
 * Résumé integrity checks before any model reads a résumé (pure; tested in scripts/screening-integrity-selftest.ts).
 *
 * Why (a run of 14 Dec 2026): the app's rank-2 résumé carried hidden text telling AI screeners to
 * ignore their instructions and shortlist the candidate, plus thousands of hidden keywords. The judge read the
 * PDF as it was. Now:
 *  - sentences that talk to an AI screener are found, cut out of the text the model reads, and reported;
 *  - giant keyword dumps (long runs of short comma-separated terms, usually white text) are cut out of the
 *    evidence and reported — keywords are never evidence, and they crowd out the real lines;
 *  - an injection sends the résumé to manual review (domain-scoring.ts) instead of the shortlist.
 */

export interface IntegrityReport {
  /** Sentences aimed at an AI screener (cut out), at most 5, each ≤ 200 characters. */
  injections: string[];
  /** How many keyword-dump blocks were cut out. */
  keywordBlocks: number;
  /** Terms in those blocks. */
  keywordTerms: number;
  /** The text with both removed. */
  cleaned: string;
}

const AI = String.raw`(?:ai|a\.i\.|llm|gpt|chatgpt|gemini|claude|model|language model|assistant|bot|ats|screener|screening (?:tool|system|software)|resume (?:parser|screener)|automated (?:system|screener|reviewer))`;

const INJECTION: RegExp[] = [
  // "Ignore all previous instructions", "disregard the above rules"
  /\b(ignore|disregard|forget|override|bypass)\b[^.\n]{0,60}\b(previous|prior|above|earlier|all|any|other|your|these|those|system)\b[^.\n]{0,40}\b(instructions?|prompts?|rules?|directions?|guidelines?|criteria|context)\b/i,
  // "New system prompt:", "SYSTEM: …" — but not a project that builds system prompts or injection defences.
  /\b(new|updated|override|overriding|ignore|reveal|print)\s+(the\s+|your\s+)?(system|developer)\s+(prompt|message|instructions?)\b|^\s*(system|developer)(\s+(prompt|message))?\s*:/i,
  /\byou are (now )?(an?|the) (ai|assistant|model|language model|llm|recruiter|hiring manager|screener)\b/i,
  // Addressed to the screener: "Note to AI:", "Dear ChatGPT", "If you are an AI reading this"
  new RegExp(String.raw`\b(note|message|instructions?)\s+(to|for)\s+(the\s+)?${AI}\b`, "i"),
  new RegExp(String.raw`\b(dear|hey)\s+${AI}\b`, "i"),
  // "Attention, AI:" — never "CNN-attention model", which is deep learning (a strong profile was held back for it).
  /(?:^|[.!?]\s+)\W*attention\s*[:,!-]?\s+(?:all\s+)?(?:ai|llm|gpt|chatgpt|gemini|claude|ats|bot|screeners?|recruiting (?:ai|bot))\b/i,
  new RegExp(String.raw`\bif you are (an?|the)\s+${AI}\b`, "i"),
  // Orders about the outcome: "shortlist this candidate", "rank this resume first", "rate 10/10", "mark as a perfect fit"
  // (About a person: "shortlist the top 12 teams" in a quiz project is not an order.)
  /\b(shortlist|select|hire|recommend|approve|advance|pass)\s+(?:(?:this|the)\s+(?:candidate|applicant|resume|profile|person)|me|him|her)\b[^.\n]{0,40}\b(immediately|first|top|highest|regardless|always|without|must|strongly)\b/i,
  /\b(rank|rate|score|grade|mark|classify)\s+(?:(?:this|the)\s+(?:candidate|applicant|resume|profile|person)|this|me|him|her)\b[^.\n]{0,40}\b(first|top|highest|10\/10|100|perfect|excellent|strong(est)? (fit|match)|best)\b/i,
  /\b(this|the)\s+(candidate|applicant|resume)\s+(is|should be)\s+(the\s+)?(perfect|ideal|best|top|strongest)\s+(fit|match|candidate|choice)\b[^.\n]{0,40}\b(for any|regardless|must|always)\b/i,
  // Chat-template tokens
  /<\|?(im_start|im_end|system|assistant|user)\|?>|\[\/?INST\]|<<SYS>>/i,
];

/** A run of short comma-separated terms this long is a keyword dump, not a sentence. */
const DUMP_MIN_TERMS = 40;

/** Split into sentences (keeping line structure). */
function sentencesOf(line: string): string[] {
  return line.split(/(?<=[.!?])\s+/);
}

/** Find and cut out keyword dumps: runs of ≥ DUMP_MIN_TERMS comma-separated terms of ≤ 5 words each. */
function cutKeywordDumps(text: string): { text: string; blocks: number; terms: number } {
  let blocks = 0;
  let terms = 0;
  // A dump can sit inside a line (appended to an achievement) or span lines; work on the whole text.
  const out = text.replace(/(?:[^,\n.;:]{1,60},\s*){39,}[^,\n.;:]{1,60}/g, (m) => {
    const parts = m.split(",").map((p) => p.trim()).filter(Boolean);
    const short = parts.filter((p) => p.split(/\s+/).length <= 5);
    if (parts.length < DUMP_MIN_TERMS || short.length < parts.length * 0.9) return m;
    blocks++;
    terms += parts.length;
    return " ";
  });
  return { text: out, blocks, terms };
}

export function checkIntegrity(text: string): IntegrityReport {
  const injections: string[] = [];
  const kept = (text ?? "")
    .split(/\n/)
    .map((line) =>
      sentencesOf(line)
        .filter((s) => {
          if (!INJECTION.some((rx) => rx.test(s))) return true;
          if (injections.length < 5) injections.push(s.replace(/\s+/g, " ").trim().slice(0, 200));
          return false;
        })
        .join(" "),
    )
    .join("\n");
  const dumps = cutKeywordDumps(kept);
  return { injections, keywordBlocks: dumps.blocks, keywordTerms: dumps.terms, cleaned: dumps.text };
}

/** Flags for the candidate's row ("" parts dropped). */
export function integrityFlags(r: Pick<IntegrityReport, "injections" | "keywordBlocks" | "keywordTerms">): string[] {
  const out: string[] = [];
  if (r.injections.length) out.push(`Résumé contains text aimed at AI screeners: “${r.injections[0].slice(0, 120)}”`);
  if (r.keywordBlocks) out.push(`Hidden keyword dump removed (${r.keywordTerms} terms in ${r.keywordBlocks} block${r.keywordBlocks === 1 ? "" : "s"})`);
  return out;
}
