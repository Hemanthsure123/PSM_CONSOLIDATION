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

/**
 * A question that only makes sense after an answer ("any drill downs?", "show visualisation", "more details") asked with
 * nothing before it: ask what about. After an answer, "any drill downs?" offers the ways to split it.
 */
export function vaguePlan(question: string, hasHistory: boolean): Plan | null {
  const q = question.trim().toLowerCase().replace(/[?.!]+$/, "").trim();
  const drill = /^(?:(?:any|more|some|show|give)\s+(?:me\s+)?)?(?:drill[- ]?downs?|breakdowns?|break (?:it|this|that)? ?down|split (?:it|this|that)|deeper|go deeper|dig deeper)(?:\s+(?:please|here|on (?:this|that|it)))?$/.test(q);
  const visual = /^(?:(?:can you |please )?(?:show|draw|make|give)(?: me)?(?: an?| the)? )?(?:visuali[sz]ations?|charts?|graphs?|plots?|visual)(?: (?:please|for (?:this|that|it)|of (?:this|that|it)))?$/.test(q);
  const more = /^(?:(?:more|full|all|the)\s+)?(?:details?|info|information|explain|elaborate|why|and|what about (?:it|that|them|this)|tell me more|show (?:me )?more|the list|the data)$/.test(q);
  if (hasHistory) {
    if (!drill) return null;
    return CLARIFY("How should I split the last answer?", ["Split that by round", "Split that by company", "Split that by mentor", "Split that by month"]);
  }
  if (!drill && !visual && !more) return null;
  return CLARIFY("What would you like to see? Pick one or type your own question.", ["Funnel for each company: sent, in rounds, hired, rejected", "Where are our people rejected, by round", "Applications month by month", "What is going on in the Academy"]);
}
