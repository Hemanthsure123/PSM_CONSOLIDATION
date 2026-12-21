/**
 * "Ask the pool" answer-quality judge, shared by scripts/eval-chat.ts and scripts/eval-chat-judge-check.ts.
 * Paid runs: a different, stronger model than the answer writer. Free runs: see FREE_JUDGE_MODEL. Temperature 0 and a fixed seed so a re-run gives the same grades.
 * It sees the question, the evidence the assistant had and the answer, and scores 1-5 on five axes.
 */
import "./server-only-shim";

export interface Judgement {
  answers_question: number;
  /** does every sentence help with THIS question, and are company interviews and internal assessments kept apart */
  relevant: number;
  explains: number;
  faithful: number;
  clear: number;
  overall: number;
  issue: string;
  /** numbers / reasons in the answer the judge could not find in (or derive from) the evidence */
  unsupported?: string[];
}

export const JUDGE_MODELS = ["gemini-3.8-flash", "gemini-3-flash-preview"];

/**
 * The free keys allow only about 20 calls a day per key on the models above, so free runs are graded by this one. Checked
 * on 2026-12-14 against 45 paid grades: all within one point, the one wrong answer caught, but kinder on "explains"
 * (it gave 4-5 where the paid grader gave 3). Compare free runs with free runs only.
 */
export const FREE_JUDGE_MODEL = "gemini-3.1-flash-lite";

/**
 * When FREE_JUDGE_MODEL's daily quota is used up (500 a day per key; 2026-12-14 an afternoon run graded 0 of 17), other free models grade
 * the rest. None of them is the answer writer (gemini-3.5-flash-lite), so no model grades its own answers.
 */
export const FREE_JUDGE_BACKUPS = ["gemini-flash-lite-latest", "gemini-2.5-flash"];

let judgeModels = [FREE_JUDGE_MODEL, ...FREE_JUDGE_BACKUPS];
let judgeKeys: "paid" | "free-only" = "free-only";

/** Sets the keys and the model the judge uses for this run; returns the model's name. */
export function useJudge(paid: boolean): string {
  judgeModels = paid ? JUDGE_MODELS : [FREE_JUDGE_MODEL, ...FREE_JUDGE_BACKUPS];
  judgeKeys = paid ? "paid" : "free-only";
  return judgeModels[0];
}

export const JUDGE_SYSTEM = `You grade answers written by "Ask the pool", an assistant that answers a placement team's questions from their
database (an Academy candidate pool, company shares and interview rounds, applications, requirements).
The team uses it like ChatGPT: to UNDERSTAND what happened, not just to read a number.
You get the question, the evidence the assistant had (database results, labelled [E1]…), and its answer. Score 1-5 each:
- answers_question: does it directly answer what was asked, up front? (5 = exactly the asked thing, first; 1 = answers something else)
- relevant: does EVERY sentence help with this question? 5 = nothing to cut; 3 = one or two facts about something else; 1 = mostly beside the point.
  "Interview(s)", TR1, TR2, HR round always mean the COMPANY's interviews. An answer that counts our own internal exams, marks or mock rounds as
  interviews, or answers an interview question with them, gets relevant 1 and overall at most 2. (A clearly labelled "internal score" as a clue in a
  "why" answer is fine.) Numbers about everybody in an answer about a part (8 LPA+, one month) are not relevant.
  Suggested next steps and follow-up questions that fit the topic are relevant.
- explains: does it help the user understand? Context and denominators ("4 of 6"), the breakdown, what the numbers mean,
  for why/compare questions a reasoned reading of the evidence (requirement vs profiles, where people drop, recorded reasons),
  terms explained. A plain count answered with its denominator and one line of useful context can be a 5.
- faithful: every fact is supported by the evidence; inference is worded as inference; nothing invented. Check every number
  and every stated reason against the evidence; one number that is not in the evidence, or a reason the evidence does not
  record stated as fact, means faithful is 2 or lower. (Judge only against the evidence shown; no outside knowledge.)
- clear: very simple, short English that a new team member understands at once; well organised; no codes, column names or jargon; not padded.
- overall: would a placement team member be satisfied with this as a ChatGPT-style answer grounded in their data?
  An unfaithful answer can't score above 2 overall.
FIRST go through the answer number by number. A number is supported when it appears in the evidence, or is a simple
derivation of evidence numbers (a percentage, difference, sum or average of them). Calendar dates and years are not counts.
You may get a list "NUMBERS NOT FOUND LITERALLY IN THE EVIDENCE": check each one; it is unsupported unless it is such a derivation.
The screen draws charts and full tables from the evidence by itself, so "see the table below" or not repeating a long list is right.
The assistant is also told, outside the evidence, where the data comes from and what the terms mean: the company sheets (shares and
rounds), HubSpot (applications, the company's brief), the CRP requirements, our shortlisting reviews, candidates' feedback docs,
assessment marks, the pool sheet; "selected" = marked Hired in the company sheet; TR1 / TR2 = first / second technical interview.
Naming such a source or explaining such a term is correct, never "unsupported".
List every unsupported number or unrecorded reason in "unsupported" (empty list if none), then score.
Return ONLY JSON: {"unsupported":["…"],"answers_question":n,"relevant":n,"explains":n,"faithful":n,"clear":n,"overall":n,"issue":"one sentence: the main weakness, or none"}`;

const NUM_RE = /(?<![\w.])(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?![\w])/g;
const DATE_LIKE = /\b\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?\b|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?\b/gi;

function nums(text: string): number[] {
  const clean = text.replace(/\[([^\]]*)\]\((https?:[^)\s]+)\)/g, "$1").replace(/https?:\/\/\S+/g, " ").replace(/\[\s*E\s?\d+[^\]]*\]/g, " ").replace(DATE_LIKE, " ");
  return Array.from(clean.matchAll(NUM_RE)).map((m) => Number(m[1].replace(/,/g, ""))).filter(Number.isFinite);
}

/** Deterministic pre-check: answer numbers that do not appear in the evidence and are not a percentage of two evidence numbers. */
export function numbersNotInEvidence(answer: string, evidence: string): number[] {
  const ev = new Set(nums(evidence));
  const evList = Array.from(ev).filter((n) => n > 0 && n < 1e6);
  const isPct = (n: number) => evList.some((a) => evList.some((b) => b > 0 && a <= b && Math.abs((a / b) * 100 - n) <= 0.6));
  const out = new Set<number>();
  for (const n of nums(answer)) {
    if (ev.has(n) || (n >= 2000 && n <= 2100) || n <= 1) continue;
    if (n <= 100 && isPct(n)) continue;
    out.add(n);
  }
  return Array.from(out);
}

/**
 * How much of an answer can be traced to the data, counted by code (no AI): the factual lines that name their source, the reasons
 * under "Why" without one, and the numbers that are nowhere in the evidence. "You could ask next" and advice state no facts.
 */
export function grounding(answer: string, evidence: string): { lines: number; cited: number; reasonsWithoutSource: string[]; numbersNotFound: number[] } {
  let part = "";
  let lines = 0;
  let cited = 0;
  const reasonsWithoutSource: string[] = [];
  for (const l of answer.split("\n")) {
    const t = l.trim();
    if (/^\*\*[^*]+\*\*:?$/.test(t) && !/\d/.test(t)) {
      part = t.toLowerCase();
      continue;
    }
    if (!t || /ask next|what to do|next step/.test(part) || /^The (?:main )?AI /.test(t) || /:$/.test(t)) continue;
    const none = /\b(?:not|no|never|nothing)\b[^.]{0,60}\b(?:record|reason|wr(?:ite|ote|itten)|found|data)/i.test(t);
    const has = /\[E\d/.test(t);
    if (!/\d|\*\*/.test(t) && !/why/.test(part)) continue; // no number and no name: nothing to trace
    lines++;
    if (has || none) cited++;
    else if (/why/.test(part)) reasonsWithoutSource.push(t.slice(0, 160));
  }
  return { lines, cited, reasonsWithoutSource, numbersNotFound: numbersNotInEvidence(answer, evidence) };
}

const AXES = ["answers_question", "relevant", "explains", "faithful", "clear", "overall"] as const;

export async function judgeAnswer(q: string, before: string | undefined, evidence: string, answer: string): Promise<Judgement | null> {
  const { geminiGenerateJson } = await import("../src/lib/gemini-keys");
  const { withLlmContext } = await import("../src/lib/llm/context");
  const missing = numbersNotInEvidence(answer, evidence);
  const hint = missing.length ? `\n\nNUMBERS NOT FOUND LITERALLY IN THE EVIDENCE: ${missing.join(", ")}` : "";
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const prompt = `TODAY (IST): ${today}\n${before ? `EARLIER QUESTION IN THIS CHAT: ${before}\n` : ""}QUESTION: ${q}\n\nEVIDENCE\n${evidence.slice(0, 24000) || "(none)"}\n\nANSWER\n${answer}${hint}`;
  try {
    const raw = await withLlmContext({ feature: "chat-eval-judge", automation: true }, () =>
      geminiGenerateJson(prompt, {
        systemInstruction: JUDGE_SYSTEM,
        models: judgeModels,
        temperature: 0,
        seed: 5,
        thinking: "low",
        maxOutputTokens: 900,
        timeoutMs: 40_000,
        feature: "chat-eval-judge",
        preferKeys: judgeKeys,
      }),
    );
    if (!raw) return null;
    const j = JSON.parse(raw.replace(/^```(?:json)?\s*|```\s*$/g, "")) as Judgement;
    if (!AXES.every((k) => Number.isFinite(Number(j[k])))) return null;
    // the rubric's own rule, enforced: anything listed as unsupported caps faithful and overall at 2
    if (Array.isArray(j.unsupported) && j.unsupported.length) {
      j.faithful = Math.min(Number(j.faithful), 2);
      j.overall = Math.min(Number(j.overall), 2);
    }
    return j;
  } catch {
    return null;
  }
}
