/**
 * "Ask the pool" — what the person is asking for, decided by code before any model, for the intents the team's own
 * questions showed (2026-12-14 logs): resume links, a manager's overview, and questions that can't be understood
 * without more. Each returns a ready plan (or a clarifying question with options that are complete questions, so
 * one tap asks the right thing), or null to leave the question to the planner. Pure (selftested).
 */
import type { Plan, PlanCall } from "./planner";
import { jaroWinkler, normalize, type Resolution, type RosterIndex } from "./resolver";
import { periodOf } from "./router";

const RESUME = /\b(?:resumes?|résumés?|cvs?)\b/i;

/** "Give me X's resume", "resume links of people who applied to Zaggle", "link I meant" right after a resume question. */
export function asksResumeLinks(question: string, earlier = ""): boolean {
  const q = question.trim();
  if (!RESUME.test(q)) return RESUME.test(earlier) && /^\W*(?:(?:the|its|their|his|her|a|that)\s+)?(?:links?|urls?|pdfs?|files?|downloads?)\b|\blinks?\s+i\s+meant\b|\bi\s+meant\s+(?:the\s+)?links?\b/i.test(q);
  // what a resume SAYS is a document search, not a link
  if (/\bwhose\s+(?:resumes?|cvs?)\b|\b(?:resumes?|cvs?)\s+(?:that\s+|which\s+)?(?:mention|mentions|shows?|says?|contains?|has|have|with)\b|\bin\s+(?:their|the|his|her)\s+(?:resumes?|cvs?)\b|\bhow many\s+(?:resumes?|cvs?)\b/i.test(q)) return false;
  return /\b(?:links?|urls?|pdfs?|files?|download|open)\b/i.test(q) || /\b(?:give|send|share|get|show|fetch|need|want|find|provide)\b[^.?]{0,50}\b(?:resumes?|cvs?)\b/i.test(q) || /\b(?:resumes?|cvs?)\s+(?:of|for)\b/i.test(q) || /['’]s\s+(?:resumes?|cvs?)\b/i.test(q);
}

/** The words after "of" / "for" that look like a person's name ("resume of Kiran Tejaa"). */
function namedAfter(question: string): string {
  const m = /\b(?:resumes?|cvs?|links?)\s+(?:links?\s+)?(?:of|for)\s+([a-z][a-z .'-]{2,60})/i.exec(question) ?? /\b([a-z][a-z .'-]{2,60})['’]s\s+(?:resumes?|cvs?)\b/i.exec(question);
  const words = (m?.[1] ?? "").replace(/\b(?:who|that|which|all|the|our|every|everyone|people|students?|candidates?|applied|applying|this|last|in|at|to|from)\b.*$/i, "").trim();
  return words.split(/\s+/).length <= 5 ? words : "";
}

/** People whose name is close to what was typed ("Kiran Tejaa" → "Kiran Teja Reddy"), best first. */
export function closestNames(index: Pick<RosterIndex, "people">, typed: string, n = 4): string[] {
  const t = normalize(typed);
  if (t.length < 3) return [];
  const words = t.split(" ").filter((w) => w.length > 1);
  return index.people
    .map((p) => {
      const name = normalize(p.name);
      const parts = name.split(" ");
      // each typed word against its best name word, so word order and extra initials don't matter
      const score = words.reduce((s, w) => s + Math.max(...parts.map((x) => jaroWinkler(w, x))), 0) / Math.max(1, words.length);
      return { name: p.name, score: Math.max(score, jaroWinkler(t, name)) };
    })
    .filter((x) => x.score >= 0.86)
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
    .map((x) => x.name);
}

const CLARIFY = (question: string, options: string[]): Plan => ({ intent: "clarify", clarify: { question, options: options.slice(0, 4) }, calls: [] });

/**
 * Resume links: of one person, of everyone who applied to a company, in a period, or sent by us. "Any" / "latest" = the most
 * recent ones. Nothing to go on → one question with four complete choices. A name we can't find → the closest names.
 */
export function resumePlan(question: string, r: Resolution, today: string, index: Pick<RosterIndex, "people">, earlier?: { question: string; r: Resolution }): Plan | null {
  if (!asksResumeLinks(question, earlier?.question)) return null;
  const follow = !RESUME.test(question) || /\b(?:their|his|her|them|this person|that person|same)\b/i.test(question);
  const people = r.people.length || r.ambiguousPeople.length || !follow ? r.people : (earlier?.r.people ?? []);
  const ambiguous = r.people.length ? [] : r.ambiguousPeople;
  const companies = r.companies.length || !follow ? r.companies : (earlier?.r.companies ?? []);
  const text = follow && earlier ? `${earlier.question} ${question}` : question;
  const period = periodOf(text.toLowerCase(), today);
  const any = /\b(?:any|some|anyone|latest|recent|newest|last few|few)\b/i.test(question);
  const all = /\b(?:all|every|everyone|each)\b/i.test(question);
  if (!people.length && ambiguous.length > 1) return CLARIFY("More than one person has that name. Whose resume do you need?", ambiguous.slice(0, 4).map((p) => `Resume links of ${p.name}`));
  if (!people.length && !companies.length && !period && !any) {
    const typed = namedAfter(text);
    const near = typed ? closestNames(index, typed) : [];
    if (typed && near.length) return CLARIFY(`I couldn't find "${typed}" in the pool. Did you mean one of these?`, near.map((n) => `Resume links of ${n}`));
    if (typed && !all) return CLARIFY(`I couldn't find anyone called "${typed}" in the Academy pool. Whose resume do you need?`, ["Resume links of people who applied this week", "Resume links of people who applied this month", "Latest resume links", "Resume links of people we sent to companies this month"]);
    return CLARIFY("Whose resume links do you need? Tell me a person, a company or a period, for example:", ["Resume links of people who applied this week", "Resume links of people who applied this month", "Latest resume links", "Resume links of people we sent to companies this month"]);
  }
  const filters: NonNullable<PlanCall["filters"]> = [];
  if (people.length) filters.push(people.length === 1 ? { field: "uid", op: "eq", value: people[0].uid } : { field: "uid", op: "in", values: people.slice(0, 20).map((p) => p.uid) });
  if (companies.length) filters.push(companies.length === 1 ? { field: "company", op: "eq", value: companies[0] } : { field: "company", op: "in", values: companies.slice(0, 10) });
  if (period) filters.push({ field: "on_date", op: "between", values: [period.from, period.to] });
  if (/\b(?:sent|shared|we sent|forwarded)\b/i.test(question)) filters.push({ field: "via", op: "eq", value: "sent_by_us" });
  else if (/\bappl(?:y|ied|ication|ications|ying)\b/i.test(question)) filters.push({ field: "via", op: "eq", value: "applied" });
  const who = people.length === 1 ? people[0].name : companies.length === 1 ? companies[0] : "the pool";
  return {
    intent: "list",
    standalone: `Resume links${people.length ? ` of ${people.map((p) => p.name).join(", ")}` : ""}${companies.length ? ` for ${companies.join(", ")}` : ""}${period ? ` ${period.said}` : ""}`,
    calls: [
      { tool: "query", title: `Resume links: ${who}${period ? `, ${period.said}` : ""}`, entity: "resumes", select: ["name", "uid", "company", "role", "via", "on_date", "resume_url"], filters, order_by: [{ by: "on_date", dir: "desc" }], limit: any && !people.length && !companies.length && !period ? 15 : 300 } as PlanCall,
      // nothing in that period: the latest ones of the same person or company say when there was something
      ...(period && (people.length || companies.length) ? [{ tool: "query", title: `Latest resume links: ${who}, any date`, entity: "resumes", select: ["name", "uid", "company", "role", "via", "on_date", "resume_url"], filters: filters.filter((f) => f.field !== "on_date"), order_by: [{ by: "on_date", dir: "desc" }], limit: 10 } as PlanCall] : []),
    ],
  };
}

/** "What's going on in the Academy?", "give me an overview", "how are placements doing": a manager's view in different people. */
const OVERVIEW =
  /\b(?:what(?:'s|s| is| has been)?\s+(?:going on|happening)|overview|big picture|snapshot|health check|status report|state of)\b|\bhow (?:is|are) (?:the )?(?:academy|placements?|we|things|it) (?:doing|going|looking)\b|\b(?:academy|placements?|pool) (?:status|update|overview|report|summary|health|numbers)\b|\b(?:update|report|summary|briefing) (?:on|of|about|for) (?:the )?(?:academy|placements?|pool)\b|\b(?:explain|tell) me (?:about )?(?:the )?(?:academy|placements?) (?:situation|status)\b/i;

export function overviewPlan(question: string, r: Resolution, today: string): Plan | null {
  if (!OVERVIEW.test(question) || r.people.length || r.ambiguousPeople.length || r.companies.length) return null;
  const p = periodOf(question.toLowerCase(), today);
  if (p) return { intent: "analysis", calls: [{ tool: "summary", title: "Summary", from: p.from, to: p.to }] };
  return { intent: "analysis", calls: [{ tool: "overview", title: "Academy overview" } as PlanCall] };
}

/** The words the team and the data use, in plain English. Only what the data itself defines; nothing guessed. */
const TERMS: Array<[RegExp, string]> = [
  [/^tr ?-?1$|^technical round 1$/, "TR1 is the company's first technical interview: the first round where the company's team tests technical skills, usually after the resume is accepted (and after an online test or assignment, when the company has one)."],
  [/^tr ?-?2$|^technical round 2$/, "TR2 is the company's second technical interview, after TR1. It usually goes deeper into projects, problem solving or the role's tech stack."],
  [/^tr ?-?3$|^tr ?-?4$|^technical round [34]$/, "TR3 and TR4 are further technical interviews some companies hold after TR2."],
  [/^hr( round)?$/, "The HR round is the company's interview with its HR team, usually near the end: background, expectations, joining and pay."],
  [/^mr$|^managerial( round)?$/, "MR is the managerial round: an interview with a manager of the team that is hiring, usually after the technical rounds."],
  [/^oa$|^online assessment$/, "OA is the company's online assessment: a test (coding, aptitude or technical questions) taken before or instead of the first interview. It is the company's test, not our internal exam."],
  [/^ctc$/, "CTC (cost to company) is the yearly pay range of a role, as the company gave it to us, in lakhs per annum (LPA)."],
  [/^lpa$|^8 ?lpa\+?$/, "LPA means lakhs per annum, the yearly pay of a role. \"8 LPA+\" means roles whose pay starts at 8 lakhs a year or more."],
  [/^internal score$/, "The internal score is our own Academy score of a person, from 0 to 100, based on our assessments. It is ours, not a company's."],
  [/^(the )?(academy )?(assessed )?pool$/, "The pool is the Academy assessed pool: the people in the \"Academy > 8 LPA Assessed Pool\" sheet, all of whom have taken our assessments."],
  [/^job matches?$/, "Job matches are possible fits our matching tool found between a person's resume and an open role they haven't been sent for yet. They are suggestions for a person to check, not applications."],
  [/^no[- ]?shows?$|^did not attend$/, "A no-show means the person did not turn up for a company interview or test that was set up for them. It counts against them with the company, so we confirm attendance before each round."],
  [/^(in process|awaiting|on hold|closed|shared)( status)?$/, "These are where a profile stands with a company: shared = we sent it and the company hasn't started rounds; in process = in the company's rounds; awaiting = a round is done and we're waiting for the result; on hold = the company paused the role; closed = the company closed the role before a result."],
];

/**
 * The known terms a longer question asks about ("what is TR1 and how many people cleared it" → TR1's definition). For
 * answers written by code, which can't explain a word on their own. Pure.
 */
export function definitionsAsked(question: string): string[] {
  const out: string[] = [];
  const re = /\b(?:what(?:'s| is| are| does| do)|meaning of|define|explain(?: the term)?)\s+(?:an?\s+|the\s+)?["'“]?([a-z0-9 +/.-]{2,40}?)["'”]?\s*(?:mean|means|stand for|stands for)?\s*(?=\band\b|[?,.;]|$)/gi;
  for (const m of question.matchAll(re)) {
    const hit = TERMS.find(([t]) => t.test(m[1].toLowerCase().trim()));
    if (hit && !out.includes(hit[1])) out.push(hit[1]);
  }
  return out;
}

/** "What does TR1 mean?", "define CTC": a plain definition, answered without the data. */
export function termPlan(question: string): Plan | null {
  const m = /^\s*(?:what(?:'s| is| are| does| do)\s+|meaning of\s+|define\s+|explain(?: the term)?\s+)(?:an?\s+|the\s+)?["'“]?([a-z0-9 +/.-]{2,40}?)["'”]?\s*(?:mean|means|stand for|stands for)?\s*\??\s*$/i.exec(question);
  if (!m) return null;
  const term = m[1].toLowerCase().trim();
  const hit = TERMS.find(([re]) => re.test(term));
  return hit ? { intent: "chitchat", calls: [], reply: hit[1] } : null;
}

/**
 * "Which of MY people…", "how many have I not called": nobody signs in yet, so the chat can't know who "my" is (2026-12-15).
 * Ask, with the same question for each mentor as one-tap options.
 */
export function mentorPlan(question: string, mentors: string[]): Plan | null {
  const q = question.trim();
  const mine = /\bmy\s+(?:own\s+)?(?:people|mentees?|students?|candidates?|group|team|batch|learners?|kids|pool|profiles?)\b/i.test(q) || /\b(?:have|did|should|can)\s+i\s+(?:not\s+)?(?:call|called|contact|contacted|message|messaged|meet|met|follow(?:ed)? up|spoke|spoken|sent|send|share|shared|mentor)\b|\bi\s+(?:have(?:n't| not)?|did(?:n't| not)?)\s+(?:call|called|contact|contacted|message|messaged|met|follow(?:ed)? up|spoken|sent|shared)\b/i.test(q);
  if (!mine || !mentors.length || mentors.some((m) => new RegExp(`\\b${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(q))) return null;
  const as = (m: string) =>
    q
      .replace(/\bmy\b/gi, `${m}'s`)
      .replace(/\b(have|did|should|can)\s+i\b/gi, (_x, v: string) => `${v === "have" ? "has" : v} ${m}`)
      .replace(/\bi\s+(have|did)\b/gi, (_x, v: string) => `${m} ${v === "have" ? "has" : v}`)
      .replace(/\bme\b/gi, m);
  return CLARIFY("Whose people do you mean? I don't know who is asking yet.", mentors.slice(0, 4).map(as));
}

/**
 * A question that only makes sense after an answer ("any drill downs?", "show visualisation", "more details") asked with
 * nothing before it: ask what about. After an answer, "any drill downs?" offers the ways to split it.
 */
export function vaguePlan(question: string, hasHistory: boolean): Plan | null {
  const q = question.trim().toLowerCase().replace(/[?.!]+$/, "").trim();
  const drill = /^(?:(?:any|more|some|show|give)\s+(?:me\s+)?)?(?:drill[- ]?downs?|breakdowns?|break (?:it|this|that)? ?down|split (?:it|this|that)|deeper|go deeper|dig deeper)(?:\s+(?:please|here|on (?:this|that|it)))?$/.test(q);
  const visual = /^(?:(?:can you |please )?(?:show|draw|make|give)(?: me)?(?: an?| the)? )?(?:visuali[sz]ations?|charts?|graphs?|plots?|visual)(?: (?:please|for (?:this|that|it)|of (?:this|that|it)))?$/.test(q);
  const more = /^(?:(?:more|full|all|the)\s+)?(?:details?|info|information|explain|elaborate|why|and|what about (?:it|that|them|this)|tell me more|show (?:me )?more|the list|the data)$/.test(q);
  // "what about last month" with nothing before it: about what?
  const about = /^(?:and |so |ok |okay )?what about\s+(.{3,40})$/.exec(q);
  if (!hasHistory && about) {
    const rest = about[1];
    return CLARIFY(`What would you like to know about ${rest}?`, [`What happened ${rest}`, `How many people were hired ${rest}`, `How many people applied ${rest}`, `How many people we sent to companies ${rest}`]);
  }
  if (hasHistory) {
    if (!drill) return null;
    return CLARIFY("How should I split the last answer?", ["Split that by round", "Split that by company", "Split that by mentor", "Split that by month"]);
  }
  if (!drill && !visual && !more) return null;
  return CLARIFY("What would you like to see? Pick one or type your own question.", ["Funnel for each company: sent, in rounds, hired, rejected", "Where are our people rejected, by round", "Applications month by month", "What is going on in the Academy"]);
}
