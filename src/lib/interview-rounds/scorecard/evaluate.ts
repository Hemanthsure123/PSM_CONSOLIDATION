import "server-only";
import { SchemaType, type Schema } from "@google/generative-ai";
import { type ChainRequest, type ChainResult, runLlmChain } from "@/lib/llm-router";
import { BANNED, check, type EvalGroup, type EvalItem, type Evaluation } from "./check";
import type { Track } from "./tracks";
import { guessCandidateSpeaker, type IndexedWord, indexTranscript, locate, snapQuote, wordsBySpeaker } from "./transcript";

/**
 * Writes a technical-round scorecard from a Meet transcript, the way the hand-made Interview RSA
 * reports are written (the "Interview Scorecard Method" guide):
 *  1. a model writes the evaluation (Gemini first, then OpenAI, then Mistral: runLlmChain rotates
 *     keys and falls back on rate limits; a second, Gemini-free chain runs if the first fails);
 *  2. the checker (a port of rsa.py) lists problems and the model fixes them, up to 3 rounds;
 *  3. a deterministic repair settles whatever is left (a quote snapped to the transcript's exact
 *     words, or the item dropped; weights re-balanced; blocked words replaced), so a report is
 *     always produced;
 *  4. a second reader (OpenAI first) compares every sentence with the transcript and corrects it.
 * Only the transcript is used: no resume, no earlier rounds.
 */

export interface EvaluateInput {
  transcript: string;
  candidate: string;
  round: string;
  date: string;
  track: Track;
  links: { transcript: string; recording: string };
}

export interface EvaluateResult {
  ev: Evaluation;
  /** Problems the checker still reports after repair (normally none). */
  problems: string[];
  /** Which model wrote it, and whether the second reader ran. */
  model: string;
  secondReader: boolean;
}

/** Every provider failed (rate limits everywhere): the caller retries later. */
export class ModelsBusyError extends Error {}

const FEATURE = "interview_scorecard";
const PRIMARY_CHAIN =
  "gemini:gemini-3.8-flash,gemini:gemini-3.5-flash,gemini:gemini-2.5-flash,openai:gpt-5.4-mini,mistral:codestral-latest,mistral:ministral-14b-latest";
/** No Gemini tier: runLlmChain goes straight to these (used when Gemini failed for a reason other than rate limits). */
const BACKUP_CHAIN = "openai:gpt-5.4-mini,openai:gpt-5.5,mistral:codestral-latest,mistral:ministral-14b-latest";
const READER_CHAIN = "openai:gpt-5.4-mini,openai:gpt-5.5,mistral:codestral-latest";

const chains = (first: string) => [...new Set([first, process.env.INTERVIEW_REPORT_LLM_CHAIN?.trim() || PRIMARY_CHAIN, BACKUP_CHAIN])];

const S = (description?: string): Schema => ({ type: SchemaType.STRING, ...(description ? { description } : {}) }) as Schema;
const N = (description?: string): Schema => ({ type: SchemaType.NUMBER, ...(description ? { description } : {}) }) as Schema;
const obj = (properties: Record<string, Schema>): Schema => ({ type: SchemaType.OBJECT, properties, required: Object.keys(properties) }) as Schema;
const arr = (items: Schema): Schema => ({ type: SchemaType.ARRAY, items }) as Schema;

const ITEM = obj({
  topic: S("Short topic name, e.g. 'Reverse a linked list'"),
  weight: N("Whole number; the topic weights inside a section add up to 100"),
  rating: N("1 to 10 in steps of 0.5"),
  asked: S("What was asked, in plain words"),
  asked_quote: S("The interviewer's exact words of the question, or '' if not captured"),
  no_question_reason: S("'' when asked_quote is given; else why (e.g. 'Seen across the call')"),
  answered: S("What the candidate said, in plain words"),
  quote: S("The candidate's exact words, copied from the transcript"),
  well: S("What went well"),
  improve: S("What to improve"),
});
const POINT = obj({ topic: S(), text: S() });
const EVAL_PROPS = {
  speaker: S("The candidate's speaker label exactly as in the transcript"),
  interviewer: S("The interviewer's speaker label(s) exactly as in the transcript"),
  summary: S("5 to 8 plain sentences"),
  highlight: S("Leave empty"),
  meeting_points: arr(obj({ topic: S(), text: S(), quote: S() })),
  groups: arr(obj({ name: S("A section name, exactly as given"), items: arr(ITEM) })),
  select: arr(POINT),
  concerns: arr(POINT),
  focus: arr(S()),
  verdict_text: S("2 or 3 sentences"),
};
const EVAL_SCHEMA = obj(EVAL_PROPS);
const READER_SCHEMA = obj({ ...EVAL_PROPS, changes: arr(S("One change made, in a few words")) });

function rules(track: Track): string {
  const sections = track.sections.map((s, i) => `${i + 1}. "${s.name}" (${s.weight}%): ${s.about}`).join("\n");
  return `You write the evaluation behind a ${track.kind ?? "technical interview"} scorecard ("Weighted Rejection and Selection Analysis") for ${track.company}, role ${track.role}, from a Google Meet transcript. Return only JSON in the given shape.

SECTIONS (fixed for every candidate; use these names exactly, in this order, one group each):
${sections}

FAIR REPORT RULES
- Use only the transcript. No resume, no earlier rounds, no guesses.
- Coding may have been done on screen: you cannot see the code. Judge coding only from what was said aloud (the approach, the steps explained, the interviewer's reactions and hints). Never say code ran, passed or failed unless someone said so.
- One item per topic that was actually asked, in the section it belongs to. A section with no questions gets an empty items list. Never invent a topic and never mark the candidate down for something not asked.
- quote: the candidate's own words, copied word for word from the transcript (5 to 25 words; join two pieces with "…" if needed). asked_quote: the interviewer's own words of the question, word for word. If the question wasn't captured, asked_quote = "" and no_question_reason says why; for a whole-call item such as communication, no_question_reason = "Seen across the call" (it still needs a candidate quote).
- Judge at fresher / junior level: the right idea in rough wording is Good; an honest "I don't know" is not a fault by itself; the transcript is auto-captioned, so never mark down odd words that are caption mistakes; a question that was itself unclear is not the candidate's misreading.
- The same quality of answer gets the same rating, whoever the candidate is.
- Never add times, numbers or meanings the transcript does not state.

SCORING
- rating: 1 to 10 in steps of 0.5 (8.5+ Very good, 7.5 Good, 6.5 Fair, 5.5 Basic, below 5.5 Needs work). Rate each topic on its own; never adjust ratings to reach a verdict.
- weight: inside each section, whole numbers adding up to exactly 100, following how much time and how many questions each topic got.
- select: 2 to 4 points for selection, each on a topic rated 7 or above (topic = that item's exact topic name). concerns: 1 to 4 points against selection, each on a topic rated 7 or below.
- focus: 3 to 5 short items on what to work on next.

WRITING
- Plain, short sentences in simple English, no jargon. Use the candidate's first name; never he, she, him, his, her or hers.
- Never use these words: delve, leverage, robust, seamless, showcase, testament, holistic, commendable, adept, rubric, methodology, scoring.
- summary: 5 to 8 plain sentences on how the interview went. verdict_text: 2 or 3 sentences. Write nothing about how the report was made.
- highlight: "". meeting_points: [] unless the interviewer shared a result or next steps (then 1 to 3 points with exact quotes).
- asked / answered / well / improve: one or two sentences each.
- speaker: the candidate's label exactly as in the transcript. interviewer: the interviewer's label(s), joined with ", ".`;
}

function header(input: EvaluateInput, idx: IndexedWord[], likely: string | null): string {
  const counts = [...wordsBySpeaker(idx).entries()].sort((a, b) => b[1] - a[1]);
  return [
    `Candidate (name in our sheet): ${input.candidate}`,
    `Company: ${input.track.company} · Role: ${input.track.role} · Round: ${input.round} · Interview date: ${input.date}`,
    `Speakers in the transcript (words spoken): ${counts.map(([s, n]) => `"${s}" (${n})`).join(", ") || "not labelled"}`,
    likely ? `Most likely the candidate: "${likely}"` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function callModels(req: Omit<ChainRequest, "chain">, order: string[]): Promise<Extract<ChainResult, { ok: true }>> {
  const errors: string[] = [];
  for (const chain of order) {
    const res = await runLlmChain({ ...req, chain });
    if (res.ok) return res;
    errors.push(res.error.slice(0, 200));
  }
  throw new ModelsBusyError(errors.join(" | "));
}

const str = (v: unknown, max = 2000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" ? v : Number(String(v ?? "").trim()));
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** The model's JSON as an Evaluation on the track's fixed sections. */
export function normalize(raw: unknown, input: EvaluateInput, speakers: string[], likely: string | null): Evaluation {
  const r = (raw ?? {}) as Record<string, unknown>;
  const rawGroups = Array.isArray(r.groups) ? (r.groups as Record<string, unknown>[]) : [];
  const byName = new Map<string, EvalItem[]>();
  const sectionFor = (name: string) => {
    const n = norm(name);
    const exact = input.track.sections.find((s) => norm(s.name) === n);
    if (exact) return exact.name;
    const first = n.split(" ")[0];
    return input.track.sections.find((s) => first && norm(s.name).includes(first))?.name ?? null;
  };
  for (const g of rawGroups) {
    const section = sectionFor(str(g?.name, 200));
    if (!section) continue;
    const items = (Array.isArray(g.items) ? (g.items as Record<string, unknown>[]) : []).map(
      (it, i): EvalItem => ({
        topic: str(it?.topic, 120) || `Topic ${i + 1}`,
        weight: num(it?.weight),
        rating: num(it?.rating),
        asked: str(it?.asked),
        asked_quote: str(it?.asked_quote, 1000) || undefined,
        no_question_reason: str(it?.no_question_reason, 300) || undefined,
        answered: str(it?.answered),
        quote: str(it?.quote, 1000),
        well: str(it?.well) || undefined,
        improve: str(it?.improve) || undefined,
      }),
    );
    byName.set(section, [...(byName.get(section) ?? []), ...items]);
  }
  const groups: EvalGroup[] = input.track.sections.map((s) => ({ name: s.name, weight: s.weight, items: byName.get(s.name) ?? [] }));
  const points = (v: unknown) =>
    (Array.isArray(v) ? (v as Record<string, unknown>[]) : []).map((x) => ({ topic: str(x?.topic, 120), text: str(x?.text) })).filter((x) => x.topic && x.text);
  const said = str(r.speaker, 120);
  const speaker = speakers.includes(said) ? said : (likely ?? said);
  return {
    track: input.track.key,
    candidate: input.candidate,
    speaker,
    company: input.track.company,
    round: input.round,
    role: input.track.role,
    date: input.date,
    interviewer: str(r.interviewer, 200) || undefined,
    summary: str(r.summary, 3000),
    highlight: str(r.highlight, 500) || undefined,
    meeting_points: (Array.isArray(r.meeting_points) ? (r.meeting_points as Record<string, unknown>[]) : [])
      .map((x) => ({ topic: str(x?.topic, 120), text: str(x?.text), quote: str(x?.quote, 1000) }))
      .filter((x) => x.topic && x.text && x.quote),
    groups,
    select: points(r.select),
    concerns: points(r.concerns),
    focus: (Array.isArray(r.focus) ? r.focus : []).map((x) => str(x, 400)).filter(Boolean),
    verdict_text: str(r.verdict_text, 1500),
    links: input.links,
  };
}

/** The evaluation as the model sees it (no computed fields). */
function forModel(ev: Evaluation): Record<string, unknown> {
  return {
    speaker: ev.speaker,
    interviewer: ev.interviewer ?? "",
    summary: ev.summary,
    highlight: ev.highlight ?? "",
    meeting_points: (ev.meeting_points ?? []).map(({ topic, text, quote }) => ({ topic, text, quote })),
    groups: ev.groups.map((g) => ({
      name: g.name,
      items: g.items.map((i) => ({
        topic: i.topic,
        weight: i.weight,
        rating: i.rating,
        asked: i.asked,
        asked_quote: i.asked_quote ?? "",
        no_question_reason: i.no_question_reason ?? "",
        answered: i.answered,
        quote: i.quote,
        well: i.well ?? "",
        improve: i.improve ?? "",
      })),
    })),
    select: ev.select,
    concerns: ev.concerns,
    focus: ev.focus,
    verdict_text: ev.verdict_text,
  };
}

const LOWER_AFTER_HER = /^(?:\s+(?:to|in|on|at|for|with|about|from|by|and|or|but|that|again|later|now|if|when|as|so)\b|\s*[.,;:!?)]|\s*$)/i;

/** Blocked words out of one sentence (the candidate's first name instead of he / she). */
export function cleanWords(text: string, first: string): string {
  const swap: Record<string, string> = {
    delve: "look",
    robust: "strong",
    testament: "sign",
    rubric: "criteria",
    scoring: "marking",
    commendable: "good",
    adept: "skilled",
  };
  return text.replace(BANNED, (w, _g, offset: number, all: string) => {
    const lw = w.toLowerCase();
    if (lw === "he" || lw === "she" || lw === "him") return first;
    if (lw === "his" || lw === "hers") return `${first}'s`;
    if (lw === "her") return LOWER_AFTER_HER.test(all.slice(offset + w.length)) ? first : `${first}'s`;
    if (lw.startsWith("leverag")) return lw.endsWith("ing") ? "using" : lw.endsWith("ed") ? "used" : "use";
    if (lw.startsWith("seamless")) return lw.endsWith("ly") ? "smoothly" : "smooth";
    if (lw.startsWith("showcas")) return lw.endsWith("ing") ? "showing" : lw.endsWith("ed") ? "showed" : "show";
    if (lw.startsWith("methodolog")) return lw.endsWith("ies") ? "methods" : "method";
    if (lw.startsWith("holistic")) return lw.endsWith("ally") ? "overall" : "overall";
    if (lw === "ai-generated") return "";
    return swap[lw] ?? w;
  });
}

function rebalance(items: EvalItem[]): void {
  if (!items.length) return;
  const sum = items.reduce((s, i) => s + (Number.isFinite(i.weight) && i.weight > 0 ? i.weight : 0), 0);
  for (const i of items) i.weight = sum > 0 ? Math.max(0, Math.round(((Number.isFinite(i.weight) && i.weight > 0 ? i.weight : 0) * 100) / sum)) : Math.floor(100 / items.length);
  if (items.every((i) => i.weight === 0)) for (const i of items) i.weight = Math.floor(100 / items.length);
  const diff = 100 - items.reduce((s, i) => s + i.weight, 0);
  const top = items.reduce((a, b) => (b.weight > a.weight ? b : a));
  top.weight += diff;
}

/** Settles every problem the checker can report, so a report can always be built. */
export function repair(ev: Evaluation, idx: IndexedWord[]): Evaluation {
  const first = ev.candidate.split(/\s+/)[0] || ev.candidate;
  const isCandidate = (s: string | null) => s === null || s === ev.speaker;
  for (const g of ev.groups) {
    g.items = g.items.filter((it) => {
      if (!Number.isFinite(it.rating)) return false;
      it.rating = Math.min(10, Math.max(1, Math.round(it.rating * 2) / 2));
      const hit = locate(it.quote, idx);
      if (!hit || [...hit.speakers].some((s) => !isCandidate(s))) {
        const snapped = snapQuote(it.quote, idx, isCandidate);
        if (!snapped) return false;
        it.quote = snapped;
      }
      if (it.asked_quote) {
        const h = locate(it.asked_quote, idx);
        if (!h || h.speakers.has(ev.speaker)) {
          const snapped = snapQuote(it.asked_quote, idx, (s) => s !== ev.speaker);
          if (snapped) it.asked_quote = snapped;
          else {
            delete it.asked_quote;
            it.no_question_reason = "The question was not captured clearly in the transcript";
          }
        }
      }
      if (!it.asked_quote && !it.no_question_reason) it.no_question_reason = "Seen across the call";
      if (!it.asked) it.asked = "Not captured in the transcript.";
      if (!it.answered) it.answered = "See the quote.";
      return true;
    });
    if (g.items.reduce((s, i) => s + i.weight, 0) !== 100 || g.items.some((i) => !Number.isInteger(i.weight))) rebalance(g.items);
  }
  ev.meeting_points = (ev.meeting_points ?? []).filter((x) => {
    if (locate(x.quote, idx)) return true;
    const snapped = snapQuote(x.quote, idx, () => true);
    if (snapped) x.quote = snapped;
    return Boolean(snapped);
  });
  const ratings = new Map<string, number>();
  const topicByNorm = new Map<string, string>();
  for (const g of ev.groups)
    for (const it of g.items) {
      ratings.set(it.topic, it.rating);
      topicByNorm.set(norm(it.topic), it.topic);
    }
  const fitTopic = (t: string) => (ratings.has(t) ? t : (topicByNorm.get(norm(t)) ?? null));
  ev.select = ev.select.flatMap((x) => {
    const t = fitTopic(x.topic);
    return t && ratings.get(t)! >= 7 ? [{ ...x, topic: t }] : [];
  });
  ev.concerns = ev.concerns.flatMap((x) => {
    const t = fitTopic(x.topic);
    return t && ratings.get(t)! <= 7 ? [{ ...x, topic: t }] : [];
  });
  // Blocked words, in every sentence.
  const clean = (s: string) => cleanWords(s, first).replace(/\s{2,}/g, " ").trim();
  ev.summary = clean(ev.summary);
  ev.verdict_text = clean(ev.verdict_text);
  ev.select = ev.select.map((x) => ({ ...x, text: clean(x.text) }));
  ev.concerns = ev.concerns.map((x) => ({ ...x, text: clean(x.text) }));
  ev.focus = ev.focus.map(clean);
  ev.meeting_points = ev.meeting_points.map((x) => ({ ...x, text: clean(x.text) }));
  for (const g of ev.groups)
    for (const it of g.items) {
      it.asked = clean(it.asked);
      it.answered = clean(it.answered);
      if (it.well) it.well = clean(it.well);
      if (it.improve) it.improve = clean(it.improve);
    }
  if (ev.highlight && !ev.summary.includes(ev.highlight)) delete ev.highlight;
  const all = ev.groups.flatMap((g) => g.items);
  if (!ev.summary) ev.summary = `${first} answered ${all.length} topic${all.length === 1 ? "" : "s"} in this round. The ratings for each topic are below.`;
  if (!ev.verdict_text) ev.verdict_text = "The verdict follows from the topic ratings below.";
  if (!ev.focus.length) ev.focus = all.filter((i) => i.improve).sort((a, b) => a.rating - b.rating).slice(0, 4).map((i) => i.improve!);
  return ev;
}

/** The checker's problems, or none (a fresh copy, so the evaluation itself isn't scored twice). */
function problemsOf(ev: Evaluation, idx: IndexedWord[], track: Track): string[] {
  return check(structuredClone(ev), idx, { sections: track.sections, allowUncovered: true }).errors;
}

export async function evaluateTranscript(input: EvaluateInput): Promise<EvaluateResult> {
  const idx = indexTranscript(input.transcript);
  const speakers = [...wordsBySpeaker(idx).keys()];
  const likely = guessCandidateSpeaker(idx, input.candidate);
  const head = header(input, idx, likely);
  const system = rules(input.track);
  const base = {
    feature: FEATURE,
    label: "interview-scorecard",
    temperature: 0.2,
    maxOutputTokens: 16_000,
    timeoutMs: 180_000,
    openaiReasoning: "medium",
    accept: (j: unknown) => Array.isArray((j as { groups?: unknown })?.groups),
  };
  const withTranscript = (extra: string) => (_tier: unknown, budget: number) => {
    const room = Math.max(20_000, budget - extra.length - head.length - 2_000);
    const text = `${head}\n\n${extra}${extra ? "\n\n" : ""}TRANSCRIPT:\n${input.transcript.slice(0, room)}`;
    return { geminiParts: text, text };
  };

  // 1. Write.
  const written = await callModels(
    { ...base, system, schema: EVAL_SCHEMA, shapeHint: "Return ONLY the JSON object described.", build: withTranscript("") },
    chains(process.env.INTERVIEW_REPORT_LLM_CHAIN?.trim() || PRIMARY_CHAIN),
  );
  let model = `${written.provider}/${written.model}`;
  let ev = normalize(written.json, input, speakers, likely);

  // 2. Check, then let the model fix what the checker found (up to 3 rounds).
  for (let roundNo = 0; roundNo < 3; roundNo++) {
    const problems = problemsOf(ev, idx, input.track);
    if (!problems.length) break;
    const fixed = await callModels(
      {
        ...base,
        system: `${system}\n\nYou are correcting an evaluation that failed the checker. Fix every problem listed, keep everything else unchanged, and return the whole corrected evaluation.`,
        schema: EVAL_SCHEMA,
        shapeHint: "Return ONLY the corrected JSON object.",
        build: withTranscript(`PROBLEMS FOUND BY THE CHECKER:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nEVALUATION TO CORRECT:\n${JSON.stringify(forModel(ev))}`),
      },
      chains(process.env.INTERVIEW_REPORT_LLM_CHAIN?.trim() || PRIMARY_CHAIN),
    ).catch(() => null);
    if (!fixed) break;
    ev = normalize(fixed.json, input, speakers, likely);
  }
  ev = repair(ev, idx);

  // 3. Second reader: every sentence against the transcript.
  let secondReader = false;
  const read = await callModels(
    {
      ...base,
      system: `${system}\n\nYou are the second reader. Compare every sentence of the evaluation with the transcript. Correct anything unsupported, overstated, said by someone else, or wrong in number. Keep correct parts unchanged and keep every quote word for word. Change a rating only when the transcript clearly contradicts it. Return the whole corrected evaluation, and list your changes in "changes" (empty if none).`,
      schema: READER_SCHEMA,
      shapeHint: 'Return ONLY the corrected JSON object, with a "changes" list.',
      build: withTranscript(`EVALUATION TO FACT-CHECK:\n${JSON.stringify(forModel(ev))}`),
    },
    chains(READER_CHAIN),
  ).catch(() => null);
  if (read) {
    const corrected = repair(normalize(read.json, input, speakers, likely), idx);
    // Keep the second reader's version only if it still covers the interview (a reader that drops most topics is ignored).
    const before = ev.groups.reduce((s, g) => s + g.items.length, 0);
    const after = corrected.groups.reduce((s, g) => s + g.items.length, 0);
    if (after >= Math.max(1, Math.floor(before * 0.6))) {
      ev = corrected;
      secondReader = true;
      model += ` + reader ${read.provider}/${read.model}`;
    }
  }

  const final = check(ev, idx, { sections: input.track.sections, allowUncovered: true });
  return { ev: final.ev, problems: final.errors, model, secondReader };
}

/** Words in the transcript (to skip a report on a call that was too short). */
export function transcriptWordCount(text: string): number {
  return indexTranscript(text).length;
}
