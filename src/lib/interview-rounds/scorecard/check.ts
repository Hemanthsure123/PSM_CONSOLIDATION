/**
 * The checker and the scores of a technical-round scorecard, ported from `rsa.py check` (Interview
 * RSA). The same rules: section weights from the track, topic weights adding up to 100, ratings 1–10
 * in steps of 0.5, every quote word for word in the transcript and said by the right person, points
 * for selection only from topics rated 7+, points against only from topics rated 7 or below, the
 * blocked words, and the verdict bands. Error texts match rsa.py's "FIX:" lines.
 *
 * One addition for the automated rounds (`allowUncovered`): a section with no topics was not asked
 * in this round, so it is shown as "Not covered" and its weight is shared across the covered
 * sections in proportion. The same rule applies to everyone, so nobody is marked down for a
 * section the panel didn't ask about.
 */
import { type IndexedWord, locate } from "./transcript";

export interface EvalItem {
  topic: string;
  weight: number;
  rating: number;
  asked: string;
  asked_quote?: string;
  no_question_reason?: string;
  answered: string;
  quote: string;
  well?: string;
  improve?: string;
  quote_time?: string | null;
  asked_time?: string | null;
}

export interface EvalGroup {
  name: string;
  weight: number;
  items: EvalItem[];
  /** Filled by check(). */
  rating?: number;
  points?: number;
  /** The weight used for the total (the track weight, or its share when a section wasn't covered). */
  effWeight?: number;
  covered?: boolean;
}

export interface MeetingPoint {
  topic: string;
  text: string;
  quote: string;
  time?: string | null;
  by?: string;
}

export interface Evaluation {
  track: string;
  candidate: string;
  speaker: string;
  company: string;
  round: string;
  role?: string;
  date: string;
  interviewer?: string;
  transcript_note?: string;
  summary: string;
  highlight?: string;
  meeting_points?: MeetingPoint[];
  groups: EvalGroup[];
  select: { topic: string; text: string }[];
  concerns: { topic: string; text: string }[];
  focus: string[];
  verdict_text: string;
  /** Filled by check(). */
  total?: number;
  final?: number;
  verdict?: string;
  links?: { transcript: string; recording: string };
}

export interface CheckOptions {
  /** The track's sections, in order: every candidate on a track gets the same ones. */
  sections: { name: string; weight: number }[];
  /** Sections with no topics are "Not covered" (automated rounds). rsa.py parity: false. */
  allowUncovered?: boolean;
}

export const label = (r: number) => (r >= 8.5 ? "Very good" : r >= 7.5 ? "Good" : r >= 6.5 ? "Fair" : r >= 5.5 ? "Basic" : "Needs work");
export const tone = (r: number) => (r >= 7.5 ? "g" : r >= 5.5 ? "a" : "r");
export const verdict = (r: number) =>
  r >= 7.5 ? "SELECT" : r >= 6.5 ? "SELECT – BUT HAS IMPROVEMENT AREAS" : r >= 5.5 ? "HOLD – ONE MORE ROUND SUGGESTED" : "NOT SELECTED FOR NOW";

export const BANNED =
  /\b(he|she|him|his|her|hers|delve|leverag\w*|robust|seamless\w*|showcas\w*|testament|rubric|methodolog\w*|scoring|AI-generated|holistic\w*|commendable|adept)\b/gi;

/** Every sentence of the report that the blocked-word rule reads, with where it is. */
export function* prose(ev: Evaluation): Generator<[string, string]> {
  yield ["summary", ev.summary ?? ""];
  yield ["verdict_text", ev.verdict_text ?? ""];
  for (const k of ["select", "concerns"] as const) for (const x of ev[k] ?? []) yield [k, x.text ?? ""];
  for (const x of ev.focus ?? []) yield ["focus", x ?? ""];
  for (const x of ev.meeting_points ?? []) yield [`meeting point ${x.topic}`, x.text ?? ""];
  for (const g of ev.groups ?? [])
    for (const it of g.items ?? []) for (const k of ["asked", "answered", "well", "improve"] as const) yield [`${it.topic} / ${k}`, it[k] ?? ""];
}

const round = (x: number, d: number) => Math.round((x + 1e-9) * 10 ** d) / 10 ** d;
const firstName = (s: string) => s.split(/\s+/)[0] ?? s;
const fmtSet = (s: Set<string | null>) => `{${[...s].map((x) => (x === null ? "None" : `'${x}'`)).join(", ")}}`;

/** Checks the evaluation against the transcript and fills times, section ratings, the total and the verdict. */
export function check(ev: Evaluation, idx: IndexedWord[], opts: CheckOptions): { ev: Evaluation; errors: string[] } {
  const err: string[] = [];
  const want = opts.sections.map((g) => `${g.name}\u0000${g.weight}`).join("\u0001");
  const have = ev.groups.map((g) => `${g.name}\u0000${g.weight}`).join("\u0001");
  if (want !== have) err.push("Sections or weights differ from tracks.json: every candidate on a track must get the same ones");
  if (ev.groups.reduce((s, g) => s + g.weight, 0) !== 100) err.push("Section weights do not add to 100");

  const ratings = new Map<string, number>();
  for (const g of ev.groups) {
    g.covered = !(opts.allowUncovered && g.items.length === 0);
    if (!g.covered) continue;
    if (g.items.reduce((s, i) => s + i.weight, 0) !== 100) err.push(`${g.name}: topic weights do not add to 100`);
    for (const it of g.items) {
      if (!(it.rating >= 1 && it.rating <= 10) || (it.rating * 2) % 1) err.push(`${it.topic}: rating must be 1 to 10 in steps of 0.5`);
      const hit = locate(it.quote ?? "", idx);
      if (!hit) err.push(`${it.topic}: candidate quote is not in the transcript: ${it.quote}`);
      else {
        it.quote_time = hit.time;
        const others = new Set([...hit.speakers].filter((s) => s !== null && s !== ev.speaker));
        if (others.size) err.push(`${it.topic}: quote was not said by ${ev.speaker}: ${fmtSet(hit.speakers)}`);
      }
      if (it.asked_quote) {
        const h = locate(it.asked_quote, idx);
        if (!h) err.push(`${it.topic}: question is not in the transcript: ${it.asked_quote}`);
        else {
          it.asked_time = h.time;
          if (h.speakers.has(ev.speaker)) err.push(`${it.topic}: question was said by the candidate`);
        }
      } else if (!it.no_question_reason) err.push(`${it.topic}: needs asked_quote, or no_question_reason`);
      ratings.set(it.topic, it.rating);
    }
    g.rating = g.items.reduce((s, i) => s + i.rating * i.weight, 0) / 100;
  }

  const coveredWeight = ev.groups.filter((g) => g.covered).reduce((s, g) => s + g.weight, 0);
  let total = 0;
  for (const g of ev.groups) {
    if (!g.covered) {
      g.effWeight = 0;
      g.points = 0;
      continue;
    }
    g.effWeight = coveredWeight > 0 ? (g.weight * 100) / coveredWeight : g.weight;
    g.points = ((g.rating ?? 0) * g.effWeight) / 100;
    total += g.points;
  }
  if (!coveredWeight) err.push("No section was covered: the transcript has no interview questions");

  for (const x of ev.meeting_points ?? []) {
    const h = locate(x.quote ?? "", idx);
    if (!h) err.push(`meeting point ${x.topic}: quote is not in the transcript: ${x.quote}`);
    else {
      x.time = h.time;
      x.by = [...h.speakers]
        .filter((s): s is string => Boolean(s))
        .map(firstName)
        .sort()
        .join(", ");
    }
  }
  for (const [k, ok] of [
    ["select", (r: number) => r >= 7],
    ["concerns", (r: number) => r <= 7],
  ] as const) {
    for (const x of ev[k]) {
      const r = ratings.get(x.topic);
      if (r === undefined) err.push(`${k}: unknown topic ${x.topic}`);
      else if (!ok(r)) err.push(`${k}: '${x.topic}' is rated ${r}, which does not fit this list`);
    }
  }
  for (const [where, t] of prose(ev)) for (const m of t.matchAll(BANNED)) err.push(`${where}: avoid the word '${m[0]}'`);
  if (ev.highlight && !(ev.summary ?? "").includes(ev.highlight)) err.push("highlight: this text is not in the summary");

  ev.total = round(total, 2);
  ev.final = round(ev.total, 1);
  ev.verdict = verdict(ev.final);
  return { ev, errors: err };
}
