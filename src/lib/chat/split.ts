/**
 * "Ask the pool" V1 — one message, several asks ("how many were hired in October and who has interviews this week?").
 *
 * Decided by code, not by a model, so it works the same whatever AI is plugged in. Each ask is then answered by the full
 * pipeline on its own (its own plan, its own data, its own checks) and the answers are shown one after the other.
 *
 * The rules are conservative: a message is only split where the next words start a new question ("and which…", "? also
 * how many…", "1. … 2. …"). "People with React and Node", "compare hired and rejected" or "between October and November"
 * stay ONE question, because one plan answers them better. Pure (selftested).
 */
import { periodAsked } from "./periods";

export interface AskPart {
  /** The ask as the person would type it on its own. */
  text: string;
  /** "which of them are fullstack": needs the answer before it (runs after it, with it as the chat so far). */
  dependsOnPrevious: boolean;
}

/** Words that start a new question. */
const ASK_START = String.raw`(?:how|who|whom|whose|which|what|whats|what's|why|when|where|is|are|was|were|do|does|did|can|could|should|will|has|have|list|show|give|tell|share|send|find|get|any|anyone|anybody|let me know|let us know)`;
/** Requests that carry no subject of their own ("tell me", "please"): a prefix of only these words is not context. */
const EMPTY_PREFIX = /^(?:(?:please|pls|can you|could you|kindly|i want to know|i need|i would like|i'd like|tell me|give me|show me|let me know|quick(?:ly)?|also|and|so|ok|okay|hey|hi|hello)\b[\s,:;-]*)*$/i;
/** A follow-up word that points back at the previous answer ("there" as a place, not "are there"; "it" as an object). */
const BACK_REFERENCE = /\b(?:them|they|those|thoose|thse|these|theese|their|theirs|he|him|his|she|her|hers|that one|those ones|these ones|same ones|of them|among them|each|both|either)\b|(?<!\b(?:is|are|was|were|be|been)\s)\bthere\b|\b(?:cleared|reached|passed|failed|split|break|show|chart|draw|plot|explain|mean|fix|check|solve|improve|handle|change|about)\s+it\b|\b(?:is|was) (?:that|this|it)\b/i;
/** A period said once for the whole message ("… and how many profiles did we send this month"). */
const PERIOD = /\b(?:today|tomorrow|yesterday|this (?:week|month|year)|last (?:week|month|year)|next (?:week|month)|so far|till now|(?:in|for|during) (?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:tember)?|sept|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?: 20\d\d)?|in 20\d\d)\b[.?!\s]*$/i;
const HAS_PERIOD = /\b(?:today|tomorrow|yesterday|week|month|year|so far|till now|jan(?:uary)?|feb(?:ruary)?|march|april|june|july|aug(?:ust)?|sep(?:tember)?|sept|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|20\d\d)\b/i;
/** Joint questions: one answer compares or combines both sides, so they are never split. */
const JOINT = /\b(?:compare|comparison|versus|vs\.?|difference between|between .+ and|relation between|correlat\w*)\b/i;

const MAX_PARTS = 4;
const MIN_WORDS = 3;

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const clean = (s: string) =>
  s
    .replace(/^[\s,;:.\-–—]+|[\s,;:\-–—]+$/g, "")
    .replace(/^(?:and|also|plus|then|and also|and then|as well as)\b[\s,]*/i, "")
    .replace(/\s+/g, " ")
    .trim();

/** "1. how many … 2) who …" / bullets / one ask per line. */
function listItems(raw: string): { prefix: string; items: string[] } | null {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 2) {
    const marked = lines.filter((l) => /^(?:\d{1,2}[.)]|[-•*])\s+/.test(l));
    if (marked.length >= 2) {
      const first = lines.findIndex((l) => /^(?:\d{1,2}[.)]|[-•*])\s+/.test(l));
      return { prefix: lines.slice(0, first).join(" "), items: lines.slice(first).map((l) => l.replace(/^(?:\d{1,2}[.)]|[-•*])\s+/, "")) };
    }
    // one question per line (each line an ask of its own)
    if (lines.every((l) => words(l) >= MIN_WORDS && (new RegExp(`^${ASK_START}\\b`, "i").test(l) || /\?\s*$/.test(l)))) return { prefix: "", items: lines };
  }
  // inline numbering: "1. how many … 2. who …" (needs 1 and 2 in order)
  const flat = raw.replace(/\s+/g, " ").trim();
  const marks = [...flat.matchAll(/(?:^|\s)(\d{1,2})[.)]\s+/g)];
  if (marks.length >= 2 && marks.every((m, i) => Number(m[1]) === i + 1)) {
    const prefix = flat.slice(0, marks[0].index).trim();
    const items = marks.map((m, i) => flat.slice((m.index ?? 0) + m[0].length, i + 1 < marks.length ? marks[i + 1].index : undefined).trim());
    return { prefix, items };
  }
  return null;
}

/** Splits one sentence where a new question starts after "and", "also", a comma or a semicolon. */
function splitSentence(s: string): string[] {
  if (JOINT.test(s)) return [s];
  const re = new RegExp(String.raw`(?:\s*[,;]\s*(?:and\s+|also\s+|plus\s+)?|\s+(?:and also|and then|and|also|plus|as well as)\s+)(?=${ASK_START}\b)`, "gi");
  const out: string[] = [];
  let at = 0;
  for (const m of s.matchAll(re)) {
    const head = s.slice(at, m.index);
    const tail = s.slice((m.index ?? 0) + m[0].length);
    // "who applied and when" / "is it open and who is waiting": the new ask must be a real question, and so must what is left
    if (words(head) < MIN_WORDS || words(tail.split(/[?.!]/)[0]) < MIN_WORDS - 1) continue;
    // "anyone who has react and has node", "free now and can be sent": a list of conditions, not a new question. A helper
    // word starts a new question only with its own subject ("and is anyone waiting", "and can we send them").
    if (/^(?:has|have|is|are|was|were|do|does|did|can|could|should|will)\b/i.test(tail) && !/^\w+\s+(?:there|anyone|anybody|any|we|they|you|it|the|our|this|that|these|those|he|she|i)\b/i.test(tail)) continue;
    out.push(head);
    at = (m.index ?? 0) + m[0].length;
  }
  out.push(s.slice(at));
  return out.map(clean).filter(Boolean);
}

/** The asks in one message. One element = nothing to split. Pure. */
export function splitQuestion(raw: string): AskPart[] {
  const text = String(raw ?? "").trim();
  if (!text || text.length < 20) return [{ text: text.replace(/\s+/g, " "), dependsOnPrevious: false }];
  let pieces: string[];
  let prefix = "";
  const list = listItems(text);
  if (list) {
    pieces = list.items;
    prefix = EMPTY_PREFIX.test(list.prefix.replace(/[:\-–—]\s*$/, "")) ? "" : list.prefix.replace(/[:\-–—\s]+$/, "");
  } else {
    // sentences: a "?" (or ". ", ";") followed by more words starts the next one
    const flat = text.replace(/\s+/g, " ");
    // ". " ends a sentence only before a new question ("A.B. Nimbus" is a name)
    pieces = flat.split(new RegExp(String.raw`(?<=\?)\s+|(?<=[a-z]{3}[.!])\s+(?=${ASK_START}\b)|;\s+`, "i")).flatMap(splitSentence);
  }
  pieces = pieces.map(clean).filter((p) => p && words(p) >= 2);
  // "For 8 LPA+ companies, how many … and how many …": a first piece that only sets the scope belongs to every ask
  if (pieces.length > 1 && /^(?:for|in|during|among|at|about|regarding|with|across|of)\b/i.test(pieces[0]) && !new RegExp(`\\b${ASK_START}\\b`, "i").test(pieces[0].replace(/^\w+\s+/, ""))) {
    const scope = pieces.shift()!;
    pieces = pieces.map((p) => `${scope}, ${p.charAt(0).toLowerCase()}${p.slice(1)}`);
  }
  // short leftovers ("and when?") go back to the ask before them
  const merged: string[] = [];
  for (const p of pieces) {
    if (merged.length && words(p) < MIN_WORDS && !/\?/.test(p.slice(0, -1))) merged[merged.length - 1] += ` ${p}`;
    else merged.push(p);
  }
  if (merged.length < 2) return [{ text: text.replace(/\s+/g, " "), dependsOnPrevious: false }];
  // "tell me about A and B" style requests start with a request but say no new subject: they stay one ask
  let parts = merged.slice(0, MAX_PARTS);
  if (merged.length > MAX_PARTS) parts[MAX_PARTS - 1] = merged.slice(MAX_PARTS - 1).join(" and ");
  // a period said once at the end belongs to every ask that names none ("how many applications and how many profiles this month")
  // (2026-12-26: read by periods.ts too, so "from 1 to 15 dec", "since 1 nov", "in Q4" and "in oct and nov" carry whole, not
  // "in oct" alone; a bare month name still needs its "in", as before)
  const tail = parts[parts.length - 1].replace(/[.?!\s]+$/, "");
  const lp = periodAsked(tail);
  const said = lp && lp.kind !== "all" && tail.toLowerCase().endsWith(lp.said.toLowerCase()) && (lp.kind !== "month" || /^(?:in|for|during)\b|\bmonth$/i.test(lp.said)) ? lp.said : "";
  // with the word that leads into it, as typed: "How many applications in Q4 2026?", not "How many applications Q4 2026?"
  // (2026-12-26 self-test: the reader's said starts at the quarter or the "first half")
  const led = said ? (new RegExp(String.raw`(?:\b(?:in|for|during|over)\s+(?:the\s+)?)?${said.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i").exec(tail)?.[0] ?? said) : "";
  const last = led || PERIOD.exec(parts[parts.length - 1])?.[0]?.replace(/[.?!\s]+$/, "");
  if (last && !/^\s*so far|till now/i.test(last)) parts = parts.map((p, i) => (i < parts.length - 1 && !HAS_PERIOD.test(p) && !periodAsked(p) && !BACK_REFERENCE.test(p) ? `${p.replace(/[?.!\s]+$/, "")} ${last}` : p));
  // a period or subject said once at the start ("in October: how many … and who …")
  const lead = /^(?:in|for|during|at|about|regarding|with)\s+[^,:]{2,40}[,:]\s+/i.exec(parts[0])?.[0];
  if (lead) parts = parts.map((p, i) => (i > 0 && !p.toLowerCase().includes(lead.replace(/[,:\s]+$/, "").toLowerCase()) ? `${lead.replace(/[:\s]+$/, ",").replace(/,?$/, ",")} ${p}` : p));
  if (prefix) parts = parts.map((p) => `${prefix}: ${p}`);
  const out = parts.map((p, i) => ({ text: tidyAsk(p), dependsOnPrevious: i > 0 && BACK_REFERENCE.test(p) }));
  return out;
}

/** "which of them are fullstack" → "Which of them are fullstack?" */
function tidyAsk(p: string): string {
  const t = p.replace(/\s+/g, " ").trim().replace(/[,;:]+$/, "");
  const q = new RegExp(`^${ASK_START}\\b`, "i").test(t) && !/[?.!]$/.test(t) ? `${t}?` : t;
  return q.charAt(0).toUpperCase() + q.slice(1);
}

/** Requests about the state of one thing, which a person may ask for several things at once ("tell me about A and B"). */
const ABOUT_EACH = /^\s*(?:(?:please|pls|can you|could you)\s+)?(?:tell me about|give me (?:an? )?(?:update|status|details|overview|summary) (?:on|of|for)|update on|status of|details of|how (?:is|are) (?:it )?(?:going|doing)(?: with| at)?|how (?:is|are)|what about|show me|summary of|overview of)\b/i;

/**
 * "Tell me about Nimbus Labs and Orbit Pay" names two companies (or two people) and asks the same thing of each: one ask each,
 * so each gets its full picture. Comparisons stay joint. `names` are the companies / people the resolver found, as typed. Pure.
 */
export function perEntity(question: string, names: string[]): AskPart[] | null {
  const q = question.replace(/\s+/g, " ").trim();
  if (names.length < 2 || names.length > 3 || JOINT.test(q) || !ABOUT_EACH.test(q)) return null;
  const low = q.toLowerCase();
  const at = names.map((n) => low.indexOf(n.toLowerCase()));
  if (at.some((i) => i < 0)) return null;
  const order = names.map((n, i) => ({ n, i: at[i] })).sort((a, b) => a.i - b.i);
  const start = order[0].i;
  const end = order[order.length - 1].i + order[order.length - 1].n.length;
  // only names joined by "and" / "," / "&" — "A's people sent to B" is one question
  const between = q.slice(start, end);
  let rest = between;
  for (const o of order) rest = rest.replace(new RegExp(o.n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), "");
  if (!/^[\s,&]*(?:and)?[\s,&]*(?:(?:and)?[\s,&]*)*$/i.test(rest)) return null;
  const head = q.slice(0, start);
  const tail = q.slice(end);
  return order.map((o) => ({ text: tidyAsk(`${head}${o.n}${tail}`), dependsOnPrevious: false }));
}

/** What kind of answer an ask wants: asks of the same kind are answered together by one plan ("how many sent and how many hired"). */
export type AskKind = "count" | "list" | "why" | "status" | "define" | "yesno" | "modify" | "other";

export function askKind(text: string): AskKind {
  const t = text.toLowerCase().replace(/^(?:please|pls|can you|could you|tell me|give me|show me|let me know)\s+/, "").trim();
  // "go with only december data", "only december": changes the question before, not a new ask (2026-12-26)
  if (/^(?:(?:no|ok|okay|so|then|now|but|and)\s+)*(?:go with|use|consider|keep)\s+(?:only\s+|just\s+)?(?:the\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|this month|last month)\w*(?:\s+20\d\d)?(?:\s+(?:data|numbers|only))?[.!?]*$/.test(t)) return "modify";
  // any other period said the same way: "go with only 1-15 dec data", "use Q4 numbers", "keep the first half of december" (2026-12-26)
  const mod = /^(?:(?:no|ok|okay|so|then|now|but|and)\s+)*(?:go with|use|consider|keep)\s+(?:only\s+|just\s+)?(?:the\s+)?(.+?)(?:\s+(?:data|numbers|only))?[.!?]*$/.exec(t);
  const per = mod ? periodAsked(mod[1]) : null;
  if (mod && per && per.kind !== "all" && !mod[1].replace(per.said, " ").replace(/\b(?:the|of|from|for|in|during)\b/g, " ").trim()) return "modify";
  if (/^(?:what(?:'s| is| are| does| do)\s+(?:an?\s+|the\s+)?["'“]?[a-z0-9 +/.-]{2,30}?["'”]?\s+(?:mean|means|stand for|stands for)\b|define\b|meaning of\b|what(?:'s| is) (?:an?|the) (?:tr ?-?\d|hr round|no.?show|ctc|lpa|oa)\b|what is (?:tr ?-?\d|ctc|lpa|oa)\b)/.test(t)) return "define";
  if (/\b(?:how many|how much|number of|count of|total|percentage|percent|rate|average|pool size|size of)\b/.test(t.split(/\s+/).slice(0, 7).join(" "))) return "count";
  if (/^(?:why|what (?:are|is|were|was) (?:the )?(?:main |top |common |biggest |key )?(?:[\w-]+ ){0,3}reasons?\b|reasons?\b|where do\b|where did\b|at which (?:round|stage))/.test(t)) return "why";
  if (/^(?:how (?:is|are|was|were|did|do|does)\b|how's\b|what about\b|status\b|update\b|tell me about\b|about\b|what happened\b|how .* going\b)/.test(t)) return "status";
  if (/^(?:who|whom|whose|which|list|show|name|find|get|send|top \d+|best)\b/.test(t)) return "list";
  if (/^(?:is|are|was|were|do|does|did|can|could|should|will|has|have|any|anyone|anybody)\b/.test(t)) return "yesno";
  return "other";
}

/** Small talk before the real asks ("hi, i am new here, …"): not an ask of its own. */
const PREAMBLE = /^(?:hi|hey|hello|ok|okay|so|i am new(?: here)?|i'm new(?: here)?|new here|quick question|one more thing|thanks|thank you)\b[^?]{0,30}$/i;
/** Words around a short subject that are not part of it ("ok so moengage?"). */
const FILLER = /\b(?:please|pls|plz|ok|okay|so|hi|hey|hello|thanks|thank you|got it|cool|great|nice|hmm|fine|sure|right|yes|no|wait|also|and|now|then|but|just)\b/gi;
/**
 * "Moengage conversion? how many we sent vs got hired, and how did u calculate the %": a short first piece with no ask word of
 * its own (1 to 4 words, past the filler) is the subject of the asks after it, not an ask (2026-12-27, v-n007: split, the
 * first piece went to the AI planner and the second lost MoEngage and got the overall rate).
 */
function topicPiece(text: string): string {
  const t = text.replace(/[?.!:\-–—\s]+$/, "").trim();
  if (!t || new RegExp(`\\b${ASK_START}\\b`, "i").test(t) || PREAMBLE.test(t)) return "";
  const rest = t.replace(FILLER, " ").replace(/\s+/g, " ").trim();
  const n = rest ? rest.split(" ").length : 0;
  return n >= 1 && n <= 4 && (rest.match(/[a-z]/gi) ?? []).length >= 3 ? t : "";
}
/**
 * "most applied company in oct, how many we shared": a bare "how many we sent / shared" has no subject of its own and asks
 * about the one before it (2026-12-27: split, it lost the company and got every profile we ever sent).
 */
const BARE_SENT = /^(?:and\s+)?how many(?: (?:profiles?|cvs?|resumes?|candidates?|people|students?))? (?:did |have |had |do )?(?:we|u|you) (?:sen[dt]|shared?|forwarded?)(?: (?:to )?(?:it|them|there|that company))?(?: (?:that month|then|in it))?[?.!\s]*$/i;
/** "…, and show the formula", "how did you calculate it": the working of the ask before it, not an ask of its own (2026-12-27) */
const BARE_HOW = /^(?:and\s+)?(?:(?:pls|please)\s+)?(?:(?:show|give|tell|share)(?: me| us)? (?:the |your |that )?(?:formula|calculation|working|maths?)|how (?:did|do|was|is|were) (?:u|you|it|this|that|they) (?:calculat\w*|comput\w*|work(?:ed)? (?:it |this |that )?out|arriv\w* at|get (?:it|this|that))(?: (?:it|this|that|the (?:%|percent\w*|rates?|numbers?)))?)[?.!\s]*$/i;

export interface AskPlan {
  /** single: one ask · joint: several asks of one kind, answered by one plan (and checked for each) · split: answered one by one */
  mode: "single" | "joint" | "split";
  parts: AskPart[];
}

/**
 * Splits a message only where that helps: asks of DIFFERENT kinds that don't depend on each other ("what does TR1 mean and how
 * many cleared it" stays one; "any interviews this week? and who is waiting for a result" becomes two). A later ask that
 * points back ("which of them …") stays with the ask before it, so one plan sees both. Pure.
 */
export function analyzeAsks(raw: string): AskPlan {
  const one = (t: string): AskPlan => ({ mode: "single", parts: [{ text: t.replace(/\s+/g, " ").trim(), dependsOnPrevious: false }] });
  const pieces = splitQuestion(raw).filter((p, i, all) => !(i < all.length - 1 && PREAMBLE.test(p.text.replace(/[?.!]+$/, ""))));
  if (pieces.length < 2) return one(pieces[0]?.text ?? String(raw ?? ""));
  // an ask that points back joins the one before it; so does a short yes / no ask with no subject of its own ("did anyone get selected")
  const groups: AskPart[] = [];
  for (const p of pieces) {
    const bare = askKind(p.text) === "yesno" && words(p.text) <= 6 && !/[A-Z0-9]/.test(p.text.slice(1)) && !/\b(?:interviews?|tr ?-?\d|rounds?|applications?|roles?|openings?|week|month|today|tomorrow)\b/i.test(p.text);
    if (groups.length && (p.dependsOnPrevious || bare || BARE_SENT.test(p.text.trim()) || BARE_HOW.test(p.text.trim()))) groups[groups.length - 1] = { text: `${groups[groups.length - 1].text.replace(/[?.!\s]+$/, "")} and ${p.text.charAt(0).toLowerCase()}${p.text.slice(1)}`, dependsOnPrevious: false };
    else groups.push({ ...p, dependsOnPrevious: false });
  }
  // the kinds as before, the subject piece included: a short subject before two different asks still splits them
  const kinds = groups.map((g) => askKind(g.text));
  // the short subject first goes into the next ask ("Moengage conversion: how many we sent vs got hired, …") and in front of
  // every later ask that doesn't name it (a definition needs no subject); with one ask left, the message is one ask (2026-12-27)
  const topic = groups.length > 1 && kinds[1] !== "define" ? topicPiece(groups[0].text) : "";
  if (topic) {
    const rest = groups.slice(1).map((g, i) => ((i === 0 || !g.text.toLowerCase().includes(topic.toLowerCase())) && kinds[i + 1] !== "define" ? { ...g, text: `${topic}: ${g.text.charAt(0).toLowerCase()}${g.text.slice(1)}` } : g));
    groups.splice(0, groups.length, ...rest);
  }
  if (groups.length < 2) return { mode: "joint", parts: pieces };
  const mixed = new Set(kinds).size > 1 || kinds.includes("define");
  return mixed ? { mode: "split", parts: groups } : { mode: "joint", parts: pieces };
}
