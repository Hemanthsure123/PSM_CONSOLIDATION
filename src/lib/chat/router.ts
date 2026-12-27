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
import { periodAsked } from "./periods";

const AGGREGATE = /\b(how many|count|number of|top|bottom|best|worst|most|least|average|avg|median|rate|ratio|percent|%|compare|vs|versus|which|who are|list|all the|everyone|every|each|trend|by month|per|total|sum|rank|ranking|why|reason)\b/i;
// hired / placed / rejected are about where one person stands too ("i guess X is not hired", 2026-12-26 review)
const PERSON_LOOKUP = /\b(tell me about|about|who is|details|profile|status|update|marks|scores?|history|summary|where is|what happened|journey|applications?|shares?|interviews?|mentor|track|eligib\w*|standing|feedback|rounds?|hired|placed|selected|rejected|offers?|got (?:a |the )?job)\b|'s\b/i;
/**
 * One named person and their companies or record, in any words: "which companies has X been sent to and what happened",
 * "how many companies rejected X", "how many interviews did X clear". These are the person tool's, not the planner's, even with
 * a counting word (2026-12-26 review: "which" and "how many" sent them to the planner, which lost the companies and the hire).
 */
// "where does X stand with all the companies?" too (2026-12-27, v-n088: "all the" sent it to the planner, whose short answer
// lost the 17 profiles and 16 companies)
const PERSON_RECORD = /\b(?:compan(?:y|ies)|clients?|firms?)\b[^?]{0,60}\b(?:sent|send|shared|forwarded|submitted|status|happened|stands?|where|applied|rejected|hired|selected|placed|cleared)\b|\bwhere\b[^?]{0,40}\b(?:sent|shared|forwarded|submitted)\b|\b(?:sent|send|shared|forwarded|submitted|rejected|hired|selected|placed|cleared|applied|stands?|standing)\b[^?]{0,40}\b(?:compan(?:y|ies)|clients?|firms?)\b|\b(?:how many|number of|count)\b[^?]{0,40}\b(?:interviews?|rounds?|tr ?-?\d|technical rounds?)\b|\b(?:interviews?|rounds?)\b[^?]{0,40}\b(?:clear(?:ed)?|pass(?:ed)?|attend(?:ed)?|gave|faced|crack(?:ed)?)\b|\b(?:is|was|has|did)\b[^?]{0,40}\b(?:hired|placed|selected|rejected)\b|\b(?:not|n't|never)\s+(?:been\s+)?(?:hired|placed|selected)\b/i;
/** "i guess X is not hired", "X got placed right?": a guess the answer has to confirm or correct. */
export function personClaim(q: string): "hired" | "not-hired" | "" {
  const s = q.toLowerCase().replace(/’/g, "'");
  const hireWord = /\b(?:hired|placed|selected|got (?:an? |the )?(?:offer|job))\b/;
  // "rashmika didnt get selected i think..?" is the same guess, typed without the apostrophe (2026-12-27, v-r30)
  const neg = /\b(?:not|never)\s+(?:been\s+|yet\s+)?(?:hired|placed|selected)\b|n't\s+(?:been\s+|got\s+)?(?:hired|placed|selected|an? offer)\b|\bdid ?n[o']?t\s+(?:get|got)\s+(?:hired|placed|selected|an? offer|the offer)\b|\bno (?:offer|job|placement)\b|\byet to (?:be |get )?(?:hired|placed|selected|an? offer)\b/.test(s);
  // a guess said as a statement ("X is not hired", "i think X got placed, right?"), not a question ("is X hired?")
  const guess = /\bi (?:guess|think|believe|feel|assume|suppose)\b|\bseems?\b|\bprobably\b|\bright\s*[?.!]*\s*$|\bcorrect\s*[?.!]*\s*$|\bisn't (?:it|he|she|they)\b/.test(s) || !/^\s*(?:is|was|has|have|had|did|does|do|why|how|what|which|who|whom|when|where|can|could|tell|show|give|list)\b/.test(s);
  if (!guess) return "";
  if (neg) return "not-hired";
  return hireWord.test(s) && /\b(?:is|was|got|has been|have been|been)\s+(?:hired|placed|selected)\b|\bgot (?:an? |the )?(?:offer|job)\b/.test(s) ? "hired" : "";
}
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

/**
 * "this week", "tomorrow", "in november", "1-15 dec", "since 1 nov", "in Q4" → the days meant (IST, both included; weeks start
 * on Monday). Read by periods.ts, the one reader every recipe uses (2026-12-26: this read only days, weeks and "in <month>", so
 * "interviews between 5 and 20 november" fell to the planner). A bare month name ("december interviews") stays the planner's,
 * as before; a list of months ("nov and dec") and the whole record ("so far") are not one period of days.
 */
export function periodOf(q: string, today: string): { from: string; to: string; said: string } | null {
  const p = periodAsked(q, today);
  // "till 15 Dec" / "before December" start with no day: a window "from 1 January 2000" is not one to show (2026-12-26 probe)
  if (!p || p.kind === "all" || p.kind === "list" || p.kind === "until") return null;
  if (p.kind === "month" && !/^(?:in|during|for)\b|\b(?:this|current|next|coming|last|previous|past)\s+month\b/i.test(p.said)) return null;
  return { from: p.from, to: p.to, said: p.said };
}

/** Words that add nothing to an interview question. Any OTHER word (a company, a skill, "backend") → the planner decides. */
const FILLER = /\b(who|whom|whose|which|what|whats|when|show|me|tell|list|give|get|the|a|an|of|our|my|us|all|any|is|are|was|were|be|been|do|does|did|have|has|having|had|people|persons?|candidates?|students?|learners?|academy|in|for|on|at|to|with|from|by|and|there|companys?|company|companies|real|please|can|you|i|we|they|interviews?|interviewing|rounds?|scheduled?|happening|happen|happens|happened|held|conducted|took|place|that|many|how|currently|now|right|still|so|far|lined|up|s|attending|taking|details?|status|about|other|else|more|also|where)\b/gi;

/** A plain question about company interviews, answered without the planner model (≈ 1.5 s faster). Pure. */
export function interviewAsk(question: string, today: string): { focus: InterviewFocus; from?: string; to?: string; count: boolean; ask?: "due"; held?: boolean } | null {
  // the period is read from the words as typed ("1-15 dec" loses its dash below) and taken out before the filler check (2026-12-26)
  // "interviews scheduled till 31 Dec" is what is lined up from today; a "till" date already past is left to the planner
  const u = periodAsked(question, today);
  const p = u?.kind === "until" ? (u.to >= today ? { from: today, to: u.to, said: u.said } : null) : periodOf(question, today);
  let q = (p ? question.replace(p.said, " ") : question).toLowerCase().replace(/['’]s\b/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  // "who is waiting for company results" is about company interviews without the word (2026-12-26, n083)
  // "pending a company decision", "results awaited from companies" too (2026-12-26 probes)
  const companyWait = /\b(?:waiting|awaiting|pending)(?: (?:for|on))?(?: the| their| a| an)? compan(?:y|ies) (?:results?|feedback|decisions?|responses?|repl(?:y|ies)|answers?)\b|\bcompan(?:y|ies) (?:results?|feedback|decisions?|responses?) (?:is |are )?(?:awaited|pending)\b|\b(?:results?|feedback|decisions?|responses?) (?:is |are )?(?:awaited|pending) from (?:the |a )?compan(?:y|ies)\b|\bhear back from (?:the |a )?compan(?:y|ies)\b/;
  if ((!/\binterview(s|ing)?\b/.test(q) && !companyWait.test(q)) || /\b(internal|mock|prep|marks?|scores?)\b/.test(q)) return null;
  const count = /\bhow many\b/.test(q);
  // "how many interviews were held in November": the rounds of that period that took place (a result, or waiting for one),
  // counted by code in the schedule's count block (2026-12-27; before, the AI planner counted them). With no period it is
  // still the planner's (2026-12-26: "held", "happened" are filler only for a list)
  const HELD = /\b(?:held|happened|conducted|took place|completed|attended|done)\b/;
  if (count && !p && /\b(held|happened|conducted|took place|completed|attended)\b/.test(q)) return null;
  const held = count && !!p && HELD.test(q);
  if (held) q = q.replace(new RegExp(HELD.source, "g"), " ");
  const take = (re: RegExp) => {
    if (!re.test(q)) return false;
    q = q.replace(re, " ");
    return true;
  };
  let focus: InterviewFocus | null = null;
  let ask: "due" | undefined;
  // "expected / in progress / pending interviews that might happen next week": the whole pipeline, whatever else is said
  // "ongoing", "going on", "underway" are in progress too (2026-12-26 probes)
  // ("pending a company decision" is the company's answer still to come: the waiting ones below, 2026-12-26 probes)
  if (!count && /\b(expected|expecting|expect|in progress|in process|ongoing|going on|underway|pipeline|pending|might|likely|possible|lined up|cross ?check|any more|anything else|still to)\b/.test(q) && !/\b(why|reasons?|results? of|performance)\b/.test(q) && !AWAITED.test(q)) return { focus: "pipeline", from: p?.from, to: p?.to, count };
  if (take(/\b(why|reasons?)\b/) && take(/\b(get(ting)?|got|being|be)?\s*(reject(ed|ions?)|fail(ing|ed)?|not (selected|cleared|clearing|clear))\b/)) focus = "why";
  // "which candidates have an interview due but no date fixed", "interviews not scheduled yet": the due ones (2026-12-26, n084)
  else if (take(DUE)) {
    focus = p ? null : "upcoming";
    ask = "due";
  }
  // "waiting for company results" (n083): the company's results are the same results
  else if (take(AWAITED) || take(/\byet to hear back\b|\b(?:waiting|wait) to hear back\b|\bno (?:result|feedback|response|reply|answer) yet\b/)) focus = p ? null : "awaiting";
  else if (take(/\bhow (is|are|was|were|do|does|did|have|has)\b(?=.*\b(do|doing|done|perform\w*|go|going|gone)\b)/) && take(/\b(doing|done|do|performing|performed|perform|going|gone|go)\b/)) focus = "results";
  else if (take(/\b(performance|results?)\b/)) focus = "results";
  else if (take(/\b(upcoming|coming( up)?|next)\b/)) focus = p ? "schedule" : "upcoming";
  else if (p) focus = "schedule";
  else if (!count && /\b(currently|now)\b/.test(q)) focus = "active";
  if (!focus || q.replace(FILLER, " ").trim()) return null;
  return { focus, from: p?.from, to: p?.to, count, ...(ask ? { ask } : {}), ...(held && focus === "schedule" ? { held: true } : {}) };
}

/** A company's answer still to come: "waiting for company results", "pending a company decision", "results awaited". */
const AWAITED = /\b(waiting|awaiting|awaited|pending)( (?:for|on))?( the| their| a| an)?( compan(?:y|ies))?( interviews?)?( results?| feedback| decisions?| responses?| repl(?:y|ies)| answers?)\b|\b(results?|feedback|decisions?|responses?) (is |are )?(awaited|pending|waiting)\b/;

/** Rounds due with no date: "due but no date fixed", "not scheduled yet", "without a date", "don't have a date yet". */
const DUE = /\b(?:due(?: (?:but|and|with))?(?: (?:no |without (?:a |any )?)(?:dates?|day)(?: (?:fixed|set|given|decided))?(?: yet)?)?|(?:no |without (?:a |any )?)(?:dates?|day)(?: (?:fixed|set|given|decided))?(?: yet)?|dates? (?:is |are )?(?:not|isn t|is not|aren t|yet to be) (?:fixed|set|given|decided)(?: yet)?|(?:not|yet to be|to be) (?:scheduled|dated|fixed)(?: yet)?|unscheduled|(?:don t|do not|doesn t|does not) have (?:a |any )?dates?(?: yet)?)\b/;

/** One sentence under the code-written first line of an interview answer (who these rounds are about). */
const INTERVIEW_ASSUME = "How I counted: company interview rounds (not online tests or assignments) of people in our Academy assessed pool, with dates and prep from the interview schedule and results from the company sheets.";

/**
 * A plain interview question's plan. The open rounds (in progress, waiting, due, coming up, who is in rounds now) and the
 * schedule of a period get a first line written by code from the counts (recipes.ts interview heads), so every wording and every
 * writer starts with the same numbers (2026-12-26 review: "14 people in hiring processes" led, while 6 rounds were open).
 */
function interviewPlan(iv: NonNullable<ReturnType<typeof interviewAsk>>, period: ReturnType<typeof periodAsked>, today: string): Plan {
  // "go with only decemeber data, and the interviews in progress": a month typed loosely is not read by interviewAsk, but the
  // pipeline then shows that month's dated rounds first; what is open now is never cut by it (2026-12-26, r32)
  const span = !iv.from && iv.focus === "pipeline" && period?.from && period.to && period.kind !== "until" ? { from: period.from, to: period.to } : { from: iv.from, to: iv.to };
  const call = { tool: "interviews", title: "Company interviews", focus: iv.focus, from: span.from, to: span.to } as Plan["calls"][number];
  const intent = iv.focus === "results" || iv.focus === "why" ? "analysis" : iv.count ? "aggregate" : "list";
  const recipe = iv.focus === "schedule" && span.from ? "interview-schedule" : ["pipeline", "active", "awaiting", "upcoming"].includes(iv.focus) ? "interview-pipeline" : "";
  if (!recipe) return { intent, calls: [call] };
  // "during" names the period as the first line says it ("this week (21-27 December 2026)", "in December 2026"); the head
  // writes the dates itself when the words were read another way ("till 31 Dec" is from today)
  const during = span.from && period?.from === span.from && period.to === span.to ? period.during : "";
  return { intent, calls: [call], exact: true, recipe, assume: INTERVIEW_ASSUME, meta: { focus: iv.focus, ask: iv.ask ?? iv.focus, from: span.from ?? "", to: span.to ?? "", during, today, ...(iv.held ? { held: true } : {}) } };
}

export function fastPath(question: string, r: Resolution, today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)): Plan | null {
  const q = question.trim();
  if (GREETING.test(q)) return { intent: "chitchat", calls: [] };
  if (PLACEMENT_WORK.test(q) && !r.people.length && !r.companies.length) return { intent: "analysis", calls: [{ tool: "placement", title: "What to do now" }] };
  if (!r.people.length && !r.ambiguousPeople.length && !r.companies.length) {
    const iv = interviewAsk(q, today);
    if (iv) return interviewPlan(iv, periodAsked(q, today), today);
  }
  if (SUMMARY.test(q) && !r.people.length && !r.ambiguousPeople.length && !r.companies.length) {
    const p = periodOf(q, today);
    if (p) return { intent: "analysis", calls: [{ tool: "summary", title: "Summary", from: p.from, to: p.to }] };
  }
  const one = r.people.length === 1 && !r.ambiguousPeople.length && !r.companies.length;
  // one person's companies, outcome or rounds, said with a counting word, are still that person's record (2026-12-26)
  if (one && PERSON_RECORD.test(q) && !DOCUMENT_WORDS.test(q) && !/\bwhy\b|\breasons?\b/i.test(q)) return personPlan(r.people[0], q);
  if (AGGREGATE.test(q) || DOCUMENT_WORDS.test(q)) return null;
  if (one && (PERSON_LOOKUP.test(q) || q.split(/\s+/).length <= 4)) return personPlan(r.people[0], q);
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

const RECORD_ASK = /\b(?:status|stands?|sent|send|shared|forwarded|submitted|hired|placed|selected|rejected|offers?|got (?:a |the )?job|compan(?:y|ies))\b/i;
const OVERVIEW_ASK = /\b(?:tell me|about|profile|details|summary|journey|history|update|doing|everything)\b|\bhow(?: i|')s\b/i;

/**
 * One person's plan: the person tool, with a first line written by code (recipes.ts personHead): the profiles sent, the companies,
 * the outcome at each, and a guess in the question confirmed or corrected (2026-12-26 review: "Yes," opened the answer to "i guess
 * X is not hired" before saying they were hired).
 */
function personPlan(p: { uid: string; name: string }, q: string): Plan {
  // where their profiles stand ("is X hired", "X's status", "where was X sent") reads the record only; "tell me about X",
  // "X update" and "how is X doing" keep everything (2026-12-26 eval: 13 blocks for "is X hired?")
  const asked = personFocus(q);
  const focus: PersonFocus = asked === "overview" && RECORD_ASK.test(q) && !OVERVIEW_ASK.test(q) ? "record" : asked;
  const counts = /\b(?:how many|number of|count)\b/i.test(q);
  const claim = personClaim(q);
  const yesno = /^\s*(?:is|was|has|did|does)\b/i.test(q) && /\b(?:hired|placed|selected|rejected|offer)\b/i.test(q);
  const calls: Plan["calls"] = [{ tool: "person", title: p.name, name: p.uid, focus }];
  // "is X hired?": who else that company hired from our profiles, so the answer can say "one of the 2 people it hired"
  // (2026-12-26 review, r30). No rows when they were not hired.
  if (claim || yesno || /\b(?:hired|placed|selected|offers?)\b/i.test(q)) {
    const uid = p.uid.replace(/'/g, "''");
    calls.push({
      tool: "sql",
      title: "People the company that hired them hired from our profiles",
      sql: `select company, count(*) as people_hired_there, string_agg(name, ', ' order by name) as names from shares where status = 'selected' and company in (select company from shares where uid = '${uid}' and status = 'selected') group by company order by company`,
    } as Plan["calls"][number]);
  }
  return {
    intent: "lookup",
    calls,
    recipe: "person",
    meta: { name: p.name, focus, claim, yesno, counts, before: /\bbefore (?:getting |being |he |she |they )?(?:got |was |were )?(?:hired|placed|selected|the offer)\b/i.test(q) },
  };
}

export const CHITCHAT_REPLY =
  "Hi! I can help you get more Academy people placed. Ask me about company interviews and results, who is active with which company, why people get rejected, who fits an open role, or any one person or company. Try: \"Which interviews are coming up?\", \"What should we do to increase placements?\" or \"Why does Calix reject our people?\"";
