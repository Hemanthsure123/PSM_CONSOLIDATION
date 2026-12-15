/**
 * "Ask the pool" — the fast path: obvious questions skip the planner model (saves ~0.7 s and a call).
 *
 *  - one clearly named person + a lookup-style question ("tell me about X", "X's marks", "status of X")
 *    → the person tool;
 *  - one company + a status / funnel question ("Zaggle funnel", "how is Medvolt going") → the company tool;
 *  - greetings / "what can you do" → a canned reply, no data needed.
 * Anything with counting, ranking or comparison words goes to the planner. Pure (selftested).
 */
import type { Resolution } from "./resolver";
import type { Plan } from "./planner";
import type { InterviewFocus, PersonFocus } from "./tools";

const AGGREGATE = /\b(how many|count|number of|top|bottom|best|worst|most|least|average|avg|median|rate|ratio|percent|%|compare|vs|versus|which|who are|list|all the|everyone|every|each|trend|by month|per|total|sum|rank|ranking|why|reason)\b/i;
const PERSON_LOOKUP = /\b(tell me about|about|who is|details|profile|status|update|marks|scores?|history|summary|where is|what happened|journey|applications?|shares?|interviews?|mentor|track|eligib\w*|standing|feedback|rounds?)\b|'s\b/i;
const COMPANY_LOOKUP = /\b(funnel|pipeline|status|update|summary|how is|how's|what happened|progress|overview|tell me about|about|details)\b/i;
/** What someone has done or knows lives in their documents: the planner picks the document search. */
export const DOCUMENT_WORDS = /\b(resumes?|cv|projects?|skills?|experience|experienced|built|build|worked (on|with)|know|knows|used|using|internships?|rsa|notes|github|certificat\w*)\b/i;
const GREETING = /^\s*(hi|hello|hey|yo|good (morning|afternoon|evening)|thanks|thank you|ok|okay|what can you do|help|who are you)\b[\s!?.]*$/i;

/** "How do we get more people placed", "what needs my attention": the placement work pack, no planner needed. */
const PLACEMENT_WORK = /\b(how (can|do|should|to)( we| i| you)?\b.{0,30}\b(increase|improve|boost|grow|raise|more)\b.{0,30}\b(placements?|offers?|hires?|selections?|hired|placed|selected)|what (should|can|do) (we|i) (do|focus on|work on)( (today|now|next|this week|first))?( to .{0,40}| for .{0,30}placements?)?|what needs (my |our )?attention)\s*[?.!]*$/i;

/** Which part of a person's picture the question is about. */
export function personFocus(q: string): PersonFocus {
  if (/\b(marks?|scores?|assessments?|exams?|internal|mock)\b/i.test(q)) return "marks";
  if (/\b(interviews?|rounds?|tr\s?-?\d|hr|managerial|cleared)\b/i.test(q)) return "interviews";
  if (/\b(appl(y|ied|ications?))\b/i.test(q)) return "applications";
  return "overview";
}

/** "Summary of this week", "what happened yesterday". */
const SUMMARY = /^\s*(please )?(can you )?(give me |show me |tell me )?(the |a )?(what('s| is) the )?((quick |short )?(summary|recap|update)( of| for)?( what happened)?( in| of| for)?( the)?|what (all )?happened( in| on)?( the)?) (today|yesterday|this week|last week|this month|last month)\s*[?.!]*$/i;

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** "this week", "tomorrow", "in november" → the days meant (IST, both included; weeks start on Monday). */
export function periodOf(q: string, today: string): { from: string; to: string; said: string } | null {
  const t = Date.parse(`${today}T00:00:00Z`);
  const monday = t - ((new Date(t).getUTCDay() + 6) % 7) * DAY;
  const month = (y: number, m: number) => ({ from: iso(Date.UTC(y, m, 1)), to: iso(Date.UTC(y, m + 1, 0)) });
  const y = new Date(t).getUTCFullYear();
  const m0 = new Date(t).getUTCMonth();
  // "later in the week" after "tomorrow?": the days after today up to Sunday, not today again (2026-12-14)
  const later = /\b(?:later (?:in|this|during) (?:the |this )?week|rest of (?:the |this )?week|remaining days of (?:the |this )?week|later this week)\b/i.exec(q);
  if (later) return { from: iso(t + DAY), to: iso(Math.max(monday + 6 * DAY, t + DAY)), said: later[0] };
  const hit = /\b(today|tonight|tomorrow|tomm?orr?ow|tmrw|yesterday|(this|next|last|past|coming) (week|month))\b/i.exec(q);
  if (hit) {
    const w = hit[1].toLowerCase().replace(/^(?:tomm?orr?ow|tmrw)$/, "tomorrow");
    const one = (d: number) => ({ from: iso(t + d * DAY), to: iso(t + d * DAY) });
    const r = /today|tonight/.test(w) ? one(0) : w === "tomorrow" ? one(1) : w === "yesterday" ? one(-1)
      : /week/.test(w) ? { from: iso(monday + (/next|coming/.test(w) ? 7 : /last|past/.test(w) ? -7 : 0) * DAY), to: iso(monday + ((/next|coming/.test(w) ? 7 : /last|past/.test(w) ? -7 : 0) + 6) * DAY) }
      : month(y, m0 + (/next|coming/.test(w) ? 1 : /last|past/.test(w) ? -1 : 0));
    return { ...r, said: hit[0] };
  }
  const named = new RegExp(`\\b(?:in|during|for) (${MONTH_NAMES.join("|")}|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)(?: (20\\d\\d))?\\b`, "i").exec(q);
  if (named) {
    const m = MONTH_NAMES.findIndex((n) => n.startsWith(named[1].toLowerCase().slice(0, 3)));
    return { ...month(named[2] ? Number(named[2]) : m > m0 ? y - 1 : y, m), said: named[0] };
  }
  return null;
}

/** Words that add nothing to an interview question. Any OTHER word (a company, a skill, "backend") → the planner decides. */
const FILLER = /\b(who|whom|whose|which|what|whats|when|show|me|tell|list|give|get|the|a|an|of|our|my|us|all|any|is|are|was|were|be|been|do|does|did|have|has|having|had|people|persons?|candidates?|students?|learners?|academy|in|for|on|at|to|with|and|there|companys?|company|companies|real|please|can|you|i|we|they|interviews?|interviewing|scheduled?|happening|many|how|currently|now|right|still|so|far|lined|up|s|attending|taking|details?|status|about|other|else|more|also)\b/gi;

/** A plain question about company interviews, answered without the planner model (≈ 1.5 s faster). Pure. */
export function interviewAsk(question: string, today: string): { focus: InterviewFocus; from?: string; to?: string; count: boolean } | null {
  let q = question.toLowerCase().replace(/['’]s\b/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (!/\binterview(s|ing)?\b/.test(q) || /\b(internal|mock|prep|marks?|scores?)\b/.test(q)) return null;
  const count = /\bhow many\b/.test(q);
  const p = periodOf(q, today);
  if (p) q = q.replace(p.said.toLowerCase(), " ");
  const take = (re: RegExp) => {
    if (!re.test(q)) return false;
    q = q.replace(re, " ");
    return true;
  };
  let focus: InterviewFocus | null = null;
  // "expected / in progress / pending interviews that might happen next week": the whole pipeline, whatever else is said
  if (!count && /\b(expected|expecting|expect|in progress|in process|pipeline|pending|might|likely|possible|lined up|cross ?check|any more|anything else|still to)\b/.test(q) && !/\b(why|reasons?|results? of|performance)\b/.test(q)) return { focus: "pipeline", from: p?.from, to: p?.to, count };
  if (take(/\b(why|reasons?)\b/) && take(/\b(get(ting)?|got|being|be)?\s*(reject(ed|ions?)|fail(ing|ed)?|not (selected|cleared|clearing|clear))\b/)) focus = "why";
  else if (take(/\b(waiting|awaiting|awaited|pending)( for)?( the| their)?( results?| feedback| decisions?)\b|\b(results?|feedback) (is |are )?(awaited|pending|waiting)\b/)) focus = p ? null : "awaiting";
  else if (take(/\bhow (is|are|was|were|do|does|did|have|has)\b(?=.*\b(do|doing|done|perform\w*|go|going|gone)\b)/) && take(/\b(doing|done|do|performing|performed|perform|going|gone|go)\b/)) focus = "results";
  else if (take(/\b(performance|results?)\b/)) focus = "results";
  else if (take(/\b(upcoming|coming( up)?|next)\b/)) focus = p ? "schedule" : "upcoming";
  else if (p) focus = "schedule";
  else if (!count && /\b(currently|now)\b/.test(q)) focus = "active";
  if (!focus || q.replace(FILLER, " ").trim()) return null;
  return { focus, from: p?.from, to: p?.to, count };
}

export function fastPath(question: string, r: Resolution, today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)): Plan | null {
  const q = question.trim();
  if (GREETING.test(q)) return { intent: "chitchat", calls: [] };
  if (PLACEMENT_WORK.test(q) && !r.people.length && !r.companies.length) return { intent: "analysis", calls: [{ tool: "placement", title: "What to do now" }] };
  if (!r.people.length && !r.ambiguousPeople.length && !r.companies.length) {
    const iv = interviewAsk(q, today);
    if (iv) return { intent: iv.focus === "results" || iv.focus === "why" ? "analysis" : iv.count ? "aggregate" : "list", calls: [{ tool: "interviews", title: "Company interviews", focus: iv.focus, from: iv.from, to: iv.to }] };
  }
  if (SUMMARY.test(q) && !r.people.length && !r.ambiguousPeople.length && !r.companies.length) {
    const p = periodOf(q, today);
    if (p) return { intent: "analysis", calls: [{ tool: "summary", title: "Summary", from: p.from, to: p.to }] };
  }
  if (AGGREGATE.test(q) || DOCUMENT_WORDS.test(q)) return null;
  if (r.people.length === 1 && !r.ambiguousPeople.length && !r.companies.length && (PERSON_LOOKUP.test(q) || q.split(/\s+/).length <= 4)) {
    return { intent: "lookup", calls: [{ tool: "person", title: r.people[0].name, name: r.people[0].uid, focus: personFocus(q) }] };
  }
  if (!r.people.length && !r.ambiguousPeople.length && r.companies.length === 1 && (COMPANY_LOOKUP.test(q) || q.split(/\s+/).length <= 3)) {
    return { intent: "lookup", calls: [{ tool: "company", title: r.companies[0], name: r.companies[0], focus: "overview" }] };
  }
  if (!r.people.length && r.ambiguousPeople.length > 1 && PERSON_LOOKUP.test(q)) {
    return {
      intent: "clarify",
      clarify: { question: "More than one person matches that name. Which one do you mean?", options: r.ambiguousPeople.slice(0, 4).map((p) => p.name) },
      calls: [],
    };
  }
  return null;
}

export const CHITCHAT_REPLY =
  "Hi! I can help you get more Academy people placed. Ask me about company interviews and results, who is active with which company, why people get rejected, who fits an open role, or any one person or company. Try: \"Which interviews are coming up?\", \"What should we do to increase placements?\" or \"Why does Calix reject our people?\"";
