/**
 * "Ask the pool" — recipes: the same KIND of question always gets the same plan, whatever the wording (2026-12-25).
 *
 * The team's own questions (chat log, 14-15 Dec 2026) got answers that changed with the words: "the student rejected in 90% of
 * the opportunities" gave two people at 100% (2 of 2) once and "no one" the next time; "why do some get selected and others
 * rejected" put a 1.7-point gap in our internal score forward as the finding; "show visualisation" after a company's funnel
 * answered about every company; "show an interview transcript" said none exist, when they are only not loaded. Each recipe
 * here returns a ready plan with:
 *  - fixed queries (the same numbers for every rewording),
 *  - `assume`: the reading it uses, in ONE sentence, shown in italics right under the code-written answer (first line when
 *    there is none), so a question that can be read two ways says how (2026-12-26: under the answer, not above it),
 *  - `notes`: what the writer must do with the blocks (sizes, kinds of evidence, an example person).
 * Or null, to leave the question to the next step. Pure (selftested in scripts/chat-recipes-selftest.ts).
 */
import type { Plan, PlanCall } from "./planner";
import { jaroWinkler, type Resolution } from "./resolver";
import type { ChatState } from "./engine";
import { stageOrderExpr } from "./semantic-model";
import { asksResumeLinks, unaccent } from "./intents";
import { MONTH_FULL, OPEN_START, crpMonthsWords, crpSql, istToday, monthAt, monthsNamed, periodAsked, periodSql, undatedSql, type MonthAsked, type PeriodAsked } from "./periods";
import { plainDate } from "./words";

/** A company decision about a person: hired or rejected. Roles that closed, paused or are still running decided nothing. */
const DECIDED = "status in ('selected','rejected')";
/** The fewest decisions a rate is given on (a rate on 2 chances says nothing: "100%" was 2 of 2 on 14 Dec). */
export const MIN_BASE = 5;

const PAY_OR_TIME = /\b(?:lpa|ctc|lakhs?|salar\w*|packages?|today|yesterday|tomorrow|this (?:week|month|year)|last (?:week|month|year)|since|in (?:jan\w*|feb\w*|mar\w*|apr\w*|may|june?|july?|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*))\b|\d\s*lpa\b/i;
// "what is causing these rejections" is a why too (2026-12-27 probe)
const WHY = /\bwhy\b|\breasons?\b|\bbecause\b|\bexplain\b|\bcaus(?:es?|ed|ing)\b|\banaly[sz]\w*|\banlsy\w*|\binsights?\b/i;

const sql = (title: string, query: string): PlanCall => ({ tool: "sql", title, sql: query.replace(/\s+/g, " ").trim() }) as PlanCall;
/** A text value inside a recipe's SQL (names and companies come from our own data, quotes doubled all the same). */
const lit = (s: string) => `'${String(s).replace(/'/g, "''")}'`;

// ---------------------------------------------------------------------------------------------------------------------------
// 0. The words people use for the same thing, shared by every trigger below (2026-12-26: "forwarded", "clients", "JDs", "got an
//    offer" and "dropped" reached some recipes and not others). Tested on lower-case text without accents.
// ---------------------------------------------------------------------------------------------------------------------------

/**
 * The team's short forms and typos in the words the triggers know (2026-12-27): "what happend to all the X applicants", "hows
 * the X process going for our ppl", "why r there more X applications than ppl" and "any cos that never rejected anyone" went
 * to the AI planner, because no trigger knew "happend", "hows", "r", "ppl" or "cos". A whitelist of whole words; "cos", "r"
 * and "u" change only next to the words that make them mean companies / are / you ("n" is never changed: "how many applied n
 * how many we shared" must stay two counts). Only the code plans read this text: names, the cache and the AI planner keep the
 * words as typed.
 */
export function informalWords(text: string): string {
  return String(text ?? "")
    .replace(/\b(?:happend|happnd|happned|hapened|hapend)\b/gi, "happened")
    .replace(/\b(?:ppl|ppls|peeps|folks)\b/gi, "people")
    .replace(/\bhows\b/gi, "how is")
    .replace(/\bwhats\b/gi, "what is")
    .replace(/\bwheres\b/gi, "where is")
    .replace(/\b(?:pls|plz|pleas)\b/gi, "please")
    .replace(/\babt\b/gi, "about")
    // "which compny hired most": with "ppl" read as people, the typo made it a ranking of people (2026-12-27, chat-v1 hx02)
    .replace(/\b(?:compny|compnay|comapny|cmpany|copmany|campany|compamy)\b/gi, "company")
    .replace(/\b(?:compnies|comapnies|compnaies|companys|compnys|companis)\b/gi, "companies")
    .replace(/\b(any|which|what|the|all|top|those|these|many|other|more|some|no)\s+cos\b(?![&'’-])/gi, "$1 companies")
    .replace(/\bcos\s+(that|which|where|with|who)\b/gi, "companies $1")
    .replace(/\b(why|how|where|what|who|which|there|they|we|you|u|these|those|rest|them|all|people)\s+r\b(?![&'’-])/gi, "$1 are")
    .replace(/\br\s+(there|they|we|you|u|the|these|those|our)\b/gi, "are $1")
    .replace(/\bu\s+(gave|said|showed|told|sent|shared|counted|have|had|mean|are|were|can|could)\b/gi, "you $1")
    .replace(/\b(did|do|can|could|have|are|were|thank)\s+u\b(?![&'’-])/gi, "$1 you");
}

/** Sending a profile to a company: sent, shared, forwarded, submitted, pushed. */
// "how many profiles went to Zaggle in november" is a send too, when profiles / CVs went (2026-12-27 probe: it went to the AI planner)
const SENT_WORDS = /\bsen(?:d|ds|t|ding)\b|\bshar(?:e|ed|es|ing)\b|\bforward(?:ed|ing|s)?\b|\bsubmit(?:ted|ting|s)?\b|\bpushed\b|\b(?:profiles?|resumes?|cvs?)\s+went\s+to\b/;
/** What we send: profiles, résumés, CVs. */
const PROFILE_WORDS = /\bprofiles?\b|\bresumes?\b|\bcvs?\b/;
/** A company by its other names: client, firm, employer, organisation. Kept as a source so longer patterns can hold it. */
// "cos" is short for companies ("which cos took 3 or more", 2026-12-27), never the "because" of "cos we sent them" / "cos of"
const CO = String.raw`(?:compan\w*|clients?|firms?|employers?|organi[sz]ations?|cos\b(?!\s+(?:i|we|you|they|he|she|it|its|that|this|there|the|a|an|our|my|his|her|their|u|of)\b))`;
const COMPANY_WORDS = new RegExp(String.raw`\b${CO}`);
/** A company's openings: roles, positions, openings, vacancies, JDs, job descriptions, postings, requirements, CRPs. */
const ROLE_WORDS = /\broles?\b|\bopenings?\b|\bpositions?\b|\bvacanc\w*|\brequirements?\b|\bjobs?\b|\bcrps?\b|\bjds?\b|\bjob descriptions?\b|\bjob posts?\b|\bpostings?\b/;
/** A company turning someone down: rejected, dropped, turned down, didn't clear, not selected, failed. */
const REJECT_WORDS = /\breject\w*|\bdropped\b|\bturned down\b|\bdid ?n[o']?t (?:clear|make it|get through|pass)\b|\bnot (?:cleared|selected)\b|\bfail(?:ed|s)?\b/;
/**
 * A hire: placed, hired, selected, an offer or a job, recruited, landed, converted. "Selected for TR2" moved on to a round; it
 * is not a hire. "got full time jobs", "secured an internship role" are hires too (2026-12-27: they went to the roles taken on).
 */
const HIRE_WORDS = /\bplacements?\b|\bpla?ce?d\b|\bhires\b|\bhired\b|\bselections?\b|\bselected\b(?! (?:for|in|to|at) (?:the )?(?:tr ?\d|technical|rounds?|interviews?|tests?|assignments?|next|oa|hr|mr|managerial))|\boffers?\b|\bgot (?:a |the )?(?:(?:full[- ]?time|fte|permanent|intern(?:ship)?) )?jobs?\b|\b(?:got|secured|bagged) (?:a |an |the )?(?:full[- ]?time|fte|permanent|intern(?:ship)?) (?:roles?|positions?)\b|\bconver(?:t|sion)\w*|\brecruited\b|\blanded\b/;
/** "no. of", "num of", "count of", "hw many": how many. */
const COUNT_WORDS = /\bho?w many\b|\bnumber of\b|\bno\.? of\b|\bnum of\b|\bcount\b|\btotal\b/;
/**
 * People, in the team's words too: students, people, ppl, folks, candidates, learners, mentees, freshers, grads, kids, guys
 * (2026-12-27). Not PEOPLE_WORDS (ranking's, which also holds "who" and "profiles").
 */
const PEOPLE_NOUNS = /\b(?:students?|studnets?|people|ppl|folks|persons?|candidates?|learners?|mentees?|freshers?|grads?|graduates?|kids|guys)\b/;
/** A rate asked for: conversion, rate, ratio, %, percent, and how it is worked out (2026-12-27). */
const RATE_WORDS = /\bconver(?:t|ts|ted|sion|sions)\b|\brates?\b|\bratios?\b|%|\bpercent\w*|\bformula\b|\bcalculat\w*|\bworked out\b|\bwork(?:ed)? it out\b/;
/**
 * The rate leads even when counts are asked with it (2026-12-27): "how many we sent vs got hired, and how did u calculate the %"
 * wants the division first, not two counts and a rate after them.
 */
const RATE_FIRST = /\bvs\.?\b|\bversus\b|\bagainst\b|\bcalculat\w*|\bworked out\b|\bformula\b|\bhow (?:is|was|did|do) (?:it|u|you|this|that|we)\b|\b(?:sen[dt]|shared?)\b[^.?]{0,40}\b(?:hired|selected|placed|converted)\b/;
/**
 * The year of a batch: "2026 passouts", "2025 batch", "'26 grads", "class of 2026", "graduating in 2027", "2k26" (2026-12-27).
 * Shared by placements, ranking, applications and products: a batch named is a filter on every block, never silently dropped.
 */
export function batchOf(question: string): { year: number; words: string } | null {
  const q = unaccent(question.toLowerCase());
  const m =
    /\b(20\d\d)\s*-?\s*(?:batch(?:es)?|yog|pass(?:ed)?\s*-?\s*outs?|grads?|graduates?|graduating|freshers?)\b/.exec(q) ??
    /\b(?:batch|yog|class|pass(?:ed|ing)?\s*-?\s*outs?|graduat\w*)\s*(?:of|in|year)?\s*(20\d\d)\b/.exec(q) ??
    /(?:^|[\s(])['’](2\d|3[0-2])\s*-?\s*(?:batch|yog|pass(?:ed)?\s*-?\s*outs?|grads?|graduates?|freshers?)\b/.exec(q) ??
    /\b(2[2-9]|3[0-2])\s*batch\b/.exec(q) ??
    /\b2k(2\d|3[0-2])\b/.exec(q);
  if (!m) return null;
  const year = m[1].length === 2 ? 2000 + Number(m[1]) : Number(m[1]);
  return { year, words: `${year} batch` };
}
/**
 * A floor on a count (2026-12-27): "3 or more", "at least 5", "4+", "more than 2" (= 3), "over 10" (= 11), "twice" / "multiple"
 * (= 2). words are the user's own, printed as typed. subject says what is counted: companies that hired n or more of our
 * people ("company"), people hired n or more times ("person"), or a minimum base of profiles / decisions / applications
 * ("base", never a hire floor). Pay, percentages and time spans are not counts.
 */
export function countFloorOf(question: string): { n: number; words: string; subject: "company" | "person" | "base" } | null {
  const q = unaccent(question.toLowerCase());
  const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const val = (s: string) => (NUM[s] ?? Number(s));
  const unit = /^\s*(?:lpa|l\b|lakhs?|lacs?|k\b|%|percent|days?|weeks?|months?|years?|yrs?|hrs?|hours?|mins?|minutes?)/;
  const n0 = String.raw`(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)`;
  const tries: Array<[RegExp, number]> = [
    // ("students placed in two or more companies": a number word too, 2026-12-27 probe)
    [new RegExp(String.raw`(?<!top\s)\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:\+|or more|or above|and above|and more|plus)(?![\d.])`), 0],
    [new RegExp(String.raw`\b(?:at ?least|min(?:imum)?(?: of)?|no less than)\s+${n0}\b|(?:>=|≥)\s*(\d{1,3})\b`), 0],
    [new RegExp(String.raw`\b(?:more than|over|above|greater than)\s+${n0}\b|>\s*(\d{1,3})\b`), 1],
  ];
  for (const [re, plus] of tries) {
    const m = re.exec(q);
    if (!m) continue;
    const raw = m.slice(1).find(Boolean)!;
    const after = q.slice(m.index + m[0].length);
    if (unit.test(after) || unit.test(q.slice(m.index + m[0].indexOf(raw) + raw.length))) continue;
    const n = val(raw) + plus;
    return { n, words: m[0].trim(), subject: floorSubject(after, q) };
  }
  const m = /\btwice\b|\bmore than once\b|\bmultiple\b|\bseveral\b|\brepeat\w*/.exec(q);
  return m ? { n: 2, words: m[0], subject: floorSubject(q.slice(m.index + m[0].length), q) } : null;
}
function floorSubject(after: string, q: string): "company" | "person" | "base" {
  const noun = /^\s*(?:(?:of|our|the|from|from our|of our|of the)\s+)*([a-z]+)/.exec(after)?.[1] ?? "";
  if (/^(?:profiles?|cvs?|resumes?|sent|shared|sends?|decisions?|decided|applications?|applicants?|rounds?|interviews?)$/.test(noun)) return "base";
  if (/^(?:offers?|jobs?|companies|times|cos)$/.test(noun)) return "person";
  if (PEOPLE_NOUNS.test(noun)) return "company";
  if (/^(?:hires?|placements?|selections?|people)$/.test(noun)) return COMPANY_WORDS.test(q) ? "company" : "person";
  return COMPANY_WORDS.test(q) ? "company" : PEOPLE_NOUNS.test(q) ? "person" : "base";
}
/** "least / fewest / lowest / bottom", but not "at least 5" or "minimum 3" (2026-12-27: "at least 5 sent" set least). */
export function asksLeast(question: string): boolean {
  return LEAST.test(unaccent(question.toLowerCase()).replace(/\bat ?least\b|\b(?:min(?:imum)?|no less than)\s+(?:of\s+)?\d+/g, " "));
}
/**
 * "first placement of december", "earliest hire", "who was placed first" ("first"); "latest", "most recent", "last placement"
 * ("last") (2026-12-27). Not "first week", "last month", "first round". With hire days known the answer names the person, the
 * company and the day; with only a month, the order inside the month is not known and is said so. Shares (shared_on) and
 * applications (applied_on) can read it the same way.
 */
export function endAsked(question: string): "first" | "last" | "" {
  const q = unaccent(question.toLowerCase());
  if (/\b(?:first|earliest|1st)\s+(?:ever\s+)?(?:placements?|hires?|offers?|selections?|one|person|student|candidate|profiles?|interviews?|applications?)\b|\bfirst (?:to (?:get|be) )?(?:placed|hired|selected)\b|\b(?:placed|hired|selected) first\b|\bwho got the first (?:offer|job)\b/.test(q)) return "first";
  if (/\bmost recent\w*|\blatest\b|\brecently\b|\blast (?:one|hire|placement|offer|selection|person|student|candidate)\b|\bnewest\b|\b(?:placed|hired|selected) last\b/.test(q)) return "last";
  return "";
}
/**
 * The job type asked about, as the CRP marks it (shares.job_type / requirements.job_type hold exactly these three values):
 * "full time" / "FTE" / "permanent", "internship offers", "intern cum full time" / "intern + PPO" (2026-12-27). by = a split by
 * job type was asked ("full time vs internship", "by job type"), so nothing is cut.
 */
export function jobTypeOf(question: string): { type: "Full time" | "Intern cum fulltime" | "Internship" | ""; by: boolean } | null {
  const q = unaccent(question.toLowerCase());
  const by = /\bby job ?types?\b|\bjob ?types? ?-?wise\b|\b(?:which|what|each|per) job ?types?\b|\btypes? of (?:roles?|jobs?|offers?)\b|\bfull[- ]?time (?:vs\.?|versus|or|and) intern\w*|\bintern\w* (?:vs\.?|versus|or|and) full[- ]?time\b/.test(q);
  const type = /\bintern(?:ship)?s?\s*(?:cum|\+|plus|to|with|then|and|&|->)\s*(?:a\s+)?(?:full[- ]?time|fte|ppo|permanent)\b|\bintern[- ]cum[- ]full[- ]?time\b/.test(q) && !by
    ? "Intern cum fulltime"
    : /\bfull[- ]?time\b|\bfte\b|\bpermanent\b/.test(q)
      ? "Full time"
      : /\bintern(?:ship)?s?\b(?=[^.?]{0,20}\b(?:offers?|hires?|placements?|roles?|jobs?|selections?|positions?)\b)|\bgot (?:an? )?internships?\b|\binternships?\b/.test(q)
        ? "Internship"
        : "";
  return type || by ? { type: by ? "" : type, by } : null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// 1. "The student rejected in 90% of the opportunities, and why" / "who gets rejected the most"
// ---------------------------------------------------------------------------------------------------------------------------

/** "Which students get rejected the most / in 90% of their chances" (about people, not about companies or rounds). */
export function asksRejectedMost(question: string): boolean {
  const q = question.toLowerCase();
  // "which must-have skill is most often missing from the résumés of people rejected …": about skills, not people (2026-12-25)
  // "dropped", "turned down", "didn't clear" are rejections too; "the maximum number of times" is no count (2026-12-26)
  if (!REJECT_WORDS.test(q) || /\bhow many\b|\bcount\b|\bnumber of\b(?! times)|\bskills?\b|\bmust[- ]haves?\b/.test(q)) return false;
  // "which company rejects the most", "at which round": the companies or the rounds, not the people
  if (new RegExp(String.raw`\b(?:which|what|top)\s+(?:\w+\s+)?(?:${CO}|rounds?|stages?|roles?|tracks?|mentors?)\b|\b${CO} (?:that |who )?(?:reject|dropped|turned down)|\bwhere\b|\bat which\b`).test(q)) return false;
  // "why do some get placed while others keep getting rejected": a comparison of the two groups, not a list of people
  if (/\b(?:select\w*|hired|placed|offers?)\b/.test(q) && /\bsome\b|\bothers?\b|\bwhile\b|\bvs\.?\b|\bversus\b|\bdifferen/.test(q)) return false;
  const most = /\bthe most\b|\bmost (?:often|times|of (?:the|their))\b|\bhighest\b|\bmax(?:imum)?\b|\bevery ?time\b|\balways\b|\brepeatedly\b|\bagain and again\b|\bkeep(?:s)? (?:getting|being) reject|\bmajority\b|\b\d{2,3}\s*(?:%|percent)/.test(q);
  const people = /\b(?:students?|people|ppl|persons?|candidates?|learners?|who|whom|whose|profiles? of)\b/.test(q);
  return most && people;
}

/** The share asked for ("90%", "80 percent"); "the most" → 90. Kept between 50 and 100. */
export function thresholdOf(question: string): number {
  const m = /\b(\d{2,3})\s*(?:%|percent)/i.exec(question);
  const n = m ? Number(m[1]) : 90;
  return Math.min(100, Math.max(50, n));
}

export function rejectedMostPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksRejectedMost(question) || r.people.length || r.ambiguousPeople.length || r.companies.length || PAY_OR_TIME.test(question)) return null;
  const t = thresholdOf(question);
  const why = WHY.test(question);
  const links = /\b(?:resumes?|cvs?|links?)\b/i.test(question);
  const group = `select uid from shares group by uid having count(*) filter (where ${DECIDED}) >= ${MIN_BASE} and count(*) filter (where status = 'rejected') * 100.0 / count(*) filter (where ${DECIDED}) >= ${t}`;
  const calls: PlanCall[] = [
    sql(
      `People rejected in ${t}% or more of the company decisions about them (at least ${MIN_BASE} decisions each)`,
      `select count(*) filter (where decisions >= ${MIN_BASE}) as people_with_${MIN_BASE}_or_more_company_decisions,
        count(*) filter (where decisions >= ${MIN_BASE} and rejected * 100.0 / decisions >= ${t}) as rejected_in_${t}_pct_or_more_of_them,
        count(*) filter (where decisions >= ${MIN_BASE} and rejected = decisions) as rejected_in_every_decision,
        ${MIN_BASE} as fewest_decisions_counted, ${t} as share_asked_pct,
        round(max(rejected * 100.0 / sent) filter (where sent >= ${MIN_BASE})) as highest_rejected_pct_of_all_profiles_sent
      from (select uid, count(*) as sent, count(*) filter (where ${DECIDED}) as decisions, count(*) filter (where status = 'rejected') as rejected from shares group by uid) x`,
    ),
    sql(
      `Who they are: each person's company decisions`,
      `select name, uid, count(*) as profiles_sent, count(*) filter (where ${DECIDED}) as company_decisions,
        count(*) filter (where status = 'rejected') as rejected,
        round(count(*) filter (where status = 'rejected') * 100.0 / count(*) filter (where ${DECIDED})) as rejected_pct,
        count(*) filter (where status = 'no_show') as no_shows, max(track) as track, max(internal_score) as internal_score
      from shares group by uid, name
      having count(*) filter (where ${DECIDED}) >= ${MIN_BASE} and count(*) filter (where status = 'rejected') * 100.0 / count(*) filter (where ${DECIDED}) >= ${t}
      order by rejected_pct desc, rejected desc, name limit 30`,
    ),
    sql(
      `Where these people were rejected (round of rejection)`,
      `select drop_stage as round_of_rejection, count(*) as rejections, count(distinct uid) as people
      from shares where status = 'rejected' and uid in (${group}) group by drop_stage order by rejections desc`,
    ),
  ];
  if (why) {
    calls.push(
      sql(
        `These people next to the people who were hired (per person)`,
        `select case when decisions >= ${MIN_BASE} and rejected * 100.0 / decisions >= ${t} then 'rejected in ${t}%+ of ${MIN_BASE}+ decisions' when hired then 'hired at least once' else 'everyone else we sent' end as group_of_people,
          count(*) as people, round(avg(score)::numeric, 1) as avg_internal_score, round(avg(pay)::numeric, 1) as avg_role_pay_lpa, round(avg(sent)::numeric, 1) as avg_profiles_sent
        from (select uid, max(internal_score) as score, avg(ctc_min) as pay, count(*) as sent, count(*) filter (where ${DECIDED}) as decisions,
          count(*) filter (where status = 'rejected') as rejected, bool_or(status = 'selected') as hired from shares group by uid) d
        group by 1 order by people`,
      ),
      sql(
        `Our own shortlisting reviews of these people (OUR reasons, not the companies')`,
        `select primary_reason as our_review_reason, count(*) as reviews, count(distinct uid) as people
        from reviews where primary_reason is not null and uid in (${group}) group by 1 order by people desc, reviews desc limit 6`,
      ),
    );
  }
  if (links)
    calls.push(
      sql(
        "Their latest resume links",
        `select name, uid, company, role, via, on_date, resume_url from (select name, uid, company, role, via, on_date, resume_url,
          row_number() over (partition by uid order by on_date desc) as nth from resumes where uid in (${group})) x where nth = 1 order by name limit 30`,
      ),
    );
  return {
    intent: "analysis",
    exact: true,
    recipe: "rejected-most",
    standalone: `People rejected in ${t}% or more of the company decisions about them${why ? ", and why" : ""}`,
    assume: `How I counted: only company decisions (hired or rejected, not roles that closed or are still running), for people with at least ${MIN_BASE} of them.`,
    notes: [
      `Name every person from [E2], one bullet each: rejected in X of Y company decisions, the track, and the profiles sent.`,
      why
        ? `For why: the companies did not write down their reasons; say that once. Then give at least three different kinds of evidence, each with its block: where these people were rejected [E3], how they compare with the people who were hired (internal score, pay of the roles they were sent to, profiles sent) [E4], and what OUR own reviews say about them [E5], named as ours. Say "the data suggests", never a proven cause.`
        : "",
    ].filter(Boolean),
    calls,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 2. "Why do some get selected and others rejected?" / "the exact reason we reject our assessed candidates, with an example"
// ---------------------------------------------------------------------------------------------------------------------------

/** "at the same company", "within one client", "for the same role": the companies that both hired and rejected our people. */
const SAME_COMPANY = new RegExp(String.raw`\bsame ${CO}|\b(?:at|in|for|within) (?:that|the same|each|one|a single) ${CO}|\bsame (?:roles?|jobs?|openings?|positions?)\b`);

/** A why question about outcomes in general (not about one company, round, pay level or period). */
export function asksWhyOutcome(question: string): "compare" | "rejected" | null {
  const q = question.toLowerCase();
  // interviews, our shortlisting, one round, "where": their own plans answer those better
  if (/\binterview|\bshortlist|\bresume (?:stage|screening)|\bscreening\b|\bround\b|\btr ?-?\d|\bhr\b|\bmock\b|\bwhere\b|\b(?:did not|didn't|not) send\b|\bnot sent\b/.test(q)) return null;
  const sel = /\b(?:select(?:ed|ion)?|hired|placed|placement|offers?|cleared|got (?:the )?jobs?)\b/.test(q);
  // "dropped", "turned down", "didn't clear" are rejections too (2026-12-27; "failed" is left to the round plans); so are "not
  // selecting our profiles" and "why didn't anyone get hired at X" (2026-12-27 probes)
  const rej =
    /\breject\w*|\bnot (?:getting |being )?(?:select(?:ed|ing)|hir(?:ed|ing)|plac(?:ed|ing))\b|n['’]?t (?:get(?:ting)? )?(?:selected|hired|placed)\b|\bdropped\b|\bturned down\b|\bdid ?n[o'’]?t (?:clear|make it|get through)\b/.test(q) ||
    /(?:\b(?:no ?one|nobody|none|not a single|not anyone)|n['’]t anyone)\b[^.?!]{0,30}\b(?:selected|hired|placed)\b/.test(q);
  const asks = /\bwhy\b|\bdifferen\w*|\bcompar\w*|\bvs\.?\b|\bversus\b|\bwhat makes\b|\banaly[sz]\w*|\banlsy\w*|\breasons?\b|\bwhat separates\b|\bwhat do (?:the )?hired\b/.test(q);
  if (!asks || !rej) return null;
  if (sel && /\b(?:some|others?|other|while|and|&|vs\.?|versus|between|those who|ones who)\b/.test(q)) return "compare";
  // whose rejections: ours, said any way ("them" after a company question, "anyone", "reasons for rejections at X")
  if (/\bwhy\b|\breasons?\b/.test(q) && /\b(?:our|we|us|them|anyone|anybody|no ?one|nobody|assess\w*|asses\w*|students?|candidates?|people|learners?|academy|profiles?|rejections?)\b/.test(q)) return "rejected";
  return null;
}

export function whyOutcomePlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = ""): Plan | null {
  const kind = asksWhyOutcome(question);
  if (!kind || r.people.length || r.ambiguousPeople.length || r.companies.length > 1 || /\b(?:today|yesterday|tomorrow|this week|last week|since)\b/i.test(question) || asksRejectedMost(question)) return null;
  // "why are Orrin's students rejected": the same plan over one mentor's people (it once answered about everyone, 2026-12-25);
  // also over one company, roles paying N LPA or more, or one month's sends ("8 LPA+" was not filtered in the app, 2026-12-25)
  const c = r.companies[0];
  const floor = payFloorOf(question);
  const month = monthOf(question);
  const scope = [mentor ? `uid in (select uid from people where mentor = ${lit(mentor)})` : "", c ? `company = ${lit(c)}` : "", floor !== null ? `ctc_min >= ${floor}` : ""];
  const shareScope = [...scope, month ? `shared_month = '${month.ym}'` : ""].filter(Boolean);
  const shares = shareScope.length ? `(select * from shares where ${shareScope.join(" and ")}) mshares` : "shares";
  const whose = [mentor ? `${mentor}'s people` : "our assessed people", c ? `at ${c}` : "", floor !== null ? `for roles paying ${floor} LPA or more` : "", month ? `(profiles sent in ${month.label})` : ""].filter(Boolean).join(" ");
  const perPerson = `select uid, max(internal_score) as score, max(track) as track, avg(ctc_min) as pay, count(*) as sent,
    bool_or(status = 'selected') as hired, bool_or(status = 'rejected') as rejected from ${shares} group by uid`;
  // "why do some get selected and others rejected AT THE SAME COMPANY": only the companies that did both (2026-12-27: a
  // pool-wide comparison answered it, and put "higher scores win" forward when the hired person scored lower at 8 of 14)
  const same = !c && SAME_COMPANY.test(unaccent(question.toLowerCase()));
  const mixed = `(select company from ${shares} group by company having bool_or(status = 'selected') and bool_or(status = 'rejected'))`;
  const RESUME = lit("Resume / profile screening");
  const tagged: Array<[string, PlanCall]> = [
    // what happened to every profile in scope, first: the head is written from it, also when nobody was hired (2026-12-27:
    // "why does Zaggle reject our people" had no first line because the head needed a hired row)
    [
      "base",
      sql(
        `What happened to the profiles we sent (${whose})`,
        `select count(*) as profiles_sent, count(distinct uid) as people_sent, count(distinct company) as companies,
          count(*) filter (where status = 'selected') as hired_profiles, count(distinct uid) filter (where status = 'selected') as hired_people,
          round(100.0 * count(*) filter (where status = 'selected') / nullif(count(*), 0), 1) as hired_pct,
          count(*) filter (where status = 'rejected') as rejected, count(*) filter (where status = 'rejected' and drop_stage = ${RESUME}) as rejected_at_resume_screening,
          round(100.0 * count(*) filter (where status = 'rejected' and drop_stage = ${RESUME}) / nullif(count(*) filter (where status = 'rejected'), 0), 1) as resume_share_of_rejections_pct,
          count(*) filter (where status in ('closed', 'on_hold')) as closed_or_on_hold, round(100.0 * count(*) filter (where status in ('closed', 'on_hold')) / nullif(count(*), 0), 1) as closed_or_on_hold_pct,
          count(*) filter (where status in ('in_process', 'awaiting')) as in_company_rounds, count(*) filter (where status = 'shared') as sent_no_reply_yet, count(*) filter (where status = 'no_show') as no_shows
        from ${shares}`,
      ),
    ],
  ];
  if (same)
    tagged.push(
      [
        "mixed",
        sql(
          "The companies that both hired and rejected our people: whose internal score was higher",
          `select count(*) as companies_that_both_hired_and_rejected, sum(hired_profiles) as hired_profiles_there, sum(rejected_profiles) as rejected_profiles_there,
            count(*) filter (where h > rj) as companies_where_the_hired_scored_higher, count(*) filter (where h < rj) as companies_where_the_hired_scored_lower,
            count(*) filter (where h = rj or h is null or rj is null) as companies_with_no_score_gap
          from (select company, count(*) filter (where status = 'selected') as hired_profiles, count(*) filter (where status = 'rejected') as rejected_profiles,
            avg(internal_score) filter (where status = 'selected') as h, avg(internal_score) filter (where status = 'rejected') as rj
            from ${shares} group by company having bool_or(status = 'selected') and bool_or(status = 'rejected')) x`,
        ),
      ],
      [
        "mixedStages",
        sql(
          "At those companies: the round where our profiles were rejected",
          `select drop_stage as round_of_rejection, count(*) as rejections, round(100.0 * count(*) / sum(count(*)) over (), 1) as pct_of_rejections, sum(count(*)) over () as all_rejections
          from ${shares} where status = 'rejected' and company in ${mixed} group by 1 order by 2 desc`,
        ),
      ],
      [
        "mixedCompanies",
        sql(
          "Each of those companies: hired and rejected profiles, with their average internal score",
          `select company, count(*) filter (where status = 'selected') as hired_profiles, count(*) filter (where status = 'rejected') as rejected_profiles,
            round((avg(internal_score) filter (where status = 'selected'))::numeric, 1) as hired_avg_internal_score, round((avg(internal_score) filter (where status = 'rejected'))::numeric, 1) as rejected_avg_internal_score
          from ${shares} where company in ${mixed} group by company order by count(*) desc, company limit 14`,
        ),
      ],
    );
  tagged.push([
    "groups",
    sql(
      "Hired people next to rejected people (per person)",
      `select case when hired then 'hired at least once' when rejected then 'rejected, not hired yet' else 'no company decision yet' end as outcome,
        count(*) as people, round(avg(score)::numeric, 1) as avg_internal_score, round(avg(sent)::numeric, 1) as avg_profiles_sent,
        round(avg(pay)::numeric, 1) as avg_role_pay_lpa
      from (${perPerson}) d group by 1 order by people desc`,
    ),
  ]);
  // by track says nothing for one company ("aiml: 0 hired" read as a finding, 2026-12-27)
  if (!c)
    tagged.push([
      "track",
      sql(
        "Hired share by track (people with a company decision)",
        `select track, count(*) filter (where hired or rejected) as people_with_a_decision,
          count(*) filter (where hired) as hired, round(count(*) filter (where hired) * 100.0 / nullif(count(*) filter (where hired or rejected), 0), 1) as hired_pct
        from (${perPerson}) d where track is not null group by 1 having count(*) filter (where hired or rejected) > 0 order by people_with_a_decision desc`,
      ),
    ]);
  // every rejection in scope (2026-12-27: people hired somewhere else were left out, so 143 stood for 147 at résumé screening)
  tagged.push([
    "stages",
    sql(
      "Where the rejected profiles were rejected (round of rejection, every rejection)",
      `select drop_stage as round_of_rejection, count(*) as rejections, count(distinct uid) as people, round(100.0 * count(*) / sum(count(*)) over (), 1) as pct_of_rejections, sum(count(*)) over () as all_rejections
      from ${shares} where status = 'rejected' group by drop_stage order by rejections desc`,
    ),
  ]);
  if (c)
    tagged.push(
      ["names", sql(`${c}: each profile we sent and where it ended`, `select name, role, status, drop_stage as round_of_rejection from ${shares} order by (status = 'selected') desc, status, drop_stage nulls last, name limit 30`)],
      [
        "skills",
        sql(
          `${c}: the people we sent whose résumé shows every must-have skill of their role (our résumé check, not the company's reason)`,
          `select count(*) as people_checked, count(*) filter (where every_skill) as people_with_every_must_have,
            count(*) filter (where every_skill and hired) as of_them_hired, count(*) filter (where not every_skill and hired) as hired_without_every_must_have
          from (select name, bool_and(in_resume) as every_skill, bool_or(status = 'selected') as hired from skill_match where company = ${lit(c)} and resume_on_file group by name) x`,
        ),
      ],
      [
        "missing",
        sql(
          `${c}: must-have skills missing from the résumés of the profiles rejected at résumé screening`,
          `select role, skill, count(distinct name) filter (where in_resume = false) as rejected_at_resume_screening_missing_it, count(distinct name) as rejected_at_resume_screening_checked
          from skill_match where company = ${lit(c)} and status = 'rejected' and drop_stage = ${RESUME} and resume_on_file
          group by role, skill having count(distinct name) filter (where in_resume = false) > 0 order by 3 desc, role, skill limit 6`,
        ),
      ],
      ["brief", sql(`${c}: its roles in the CRPs master`, `select distinct on (role) role, state, mandatory_tech, ctc_text, crp_month, crp_year from requirements where company = ${lit(c)} order by role, (state = 'open') desc, crp_year desc nulls last limit 6`)],
    );
  return {
    intent: "analysis",
    exact: true,
    recipe: "why-outcome",
    standalone: same
      ? `Why some of our people are hired and others rejected at the same company`
      : kind === "compare"
        ? `What is different about ${mentor ? `${mentor}'s people` : "the people"} who were hired and the ones who were rejected`
        : `Why ${whose} get rejected`,
    meta: { c: c ?? "", mentor, floor, month: month?.label ?? "", same, kind, blocks: [...tagged.map(([role]) => role), "example"] },
    assume: same
      ? `How I compared: only the companies that both hired and rejected our people, with each company's hired and rejected profiles side by side (the companies did not write down why).`
      : kind === "compare"
        ? `How I compared: people, not profiles, where "selected" means hired by at least one company and "rejected" means rejected and not hired yet.`
        : `How I read this: the companies did not write down why they rejected anyone, so this shows what happened to the profiles we sent, the round where each was rejected and how the people hired differ from the rest.`,
    notes: [
      `The companies did not write down why they rejected anyone: say that once, early. Never present a reason as the company's, and never guess a cause no block shows (engagement, attitude, communication).`,
      `The numbers above your text are the answer: do not repeat them. Explain what they mean with at least two different kinds of evidence, each with its block: the round of rejection, internal score / pay of the roles / profiles sent (people, per group)${c ? ", the must-have skills found in the résumés (OUR check)" : ", track"}.`,
      `Give one real example in a short bullet (name, what happened), and say it is one example, not proof.`,
      `Say "the data suggests", never a proven cause. Give a rate as "X of Y", never as a word like "high" or "low".`,
    ],
    calls: [
      ...tagged.map(([, x]) => x),
      sql(
        "One example of each",
        `(select 'hired' as example_of, name, max(track) as track, max(internal_score) as internal_score, count(*) as profiles_sent,
            count(*) filter (where status = 'rejected') as rejected, string_agg(distinct company, ', ') filter (where status = 'selected') as hired_at
          from ${shares} group by uid, name having bool_or(status = 'selected') order by count(*) desc, name limit 1)
        union all
        (select 'rejected, not hired yet', name, max(track), max(internal_score), count(*), count(*) filter (where status = 'rejected'), null
          from ${shares} group by uid, name having not bool_or(status = 'selected') and count(*) filter (where status = 'rejected') >= ${c ? 1 : MIN_BASE}
          order by count(*) filter (where status = 'rejected') desc, name limit 1)`,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 3. "Show visualisation" / "as a chart" after an answer: a chart of what the last answer was about
// ---------------------------------------------------------------------------------------------------------------------------

const VISUAL = /^(?:(?:can|could) you |please |pls |now |ok |okay |and )*(?:(?:show|draw|make|give|create|plot|display|put)(?: me| us)?(?: (?:it|this|that|these|them))?(?: as| in| into)?(?: an?| the)? )?(?:visuali[sz](?:ation|e)s?|charts?|graphs?|plots?|visuals?|bar charts?|pie charts?|diagram)(?: (?:please|pls|of (?:it|this|that|these|them)|for (?:it|this|that|these|them)|too|also))*$|^(?:can you |please )?(?:visuali[sz]e|chart|graph|plot) (?:it|this|that|these|them)(?: please)?$/;

/** "show visualisation", "can you show it as a chart", "make a graph of this": a picture of the last answer. */
export function asksVisual(question: string): boolean {
  const q = question.trim().toLowerCase().replace(/[?.!]+$/, "").trim();
  return VISUAL.test(q);
}

export function visualPlan(question: string, hasHistory: boolean, state: ChatState | undefined, before = ""): Plan | null {
  if (!hasHistory || !asksVisual(question)) return null;
  const one = state?.companies?.length === 1 ? state.companies[0] : "";
  const listed = !one && (state?.listedCompanies?.length ?? 0) >= 3 ? state!.listedCompanies! : [];
  const rejections = /\breject|\brounds?\b|\bstages?\b|\bdrop/i.test(before);
  const byStatus = (title: string, filters: NonNullable<PlanCall["filters"]>): PlanCall => ({ tool: "query", title, entity: "shares", measures: [{ fn: "count", as: "profiles" }], group_by: ["status"], filters, order_by: [{ by: "profiles", dir: "desc" }], limit: 12 }) as PlanCall;
  const byRound = (title: string, filters: NonNullable<PlanCall["filters"]>): PlanCall => ({ tool: "query", title, entity: "shares", measures: [{ fn: "count", as: "rejections" }], group_by: ["drop_stage"], filters: [...filters, { field: "status", op: "eq", value: "rejected" }], order_by: [{ by: "rejections", dir: "desc" }], limit: 12 }) as PlanCall;
  const note = `The user sees a chart of each block. Write 2-3 short sentences on what stands out${one ? ` at ${one}` : ""} (the biggest group, and how many in all), not every number.`;
  if (one) {
    const f = [{ field: "company", op: "eq" as const, value: one }];
    return { intent: "analysis", exact: true, standalone: `Chart: ${one}`, notes: [note], calls: [byStatus(`${one}: where the profiles we sent stand now`, f), byRound(`${one}: round where our profiles were rejected`, f)] };
  }
  if (listed.length) {
    return {
      intent: "analysis",
      exact: true,
      standalone: `Chart: ${listed.slice(0, 8).join(", ")}`,
      notes: [note],
      calls: [{ tool: "query", title: "People sent to each company", entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people_sent" }], group_by: ["company"], filters: [{ field: "company", op: "in", values: listed.slice(0, 30) }], order_by: [{ by: "people_sent", dir: "desc" }], limit: 30 } as PlanCall, byStatus("Where those profiles stand now", [{ field: "company", op: "in", values: listed.slice(0, 30) }])],
    };
  }
  const calls = rejections ? [byRound("Round where our profiles were rejected", []), byStatus("Where all the profiles we sent stand now", [])] : [byStatus("Where all the profiles we sent stand now", []), byRound("Round where our profiles were rejected", [])];
  return { intent: "analysis", exact: true, standalone: "Chart of the last answer", notes: [note], calls };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 3c. "Each mentor's people: how many sent, in rounds and hired": one row per mentor, the same counts every time
// ---------------------------------------------------------------------------------------------------------------------------

/** "show each mentor's people", "mentor wise sent and hired", "compare the mentors": a table by mentor (no one mentor named). */
export function asksMentorSplit(question: string): boolean {
  const q = question.toLowerCase();
  const byMentor = /\b(?:each|every|per|all(?: the| our)?|by|across)\s+mentors?(?:'s|s'|s)?\b|\bmentor[- ]?wise\b|\bmentors? (?:split|breakdown|comparison|leaderboard|ranking)\b|\bcompare (?:the |our )?mentors\b/.test(q);
  // "which mentor's students get rejected most": the rejections by mentor, not the whole table (2026-12-26)
  return byMentor && !asksMentorOutcome(question) && /\b(?:people|sent|shared|profiles?|rounds?|hired|hires|placed|selected|pool|students?|candidates?|mentees?|funnel|performance|progress|doing)\b/.test(q);
}

/**
 * "Which mentor's students get rejected most at profile screening", "which mentors supported the people who were rejected at
 * the same companies" (2026-12-26: both went to the AI planner, which ranked "no mentor" with the mentors). Rejections by
 * mentor, with each mentor's base; no hires asked; no one mentor named.
 */
export function asksMentorOutcome(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  // "whose students failed the assignment most" asks the same without the word mentor (2026-12-26 probe)
  const byMentor = /\b(?:which|what|whose)\s+(?:\w+\s+)?mentors?(?:['’]s|s['’])?\b|\bwhose\s+(?:students?|mentees?)\b|\bmentors?(?:['’]s|s['’])?\s+(?:students?|people|mentees?|candidates?|profiles?)\b|\bmentor[- ]?wise\b|\b(?:by|per|each|every|across|all(?: the| our)?)\s+mentors?\b|\bmentors?\s+(?:who\s+|that\s+)?(?:supported|guided|handled|mentored|looked after)\b/.test(q);
  const rejected = /\breject\w*|\bdropp(?:ed)?\b|\bdrop ?outs?\b|\b(?:didn'?t|did not|don'?t|do not|couldn'?t|could not) (?:clear|make it|get through|pass)\b|\bnot (?:selected|shortlisted|cleared)\b|\bfail\w*|\beliminat\w*|\bscreened out\b/.test(q);
  const hires = /\bhired\b|\bhires\b|\bplaced\b|\bplacements?\b|\bselected\b|\boffers?\b|\bin rounds\b|\bfunnel\b|\bpool\b/.test(q.replace(/\bnot (?:selected|shortlisted|cleared)\b/g, " "));
  return byMentor && rejected && !hires;
}

// a round inside a sentence, in plain words ("rejections at the assignment", not "at Assignment"; 2026-12-26 probe)
const ROUND_SAID: Record<string, string> = {
  "Resume / profile screening": "résumé / profile screening",
  Assignment: "the assignment",
  "Online assessment": "the online assessment",
  "HR round": "the HR round",
  "Managerial round": "the managerial round",
  "Telephonic round": "the telephonic round",
  "Offline drive": "the offline drive",
};
/** One named round counted in a sentence, one and many: "4 online assessments cleared" (2026-12-27, the rounds ranking). */
const ROUND_NOUN: Record<string, [string, string]> = {
  "Online assessment": ["online assessment", "online assessments"],
  Assignment: ["assignment", "assignments"],
  "Technical round 1": ["Technical round 1 interview", "Technical round 1 interviews"],
  "Technical round 2": ["Technical round 2 interview", "Technical round 2 interviews"],
  "HR round": ["HR round", "HR rounds"],
  "Managerial round": ["managerial round", "managerial rounds"],
};
export function mentorOutcomePlan(question: string, r: Pick<Resolution, "people" | "companies">, mentor = ""): Plan | null {
  if (!asksMentorOutcome(question) || mentor || r.people.length || r.companies.length > 1 || PAY_OR_TIME.test(question)) return null;
  const q = unaccent(question.toLowerCase());
  const rounds = roundsAsked(q).filter((x) => x !== "first");
  const round = rounds.length === 1 ? rounds[0] : "";
  const c = r.companies[0];
  const at = c ? ` and company = ${lit(c)}` : "";
  const rej = `status = 'rejected'${round ? ` and drop_stage = ${lit(round)}` : ""}`;
  const where = `${round ? ` at ${ROUND_SAID[round] ?? round}` : ""}${c ? ` by ${c}` : ""}`;
  const calls = [
    sql(
      `Rejected profiles${where} by mentor, out of the profiles sent for each mentor's people`,
      `select mentor, count(distinct uid) as people_sent, count(*) as profiles_sent, count(*) filter (where ${rej}) as rejected_profiles, count(distinct uid) filter (where ${rej}) as people_rejected,
         round(100.0 * count(*) filter (where ${rej}) / nullif(count(*), 0), 1) as rejected_pct_of_profiles_sent
       from shares where true${at} group by 1 order by bool_or(mentor is null), 4 desc, 1`,
    ),
    sql(
      `All rejected profiles${where}`,
      `select count(*) filter (where ${rej}) as rejected_profiles, count(distinct uid) filter (where ${rej}) as people_rejected, count(distinct company) filter (where ${rej}) as companies_rejecting,
         count(*) filter (where ${rej} and mentor is null) as rejected_with_no_mentor_recorded, count(*) as profiles_sent, count(distinct uid) as people_sent from shares where true${at}`,
    ),
  ];
  // "rejected at the same companies": the companies that rejected people of two or more mentors, each mentor's count there
  if (!c)
    calls.push(
      sql(
        `Companies that rejected people of two or more mentors${round ? ` at ${ROUND_SAID[round] ?? round}` : ""}`,
        `select company, sum(n) as rejected_profiles, count(mentor) as mentors, coalesce(sum(n) filter (where mentor is null), 0) as with_no_mentor_recorded,
           string_agg(mentor || ' ' || n, ', ' order by n desc, mentor) filter (where mentor is not null) as by_mentor
         from (select company, mentor, count(*) as n from shares where ${rej} group by 1, 2) x group by company having count(mentor) >= 2 order by 2 desc, 1 limit 12`,
      ),
    );
  return {
    intent: "analysis",
    exact: true,
    recipe: "mentor-outcome",
    standalone: `Rejections${where} by mentor`,
    meta: { round: round ? ROUND_SAID[round] ?? round : "", most: /\bmost\b|\bhighest\b|\btop\b|\bworst\b|\bmax(?:imum)?\b/.test(q), c: c ?? "" },
    assume: `How I counted: a rejection is a profile a company marked rejected${round ? ` at ${ROUND_SAID[round] ?? round}` : ""}, and each person's mentor is the one in our pool sheet.`,
    notes: [
      `Every mentor's numbers are listed above your text: do not list them again. People with no mentor recorded are missing data, not a mentor: never rank them with the mentors. Companies do not tell us why they reject, so any reason you give is our reading. Add one or two sentences on what stands out, then 1-2 things to do.`,
    ],
    calls,
  };
}

export function mentorSplitPlan(question: string, r: Pick<Resolution, "people" | "companies">): Plan | null {
  // a batch named ("mentor wise hires for 2026 passouts") is cut by the placements recipe; this table has no batch (2026-12-27)
  if (!asksMentorSplit(question) || r.people.length || r.companies.length || PAY_OR_TIME.test(question) || batchOf(question)) return null;
  return {
    intent: "analysis",
    exact: true,
    recipe: "mentor-split",
    standalone: "Each mentor's people: pool, people sent, in rounds now, hired",
    meta: { rejections: /\breject\w*/i.test(question) },
    notes: [
      `Every mentor's numbers are already listed above your text. In 1-3 short sentences say what stands out: who has the most hired and the most in rounds now, and that the people with no mentor recorded are not one mentor (never rank them with the mentors). Do not explain the columns.`,
    ],
    calls: [
      sql(
        "Each mentor's people: pool, sent, in rounds now, hired",
        `with sent as (select coalesce(mentor, '(not recorded)') as mentor, count(distinct uid) as people_sent, count(*) as profiles_sent,
           count(distinct uid) filter (where status in ('in_process','awaiting')) as in_rounds_now,
           count(distinct uid) filter (where status = 'selected') as hired,
           count(distinct uid) filter (where status = 'rejected') as rejected_at_least_once
         from shares group by 1),
         pool as (select coalesce(mentor, '(not recorded)') as mentor, count(*) as pool_people from people group by 1)
         select pool.mentor, pool.pool_people, coalesce(sent.people_sent, 0) as people_sent, coalesce(sent.profiles_sent, 0) as profiles_sent,
           coalesce(sent.in_rounds_now, 0) as in_rounds_now, coalesce(sent.hired, 0) as hired, coalesce(sent.rejected_at_least_once, 0) as rejected_at_least_once
         from pool left join sent on sent.mentor = pool.mentor
         order by case when pool.mentor = '(not recorded)' then 1 else 0 end, people_sent desc, pool.mentor`,
      ),
      // the whole pool in one line under the table, so "309 with no mentor" is read against the 500 (2026-12-26)
      sql(
        "All our people: pool, sent, hired",
        `select (select count(*) from people) as pool_people, count(distinct uid) as people_sent, count(*) as profiles_sent, count(distinct uid) filter (where status = 'selected') as hired,
           count(distinct uid) filter (where status in ('in_process','awaiting')) as in_rounds_now from shares`,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 3b. "Split them by round and result" after a question about one company: where those people stand, in one fixed plan
// ---------------------------------------------------------------------------------------------------------------------------

/** "split them by round and result", "break it down by stage", "and by status?": a split of the last company answer. */
export function asksDrill(question: string): boolean {
  const q = question.trim().toLowerCase();
  const split = /\b(?:split|break(?:\s+(?:it|this|that|them|those|these))?\s+(?:it\s+)?down|breakdown|drill(?:\s+down)?|divide)\b|^(?:and |now |then |ok |okay )*(?:by|per|each) (?:rounds?|stages?|results?|status(?:es)?)\b/.test(q);
  return split && /\b(?:rounds?|stages?|results?|status(?:es)?|outcomes?|where (?:they|it) stands?)\b/.test(q);
}

export function drillCompanyPlan(question: string, r: Pick<Resolution, "people" | "companies">, hasHistory: boolean, state: ChatState | undefined): Plan | null {
  const one = state?.companies?.length === 1 ? state.companies[0] : "";
  if (!hasHistory || !one || !asksDrill(question) || r.people.length || r.companies.some((c) => c !== one)) return null;
  const f = [{ field: "company", op: "eq" as const, value: one }];
  const people = (as: string, statuses: string[]) => ({ fn: "count_distinct" as const, field: "uid", as, where: [{ field: "status", op: "in" as const, values: statuses }] });
  return {
    intent: "analysis",
    exact: true,
    recipe: "drill-company",
    standalone: `${one}: the people we sent, split by where they stand, the round they were rejected in, and interview results`,
    notes: [
      `[E1] counts people by where their profile stands now (the company's status updates); [E3] holds only interviews that have a schedule entry, so its numbers can be smaller. Give both and say in plain words why they differ, if they do.`,
      `Then say what stands out in [E2] (the round where most were rejected) and [E3], in 2-4 short lines. Do not list every number again, and skip any count that is 0.`,
    ],
    calls: [
      { tool: "query", title: `${one}: the people we sent and where they stand now`, entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people_sent" }, people("in_rounds_now", ["in_process", "awaiting"]), people("hired", ["selected"]), people("rejected", ["rejected"]), people("waiting_for_the_company", ["shared"]), people("on_hold", ["on_hold"]), people("role_closed", ["closed"]), people("no_show", ["no_show"])], filters: f } as PlanCall,
      { tool: "query", title: `${one}: round where our people were rejected`, entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people" }], group_by: ["drop_stage"], filters: [...f, { field: "status", op: "eq", value: "rejected" }], order_by: [{ by: "people", dir: "desc" }], limit: 12 } as PlanCall,
      { tool: "query", title: `${one}: company interviews by round and result`, entity: "interviews", measures: [{ fn: "count", as: "interviews" }, { fn: "count_distinct", field: "uid", as: "different_people" }], group_by: ["round", "result"], filters: [...f, { field: "round_type", op: "eq", value: "interview" }], order_by: [{ by: "interviews", dir: "desc" }], limit: 20 } as PlanCall,
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 4. Interview transcripts / recordings: not loaded yet (never "none exist")
// ---------------------------------------------------------------------------------------------------------------------------

export const TRANSCRIPT_REPLY =
  "Interview transcripts and recordings are not connected to this chat yet, so I can't open or search them here. That does not mean there are none: they are just not loaded. What I can show instead: each company's interview results round by round, who cleared or was rejected at each round, and our own feedback notes on some people.";

/** What was asked or covered inside an interview: lives only in transcripts and panel notes, which are not loaded. */
export const INTERVIEW_CONTENT_REPLY =
  "What the panel asked or focused on is not in the data connected to this chat: interview transcripts, recordings and panel notes are not loaded yet, so I can't say. That does not mean nothing was written down: it is just not loaded. What I can show instead: each company's interview results round by round, who cleared or was rejected at each round, and our own feedback notes on some people.";

const INTERVIEW_CONTENT = /\b(?:panel(?:ists?)?|interviewers?)\b[^?]{0,60}\b(?:focus\w*|ask\w*|cover\w*|look\w* for|test\w*|prob\w*)\b|\bwhat (?:questions|topics)\b[^?]{0,40}\b(?:asked|ask|came up|covered|cover)\b|\bquestions? (?:they |were )?asked\b[^?]{0,30}\b(?:TR\s?\d|HR|interviews?|rounds?)\b/i;

export function transcriptPlan(question: string): Plan | null {
  const recording = /\btranscripts?\b|\brecordings?\b|\brecorded\s+(?:interviews?|calls?|meetings?|rounds?)\b|\bvideo of (?:the|an?) (?:interview|round)\b/i.test(question);
  if (!recording && !INTERVIEW_CONTENT.test(question)) return null;
  return {
    intent: "not_in_data",
    reply: recording ? TRANSCRIPT_REPLY : INTERVIEW_CONTENT_REPLY,
    clarify: { options: ["Which interviews are waiting for a result?", "Who cleared TR1 and at which companies?", "Where are our people rejected, by round?"] },
    calls: [],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 5. Gender: not recorded for the pool, and never guessed from names
// ---------------------------------------------------------------------------------------------------------------------------

export const GENDER_REPLY =
  "Gender is not recorded for the Academy pool in the data I can read, and I don't guess it from names. I can split the same question by track, mentor, college, year of graduation or product instead.";

const GENDER = /\b(?:girls?|boys?|females?|males?|women|men|ladies|gents|genders?)\b/i;

/** "Which girls got hired": the planner once filtered names on "Ms." (2026-12-25). Never guessed: a plain reply. */
export function genderPlan(question: string): Plan | null {
  if (!GENDER.test(question)) return null;
  return { intent: "not_in_data", reply: GENDER_REPLY, clarify: { options: ["Hired people by track", "Hired people by college", "Hired people by year of graduation"] }, calls: [] };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 6. "Is X an Edge candidate?", "which product is X from", "who is X": the product first, from every product's records
// ---------------------------------------------------------------------------------------------------------------------------

/** "Is X an Edge candidate?", "which product is X from", "X: edge or academy?": the words that hold the name. */
const PRODUCT_ASKS = [
  /^\s*(?:is|was)\s+(.{3,60}?)\s+(?:an?\s+|from\s+(?:the\s+)?|in\s+(?:the\s+)?|part\s+of\s+(?:the\s+)?)?(?:edge|academy|assessed|non-?assessed|not\s+assessed|un-?assessed)\b/i,
  /\b(?:which|what)\s+product\s+(?:is|was|does|did)\s+(.{3,60}?)\s+(?:from|belong\w*|in|come\w*)\b/i,
  /\b(?:which|what)\s+product\s+(?:is|was)\s+(.{3,60}?)\s*\??\s*$/i,
  /^\s*(.{3,60}?)\s*[:,-]?\s*(?:is\s+(?:he|she|they|this person)\s+)?(?:from\s+)?(?:edge|academy)(?:\s+[12]\.0)?\s+or\s+(?:the\s+)?(?:edge|academy)\b/i,
];
const WHO_IS = /^\s*(?:(?:and|so|ok|okay)\s+)?(?:who\s+is|who's|whos)\s+(.{3,60}?)\s*\??\s*$/i;
/** Words that are never part of a name in these questions. */
const NOT_NAME = new Set(
  (
    "who whos is was a an the which what product products from edge academy assessed non nonassessed unassessed not or and candidate candidates " +
    "student students learner learners person profile profiles in of our do does did belong belongs to it this that same how many much why compare " +
    "vs versus rate rates each every all per by more less most least low high better worse than placed placement placements hire hires hired selected " +
    "rejected round rounds company companies people pool active waiting doing now today top best worst strongest weakest fit ready eligible " +
    "performer performers frontend backend fullstack aiml java python react developer track tracks mentor mentors intern interns internship role roles " +
    "job jobs month week year interview interviews hr tr shortlisted shortlist sent shared highest lowest right next last first latest new has had " +
    "have got gets get number total part he she they there any anyone anybody someone somebody some no none one only also really still already " +
    "currently true false possible likely good bad ok okay fine data list show give tell me us we you my your their them its so very quite just even ever"
  ).split(" "),
);

/** The words of a name ("Zorvik Talmane" → zorvik, talmane); single letters (initials) are left out. */
export function nameTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/[^a-z.\s-]/g, " ")
    .split(/[\s.-]+/)
    .filter((w) => w.length >= 2 && !NOT_NAME.has(w));
}

/** Which person the question asks the product of (or "who is X"), or null. The pool person when the name was resolved. */
export function asksWhoIs(question: string, r: Pick<Resolution, "people" | "companies">): { uid?: string; name: string; tokens: string[] } | null {
  if (r.companies.length || r.people.length > 1 || /\bhow many\b|\bhow much\b|\bwhy\b|\bcompar\w*\b|\bvs\.?\b|\bversus\b|\brates?\b|\beach\b|\bevery\b|\bbetter\b|\bworse\b|\bthan\b/i.test(question)) return null;
  const said = PRODUCT_ASKS.map((re) => re.exec(question)?.[1]).find(Boolean);
  const who = said ? null : WHO_IS.exec(question)?.[1];
  const text = said ?? who;
  // "who is waiting for company results", "who's on bench", "who is free for interviews tomorrow": a list, not who a person is (2026-12-26)
  if (who && /\b(?:waiting|pending|awaiting|hired|placed|selected|rejected|scheduled|eligible|sent|shared|left|top|best|strongest|closest|next|most|our|interviews?|results?|offers?|in process|on hold|bench|free|available|availability|feedback|letters?|tomorrow|today|yesterday|tonight|week|month|joining|joined|absent|online|offline|called|calling|interested|ready|working|dropped|missing|on|for|with|at|to|about|after|before)\b/i.test(who)) return null;
  // "Is TR1 clearance higher in Academy assessed?", "Does internal score matter more for Edge or Academy hires?": data words, not a name
  if (said && /\b(?:higher|lower|more|less|linked|link|matter\w*|clear\w*|hiring|percent\w*|conver\w*|scores?|eligib\w*|perform\w*|doing|good|strong\w*|weak\w*|average|trend\w*|growth|improv\w*|differ\w*|ratio|share|count)\b/i.test(said)) return null;
  // "Is Academy doing better …": no name in a product word
  if (!text || /\b(?:edge|academy|assessed|products?)\b/i.test(text)) return null;
  const tokens = nameTokens(text);
  if (r.people.length === 1) {
    const mine = new Set(nameTokens(r.people[0].name));
    // "who is the mentor of X" asks the mentor, not who X is: after "who is", only the name
    const words = text.toLowerCase().replace(/['’]s\b/g, "").split(/[^a-z]+/).filter((w) => w.length >= 2 && !/^(?:the|mr|ms|mrs|dr)$/.test(w));
    if (who && words.some((w) => !mine.has(w))) return null;
    // a typed name word that is not (nearly) a word of the pool person found is someone else sharing one word: the roster has
    // only the pool, so a non-assessed "Quent Arvo" matched a pool "Arvo Tallis"; their records are searched by name below
    // (2026-12-27 probe). A typo ("Talmne" for "Talmane") still reads as the person found.
    const other = words.some((w) => !mine.has(w) && !Array.from(mine).some((m) => jaroWinkler(w, m) >= 0.9));
    if (!other) return { uid: r.people[0].uid, name: r.people[0].name, tokens: [] };
  }
  // a name is 1-5 words; "who is …" alone needs 2+ words and a short question ("who is our top performer" has none)
  if (!tokens.length || tokens.length > 5 || (who && (tokens.length < 2 || question.trim().split(/\s+/).length > 6))) return null;
  return { name: tokens.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(" "), tokens };
}

export function whoIsPlan(question: string, r: Pick<Resolution, "people" | "companies">): Plan | null {
  const who = asksWhoIs(question, r);
  if (!who) return null;
  const cols = "name, product, also_in, internal_stage, internal_score, yog, college, degree, branch, count(*) over () as matches";
  const where = who.uid ? `uid = ${lit(who.uid)}` : who.tokens.map((t) => `name ~* ${lit(`\\m${t.replace(/[.]/g, "\\.")}`)}`).join(" and ");
  const calls: PlanCall[] = [sql(`Which product ${who.name} is from (every product's records)`, `select ${cols} from all_candidates where ${where} order by name limit 10`)];
  // a pool person: their track and mentor, where their profiles stand (the same groups as every "where profiles stand"
  // answer) and the mark of their latest internal round, all for the code-written head (2026-12-27: the writer said the
  // product but not the score, stage or sends)
  if (who.uid) {
    const standing = STANDING.map(([k, w]) => `count(*) filter (where ${w}) as ${k}`).join(", ");
    calls.push(
      sql(
        `${who.name}: track, mentor, profiles sent by where they stand, latest internal round (Academy scores are out of 100)`,
        `select p.track, p.mentor, p.yog, p.college, s.profiles_sent, s.companies_sent_to, ${STANDING.map(([k]) => `s.${k}`).join(", ")}, r.latest_internal_bucket, r.latest_internal_round, r.latest_internal_round_mark
         from people p
         left join lateral (select count(*) as profiles_sent, count(distinct company) as companies_sent_to, ${standing} from shares where uid = p.uid) s on true
         left join lateral (select bucket as latest_internal_bucket, round as latest_internal_round, score as latest_internal_round_mark from internal_rounds where uid = p.uid order by round desc limit 1) r on true
         where p.uid = ${lit(who.uid)}`,
      ),
      { tool: "person", title: who.name, name: who.uid, focus: "overview" },
    );
  }
  return {
    intent: "lookup",
    exact: true,
    recipe: "who-is",
    standalone: `Which product ${who.name} is from`,
    notes: who.uid
      ? [`The first lines already give the product, internal score and stage, and where their profiles stand with companies: do not restate them. In one short line add only their track, mentor, college and year, when the blocks have them.`]
      : [
          `The first line already says the product. In 1-3 short lines add what [E1] says: our own internal stage (call it our own internal assessment stage, never a company interview), internal score, college, year.`,
          `For anyone outside the Academy assessed pool, the product, internal stage, score and what is kept are already above your text: do not restate them or describe their product in other words. Add college and year in one line if [E1] has them; otherwise add nothing more.`,
        ],
    calls,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 7. "Why are Academy placements low compared to Edge?", "compare the products", "at which round does Academy drop more"
// ---------------------------------------------------------------------------------------------------------------------------

const MAIN_PRODUCTS = `('Academy assessed', 'Academy non-assessed', 'Edge 2.0', 'Edge 1.0')`;
// External before "Not known" (2026-12-27): External is a product of its own, not a row we failed to match
const PRODUCT_ORDER = `case product when 'Academy assessed' then 1 when 'Academy non-assessed' then 2 when 'Edge 2.0' then 3 when 'Edge 1.0' then 4 when 'External' then 5 else 6 end`;
/** Edge and Academy each as one family, next to the products (2026-12-27: "Edge 77 vs Academy 34 hires" had to be added up by the writer). */
const FAMILIES: Array<[string, string]> = [
  ["Academy (assessed + non-assessed)", `product in ('Academy assessed', 'Academy non-assessed')`],
  ["Edge (2.0 + 1.0)", `product in ('Edge 2.0', 'Edge 1.0')`],
  ["External", `product = 'External'`],
  ["Not matched to a product", `product not in ('Academy assessed', 'Academy non-assessed', 'Edge 2.0', 'Edge 1.0', 'External')`],
  ["All products", `true`],
];
const MAIN_ROUNDS = `('Resume / profile screening', 'Online assessment', 'Assignment', 'Technical round 1', 'Technical round 2', 'HR round')`;

/** Academy next to Edge, or "each product" (not one person's product: whoIs comes first). */
export function asksProductCompare(question: string): boolean {
  const q = question.toLowerCase();
  // "an edge in interviews", "a competitive edge", "the edge over": the idiom, not the product (2026-12-26 review)
  const edge = /\bedge\b/.test(q.replace(/\b(?:an|a competitive|competitive)\s+edge\b(?!\s*[12]\.0)|\bedge over\b/g, " "));
  const academy = /\bacademy\b|\bassessed\b|\bnon-?assessed\b/.test(q);
  // "the product companies", "product-based companies": a kind of company, not our products
  // "which products have active applications" asks about HubSpot applications, which the applications recipe answers; what we
  // sent, hires, rounds and conversions stay here (2026-12-27)
  // ("placement records" is the data, not a hire)
  const appsOnly = /\bapplications?\b|\bapplicants?\b|\bappl(?:y|ied|ying)\b/.test(q) && !/\bsen[dt]\b|\bshar(?:e|ed|ing)\b|\bhire\w*|\bplaced\b|\bselect\w*|\brounds?\b|\bconver\w*|\bprofiles?\b/.test(q);
  const byProduct = !appsOnly && !/\bproducts?\s*-?\s*(?:based\s+)?compan/.test(q) && /\b(?:each|every|per|by|all|across|the)\s+products?\b|\bproduct[- ]?wise\b|\bproducts\b/.test(q);
  return (edge && academy) || byProduct;
}

/** The company round a question names ("résumé-stage rejection rate", "cleared TR1"), as product_rounds spells it; "first" = the first round. */
const ROUND_WORDS: Array<[RegExp, string]> = [
  [/\bresume\b|\bprofile screening\b|\bscreening\b|\bshortlist\w*/, "Resume / profile screening"],
  [/\bonline (?:assessment|test)s?\b|\boa\b|\btests?\b/, "Online assessment"],
  [/\bassignments?\b|\btake[- ]home\b/, "Assignment"],
  [/\btr ?-?1\b|\btechnical round 1\b|\bfirst technical\b/, "Technical round 1"],
  [/\btr ?-?2\b|\btechnical round 2\b|\bsecond technical\b/, "Technical round 2"],
  [/\bhr(?: round)?\b/, "HR round"],
];
/** Every company round named ("rejected at TR1 and HR round" → both); our own tool, tests and mocks are not company rounds. */
function roundsAsked(q: string): string[] {
  if (/\bscreening tool\b|\bour tool\b|\btool shortlist\w*|\binternal\b|\bmocks?\b|\bour (?:own )?(?:tests?|exams?)\b/.test(q)) return [];
  if (/\bfirst (?:round|stage)\b|\bround 1\b/.test(q) && !/\btechnical\b/.test(q)) return ["first"];
  return ROUND_WORDS.filter(([re]) => re.test(q)).map(([, name]) => name);
}

/**
 * Product-compare [E2]: cleared and rejected out of reached per product and round, both as SQL percentages, and the two Edge
 * products together as one more row (2026-12-27: the head worked the shares out in code, and Edge as a whole had no number).
 * `first` = each company's own first round, as one row per product.
 */
function roundsByProduct(where: string, first = false): string {
  const r = first ? `'First round of each company'` : "round";
  const cols = `sum(reached) as reached, sum(cleared) as cleared, sum(rejected) as rejected, round(100.0 * sum(cleared) / nullif(sum(reached), 0), 1) as cleared_pct,
      round(100.0 * sum(rejected) / nullif(sum(reached), 0), 1) as rejected_pct, ${first ? "0" : `min(${stageOrderExpr("round")})`} as so`;
  return `select product, round, reached, cleared, rejected, cleared_pct, rejected_pct from (
      select product, ${r} as round, ${cols}, min(${PRODUCT_ORDER}) as po from product_rounds where ${where} group by product${first ? "" : ", round"} having sum(reached) > 0
      union all select 'Edge (2.0 + 1.0)' as product, ${r} as round, ${cols}, 7 as po from product_rounds where ${where} and product in ('Edge 2.0', 'Edge 1.0')${first ? "" : " group by round"} having sum(reached) > 0) x
    order by so, round, po`;
}

export function productComparePlan(question: string, r: Pick<Resolution, "people" | "companies">): Plan | null {
  if (!asksProductCompare(question) || r.people.length) return null;
  const q = unaccent(question).toLowerCase();
  // the tool's shortlist and must-have skills are other plans (2026-12-26 review)
  if (asksToolOutcome(question) || /\bskills?\b|\bmust[- ]haves?\b|\bkeywords?\b/.test(q)) return null;
  // a month = the company sheets of that month's CRPs; a pay floor = companies with a role paying that much; "this week" is not in these counts
  const mon = monthOf(question);
  const floor = payFloorOf(question);
  if (!mon && floor === null && PAY_OR_TIME.test(q)) return null;
  // crp_months is written "Nov, Dec" (no year; the product counts hold this year's sheets only)
  const crp = mon ? ` and crp_months ~ ${lit(`\\y${mon.label.slice(0, 3)}\\y`)}` : "";
  const pay = floor !== null ? ` and company in (select company from requirements where ctc_min >= ${floor})` : "";
  const scopeName = [mon ? `${mon.label} CRPs` : "", floor !== null ? `companies with a role paying ${floor} LPA or more` : ""].filter(Boolean).join(", ");
  const cos = r.companies.slice(0, 3);
  const at = (cos.length ? ` and company in (${cos.map(lit).join(", ")})` : "") + crp + pay;
  const atR = (cos.length ? ` and company in (${cos.map(lit).join(", ")})` : "") + (mon ? ` and (company, role) in (select company, role from product_funnel where kind = 'shared'${crp})` : "") + pay;
  // External is its own product: folded into the unmatched rows, its 2 hires read as "not matched" (2026-12-27)
  const label = `case when product in ${MAIN_PRODUCTS} or product = 'External' then product else 'Not matched to a product' end`;
  // "how many profiles from each product" wants the counts, not the whole analysis (the grader called it clutter, 2026-12-26)
  const countOnly = /\bhow many\b/.test(q) && !WHY.test(q) && !/\b(?:rates?|compare\w*|convert\w*|better|worse|drop\w*|los[et]|losing|low|lower|why)\b/.test(q);
  const rounds = roundsAsked(q);
  const round = rounds.length === 1 ? rounds[0] : rounds.length ? rounds.join(" and ") : "";
  const sc = scopeName ? ` (${scopeName})` : "";
  // "how many people does each product have": people, not profiles sent (2026-12-26 review)
  if (countOnly && !round && /\b(?:people|candidates?|students?|learners?|persons?)\b/.test(q) && !/\b(?:sent|send|shar\w*|profiles?|hired|placed|selected|rejected|interview\w*|applied|applications?|cleared|reached)\b/.test(q) && !cos.length && !scopeName)
    return {
      intent: "aggregate",
      exact: true,
      recipe: "product-compare",
      standalone: "how many people each product has",
      assume: `How I counted: every person known to the placement team, under the one product each is counted in (a few have a record in a second product too).`,
      notes: [`The counts are already listed above your text: do not list them again. Add one line on what stands out, and nothing else.`],
      calls: [sql("People in each product (everyone we hold a record of)", `select product, count(*) as people, count(*) filter (where also_in is not null) as also_in_another_product from all_candidates group by 1 order by min(${PRODUCT_ORDER})`)],
    };
  const calls: PlanCall[] = [
    sql(
      `${cos.length ? `${cos.join(", ")}: p` : "P"}rofiles we sent and how they ended, by product${sc}`,
      `select ${label} as product, sum(profiles) as profiles, sum(hired) as hired, sum(rejected) as rejected, sum(dropped) as candidate_left,
        sum(in_process) as no_result_yet, sum(hired) + sum(rejected) as company_decisions,
        round(100.0 * sum(hired) / nullif(sum(hired) + sum(rejected), 0), 1) as hired_pct_of_decisions,
        round(100.0 * sum(hired) / nullif(sum(profiles), 0), 1) as hired_pct_of_profiles
      from product_funnel where kind = 'shared'${at} group by 1 order by min(${PRODUCT_ORDER})`,
    ),
    sql(
      `${cos.length ? `${cos.join(", ")}: r` : "R"}ound by round, by product (cleared out of reached), and the two Edge products together${sc}`,
      roundsByProduct(`product in ${MAIN_PRODUCTS}${atR}${cos.length ? "" : ` and round in ${MAIN_ROUNDS}`}`),
    ),
    cos.length
      ? sql(
          `${cos.join(", ")}: each role, by product`,
          `select company, role, product, sum(profiles) as profiles, sum(hired) as hired, sum(rejected) as rejected
          from product_funnel where kind = 'shared' and product in ${MAIN_PRODUCTS}${at} group by company, role, product order by company, role, min(${PRODUCT_ORDER})`,
        )
      : sql(
          `Companies where Edge profiles were hired and Academy assessed profiles were not${sc}`,
          `select company, sum(profiles) filter (where product = 'Academy assessed') as academy_assessed_profiles,
            sum(profiles) filter (where product in ('Edge 2.0', 'Edge 1.0')) as edge_profiles, sum(hired) filter (where product in ('Edge 2.0', 'Edge 1.0')) as edge_hired
          from product_funnel where kind = 'shared'${crp}${pay} group by company
          having sum(hired) filter (where product in ('Edge 2.0', 'Edge 1.0')) > 0 and coalesce(sum(profiles) filter (where product = 'Academy assessed'), 0) > 0
            and coalesce(sum(hired) filter (where product = 'Academy assessed'), 0) = 0
          order by edge_hired desc, company limit 8`,
        ),
  ];
  const roundName = round === "first" ? "the first round" : round.toLowerCase();
  const standalone = `${cos.length ? `${cos.join(", ")}: ` : ""}${countOnly ? "how many profiles we sent, by product" : "profiles we sent by product (Academy assessed, Academy non-assessed, Edge 2.0, Edge 1.0) and how they ended"}${round === "first" ? ", and how many cleared the first round" : round ? `, at ${roundName}` : ""}${sc}`;
  // "why do Edge students get placed more than Academy?": the premise is checked first, by code (2026-12-27)
  const premise = !countOnly && !round && (WHY.test(q) || /\bthan\b|\bcompared (?:to|with)\b|\b(?:low|lower|high|higher|better|worse|more|less|fewer)\b/.test(q));
  // "the first round" = each company's own first round (résumé screening is first at only some companies; 2026-12-26 review)
  if (round === "first") calls[1] = sql(`The first round of each company's process, by product (cleared out of reached), and the two Edge products together${sc}`, roundsByProduct(`product in ${MAIN_PRODUCTS} and round_no = 1${atR}`, true));
  // Edge and Academy each as one family, External and the unmatched rows apart, all products in all (2026-12-27)
  const family = sql(
    `${cos.length ? `${cos.join(", ")}: p` : "P"}rofiles we sent and hired, Academy and Edge each as one${sc}`,
    `select family, profiles, hired, rejected, no_result_yet, hired_pct_of_profiles from (${FAMILIES.map(
      ([name, w], i) =>
        `select ${lit(name)} as family, ${i} as o, coalesce(sum(profiles), 0) as profiles, coalesce(sum(hired), 0) as hired, coalesce(sum(rejected), 0) as rejected, coalesce(sum(in_process), 0) as no_result_yet, round(100.0 * sum(hired) / nullif(sum(profiles), 0), 1) as hired_pct_of_profiles from product_funnel where kind = 'shared' and ${w}${at}`,
    ).join(" union all ")}) x order by o`,
  );
  // which way Academy assessed differs from each Edge product, per profile sent, decided in SQL: "its lower count comes from
  // fewer profiles sent" is true against Edge 2.0 and false against Edge 1.0 (2.2% vs 3.0%), and the writer said it of both
  const rate = (p: string) => `1.0 * sum(hired) filter (where product = ${lit(p)}) / nullif(sum(profiles) filter (where product = ${lit(p)}), 0)`;
  const premiseCall = sql(`Academy assessed against each Edge product, hired per profile sent${sc}`, `select ${rate("Academy assessed")} > ${rate("Edge 2.0")} as academy_rate_higher_than_edge_2, ${rate("Academy assessed")} > ${rate("Edge 1.0")} as academy_rate_higher_than_edge_1 from product_funnel where kind = 'shared'${at}`);
  // "how many academy students got placed": the people as well, from our assessed pool (the sheets count rows, not people)
  const hireWords = /\bhire\w*|\bplaced\b|\bplacements?\b|\bselect\w*|\boffers?\b/.test(q);
  const peopleCall = hireWords && !mon && floor === null ? sql(`Academy assessed people hired (our assessed pool, each person once)`, `select count(distinct uid) as assessed_pool_people_hired, count(*) as assessed_pool_hired_rows from shares where status = 'selected'${cos.length ? ` and company in (${cos.map(lit).join(", ")})` : ""}`) : null;
  const meta = { rounds, company: cos.join(", "), countOnly, scope: scopeName, premise, hires: hireWords };
  // one sentence, shown under the code-written answer (2026-12-26: three sentences here pushed the answer out of the first two)
  const assume = `How I compared: profiles we sent to companies (rows in the company sheets${mon ? ` of ${mon.label} CRPs` : ""}), by the product each profile is from${floor !== null ? `, at companies with at least one role paying ${floor} LPA or more (the product counts have no pay level per profile)` : ""}; one person can be in many sheets, so these are profiles, not people, and "hired share of decisions" = hired out of hired + rejected, with roles still running left out.`;
  // a named company ("MoEngage end to end: which roles, how many from each product, who got hired"): each role, and the
  // Academy assessed hires by name; other products' hires are counted in the sheets but never named (2026-12-26 sweep)
  const named = cos.length && /\bwho\b|\bnames?\b|\bhired\b|\bplaced\b|\bselected\b|\bhires?\b/.test(q)
    ? sql(`${cos.join(", ")}: Academy assessed people hired (only this product's hires are named in our data)`, `select name, company, role, hired_month from shares where status = 'selected' and company in (${cos.map(lit).join(", ")})${mon ? ` and hired_month = '${mon.ym}'` : ""} order by company, hired_month desc nulls last, name limit 30`)
    : null;
  const namedNote = named ? `Name the Academy assessed people hired from the last block. Say once that hires from the other products are counted in the company sheets but not named, so I can't say who they are.` : "";
  const unmatchedNote = `"Not matched to a product" = sheet rows we could not tie to a product: give their number once, never compare them.`;
  const pointsNote = `A gap between two percentages is in percentage points (30% against 40% is 10 percentage points), never "10%".`;
  // each block by its role, so a block added later never shifts the head's reading (2026-12-27)
  const tagged = (xs: Array<[string, PlanCall | null]>) => xs.filter((x): x is [string, PlanCall] => !!x[1]);
  if (countOnly && !round) {
    // the families and the people only when hires are asked ("how many got placed, academy vs edge"); a count of profiles
    // sent per product stays one table, and a named company keeps its roles and its hires by name
    const t = tagged(cos.length ? [["products", calls[0]], ["roles", calls[2]], ["named", named]] : [["products", calls[0]], ["family", hireWords ? family : null], ["people", peopleCall]]);
    return {
      intent: "analysis",
      exact: true,
      recipe: "product-compare",
      standalone,
      meta: { ...meta, blocks: t.map(([role]) => role) },
      assume,
      notes: [
        `The counts are already listed above your text: do not list them again. Add one line on what stands out (for example which product sent the most, or which has the highest hired share), and nothing else.`,
        unmatchedNote,
        cos.length ? `Then each role's split by product from [E2], as a short list (role: each product's profiles and hires).` : "",
        namedNote,
      ].filter(Boolean),
      calls: t.map(([, c]) => c),
    };
  }
  if (round) {
    const t = tagged([["products", calls[0]], ["rounds", calls[1]]]);
    return {
      intent: "analysis",
      exact: true,
      recipe: "product-compare",
      standalone,
      meta: { ...meta, blocks: t.map(([role]) => role) },
      assume,
      notes: [
        `The numbers for ${roundName} are already listed above your text: do not list them again.`,
        countOnly
          ? `In one line say what stands out at ${roundName}; nothing else.`
          : `In 2-3 lines compare Academy assessed with EACH Edge product at ${roundName}: the share rejected and the share cleared, both numbers, and say where Academy non-assessed stands. Talk only about ${roundName}. ${pointsNote}`,
        countOnly ? "" : `The line above already says the companies never recorded why: do not say it again. End with 1-2 things we can do for ${roundName}, each tied to a number.`,
      ].filter(Boolean),
      calls: t.map(([, c]) => c),
    };
  }
  const t = tagged([["products", calls[0]], ["rounds", calls[1]], [cos.length ? "roles" : "companies", calls[2]], ["family", family], ["premise", premise ? premiseCall : null], ["named", named]]);
  return {
    intent: "analysis",
    exact: true,
    recipe: "product-compare",
    standalone,
    meta: { ...meta, blocks: t.map(([role]) => role) },
    assume,
    notes: [
      // "where Academy assessed is higher, its lower count comes from fewer profiles sent" was said against Edge 1.0 too, where
      // Academy's rate is lower (2026-12-27): the head says which way each comparison goes, from SQL
      `Each product's numbers, and which way Academy assessed differs from each Edge product, are already above your text: do not list or restate them. Compare RATES, not totals (totals follow how many profiles each product sent). ${pointsNote}`,
      `The rounds where Academy assessed drops more than Edge (from [E2]) are listed above your text: do not list them again. In one line say which gap is biggest and what it means; if they are not listed, give the round where Academy assessed loses most against Edge [E2], cleared out of reached for each.`,
      cos.length ? `Then what stands out by role in [E3], in 1-2 lines.` : `Then 2-3 companies from [E3] where Edge was hired and Academy assessed was not, with their numbers.`,
      `The line above already says the companies never recorded why they hired or rejected anyone: do not give a reason of theirs.`,
      `End with 2-4 things we can do, each tied to a number above (for example: résumé fixes before sending when résumé screening is where Academy loses most; send assessed profiles before non-assessed ones; send more assessed profiles to companies that hire Edge).`,
      unmatchedNote,
      namedNote,
    ].filter(Boolean),
    calls: t.map(([, c]) => c),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 7b. "Which non-assessed students got hired, where and when?", "Edge candidates who got placed" (2026-12-26 sweep: these went
//     to the Academy assessed recipes and answered about the wrong people). People outside the assessed pool are only COUNTED in
//     the company sheets (product_funnel): no names, dates or résumés are kept for them.
// ---------------------------------------------------------------------------------------------------------------------------

const OTHER_PRODUCTS: Array<[RegExp, string[]]> = [
  [/\bnon[- ]?as+es+\w*|\bnot as+es+\w*|\bunas+es+\w*/, ["Academy non-assessed"]],
  [/\bedge ?2(?:\.0)?\b|\bedge two\b/, ["Edge 2.0"]],
  [/\bedge ?1(?:\.0)?\b|\bedge one\b/, ["Edge 1.0"]],
  [/\bedge\b(?! ?[12]\b| ?[12]\.0)/, ["Edge 2.0", "Edge 1.0"]],
  // "how many hires came from external": the External product, counted in the company sheets only (2026-12-27: it got the
  // Academy assessed placements, 25)
  [/\bexternal\b/, ["External"]],
];

export function otherProductHiresPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (r.people.length || r.ambiguousPeople.length || asksProductCompare(question)) return null;
  const q = unaccent(question).toLowerCase().replace(/\b(?:an|a competitive|competitive)\s+edge\b(?!\s*[12]\.0)|\bedge over\b/g, " ");
  // "edge 2.0 conversion rate" asks the same hires over profiles sent (2026-12-27: it went to the AI planner); a rate of
  // another outcome (rejections, rounds, applications) is not this recipe
  const rateAsk = RATE_WORDS.test(q) && !/\breject\w*|\bdrop\w*|\bscreen\w*|\brounds?\b|\binterview\w*|\btr ?\d\b|\bassignments?\b|\bshortlist\w*|\bapplic\w*|\bapplied\b/.test(q);
  if (!rateAsk && !/\b(?:hired|hires?|placed|placements?|selected|selections?|got (?:the )?(?:jobs?|offers?)|offers?)\b/.test(q)) return null;
  if (/\bnot (?:yet )?(?:getting |being |been )?(?:selected|hired|placed)\b|n['’]?t (?:get(?:ting)? )?(?:selected|hired|placed)\b|\bwhy\b|\bresumes?\b|\bcvs?\b/.test(q)) return null;
  const products = Array.from(new Set(OTHER_PRODUCTS.filter(([re]) => re.test(q)).flatMap(([, p]) => p)));
  // "non assessed vs assessed hires" names both: the bare "assessed" beside another product is Academy assessed, counted the
  // same way from the company sheets (2026-12-27: only the non-assessed side was answered). With no other product named, the
  // assessed pool's own recipes answer.
  const bareAssessed = /(?<!non[- ]?)(?<!not )(?<!un)\bassessed\b/.test(q);
  if (products.length && bareAssessed) products.unshift("Academy assessed");
  else if (!products.length || /\bacademy assessed\b|\bassessed pool\b|\b(?<!non[- ]?)(?<!not )assessed (?:students?|candidates?|people|profiles?)\b/.test(q)) return null;
  const mon = monthOf(question);
  const floor = payFloorOf(question);
  if (!mon && floor === null && PAY_OR_TIME.test(q)) return null;
  const cos = r.companies.slice(0, 3);
  const at =
    (cos.length ? ` and company in (${cos.map(lit).join(", ")})` : "") +
    (mon ? ` and crp_months ~ ${lit(`\\y${mon.label.slice(0, 3)}\\y`)}` : "") +
    (floor !== null ? ` and company in (select company from requirements where ctc_min >= ${floor})` : "");
  const inP = `product in (${products.map(lit).join(", ")})`;
  const scope = [cos.length ? cos.join(", ") : "", mon ? `${mon.label} CRPs` : "", floor !== null ? `companies with a role paying ${floor} LPA or more` : ""].filter(Boolean).join(", ");
  const sc = scope ? ` (${scope})` : "";
  const who = products.length === 2 && products.every((p) => p.startsWith("Edge")) ? "Edge (2.0 and 1.0)" : products.join(" and ");
  // "edge 1.0 vs edge 2.0, which one has more placements": the head names the one with more first, with both rates
  // (2026-12-27: it listed both and left the comparison to the writer)
  const compare = products.length > 1 && /\bvs\.?\b|\bversus\b|\bor\b|\bwhich (?:one|of (?:the|them|these))\b|\bmore\b|\bfewer\b|\bless\b|\bbetter\b|\bhigher\b|\blower\b|\bcompar\w*/.test(q);
  const named = products.includes("Academy assessed");
  return {
    intent: "aggregate",
    exact: true,
    recipe: "product-hires",
    standalone: `How many ${who} profiles were hired${rateAsk ? ", as a share of the profiles sent," : ""} and at which companies${sc}`,
    meta: { products, who, scope, compare, blocks: ["totals", "where", "unmatched"] },
    assume: `How I counted: every profile we sent, by product, from the company sheets${mon ? ` of ${mon.label} CRPs` : ""}, which keep only counts (no names, dates or résumés) for people outside the Academy assessed pool; the rate is hires divided by profiles sent.`,
    notes: [
      `The hires, the profiles sent, the rates and the companies are already written above your text: do not list them again.`,
      `Say once, plainly, that the company sheets count ${named ? "the people outside the Academy assessed pool" : `${who} people`} but do not keep their names, hire dates or résumés, so I can't say who they are, exactly when they were hired, or what they had in common. The month shown is the company sheet's CRP month, not the hire date.`,
      `End with one line on what we can check instead (for example the Academy assessed hires, whose names and résumés we do keep).`,
    ],
    calls: [
      sql(
        `Hires from ${who}, counted in the company sheets${sc}`,
        `select product, sum(hired) as hired, sum(profiles) as profiles, round(100.0 * sum(hired) / nullif(sum(profiles), 0), 1) as hired_pct_of_profiles_sent, sum(rejected) as rejected, sum(in_process) as no_result_yet from product_funnel where kind = 'shared' and ${inP}${at} group by product order by min(${PRODUCT_ORDER})`,
      ),
      sql(
        `Where they were hired: company and role, with the CRP month${sc}`,
        `select company, role, product, sum(hired) as hired, sum(profiles) as profiles, string_agg(distinct crp_months, ', ') as crp_months from product_funnel where kind = 'shared' and ${inP}${at} group by company, role, product having sum(hired) > 0 order by hired desc, company, role limit 30`,
      ),
      // hired profiles the sheet read could not tie to any product: each product's real count may be higher (2026-12-27)
      sql(
        `Hired profiles in the company sheets that could not be matched to any product${sc}`,
        `select coalesce(sum(hired), 0) as hired_not_matched_to_a_product, coalesce(sum(profiles), 0) as profiles_not_matched_to_a_product from product_funnel where kind = 'shared' and product = 'Not known'${at}`,
      ),
    ],
  };
}

function productHiresHead(meta: Record<string, unknown>, blocks: Array<{ id: string; columns: string[]; rows: Array<Record<string, unknown>>; error?: string }>): string | null {
  const get = blockGetter(meta, blocks, ["totals", "where", "unmatched"]);
  const t = get("totals");
  const w = get("where");
  const u = get("unmatched");
  if (!t) return null;
  const n = (v: unknown) => Number(v ?? 0);
  const fmt = (v: number) => v.toLocaleString("en-IN");
  const who = String(meta.who ?? "these products");
  const scope = meta.scope ? ` (${String(meta.scope)})` : "";
  const hired = t.rows.reduce((s, x) => s + n(x.hired), 0);
  const unmatched = u?.rows[0] ? n(u.rows[0].hired_not_matched_to_a_product) : 0;
  const unmatchedLine = unmatched
    ? `**${fmt(unmatched)}** hired profiles in the company sheets could not be matched to any product (product not known), so each product's real count may be higher [${u?.id}].`
    : "";
  if (!t.rows.length || !hired) return [`The company sheets record no hires from ${who}${scope} [${t.id}].`, unmatchedLine].filter(Boolean).join(" ");
  const pct = (x: Record<string, unknown>) => (x.hired_pct_of_profiles_sent === null || x.hired_pct_of_profiles_sent === undefined ? "" : `${String(x.hired_pct_of_profiles_sent)}%`);
  const rate = (x: Record<string, unknown>) => (pct(x) ? ` (**${pct(x)}**)` : "");
  const lines: string[] = [];
  if (meta.compare && t.rows.length > 1) {
    const byHires = [...t.rows].sort((a, b) => n(b.hired) - n(a.hired));
    const top = byHires.filter((x) => n(x.hired) === n(byHires[0].hired));
    const rest = byHires.filter((x) => !top.includes(x));
    const part = (x: Record<string, unknown>) => `**${fmt(n(x.hired))}** out of **${fmt(n(x.profiles))}** for ${String(x.product)}${rate(x)}`;
    lines.push(
      top.length > 1
        ? `${top.map((x) => `**${String(x.product)}**`).join(" and ")} have the same number of placements: ${top.map(part).join(", and ")}${rest.length ? `; then ${rest.map(part).join("; ")}` : ""} [${t.id}].`
        : `**${String(top[0].product)}** has more placements: **${fmt(n(top[0].hired))}** hires out of **${fmt(n(top[0].profiles))}** profiles sent${rate(top[0])}, against ${rest.map(part).join("; ")} [${t.id}].`,
    );
    // the rate can rank them the other way: more hires from many more profiles is a lower rate
    const byRate = [...t.rows].filter((x) => pct(x)).sort((a, b) => n(b.hired_pct_of_profiles_sent) - n(a.hired_pct_of_profiles_sent));
    if (top.length === 1 && byRate.length > 1 && byRate[0] !== top[0] && n(byRate[0].hired_pct_of_profiles_sent) > n(top[0].hired_pct_of_profiles_sent))
      lines.push(`By rate, **${String(byRate[0].product)}** converts better: **${pct(byRate[0])}** of its profiles sent were hired, against **${pct(top[0])}** for ${String(top[0].product)} [${t.id}].`);
  } else if (t.rows.length === 1) {
    lines.push(`The company sheets record **${fmt(n(t.rows[0].hired))} ${n(t.rows[0].hired) === 1 ? "hire" : "hires"}** from ${who}${scope}, out of ${fmt(n(t.rows[0].profiles))} profiles we sent${pct(t.rows[0]) ? ` (**${pct(t.rows[0])}**, hires divided by profiles sent)` : ""} [${t.id}].`);
  } else {
    lines.push(`The company sheets record hires from ${who}${scope}: ${t.rows.map((x) => `**${String(x.product)}** ${fmt(n(x.hired))} hired out of ${fmt(n(x.profiles))} profiles sent${pct(x) ? ` (${pct(x)})` : ""}`).join("; ")} [${t.id}].`);
  }
  if (unmatchedLine) lines.push(unmatchedLine);
  lines.push(
    meta.compare || t.rows.length > 1
      ? `The rate is hires divided by profiles sent. These are profiles (sheet rows), not people, and they are counted, not named: the sheets keep no names, hire dates or résumés for anyone outside the Academy assessed pool.`
      : `These are profiles (sheet rows), not people, and they are counted, not named: the sheets keep no names, hire dates or résumés for anyone outside the Academy assessed pool.`,
  );
  if (w && !w.error && w.rows.length) {
    lines.push(`Where they were hired [${w.id}]:`);
    for (const x of w.rows.slice(0, 8)) lines.push(`- ${String(x.company)}${x.role ? ` · ${String(x.role)}` : ""}: ${fmt(n(x.hired))} hired${t.rows.length > 1 ? ` (${String(x.product)})` : ""}${x.crp_months ? `, CRP month ${String(x.crp_months)}` : ""}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------------
// 7c. "Does our interview prep help? TR1 clear rate with prep vs without, by track" (2026-12-26 sweep: it went to the ranking
//     recipe and got a per-person list). Prep is recorded per company round for the Academy assessed pool only.
// ---------------------------------------------------------------------------------------------------------------------------

export function asksPrepEffect(question: string): boolean {
  const q = question.toLowerCase();
  if (!/\bprep(?:ped|aration|s|ping)?\b/.test(q)) return false;
  return /\bhelp\w*|\bwork(?:s|ing|ed)?\b|\beffect\w*|\bimpact\w*|\bmatter\w*|\bdifferen\w*|\bvs\.?\b|\bversus\b|\bcompar\w*|\bclear\w* (?:rate|%|percent\w*)|\bwith(?:out)? (?:a |any |our )?prep|\b(?:not|un) ?prepped\b|\bprep(?:ped)? (?:or not|and not|vs)\b|\bdone (?:vs|or|and) not\b/.test(q);
}

export function prepEffectPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = ""): Plan | null {
  if (!asksPrepEffect(question) || r.people.length || r.ambiguousPeople.length) return null;
  const q = question.toLowerCase();
  const round = /\btr ?-?2\b|\btechnical round 2\b|\bsecond technical\b/.test(q) ? "Technical round 2" : /\bhr\b/.test(q) ? "HR round" : /\bmanagerial\b|\bmr\b/.test(q) ? "Managerial round" : /\btr ?-?1\b|\btechnical round 1\b|\bfirst technical\b/.test(q) ? "Technical round 1" : "";
  const cos = r.companies.slice(0, 3);
  const where = `round_type = 'interview'${round ? ` and round = ${lit(round)}` : ""}${cos.length ? ` and company in (${cos.map(lit).join(", ")})` : ""}${mentor ? ` and mentor = ${lit(mentor)}` : ""}`;
  const grp = `case when prep = 'done' then 'prep done' when prep in ('pending', 'no_response', 'missed', 'not_informed', 'rescheduled', 'cancelled') then 'prep not done' when prep = 'not_needed' then 'prep not needed' else 'prep not recorded' end`;
  const cols = `count(*) filter (where result in ('cleared', 'rejected')) as decided, count(*) filter (where result = 'cleared') as cleared, count(*) filter (where result = 'rejected') as rejected,
    round(100.0 * count(*) filter (where result = 'cleared') / nullif(count(*) filter (where result in ('cleared', 'rejected')), 0), 1) as cleared_pct`;
  const order = `min(case when prep = 'done' then 1 when prep in ('pending', 'no_response', 'missed', 'not_informed', 'rescheduled', 'cancelled') then 2 when prep = 'not_needed' then 3 else 4 end)`;
  const roundName = round || "company interview rounds";
  const sc = `${cos.length ? ` at ${cos.join(", ")}` : ""}${mentor ? ` (${mentor}'s people)` : ""}`;
  return {
    intent: "analysis",
    exact: true,
    recipe: "prep-effect",
    standalone: `${round ? `${round}` : "Company interview"} results with our prep and without it${sc}`,
    meta: { round: roundName, scope: sc.trim() },
    assume: `How I compared: company ${round ? round : "interviews"} with a result (cleared or rejected), for people in the Academy assessed pool (the only ones whose prep is recorded), split by whether our team gave interview prep before it ("prep not done" = pending, no response, missed, not informed, rescheduled or cancelled).`,
    notes: [
      `The clear rates with and without prep are already listed above your text: do not list them again.`,
      `Say plainly this shows the two go together, not that prep caused it: people who got prep may differ in other ways (company, role, how strong they were). If a group has fewer than 10 decided interviews, say it is too small to read much into.`,
      `If the question asks about Edge (or any product other than Academy assessed), say prep and results are not kept per person for them, so this comparison covers the Academy assessed pool only.`,
      `End with one practical step tied to a number (for example: give prep before every ${roundName === "company interview rounds" ? "TR1" : roundName}, since the "prep not done" group clears less).`,
    ],
    calls: [
      sql(`${round || "Company interviews"}: cleared out of decided, by our prep${sc}`, `select ${grp} as prep, ${cols} from interviews where ${where} group by 1 having count(*) filter (where result in ('cleared', 'rejected')) > 0 order by ${order}`),
      sql(`By track${sc}`, `select coalesce(track, 'no track') as track, ${grp} as prep, ${cols} from interviews where ${where} group by 1, 2 having count(*) filter (where result in ('cleared', 'rejected')) > 0 order by 1, ${order}`),
    ],
  };
}

function prepEffectHead(meta: Record<string, unknown>, blocks: Array<{ id: string; columns: string[]; rows: Array<Record<string, unknown>>; error?: string }>): string | null {
  const b = blocks[0];
  if (!b || b.error) return null;
  const round = String(meta.round ?? "company interview rounds");
  if (!b.rows.length) return `No ${round} with a result has a prep record [${b.id}].`;
  const n = (v: unknown) => Number(v ?? 0);
  const row = (k: string) => b.rows.find((x) => x.prep === k);
  const done = row("prep done");
  const not = row("prep not done");
  const line = (x: Record<string, unknown>) => `${x.cleared_pct ?? 0}% cleared (${n(x.cleared)} of ${n(x.decided)} with a result)`;
  const lines = [
    done && not
      ? `In ${round} with a result, people who got our prep: ${line(done)}; people without it: ${line(not)} [${b.id}].`
      : `In ${round} with a result: ${b.rows.map((x) => `${String(x.prep)}: ${line(x)}`).join("; ")} [${b.id}].`,
  ];
  if (done && not) for (const x of b.rows.filter((y) => y !== done && y !== not)) lines.push(`- ${String(x.prep)}: ${line(x)}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------------
// 8. "Why did we send these people to A.P. Moller?", "what made us send X to Y": our screening tool's view, then what happened
// ---------------------------------------------------------------------------------------------------------------------------

export function asksWhySent(question: string): boolean {
  const q = question.toLowerCase();
  if (/\b(?:not|never)\s+(?:send|sent|share|shared|shortlist\w*|pick\w*)\b|\b(?:didn'?t|wasn'?t|weren'?t|haven'?t)\b/.test(q)) return false;
  // "why does X reject our profiles at shortlisting" is the company's résumé screening, not our pick (2026-12-27 probe)
  if (/\breject\w*/.test(q) && /\bat (?:the )?(?:resume |cv |profile )?shortlist\w*|\bshortlist\w* (?:stage|round)\b/.test(q)) return false;
  return /\bwhy\b[^?]{0,60}\b(?:send|sent|share|shared|forward\w*|shortlist\w*|pick\w*|chose|chosen|choose|recommend\w*)\b|\bwhat made (?:us|you|the team) (?:send|share|pick|shortlist|choose)\b|\breasons? (?:for|behind) (?:sending|sharing|shortlisting|picking)\b|\bhow did we (?:pick|choose|shortlist|select)\b|\bbasis (?:of|for) (?:sending|sharing|shortlisting)\b/.test(q);
}

export function whySentPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksWhySent(question) || r.companies.length !== 1 || r.people.length > 1 || r.ambiguousPeople.length) return null;
  const c = r.companies[0];
  const p = r.people[0];
  const atC = `company = ${lit(c)}`;
  const me = p ? ` and uid = ${lit(p.uid)}` : "";
  const calls: PlanCall[] = p
    ? [
        sql(`Our screening tool's scores for ${p.name} at ${c}`, `select name, role, screened_on, must_haves, fit_score, meets_must_haves, has_domain_experience, shortlisted_by_tool, rank, must_haves_missing, proof_from, internal_standing, github_score from screening where ${atC}${me} order by screened_on desc, fit_score desc nulls last limit 5`),
        sql(`${p.name} at ${c}: what we sent and what happened`, `select name, role, shared_on, status, drop_stage, rounds from shares where ${atC}${me} order by shared_on desc limit 10`),
        sql(`${p.name}: our own standing of the person`, `select name, track, internal_score, pool_standing, academy_stage, job_eligible, mentor from people where uid = ${lit(p.uid)}`),
        sql(`${c}'s must-have skills found in ${p.name}'s résumé (word match)`, `select skill, resume_on_file, in_resume from skill_match where ${atC}${me} order by in_resume, skill limit 20`),
        sql(`OUR shortlisting reviews of ${p.name} for ${c}`, `select role, sent, decision, primary_reason, reviewed_on from reviews where ${atC}${me} order by reviewed_on desc limit 5`),
      ]
    : [
        sql(
          `Our screening tool for ${c}: who it checked`,
          `select count(distinct uid) as people_screened, count(distinct uid) filter (where meets_must_haves) as met_every_must_have, round(avg(fit_score)) as avg_fit_score,
            count(distinct uid) filter (where shortlisted_by_tool) as on_the_tools_shortlist, count(distinct uid) filter (where uid in (select uid from shares where ${atC})) as sent_to_the_company,
            min(screened_on) as first_run, max(screened_on) as last_run, max(must_haves) as must_haves_checked,
            (select count(distinct uid) from shares where ${atC}) as people_we_sent,
            (select count(*) from (select s.uid, min(g.screened_on) as first_checked from shares s left join screening g on g.uid = s.uid and g.company = s.company
              where s.${atC} group by s.uid) t where t.first_checked is null) as sent_never_checked_by_the_tool,
            (select count(*) from (select s.uid, min(s.shared_on) as first_sent, min(g.screened_on) as first_checked from shares s left join screening g on g.uid = s.uid and g.company = s.company
              where s.${atC} group by s.uid) t where t.first_checked is not null and t.first_sent < t.first_checked) as sent_before_the_tool_checked_them
          from screening where ${atC}`,
        ),
        sql(
          `People we sent to ${c}: the tool's scores (if screened) and what happened`,
          `select s.name, s.role, s.shared_on, s.status, s.drop_stage, max(g.fit_score) as fit_score, bool_or(g.meets_must_haves) as met_every_must_have,
            max(g.must_haves_missing) as must_haves_missing, max(p.internal_score) as internal_score, max(p.track) as track
          from shares s left join screening g on g.uid = s.uid and g.company = s.company left join people p on p.uid = s.uid
          where s.${atC} group by s.uid, s.name, s.role, s.shared_on, s.status, s.drop_stage order by s.shared_on desc, s.name limit 40`,
        ),
        sql(
          `${c}'s must-have skills found in the résumés of the people we sent (word match)`,
          `select name, count(distinct skill) filter (where in_resume) as must_haves_found, count(distinct skill) filter (where resume_on_file) as must_haves_checked,
            string_agg(distinct skill, ', ') filter (where resume_on_file and not in_resume) as not_found
          from skill_match where ${atC} group by uid, name order by must_haves_found desc, name limit 40`,
        ),
        sql(`OUR shortlisting reviews for ${c} (our reasons, not the company's)`, `select sent, primary_reason as our_review_reason, count(*) as reviews, count(distinct uid) as people from reviews where ${atC} and primary_reason is not null group by 1, 2 order by reviews desc limit 8`),
      ];
  return {
    intent: "analysis",
    exact: true,
    recipe: "why-sent",
    standalone: p ? `Why we sent ${p.name} to ${c}` : `Why we sent these people to ${c}`,
    assume: `How I read this: our reasons for sending are OUR screening tool's checks (fit to the job's must-have skills, read from the résumé and GitHub, as a fit score from zero to a hundred; used from December 2026 on) and our own reviews, while the company's view is not recorded.`,
    notes: [
      `Explain in plain words: the fit score is how well the résumé and GitHub match the job; must-haves are the job's required skills. These are OUR checks, never the company's view. Never write "out of 100" next to a score.`,
      `A send made BEFORE the tool checked the person can't have been because of the tool: if the first line says so, keep to it; the reason for that send is not recorded.`,
      p ? `Say what the tool found for ${p.name} [E1], what happened at ${c} [E2], and which must-haves their résumé shows or lacks [E4]. If [E1] is empty, say the reason for sending is not recorded (sent before the tool was used) and use [E3]-[E5].` : `Name 2-4 people from [E2] with their fit score and what happened at ${c}. Say how many we sent had no tool score (sent before December 2026): for them the reason is not recorded.`,
      `End with what this means for the next send to ${c}, tied to a number (for example the must-haves most often missing).`,
    ],
    calls,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 9. "What did the hired people have in common?", "what do hired résumés show that rejected ones don't?"
// ---------------------------------------------------------------------------------------------------------------------------

export function asksWhySelected(question: string): boolean {
  const q = question.toLowerCase();
  // "share the résumé of our latest hire" asks for a link (hiredResumePlan), not for what hired people share (2026-12-26)
  if (/\bhow many\b|\bcount\b|\bnumber of\b/.test(q) || asksWhyOutcome(question) || asksResumeLinks(question)) return false;
  // "why are our people NOT getting selected for 8 LPA+ companies" asks about rejections (2026-12-26)
  if (/\bnot (?:getting |being )?(?:selected|hired|placed)\b|n['’]?t (?:get(?:ting)? )?(?:selected|hired|placed)\b/.test(q)) return false;
  if (!/\b(?:select(?:s|ed|ion)?|hired?|placed|got (?:the )?(?:jobs?|offers?))\b/.test(q)) return false;
  // "why did Calix select those candidates", "who did X hire and why" (2026-12-27 probes); "why did WE select" is our own pick
  return /\bin common\b|\bcommon (?:to|among|between|in)\b|\bwhat (?:do|did|does) (?:the )?(?:hired|selected|placed)\b|\bwhat (?:do|did) [^?]{0,40}(?:hired|selected|placed)[^?]{0,30}\b(?:have|show)\b|\bwhy (?:were|was|did|do|does|are|is) (?!we\b|us\b)[^?]{0,50}(?:select(?:s|ed)?|hire[sd]?|placed)\b|\b(?:hire[sd]?|select(?:ed)?|placed)\b[^?]{0,40}\band why\b|\bwhat makes [^?]{0,40}(?:selected|hired)\b|\bwhat (?:helped|worked)\b|\b(?:resumes?|résumés?) (?:of|show)\b/.test(q);
}

export function whySelectedPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksWhySelected(question) || r.people.length || r.ambiguousPeople.length || r.companies.length > 1) return null;
  const c = r.companies[0];
  const atC = c ? ` and company = ${lit(c)}` : "";
  // one company: its hired people next to the people it rejected; no company: everyone hired next to everyone rejected and never
  // hired (2026-12-27: only the 59 people rejected at the hiring companies were compared, an unfair base)
  const scope = c ? ` where company = ${lit(c)}` : "";
  const calls: PlanCall[] = [
    sql(
      `${c ? `${c}: t` : "T"}he people who were hired`,
      `select s.name, s.company, s.role, s.hired_month, p.track, p.internal_score, p.academy_stage, p.mentor
      from shares s join people p on p.uid = s.uid where s.status = 'selected'${c ? ` and s.company = ${lit(c)}` : ""} order by s.hired_month desc nulls last, s.name limit 40`,
    ),
    sql(
      c ? `Hired next to rejected at ${c} (per person)` : "Everyone hired next to everyone rejected and never hired (per person)",
      `select case when d.hired then 'hired at least once' else '${c ? "rejected there, not hired" : "rejected, never hired"}' end as outcome, count(*) as people,
        round(avg(d.sc)::numeric, 1) as avg_internal_score, 80 as high_score_from, round(100.0 * count(*) filter (where d.sc >= 80) / nullif(count(*), 0), 1) as score_80_plus_pct,
        round(avg(d.sent)::numeric, 1) as avg_profiles_sent,
        round(100.0 * count(*) filter (where p.job_eligible) / count(*), 1) as job_eligible_pct, round(100.0 * count(*) filter (where p.dsa_offline_cleared) / count(*), 1) as dsa_offline_cleared_pct
      from (select uid, max(internal_score) as sc, count(*) as sent, bool_or(status = 'selected') as hired, bool_or(status = 'rejected') as rejected from shares${scope} group by uid) d
      left join people p on p.uid = d.uid where d.hired or d.rejected group by 1 order by 1`,
    ),
    // one pass over skill_match (two in one batch ran past the time limit, 2026-12-25): each skill, and all skills together
    sql(
      `${c ? `${c}'s` : "The jobs'"} must-have skills in hired and rejected résumés (word match)`,
      `select * from (select skill, hired_checked, round(100.0 * hired_found / nullif(hired_checked, 0)) as hired_found_pct, rejected_checked,
          round(100.0 * rejected_found / nullif(rejected_checked, 0)) as rejected_found_pct,
          round(100.0 * sum(hired_found) over () / nullif(sum(hired_checked) over (), 0), 1) as all_skills_hired_found_pct,
          round(100.0 * sum(rejected_found) over () / nullif(sum(rejected_checked) over (), 0), 1) as all_skills_rejected_found_pct
        from (select skill, count(*) filter (where status = 'selected' and resume_on_file) as hired_checked, count(*) filter (where status = 'selected' and in_resume) as hired_found,
            count(*) filter (where status = 'rejected' and resume_on_file) as rejected_checked, count(*) filter (where status = 'rejected' and in_resume) as rejected_found
          from skill_match where status in ('selected', 'rejected')${atC} group by skill) g) x
      where hired_checked >= ${c ? 1 : 3} and rejected_checked >= ${c ? 1 : 3} order by hired_found_pct - rejected_found_pct desc nulls last, skill limit 8`,
    ),
    sql(
      `Company rounds the hired people cleared`,
      `select round, count(*) as rounds_cleared, count(distinct uid) as people from interviews
      where result = 'cleared' and uid in (select uid from shares where status = 'selected'${atC})${atC} group by round order by people desc, round limit 8`,
    ),
  ];
  return {
    intent: "analysis",
    exact: true,
    recipe: "why-selected",
    standalone: c ? `Who ${c} hired from our pool, and what they have in common` : "What the hired people have in common, next to the rejected ones",
    assume: c
      ? `How I compared: the people ${c} hired next to the people it rejected and did not hire; it did not write down why it selected anyone, so this is what the hired people share in our data.`
      : `How I compared: everyone hired at least once next to everyone rejected and never hired; companies did not write down why they selected anyone, so this is what the hired people share in our data.`,
    notes: [
      `Say once that the companies did not write down why they selected anyone: this is what the hired people have in common in our data, not the company's reasons.`,
      `Use at least three kinds of evidence, each next to the rejected group's number: internal score, job eligibility, DSA [E2]; must-have skills found in résumés, all skills together and the skills with the biggest gap [E3]; company rounds the hired people cleared [E4]; tracks [E1]. Name the group in every bullet ("hired people's résumés …", "rejected people's résumés …"); never start a bullet with "Their".`,
      `Where a gap is small, say it is small and explains little. Say "the data suggests", never a proven cause.`,
      `End with 2-3 things to do for the people still waiting, each tied to a number (for example: add the must-have skills hired résumés show).`,
    ],
    calls,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 10. "What should we do to get more Academy students selected?", "what should Orrin's people work on"
// ---------------------------------------------------------------------------------------------------------------------------

export function asksImprove(question: string): boolean {
  const q = question.toLowerCase();
  const how = /\b(?:what|how)\s+(?:should|can|could|do|must|shall)\s+(?:we|i|they|our|the team|\w+(?:'s|s')? (?:people|students|mentees|candidates))\b|\bways? to\b|\bsteps? to\b|\bplan to\b|\bideas? to\b|\bwhat to do\b|\bhow to\b|\bwork on\b|\bneeds? to\b|\bimprove\b|\bincrease\b|\bboost\b|\braise\b/.test(q);
  // "what should we do to place more people this month" (2026-12-27 probe: the verb "place" went to the AI planner)
  const goal = /\b(?:select\w*|hired?|hiring|placed|placements?|offers?|chances?|conversion|more (?:hires|offers|selections|placements))\b|\bplac(?:e|ing) (?:more|our|them|people|students|candidates)\b/.test(q);
  return how && goal;
}

export function improvePlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = "", today = istToday()): Plan | null {
  if (!asksImprove(question) || r.people.length || r.ambiguousPeople.length || r.companies.length) return null;
  const mf = mentor ? ` and uid in (select uid from people where mentor = ${lit(mentor)})` : "";
  const whose = mentor ? `${mentor}'s people` : "our people";
  // 2026-12-27 (n059): "what should we do this month" starts from where things stand: the month's hires (or every hire), the
  // profiles in company rounds and on hold, the open roles with and without a profile, and the unsent job matches, all
  // counted by SQL and said by code. A role is one job (jobsOnce): the master lists two open jobs twice, so its 64 open lines
  // are 62 open roles, and a job counts as sent when any of its lines records a profile (18 with none, not 20)
  // A month name one or two months ahead ("more hires in January", asked in December) is the coming month, which has no record
  // yet: where things stand now instead (2026-12-27 probe: it read January of this year, "January 2026 so far: 0 hires")
  const named = monthOf(question, today);
  const thisYm = today.slice(0, 7);
  const ahead = named && named.ym < thisYm ? (Number(named.ym.slice(0, 4)) + 1 - Number(thisYm.slice(0, 4))) * 12 + Number(named.ym.slice(5, 7)) - Number(thisYm.slice(5, 7)) : 0;
  const coming = named && ahead >= 1 && ahead <= 2 ? `${named.label.replace(/\s*\d{4}$/, "")} ${Number(named.ym.slice(0, 4)) + 1}` : "";
  const m = coming ? null : named;
  const tagged: Array<[string, PlanCall]> = [
    [
      "now",
      sql(
        `Where ${whose} stand now${m ? `, and the hires of ${m.label}` : ""}`,
        `select count(*) as profiles_sent, count(*) filter (where status = 'selected') as hired_profiles,${m ? ` count(*) filter (where status = 'selected' and hired_month = '${m.ym}') as hires_in_month,` : ""}
          count(*) filter (where status in ('in_process', 'awaiting')) as in_company_rounds, count(*) filter (where status = 'in_process') as in_process,
          count(*) filter (where status = 'awaiting') as awaiting, count(*) filter (where status = 'on_hold') as on_hold
        from shares where true${mf}`,
      ),
    ],
    [
      "open",
      sql(
        `Open roles in the CRPs master (each job once), and those with no profile sent yet`,
        `select count(*) filter (where state = 'open') as open_roles, sum(openings) filter (where state = 'open') as openings_in_open_roles,
          count(*) filter (where state = 'open' and academy_sent = 0 and profiles_in_sheet = 0) as open_roles_with_no_profile_sent
        from (${jobsOnce("true")}) j`,
      ),
    ],
    ["unsent", sql(`Unsent job matches of pool people to open roles`, `select count(*) as unsent_matches, count(distinct uid) as people from job_matches where true${mf}`)],
    ["rounds", sql(`Where ${whose} are rejected, by round`, `select drop_stage as round_of_rejection, count(*) as rejections, count(distinct uid) as people from shares where status = 'rejected'${mf} group by 1 order by rejections desc limit 8`)],
    [
      "skills",
      sql(
        `Must-have skills most often missing from résumés rejected at résumé screening (word match)`,
        `select skill, count(*) as resumes_missing_it from skill_match where status = 'rejected' and drop_stage = 'Resume / profile screening' and resume_on_file and not in_resume${mf}
        group by skill order by resumes_missing_it desc, skill limit 8`,
      ),
    ],
    ["reviews", sql(`OUR reasons for not sending profiles (our reviews, not the companies')`, `select primary_reason as our_review_reason, count(distinct uid) as people, count(*) as reviews from reviews where sent = false and primary_reason is not null${mf} group by 1 order by people desc limit 5`)],
    ["matches", sql(`Open roles with strong matches (90% or more) not sent yet`, `select company, role, count(distinct uid) as people_who_match from job_matches where match_pct >= 90${mf} group by company, role order by people_who_match desc, company limit 6`)],
    ["waiting", sql(`Profiles waiting 14+ days for the company's reply`, `select company, count(*) as profiles, count(distinct uid) as people, min(shared_on) as oldest from shares where status = 'shared' and shared_on <= current_date - 14${mf} group by company order by profiles desc limit 8`)],
  ];
  if (!mentor)
    tagged.push([
      "products",
      sql(
        "Academy vs Edge at the same rounds (profiles cleared out of reached)",
        `select product, round, sum(reached) as reached, sum(cleared) as cleared, round(100.0 * sum(cleared) / nullif(sum(reached), 0), 1) as cleared_pct
        from product_rounds where product in ('Academy assessed', 'Edge 2.0', 'Edge 1.0') and round in ('Resume / profile screening', 'Technical round 1')
        group by product, round order by min(${stageOrderExpr("round")}), min(${PRODUCT_ORDER})`,
      ),
    ]);
  const roles = tagged.map(([role]) => role);
  const at = (role: string) => `E${roles.indexOf(role) + 1}`;
  return {
    intent: "analysis",
    exact: true,
    recipe: "improve-chances",
    standalone: mentor ? `What ${mentor}'s people should work on to get selected` : "What we can do to get more Academy people selected",
    meta: { blocks: roles, month: m?.label ?? "", current: !!m && m.ym === thisYm, mentor },
    assume: `How I read this: what we can change, from where ${whose} stand now${m ? ` in ${m.label}` : ""}${coming ? ` (${coming} has not started, so nothing is recorded for it yet)` : ""}, where they lose out (company rounds, résumé skills, our own reviews) and the chances still open.`,
    notes: [
      `Where things stand (hires, profiles in company rounds and on hold, open roles, unsent matches) is already above your text: do not repeat those numbers.`,
      `Give 3-5 actions, most useful first, one short line each, each tied to one number from a block: fix résumés for the must-have skills most often missing [${at("skills")}]; prepare people for the round where most are rejected [${at("rounds")}]; push the strong matches for open roles [${at("matches")}]; follow up where companies have not replied [${at("waiting")}]${mentor ? "" : `; use [${at("products")}] (Academy vs Edge at the same rounds) to show where the gap is`}.`,
      `Say once that companies did not write down why they rejected anyone; the reasons in [${at("reviews")}] are OUR reviews, named as ours.`,
    ],
    calls: tagged.map(([, call]) => call),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 10b. "Are we sending the right profiles? How do we check and fix it?" (2026-12-27, n060 / r09): how our profiles fare at the
//      companies' résumé screening next to Edge's, how much of every rejection that round is, and our own checks of what we send
//      (the must-have words, the screening tool, our reviews), each a SQL number said by code; the writer adds the checks to make
// ---------------------------------------------------------------------------------------------------------------------------

export function asksSendQuality(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  // the tool's own picks are the tool-outcome recipe
  if (/\btool\b|\bai\b/.test(q)) return false;
  const what =
    /\b(?:right|correct|wrong|suitable|relevant|quality) (?:profiles?|people|candidates|students|resumes?)\b|\bsend(?:ing)? (?:the )?(?:right|correct|wrong)\b|\bsend(?:ing)? (?:them |profiles |it )?(?:correctly|properly|rightly)\b|\bquality of (?:our |the )?(?:profiles?|sends?|shortlists?|candidates)\b|\b(?:profile|send|shortlist(?:ing)?) quality\b|\b(?:good|strong) enough\b|\bup to the mark\b/.test(q);
  // "the profiles we send" is ours too (2026-12-27 probe)
  const ours = /\b(?:are|were|is|do|did|have) (?:we|our)\b|\bour (?:profiles?|sends?|shortlists?|candidates|resumes?)\b|\bwe (?:send|sent|share|shared)\b|\bhow (?:do|can|should|would) we (?:check|know|fix|tell|test|make sure)\b/.test(q);
  return what && ours && /\b(?:send\w*|shar\w*|shortlist\w*|submit\w*|profiles?)\b/.test(q);
}

export function sendQualityPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksSendQuality(question) || r.people.length || r.ambiguousPeople.length || r.companies.length) return null;
  const tagged: Array<[string, PlanCall]> = [
    ["products", screenPassCall()],
    ["base", screenBaseCall()],
    ["skills", screenSkillsCall()],
    [
      "tool",
      sql(
        `Profiles we sent that our screening tool scored (a person for a company), and when`,
        `select count(*) as sent_profiles_scored_by_our_tool, count(*) filter (where t.first_scored <= t.shared_on) as scored_before_sending,
          (select min(screened_on) from screening) as tool_first_run, (select count(*) from shares where shared_on >= (select min(screened_on) from screening)) as sent_since_its_first_run
        from (select sc.uid, sc.company, min(sc.screened_on) as first_scored, min(s.shared_on) as shared_on from screening sc join shares s on s.uid = sc.uid and s.company = sc.company group by 1, 2) t`,
      ),
    ],
    [
      "reviews",
      sql(
        `OUR reviews of applications before sending (not the companies' reasons)`,
        `select count(*) as reviews, count(*) filter (where sent) as sent_after_review, count(*) filter (where sent = false) as held_back_by_review,
          (select primary_reason from reviews where sent = false and primary_reason is not null group by 1 order by count(*) desc, 1 limit 1) as top_reason_held_back,
          (select count(*) from reviews where sent = false and primary_reason is not null group by primary_reason order by count(*) desc, primary_reason limit 1) as top_reason_count
        from reviews`,
      ),
    ],
  ];
  return {
    intent: "analysis",
    exact: true,
    recipe: "send-quality",
    standalone: "Are we sending the right profiles, and how to check and fix it",
    meta: { blocks: tagged.map(([role]) => role) },
    assume: `How I checked: how our Academy assessed profiles fare at the companies' résumé / profile screening next to Edge's${monthNotCut(question)}, and our own checks of what we send (the must-have words in the résumé, our screening tool, our reviews), which are patterns in our data and not the companies' reasons, as they did not write any down.`,
    notes: [
      `Every number above your text is already written: do not repeat them.`,
      `Then answer "how do we check and fix it" with 3 steps for every send, each tied to one number above: the job's must-have skills shown in a project or work line of the résumé (our reviews' most common reason); the screening tool run on every profile before it is sent (how few sent profiles it scored); the résumé-screening pass rate set against Edge's each month.`,
    ],
    calls: tagged.map(([, call]) => call),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 11. "Which company rejected every profile we sent (5 or more sent)?"
// ---------------------------------------------------------------------------------------------------------------------------

const ALL_PROFILES = String.raw`(?:every|all|each)\s+(?:single\s+|one of\s+)?(?:\w+\s+){0,3}(?:profiles?|people|ppl|candidates|students|applicants)\b`;
/**
 * Every profile at a company ended the same way that is not a rejection: closed, on hold, still waiting, or no result at all
 * (no hire, no rejection). "Which companies just closed every profile we sent without giving any result" went to the AI planner
 * (2026-12-27, v-n037). The status the question names wins over "without any result".
 */
export function endAllAsked(question: string): "closed" | "on_hold" | "waiting" | "no_result" | "" {
  const q = unaccent(question.toLowerCase());
  if (!COMPANY_WORDS.test(q) && !/\bcos\b/.test(q)) return "";
  if (new RegExp(String.raw`\bclosed\s+(?:out\s+)?(?:every|all|each)\b|\b${ALL_PROFILES}[^?]{0,40}\b(?:closed|shut)\b`).test(q)) return "closed";
  if (new RegExp(String.raw`\b(?:put|kept|keep|left|have|has|had)\s+${ALL_PROFILES}\s+on hold\b|\b${ALL_PROFILES}[^?]{0,40}\bon hold\b|\bon hold\b[^?]{0,20}\b${ALL_PROFILES}`).test(q)) return "on_hold";
  if (new RegExp(String.raw`\b${ALL_PROFILES}[^?]{0,40}\b(?:still )?(?:waiting|pending|awaiting|no reply|not replied|unanswered)\b|\b(?:still )?(?:waiting|pending)\b[^?]{0,30}\b(?:on|for) (?:every|all|each)\b`).test(q)) return "waiting";
  if (/\b(?:never|not|did ?n['’]?t|without|no)\s+(?:giving|give|gave|given|sharing|shared|share)\s+(?:us\s+)?(?:any|a|one|even one|a single)?\s*(?:results?|decisions?|outcomes?|feedback|verdicts?)\b|\bno (?:results?|decisions?|outcomes?) (?:at all|for (?:any|every|all|each))\b|\bnot a single (?:result|decision|outcome)\b/.test(q)) return "no_result";
  return "";
}

/** "clients that turned down all our candidates", "which firm dropped every profile" (shared words, section 0; 2026-12-26) */
function rejectedEveryAsked(question: string): boolean {
  const q = question.toLowerCase();
  return COMPANY_WORDS.test(q) && /\b(?:reject\w*|dropped|turned down)\s+(?:every|all|each)\b|\b(?:every|all|each)\s+(?:single\s+|one of\s+)?(?:\w+\s+){0,2}(?:profiles?|people|candidates|students)\b[^?]{0,40}\b(?:reject|dropped|turned down)/.test(q);
}

export function asksRejectedAll(question: string): boolean {
  return rejectedEveryAsked(question) || !!endAllAsked(question);
}

export function rejectedAllPlan(question: string, r: Pick<Resolution, "people" | "companies">): Plan | null {
  if (!asksRejectedAll(question) || r.people.length || r.companies.length) return null;
  // a floor only when the question gives one: "every profile we sent got rejected" counted only companies with 5 or more sent
  // and listed 7 of the 20 (2026-12-27); "5 or more" still means 5
  const asked = Number(/(\d+)\s*(?:or more|\+|and above|at least)|at least\s*(\d+)/i.exec(question)?.slice(1).find(Boolean) ?? 0);
  const n = asked ? Math.max(1, Math.min(50, asked)) : 1;
  const floor = asked ? ` (${n} or more sent)` : "";
  // "rejected every profile" wins; else the end status named (2026-12-27, v-n037)
  const end = rejectedEveryAsked(question) ? "" : endAllAsked(question);
  if (end) return endAllPlan(end, n, floor);
  const all = `having count(*) >= ${n} and count(*) = count(*) filter (where status = 'rejected')`;
  // tests and assignments are not interviews: "before any interview" only when every rejection was at one of them
  const beforeInterview = `bool_and(coalesce(drop_stage in ('Resume / profile screening', 'Online assessment', 'Assignment'), false))`;
  return {
    intent: "list",
    exact: true,
    recipe: "rejected-all",
    standalone: `Companies that rejected every profile we sent${floor}`,
    meta: { floor: asked ? n : 0 },
    assume: `How I counted: every company where each assessed-pool profile we sent has the status rejected${floor}, with no hire, no one in the company's rounds and no one waiting.`,
    notes: [`The list is already above your text. In 1-2 lines say what stands out (the round where they were rejected, if a block shows it). Do not list the companies again. The companies never wrote down why they rejected anyone.`],
    calls: [
      sql(
        `Companies that rejected every profile we sent${floor}`,
        `select company, count(*) as profiles_sent, count(distinct uid) as people, ${beforeInterview} as all_rejected_before_any_interview,
          count(*) over () as companies_that_rejected_every_profile, sum(count(*)) over () as profiles_at_these_companies
        from shares group by company ${all} order by profiles_sent desc, company`,
      ),
      sql(
        `Round where those profiles were rejected`,
        `select company, drop_stage as round_of_rejection, count(*) as rejections from shares where status = 'rejected' and company in
          (select company from shares group by company ${all})
        group by 1, 2 order by company, rejections desc`,
      ),
      sql(
        `Companies with no hire and no one still in their process (rounds, waiting or on hold), and at least one rejection`,
        `select count(*) as companies_with_no_hire_nothing_active_some_rejected, coalesce(sum(profiles), 0) as profiles_sent_to_them from (select company, count(*) as profiles from shares group by company
          having count(*) filter (where status = 'selected') = 0 and count(*) filter (where status in ('shared', 'in_process', 'awaiting', 'on_hold')) = 0 and count(*) filter (where status = 'rejected') > 0) x`,
      ),
    ],
  };
}

/** The end statuses in words, for the plan and the head (2026-12-27). */
const END_ALL_WORDS: Record<"closed" | "on_hold" | "waiting" | "no_result", { cond: string; col: string; said: string; none: string }> = {
  closed: { cond: `count(*) = count(*) filter (where status = 'closed')`, col: "companies_every_profile_closed", said: "closed every profile we sent without a result", none: "closed every profile we sent without a result" },
  on_hold: { cond: `count(*) = count(*) filter (where status = 'on_hold')`, col: "companies_every_profile_on_hold", said: "have every profile we sent on hold", none: "has every profile we sent on hold" },
  waiting: { cond: `count(*) = count(*) filter (where status in ('shared', 'in_process', 'awaiting'))`, col: "companies_every_profile_waiting", said: "have every profile we sent still waiting for a result", none: "has every profile we sent still waiting for a result" },
  no_result: { cond: `count(*) filter (where status in ('selected', 'rejected')) = 0`, col: "companies_with_no_result_at_all", said: "have given no result (no hire and no rejection) for any profile we sent", none: "is without a result (no hire and no rejection) for every profile we sent" },
};

/**
 * Companies where every profile ended one way that is not a rejection, with the other end statuses next to them as SQL counts:
 * "19 closed every profile" is read next to "20 have every profile on hold" and "44 gave no result at all" (2026-12-27, v-n037).
 */
function endAllPlan(end: keyof typeof END_ALL_WORDS, n: number, floor: string): Plan {
  const w = END_ALL_WORDS[end];
  const roleState = `(select case when bool_or(q.state = 'open') then 'open' when bool_or(q.state = 'on_hold') then 'on hold' when bool_or(q.state = 'closed') then 'closed' end from requirements q where q.company = s.company) as role_state`;
  // no result at all: what the profiles are instead (closed, on hold, waiting, did not attend)
  const split = end === "no_result" ? `, count(*) filter (where status = 'closed') as closed, count(*) filter (where status = 'on_hold') as on_hold, count(*) filter (where status in ('shared', 'in_process', 'awaiting')) as waiting, count(*) filter (where status = 'no_show') as did_not_attend` : "";
  const each = (c: string) => `count(*) filter (where ${c})`;
  return {
    intent: "list",
    exact: true,
    recipe: "rejected-all",
    standalone: `Companies that ${w.said}${floor}`,
    meta: { floor: floor ? n : 0, end },
    assume: `How I counted: every company we sent assessed-pool profiles to${floor}, by the status of each profile in the company sheets; a company is counted only when every profile it got has that status.`,
    notes: [`The list is already above your text. In 1-2 lines say what stands out. Do not list the companies again. The companies never wrote down why; do not give a reason.`],
    calls: [
      sql(
        `Companies that ${w.said}${floor}`,
        `select s.company, count(*) as profiles_sent, count(distinct s.uid) as people${split}, ${roleState},
          count(*) over () as ${w.col}, sum(count(*)) over () as profiles_at_these_companies
        from shares s group by s.company having count(*) >= ${n} and ${w.cond.replace(/\bstatus\b/g, "s.status")} order by profiles_sent desc, s.company`,
      ),
      // the other ends next to it, each a SQL count over the same companies (2026-12-27: "next to them" numbers were asked for)
      sql(
        `Companies we sent profiles to${floor}, by how every profile ended`,
        `select count(*) as companies_sent_to, ${each(`n = closed`)} as companies_every_profile_closed, ${each(`n = on_hold`)} as companies_every_profile_on_hold,
          ${each(`n = waiting`)} as companies_every_profile_waiting, ${each(`n = rejected`)} as companies_every_profile_rejected, ${each(`hired + rejected = 0`)} as companies_with_no_result_at_all
        from (select company, count(*) as n, count(*) filter (where status = 'closed') as closed, count(*) filter (where status = 'on_hold') as on_hold,
          count(*) filter (where status in ('shared', 'in_process', 'awaiting')) as waiting, count(*) filter (where status = 'rejected') as rejected, count(*) filter (where status = 'selected') as hired
          from shares group by company having count(*) >= ${n}) x`,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 12. "Share the résumé of our latest hire", "résumés of the people Calix hired": who was hired, then their résumé links
// ---------------------------------------------------------------------------------------------------------------------------

const HIRED_WORDS = /\b(?:hires?|hired|selected|placed|placements?|got (?:the |an? )?(?:jobs?|offers?))\b/i;

/** "not selected", "not placed yet", "unplaced": the people NOT hired (2026-12-26 review: these got the hired people's résumés) */
const NOT_HIRED = /\bnot\s+(?:yet\s+)?(?:been\s+|got\s+|get\s+|getting\s+)?(?:selected|hired|placed)\b|\byet to (?:be|get) (?:placed|hired|selected)\b|\bun(?:placed|selected)\b/i;
/** "selected for TR2" moved on to a round; it is not a hire */
const SELECTED_FOR_ROUND = /\bselected (?:for|to|in) (?:the )?(?:next round|tr ?-?\d|hr\b|interviews?|rounds?|technical|managerial|assignment|final|online)/i;

export function asksHiredResume(question: string): boolean {
  const q = unaccent(question);
  return (
    asksResumeLinks(question) &&
    HIRED_WORDS.test(q) &&
    !NOT_HIRED.test(q) &&
    !SELECTED_FOR_ROUND.test(q) &&
    // a count, or what the résumés have in common, is not a list of links
    !/\bhow many\b|\bcount\b|\bnumber of\b|\bin common\b|\bcommon\b|\bdifferen\w*|\bvs\.?\b|\bversus\b|\bcompar\w*|\bwhat do\b[^?]*\bshow\b/i.test(q) &&
    // Edge and non-assessed hires are not in the company sheets of our pool
    !/\bedge\b|\bnon[- ]?as+es+\w*/i.test(q)
  );
}

export function hiredResumePlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksHiredResume(question) || r.people.length || r.ambiguousPeople.length || r.companies.length > 3) return null;
  const q = unaccent(question);
  // "placed in November": that month; "hired last week": another plan (the hire day is not recorded for most)
  const m = monthOf(question);
  if (!m && PAY_OR_TIME.test(q)) return null;
  // "our latest hire", "the last person hired": one person; otherwise everyone hired (at the companies named), latest first
  const one =
    /\b(?:latest|last|newest|most recent|recent)\s+(?:academy\s+|pool\s+)?(?:hire|placement|selection|offer)\b|\b(?:latest|last|newest|most recent)\s+(?:person|one|student|candidate)\s+(?:to be\s+|we\s+)?(?:hired|selected|placed)\b|\b(?:latest|last|newest)\s+(?:selected|hired|placed)\s+(?:candidate|student|person|one)\b|\bmost recently\s+(?:placed|hired|selected)\b/i.test(q);
  const cos = r.companies;
  const at = (cos.length ? ` and company in (${cos.map(lit).join(", ")})` : "") + (m ? ` and hired_month = '${m.ym}'` : "");
  const order = "order by hired_month desc nulls last, outcome_on desc nulls last, name";
  const hires = `select uid, company from shares where status = 'selected'${at} ${order} limit ${one ? 1 : 20}`;
  return {
    intent: "list",
    exact: true,
    recipe: "hired-resume",
    standalone: one ? "The résumé of our latest hire" : `The résumés of the people hired${cos.length ? ` at ${cos.join(", ")}` : ""}${m ? ` in ${m.label}` : ""}`,
    notes: [
      `The hire${one ? "" : "s"} and the résumé links are already above your text: do not repeat the links or the names. In one line say which of the listed résumés was the one used for the hiring company (match the company name), if one is; never say which is shown first.`,
    ],
    calls: [
      sql(one ? "Our latest hire" : `People hired${cos.length ? ` at ${cos.join(", ")}` : ""}${m ? ` in ${m.label}` : ""}, latest first`, `select name, company, role, outcome_on as hired_on, hired_month from shares where status = 'selected'${at} ${order} limit ${one ? 1 : 20}`),
      sql(
        one ? "Their résumé links (the one sent to the hiring company first)" : "Their résumé links (the one sent to the hiring company, else the latest)",
        `select name, uid, company, role, via, on_date, resume_url from (select r.name, r.uid, r.company, r.role, r.via, r.on_date, r.resume_url,
          row_number() over (partition by r.uid order by (r.company = h.company) desc, r.on_date desc nulls last) as nth from resumes r join (${hires}) h on h.uid = r.uid) x
        where nth <= ${one ? 3 : 1} order by on_date desc nulls last limit 40`,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 13. "Which must-have skill is most often missing from the résumés of people rejected at the résumé stage?"
// ---------------------------------------------------------------------------------------------------------------------------

export function asksMissingSkills(question: string): boolean {
  const q = unaccent(question).toLowerCase();
  return (
    /\bskills?\b|\bmust[- ]haves?\b|\bkeywords?\b/.test(q) &&
    /\bmissing\b|\black(?:s|ing|ed)?\b|\bwithout\b|\bnot (?:in|on|found|there|shown|have|mention\w*|show\w*|list\w*)\b|\b(?:don'?t|didn'?t|do not|did not) (?:have|show|mention)\b|\babsent\b|\bgaps?\b/.test(q) &&
    /\breject\w*|\bresume (?:stage|screening|round)\b|\bscreening\b|\bnot (?:selected|shortlisted)\b/.test(q)
  );
}

export function missingSkillsPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = ""): Plan | null {
  if (!asksMissingSkills(question) || r.people.length > 1 || r.ambiguousPeople.length || r.companies.length > 1) return null;
  const q = unaccent(question).toLowerCase();
  // "rejected résumés" / "résumés that got rejected" are the ones the company turned down at résumé screening (2026-12-27, n063)
  const atResume = /\b(?:resume|cv) (?:stage|screening|round|shortlisting)\b|\bprofile screening\b|\bscreening (?:stage|round)\b|\bat (?:the )?(?:resume |cv )?screening\b|\b(?:resume|cv)[- ]stage\b|\bnot shortlisted\b|\bshortlisting\b|\brejected (?:resumes?|cvs?)\b|\b(?:resumes?|cvs?) (?:that |which )?(?:were |got |get |are )?rejected\b/.test(q);
  // any other round named ("rejected in TR1"): the résumé words can't name a round here, every question says résumé (2026-12-26 review)
  const later = atResume ? [] : ROUND_WORDS.slice(1).filter(([re]) => re.test(q)).map(([, name]) => name);
  // a month = profiles sent that month; "this week" etc. is not something the word match can be cut by
  const m = monthOf(question);
  if (!m && PAY_OR_TIME.test(q)) return null;
  const [c, p] = [r.companies[0], r.people[0]];
  const who = [p ? p.name : mentor ? `${mentor}'s people` : "", c ? `at ${c}` : ""].filter(Boolean).join(" ");
  const filters = [c ? `company = ${lit(c)}` : "", p ? `uid = ${lit(p.uid)}` : "", mentor && !p ? `uid in (select uid from people where mentor = ${lit(mentor)})` : "", m ? `(uid, company) in (select uid, company from shares where shared_month = '${m.ym}')` : ""].filter(Boolean);
  const where = ["status = 'rejected'", atResume ? "drop_stage = 'Resume / profile screening'" : later.length ? `drop_stage in (${later.map(lit).join(", ")})` : "", ...filters].filter(Boolean).join(" and ");
  const stage = (atResume ? " at résumé screening" : later.length ? ` at ${later.map((x) => x.toLowerCase()).join(" or ")}` : "") + (m ? ` (sent in ${m.label})` : "");
  // "list the rejected students who lack the must-haves": the people too
  const listPeople = /\b(?:list|which|who|whose|names?)\b/.test(q) && /\b(?:students?|people|candidates?|profiles?|persons?)\b/.test(q) && !/\bwhich (?:must[- ]haves?|skills?|keywords?)\b/.test(q);
  return {
    intent: "analysis",
    exact: true,
    recipe: "missing-skills",
    standalone: listPeople ? `The profiles rejected${stage}${who ? ` (${who})` : ""} whose résumés miss the job's must-have skills` : `Must-have skills most often missing from the résumés of profiles rejected${stage}${who ? ` (${who})` : ""}`,
    assume: `How I checked: each job's must-have skills, looked for in the résumé text of the profiles the company rejected${stage} (a word match, OUR check); the companies did not write down why they rejected anyone.`,
    notes: [
      listPeople
        ? `The people and the must-haves not found in their résumé are listed in a table: do not list them again. Say how many rejected profiles were checked [E2] and which must-have shows up most in the table.`
        : `How many rejected profiles miss a must-have, and the skills missing most often with their numbers, are already above your text: do not list them again.`,
      `Say once that this is our word match against the job's must-haves, not the company's reason, and that a résumé can miss a word the person knows.`,
      `End with 2-3 things to do, each tied to a number: show these skills on the résumé (a project or line) where the person really has them; learn them where not; check the must-haves before sending.`,
    ],
    calls: [
      // one pass over skill_match (it is the slowest entity: two passes in one batch ran past the time limit, 2026-12-25);
      // "list the rejected students who lack …" gets the people in that one pass instead of the skill counts (2026-12-26)
      listPeople
        ? sql(
            `The rejected profiles and the must-haves not found in their résumé${stage}${who ? `: ${who}` : ""} (word match)`,
            `select name, company, string_agg(skill, ', ' order by skill) filter (where not in_resume) as must_haves_not_found, count(*) filter (where not in_resume) as missing, count(*) as checked
            from skill_match where ${where} and resume_on_file group by name, company having count(*) filter (where not in_resume) > 0 order by missing desc, name limit 30`,
          )
        : // still one pass: the profiles checked and the profiles missing at least one must-have come from the same rows
          // (2026-12-27, n063: "how many of the 156 miss a must-have" was left to the writer, which said 61 and 44)
          sql(
            `Must-have skills missing from rejected résumés${stage}${who ? `: ${who}` : ""} (word match)`,
            `with m as (select uid, company, role, skill, in_resume from skill_match where ${where} and resume_on_file)
            select skill, count(*) filter (where not in_resume) as rejected_profiles_missing_it, count(*) as rejected_profiles_checked,
              round(100.0 * count(*) filter (where not in_resume) / count(*)) as missing_pct,
              (select count(distinct uid || '|' || company || '|' || coalesce(role, '')) from m) as profiles_checked,
              (select count(distinct uid || '|' || company || '|' || coalesce(role, '')) from m where not in_resume) as profiles_missing_a_must_have
            from m group by skill having count(*) filter (where not in_resume) > 0
            order by rejected_profiles_missing_it desc, skill limit 10`,
          ),
      sql(
        `Profiles rejected${stage}${who ? `: ${who}` : ""}`,
        `select count(*) as rejected_profiles, count(distinct uid) as people, count(distinct company) as companies from shares where ${where}`,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 14. "Of the people our screening tool shortlisted, how many did the company select?"
// ---------------------------------------------------------------------------------------------------------------------------

export function asksToolOutcome(question: string): boolean {
  const q = question.toLowerCase();
  // the tool must be named: "are we sending the right profiles?" asks about our sends, which sendQualityPlan answers
  // (2026-12-27, n060 / r09: it got the tool's shortlist, which covers a few December runs)
  const tool = /\bscreening tool\b|\b(?:our|the) tool\b|\btool(?:['’]s|s)? (?:shortlists?|picks?|scores?)\b|\bshortlisted by (?:the |our )?(?:screening )?tool\b|\btool (?:shortlisted|picked)\b|\bai (?:shortlist\w*|screen\w*)\b/.test(q);
  // "how did the tool's picks do", "how well does its shortlist do" ask for the outcome too (2026-12-27 probes)
  const outcome =
    /\b(?:select\w*|hired?|hires|reject\w*|outcomes?|results?|happen\w*|convert\w*|end(?:ed)? up|got (?:the |an? )?(?:jobs?|offers?)|accura\w*|right|correct|predict\w*|works?|worked|working|how many|perform\w*|far(?:e|ed|ing))\b|\bhow well\b|\bhow (?:did|do|does|have|has) [^?]{0,60}\b(?:do|done|doing)\b/.test(q);
  return tool && outcome && !asksWhySent(question);
}

export function toolOutcomePlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksToolOutcome(question) || r.people.length || r.ambiguousPeople.length || r.companies.length > 3) return null;
  const q = unaccent(question).toLowerCase();
  // a month = runs in that month; "this week" etc. goes to the planner, which knows today's date (2026-12-26 review)
  const m = monthOf(question);
  if (!m && PAY_OR_TIME.test(q)) return null;
  const cos = r.companies;
  const at = (cos.length ? ` and company in (${cos.map(lit).join(", ")})` : "") + (m ? ` and to_char(screened_on, 'YYYY-MM') = '${m.ym}'` : "");
  const during = m ? ` in ${m.label}` : "";
  // "which candidates did the tool reject for Calix": the people, not only counts
  const listPeople = /\b(?:which|who|whom|list|names?)\b/.test(q) && /\b(?:candidates?|people|students?|persons?|profiles?)\b/.test(q);
  const left = /\breject\w*|\bnot shortlist\w*|\bleft out\b|\bdropp?\w*|\bexclud\w*/.test(q);
  // only sends made on or after the tool's first check of that person count as what came of its verdict; earlier sends are
  // counted apart (all 7 rejections once shown came from sends made before the tool's check, 2026-12-26 review)
  const outcome = `left join lateral (select bool_or(s.shared_on >= t.first_checked) as sent, bool_or(s.shared_on >= t.first_checked and s.status = 'selected') as hired,
    bool_or(s.shared_on >= t.first_checked and s.status = 'rejected') as rejected, bool_or(s.shared_on < t.first_checked) as sent_before from shares s where s.uid = t.uid and s.company = t.company) o on true`;
  const counts = `count(*) filter (where o.sent) as sent, count(*) filter (where o.hired) as hired, count(*) filter (where o.rejected and not o.hired) as rejected,
    count(*) filter (where o.sent and not o.hired and not o.rejected) as no_result_yet, count(*) filter (where o.sent_before and not coalesce(o.sent, false)) as sent_before_the_tool_checked`;
  // "for the december sends, how many went out before our tool checked them, and of the ones it said were missing must-haves,
  // how many got rejected at résumé stage" (2026-12-26 sweep): the SENDS of a period, each next to the tool's check for that company
  if (/\bsends?\b|\bsent\b|\bwent out\b|\bshared\b/.test(q) && /\bbefore\b|\bafter\b|\bnever (?:been )?checked\b|\bnot (?:been )?checked\b|\bwithout (?:a |any |our )?(?:screening )?(?:tool )?check/.test(q)) {
    const sm = m ? ` and s.shared_month = '${m.ym}'` : "";
    const sc = cos.length ? ` and s.company in (${cos.map(lit).join(", ")})` : "";
    const check = `left join lateral (select min(x.screened_on) as first_checked, bool_or(x.meets_must_haves = false) as must_haves_missing from screening x where x.uid = s.uid and x.company = s.company) t on true`;
    return {
      intent: "analysis",
      exact: true,
      recipe: "tool-outcome",
      standalone: `Profiles we sent${cos.length ? ` to ${cos.join(", ")}` : ""}${during}, next to when our screening tool checked them`,
      meta: { sends: true, during, cos: cos.join(", ") },
      assume: `How I matched: each profile we sent${during}, next to our screening tool's first check of that person for that company (the tool is used from December 2026 on), where "missing must-haves" = the tool did not find every must-have skill in the person's proof.`,
      notes: [
        `Lead with how many profiles were sent${during} and how many were never checked by the tool for that company, checked before sending, and checked only after [E1]. Then how many the tool said were missing must-haves, and how many of those were rejected at résumé screening [E1].`,
        `If some send dates are estimates (shared_on_estimated in [E1]), say how many: those profiles were already in the sheet when we first read it, so before / after is less certain for them.`,
        `End with one thing to do, tied to a number (for example: run the tool before every send).`,
      ],
      calls: [
        sql(
          `Profiles we sent${cos.length ? ` to ${cos.join(", ")}` : ""}${during}, next to our tool's first check`,
          `select count(*) as profiles_sent, count(*) filter (where t.first_checked is null) as never_checked_by_the_tool, count(*) filter (where t.first_checked <= s.shared_on) as checked_before_sending,
            count(*) filter (where t.first_checked > s.shared_on) as checked_only_after_sending, count(*) filter (where t.must_haves_missing) as tool_said_must_haves_missing,
            count(*) filter (where t.must_haves_missing and s.status = 'rejected' and s.drop_stage = 'Resume / profile screening') as of_those_rejected_at_resume_screening,
            count(*) filter (where s.shared_on_estimated) as send_dates_estimated
          from shares s ${check} where true${sm}${sc}`,
        ),
        sql(
          `The sends the tool said were missing must-haves, and what happened`,
          `select s.name, s.company, s.status, s.drop_stage, s.shared_on, t.first_checked as tool_checked_on from shares s ${check} where t.must_haves_missing${sm}${sc} order by s.shared_on desc nulls last, s.name limit 20`,
        ),
      ],
    };
  }
  return {
    intent: "analysis",
    exact: true,
    recipe: "tool-outcome",
    standalone: `What happened to the people our screening tool shortlisted${cos.length ? ` for ${cos.join(", ")}` : ""}${during}`,
    assume: `How I matched: a person on our screening tool's shortlist for a company (the tool is used from December 2026 on), next to what that company did with them ("selected" = hired).`,
    notes: [
      // facts, not orders: the writer copied 'use "x of y", never a percentage' into the answer word for word (2026-12-26 review)
      `The counts are already above your text: do not repeat them. Worth saying once: the tool is new (December 2026 on), so most of its results are not in yet, and these groups are small (a group with under 5 decisions is a count out of its decisions, not a percentage).`,
      `Name the companies in [E2] where the tool's shortlist was sent, and where no send of it is recorded in the company sheets we read (a send can sit in a sheet we don't read), with numbers.`,
      `End with 1-2 things to do, each tied to a number (for example: check whether the shortlisted people were sent for the roles still open; look at why people the tool did not shortlist were sent, and how they did).`,
    ],
    calls: [
      sql(
        `People our screening tool checked${cos.length ? ` for ${cos.join(", ")}` : ""}${during}, and what the company did`,
        `select case when t.shortlisted then 'shortlisted by the tool' else 'screened, not shortlisted' end as tool_said, count(distinct t.uid) as people, count(*) as checks, ${counts}
        from (select uid, company, bool_or(shortlisted_by_tool) as shortlisted, min(screened_on) as first_checked from screening where uid is not null${at} group by uid, company) t ${outcome}
        group by 1 order by 1 desc`,
      ),
      sql(
        `Each company: the tool's shortlist and what happened${during}`,
        `select t.company, count(*) as shortlisted_by_the_tool, ${counts}
        from (select uid, company, min(screened_on) as first_checked from screening where shortlisted_by_tool and uid is not null${at} group by uid, company) t ${outcome}
        group by 1 order by 2 desc, 1 limit 12`,
      ),
      ...(listPeople
        ? [
            sql(
              `The people our tool ${left ? "did not shortlist" : "checked"}${cos.length ? ` for ${cos.join(", ")}` : ""}${during}, and what the company did`,
              `select t.name, t.company, t.shortlisted as shortlisted_by_tool, t.fit_score, t.must_haves_missing, coalesce(o.statuses, 'not sent') as with_the_company
              from (select uid, name, company, bool_or(shortlisted_by_tool) as shortlisted, max(fit_score) as fit_score, max(must_haves_missing) as must_haves_missing from screening where uid is not null${at} group by uid, name, company) t
              left join (select uid, company, string_agg(distinct status, ', ') as statuses from shares group by uid, company) o on o.uid = t.uid and o.company = t.company
              where ${left ? "not t.shortlisted" : "true"} order by t.shortlisted desc, t.fit_score desc nulls last, t.name limit 40`,
            ),
          ]
        : []),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 15. "Does a higher internal score mean a better chance of getting hired?", "do job-eligible people get hired more?"
// ---------------------------------------------------------------------------------------------------------------------------

/** What we hold about every pool person that a hire can be set against. The fit score is the screening tool's: not here. */
// pool: the base is every pool person (not only those with a company decision); only: rows left out (an unknown is no group)
const DRIVERS: Array<{ re: RegExp; label: string; group: string; order: string; title: string; pool?: boolean; only?: string }> = [
  // before the score entry: "does the DSA score matter" is the DSA exam (2026-12-26 review)
  { re: /\bdsa\b/, label: "dsa_offline_exam", group: `case when p.dsa_offline_cleared then 'cleared the DSA offline exam' else 'not cleared (or not taken)' end`, order: "1", title: "the DSA offline exam" },
  {
    re: /\binternal scores?\b|\bacademy scores?\b|(?<!\bdsa |\bmock |\binterview )\bmarks\b|(?<!\bfit |\bgithub |\bmatch |\btool(?:['’]s)? |\bdsa |\bmock |\binterview )\bscores?\b/,
    label: "internal_score_band",
    // band names start with a word: a name that starts with a digit is read as a count by the number check (2026-12-26).
    // 2026-12-27 (n066): "do high scorers get hired more" is a share of EVERYONE with that score, so the base is the whole
    // pool, in the bands the team uses (80+, 70s, 60s, under 60); each name reads inside a sentence ("the people scoring
    // 80 or more"), so the head can say it word for word
    group: `case when p.internal_score is null then 'score not recorded' when p.internal_score >= 80 then 'scoring 80 or more' when p.internal_score >= 70 then 'scoring 70 to 79' when p.internal_score >= 60 then 'scoring 60 to 69' else 'scoring below 60' end`,
    order: "min(p.internal_score) desc nulls last",
    title: "internal score",
    pool: true,
  },
  { re: /\bjob[- ]?eligib\w*|\beligib\w*/, label: "job_eligibility", group: `case when p.job_eligible then 'job eligible' else 'not job eligible' end`, order: "1", title: "job eligibility" },
  { re: /\btiers?\b/, label: "academy_tier", group: `coalesce(p.academy_tier::text, 'not recorded')`, order: "1", title: "Academy tier" },
  // a blank track is no track: "not recorded" was compared as if it were one (2026-12-27)
  { re: /\btracks?\b/, label: "track", group: `p.track`, only: `p.track is not null`, order: "count(*) desc, 1", title: "track" },
  { re: /\bpriority\b/, label: "mentor_priority", group: `coalesce(p.priority, 'not set')`, order: "1", title: "mentor priority" },
  { re: /\b(?:year of graduation|graduation year|yog|passing year|passed out|batch year)\b/, label: "year_of_graduation", group: `coalesce(p.yog::text, 'not recorded')`, order: "1 desc", title: "year of graduation" },
  { re: /\b(?:degree|course|b\.? ?tech|m\.? ?tech|mca|bca|b\.? ?sc|m\.? ?sc|b\. ?e)\b/, label: "degree", group: `coalesce(p.course, 'not recorded')`, order: "count(*) desc, 1", title: "degree" },
  { re: /\bstanding\b/, label: "internal_standing", group: `coalesce(p.pool_standing, 'not recorded')`, order: "count(*) desc, 1", title: "internal standing" },
];

/** A yes/no question about one thing we hold and getting hired. Null when it isn't one, or names nothing we hold. */
export function asksDriver(question: string): (typeof DRIVERS)[number] | null {
  const q = question.toLowerCase().trim();
  const yesNo = /^(?:so |and |but |ok,? )?(?:does|do|did|is|are|was|were|will|would|can|could|has|have)\b[^?]{0,90}\b(?:mean\w*|help\w*|matter\w*|affect\w*|impact\w*|relat\w*|correlat\w*|predict\w*|lead\w* to|increase\w*|improve\w*|raise\w*|make (?:a |any )?difference|linked|link|connected|depend\w*|influence\w*|better|higher|more likely|more often|more|chances?)\b/.test(q);
  const about = /\b(?:relationship|correlation|link|connection) between\b|\b(?:effect|impact|influence) of\b|\bhow much does\b[^?]{0,60}\b(?:matter|help|affect)\b|\bis there a (?:link|relationship|correlation)\b/.test(q);
  if (!yesNo && !about) return null;
  if (!/\b(?:select\w*|hired?|hiring|hires|placed|placements?|offers?|chances?|(?:getting|got|get) (?:a |the )?jobs?|success\w*|converts?|conversion)\b/.test(q)) return null;
  // mock-interview scores live in other records, and "tier 1 college" is the college's tier, not our Academy tier (2026-12-26 review)
  if (/\bmock\b|\binterview (?:scores?|marks|ratings?)\b|\btier[- ]?\d?\s+colleges?\b|\bcollege tiers?\b/.test(q)) return null;
  return DRIVERS.find((d) => d.re.test(q)) ?? null;
}

export function driverPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = ""): Plan | null {
  const d = asksDriver(question);
  if (!d || r.people.length || r.ambiguousPeople.length || r.companies.length > 1) return null;
  const c = r.companies[0];
  const atC = c ? ` and company = ${lit(c)}` : "";
  const mf = mentor ? ` and p.mentor = ${lit(mentor)}` : "";
  const whose = [mentor ? `${mentor}'s people` : "", c ? `at ${c}` : ""].filter(Boolean).join(" ");
  const only = d.only ? ` and ${d.only}` : "";
  // one company: everyone in the pool is no base (most never applied there), so its decisions are (2026-12-27)
  const pool = d.pool && !c;
  return {
    intent: "analysis",
    exact: true,
    recipe: "driver",
    standalone: `Does ${d.title} go with getting hired${whose ? ` (${whose})` : ""}?`,
    assume: pool
      ? `How I checked: everyone in the pool${mentor ? ` mentored by ${mentor}` : ""}, grouped by ${d.title}, and the share of each group hired at least once (also counted over only the people we sent), a link in our data and not the reason, as companies did not write down why.`
      : `How I checked: people with at least one company decision (hired or rejected)${c ? ` at ${c}` : ""}, grouped by ${d.title}, and the share of each group that was hired at least once; this shows a link in our data, not the reason, as companies did not write down why.`,
    notes: [
      pool
        ? `The answer (yes, partly or no) and every group's numbers are already above your text: do not repeat them; add only what the gap means.`
        : `The groups and their numbers are already above your text: do not list them again. Answer the question in your first line: yes, partly or no, from the hired shares, and say how big the gap is.`,
      `Groups under 5 people are too small to compare: say so if the answer leans on one. Say "the data suggests", never a proven cause.`,
      `End with one thing to do, tied to a number.`,
    ],
    calls: [
      pool
        ? sql(
            `Hired share by ${d.title}, everyone in the pool${whose ? ` (${whose})` : ""}`,
            `select ${d.group} as ${d.label}, count(*) as people, count(x.uid) as people_sent, count(*) filter (where x.hired) as hired,
              round(100.0 * count(*) filter (where x.hired) / count(*), 1) as hired_pct_of_people,
              round(100.0 * count(*) filter (where x.hired) / nullif(count(x.uid), 0), 1) as hired_pct_of_sent
            from people p left join (select uid, bool_or(status = 'selected') as hired from shares group by uid) x on x.uid = p.uid
            where true${mf}${only} group by 1 order by ${d.order} limit 12`,
          )
        : sql(
            `Hired share by ${d.title}${whose ? ` (${whose})` : ""}`,
            `select ${d.group} as ${d.label}, count(*) as people_with_a_decision, count(*) filter (where x.hired) as hired,
              round(100.0 * count(*) filter (where x.hired) / count(*), 1) as hired_pct
            from (select uid, bool_or(status = 'selected') as hired from shares where status in ('selected', 'rejected')${atC} group by uid) x
            join people p on p.uid = x.uid where true${mf}${only} group by 1 order by ${d.order} limit 12`,
          ),
    ],
  };
}

/** Product-compare [E2]: the rounds where Academy assessed clears less than every Edge product (and more), written by code. */
function edgeGaps(b: { id: string; columns: string[]; rows: Array<Record<string, unknown>>; error?: string } | undefined, base: number): string {
  if (!b || b.error || !b.columns.includes("cleared_pct") || !b.columns.includes("product") || !b.rows.length) return "";
  const n = (v: unknown) => Number(v ?? 0);
  const fmt = (v: number) => v.toLocaleString("en-IN");
  const of = (r: Record<string, unknown>) => `${n(r.cleared_pct)}% (${fmt(n(r.cleared))} of ${fmt(n(r.reached))})`;
  const worse: Array<{ gap: number; text: string }> = [];
  const better: string[] = [];
  let most: Record<string, unknown> | undefined;
  let rejections = 0;
  for (const round of Array.from(new Set(b.rows.map((r) => String(r.round))))) {
    const rows = b.rows.filter((r) => String(r.round) === round);
    const a = rows.find((r) => r.product === "Academy assessed");
    if (!a) continue;
    rejections += n(a.rejected);
    if (!most || n(a.rejected) > n(most.rejected)) most = a;
    // each Edge product on its own; the two together (a row since 2026-12-27) would count Edge twice in "every Edge product"
    const edges = rows.filter((r) => /^Edge [12]/.test(String(r.product)) && n(r.reached) >= base);
    if (n(a.reached) < base || !edges.length) continue;
    const vs = `${of(a)} vs ${edges.map((e) => `${String(e.product)} ${of(e)}`).join(", ")}`;
    if (edges.every((e) => n(e.cleared_pct) > n(a.cleared_pct))) worse.push({ gap: edges.reduce((s, e) => s + n(e.cleared_pct) - n(a.cleared_pct), 0) / edges.length, text: `- ${round}: Academy assessed ${vs} [${b.id}]` });
    else if (edges.every((e) => n(e.cleared_pct) < n(a.cleared_pct))) better.push(`${round.toLowerCase()}: ${vs}`);
  }
  // no totals made up here: a number the data doesn't hold can't be checked (409 and "20+" were flagged, 2026-12-26)
  const lines = worse.length
    ? [`**Where Academy assessed profiles drop more than Edge** (cleared out of reached at the same round; biggest gap first):`, ...worse.sort((x, y) => y.gap - x.gap).map((w) => w.text)]
    : [`At no round with enough profiles to compare does Academy assessed clear less than every Edge product [${b.id}].`];
  if (better.length) lines.push(`Academy assessed clears more than every Edge product at ${better.join("; ")} [${b.id}].`);
  if (most && n(most.rejected) && rejections) lines.push(`The round with the most Academy assessed rejections is ${String(most.round).toLowerCase()}: ${fmt(n(most.rejected))} rejected there [${b.id}].`);
  return lines.join("\n");
}

/** Product-compare [E2], one round: each product's reached, cleared and rejected there ("first" = the first round listed). */
function roundLines(b: { id: string; columns: string[]; rows: Array<Record<string, unknown>>; error?: string } | undefined, asked: string): string {
  if (!b || b.error || !b.columns.includes("cleared_pct") || !b.rows.length) return "";
  const n = (v: unknown) => Number(v ?? 0);
  const fmt = (v: number) => v.toLocaleString("en-IN");
  const round = asked === "first" ? String(b.rows.find((r) => n(r.reached) > 0)?.round ?? "") : String(b.rows.find((r) => String(r.round).toLowerCase() === asked.toLowerCase())?.round ?? "");
  const rows = b.rows.filter((r) => String(r.round) === round && n(r.reached) > 0);
  if (!round || !rows.length) return "";
  // the shares come from SQL (cleared_pct, rejected_pct), shown only on a base big enough to mean something (2026-12-27)
  const pct = (v: unknown, all: number) => (all >= MIN_BASE && v !== null && v !== undefined ? ` (${String(v)}%)` : "");
  const line = (r: Record<string, unknown>) => `- ${String(r.product)}: ${fmt(n(r.reached))} reached, ${fmt(n(r.cleared))} cleared${pct(r.cleared_pct, n(r.reached))}, ${fmt(n(r.rejected))} rejected${pct(r.rejected_pct, n(r.reached))} [${b.id}]`;
  // the answer first: Academy assessed's share cleared there, then each Edge product's and both together (n080, 2026-12-27)
  const aa = rows.find((r) => r.product === "Academy assessed");
  const edges = rows.filter((r) => /^Edge/.test(String(r.product)) && n(r.reached) >= MIN_BASE);
  const where = asked === "first" ? "At each company's first round" : `At ${round.toLowerCase().replace(/^resume \/ profile/, "résumé / profile")}`;
  const opening =
    aa && n(aa.reached) >= MIN_BASE
      ? `${where}, **${String(aa.cleared_pct)}%** of the Academy assessed profiles that reached it cleared it (${fmt(n(aa.cleared))} of ${fmt(n(aa.reached))}) [${b.id}].${edges.length ? ` ${edges.map((e, i) => `${i ? "" : "Edge profiles cleared it at "}${e.product === "Edge (2.0 + 1.0)" ? `${String(e.cleared_pct)}% for the two Edge products together` : `${String(e.cleared_pct)}% (${String(e.product)})`}`).join(", ")} [${b.id}].` : ""}\n\n`
      : "";
  return `${opening}**${round}${asked === "first" && !/first round/i.test(round) ? " (the first round)" : ""}, by product** (profiles that reached it):\n${rows.map(line).join("\n")}`;
}

/**
 * The first sentence of a recipe's answer, written by code from its first block, so every wording of the question gets the
 * same direct answer with its base ("20 of the 22 people with at least 5 company decisions …"). Null = the writer starts.
 */
export function recipeHead(plan: Pick<Plan, "recipe" | "standalone" | "meta">, blocks: Array<{ id: string; columns: string[]; rows: Array<Record<string, unknown>>; error?: string }>): string | null {
  const b = blocks[0];
  // not-sent says what its other blocks hold when its first one (the counts) fails (2026-12-27)
  if (b && plan.recipe === "not-sent") return notSentHead(plan.meta ?? {}, blocks);
  if (!b || b.error) return null;
  const meta = plan.meta ?? {};
  // the router's plans (2026-12-26): open interview rounds, a period's schedule, one person's record
  if (plan.recipe === "interview-pipeline") return interviewPipelineHead(meta, blocks);
  if (plan.recipe === "interview-schedule") return interviewScheduleHead(meta, blocks);
  if (plan.recipe === "person") return personHead(meta, blocks);
  if (plan.recipe === "rounds") return roundsHead(meta, blocks);
  if (plan.recipe === "person-why") return personWhyHead(meta, blocks);
  if (plan.recipe === "applications") return applicationsHead(meta, blocks);
  if (plan.recipe === "sent-to-company") return sentToCompanyHead(meta, blocks);
  if (plan.recipe === "company-funnel") return companyFunnelHead(meta, blocks);
  if (plan.recipe === "month-funnel") return monthFunnelHead(meta, blocks);
  if (plan.recipe === "sent-by-company") return sentByCompanyHead(meta, blocks);
  if (plan.recipe === "placements") return placementsHead(meta, blocks);
  if (plan.recipe === "ranking") return rankingHead(meta, blocks, String(plan.standalone ?? ""));
  if (plan.recipe === "onboarded") return onboardedHead(meta, blocks);
  if (plan.recipe === "skills-demand") return skillsDemandHead(meta, blocks);
  if (plan.recipe === "screening-by-company") return screeningByCompanyHead(meta, blocks);
  if (plan.recipe === "stage-loss") return stageLossHead(meta, blocks);
  if (plan.recipe === "not-sent") return notSentHead(meta, blocks);
  if (plan.recipe === "matches-applied") return matchesAppliedHead(meta, blocks);
  if (plan.recipe === "company-need") return companyNeedHead(meta, blocks);
  if (plan.recipe === "why-screening") return whyScreeningHead(meta, blocks);
  if (plan.recipe === "send-quality") return sendQualityHead(meta, blocks);
  if (plan.recipe === "improve-chances") return improveHead(meta, blocks, String(plan.standalone ?? ""));
  if (plan.recipe === "product-hires") return productHiresHead(meta, blocks);
  if (plan.recipe === "prep-effect") return prepEffectHead(meta, blocks);
  const n = (v: unknown) => Number(v ?? 0);
  const fmt = (v: number) => v.toLocaleString("en-IN");
  const said = String(plan.standalone ?? "");
  // an empty first block says something too for these: nobody by that name, no screening score, no such company
  if (!b.rows.length) {
    if (plan.recipe === "who-is") {
      const typed = said.replace(/^Which product /, "").replace(/ is from$/, "");
      return `I couldn't find anyone called "${typed}" in the records of any product (Academy assessed, Academy non-assessed, Edge 2.0, Edge 1.0) [${b.id}]. Academy learners with no Academy marks are not in the data.`;
    }
    if (plan.recipe === "why-sent") {
      const m = /^Why we sent (.+) to (.+)$/.exec(said);
      const sent = blocks[1];
      // nothing sent either: say so, never claim a send the rows don't show (2026-12-26 review)
      if (m && sent && !sent.error && sent.columns.includes("shared_on") && !sent.rows.length) return `We have no record of sending **${m[1]}** to ${m[2]}, and our screening tool has no score for them there [${b.id}] [${sent.id}].`;
      if (m) return `Our screening tool has no score for **${m[1]}** at ${m[2]} (the tool is used from December 2026 on), so the reason for sending is not recorded [${b.id}].`;
    }
    if (plan.recipe === "rejected-all") {
      // the floor said only when the question gave one (2026-12-27)
      const min = Number(meta.floor ?? /\((\d+) or more sent\)/.exec(said)?.[1] ?? 0);
      const among = min > 1 ? `, among companies with ${min} or more profiles sent` : "";
      // another end asked ("closed every profile"): none in its own words (2026-12-27)
      const end = END_ALL_WORDS[String(meta.end ?? "") as keyof typeof END_ALL_WORDS];
      if (end) return `No company ${end.none}${among} [${b.id}].`;
      return `No company rejected every profile we sent${among} [${b.id}].`;
    }
    if (plan.recipe === "hired-resume") return `I couldn't find anyone hired${/ at (.+)$/.exec(said) ? ` at ${/ at (.+)$/.exec(said)![1]}` : ""} in the pool's company sheets [${b.id}].`;
    // "what did X's hired people have in common" when X hired no one: said plainly (2026-12-27 probe)
    if (plan.recipe === "why-selected" && /^Who (.+) hired from our pool/.test(said)) return `${/^Who (.+) hired from our pool/.exec(said)![1]} has not hired anyone from our pool yet [${b.id}].`;
    return null;
  }
  if (plan.recipe === "missing-skills") {
    if (!b.columns.includes("rejected_profiles_missing_it")) return null;
    const top = b.rows[0];
    const of = (r: Record<string, unknown>) => `${fmt(n(r.rejected_profiles_missing_it))} of ${fmt(n(r.rejected_profiles_checked))}`;
    // 2026-12-27 (n063): how many profiles were rejected there and how many miss at least one must-have come first, then the
    // skills missing most often, each "missing from X of Y checked", every number a SQL cell
    const tot = blocks[1] && !blocks[1].error && blocks[1].columns.includes("rejected_profiles") ? blocks[1] : undefined;
    const stage = /^(?:The profiles rejected|Must-have skills most often missing from the résumés of profiles rejected)(.*?)(?: \(|$)/.exec(said)?.[1] ?? "";
    if (top.profiles_missing_a_must_have !== undefined && tot?.rows[0]) {
      const t = tot.rows[0];
      const skills = b.rows.slice(0, 6).map((r) => `${String(r.skill)} (${of(r)} checked)`);
      return [
        `Of the **${fmt(n(t.rejected_profiles))}** profiles rejected${stage} (${fmt(n(t.people))} ${n(t.people) === 1 ? "person" : "people"}, ${fmt(n(t.companies))} ${n(t.companies) === 1 ? "company" : "companies"}) [${tot.id}], **${fmt(n(top.profiles_missing_a_must_have))}** miss at least one must-have skill of their job in the résumé, by our word match over the ${fmt(n(top.profiles_checked))} with a résumé on file [${b.id}].`,
        `Most often missing: ${skills.join(", ")} [${b.id}].`,
      ].join(" ");
    }
    return `**${String(top.skill)}** is the must-have skill most often missing: from ${of(top)} rejected profiles checked for it [${b.id}].`;
  }
  if (plan.recipe === "tool-outcome" && meta.sends) {
    const r = b.rows[0];
    if (!r) return null;
    const to = meta.cos ? ` to ${String(meta.cos)}` : "";
    const est = n(r.send_dates_estimated) ? ` ${fmt(n(r.send_dates_estimated))} of the send dates are estimates (those profiles were already in the sheet when we first read it), so before or after is less certain for them.` : "";
    return `We sent **${fmt(n(r.profiles_sent))} profiles**${to}${String(meta.during ?? "")}: our screening tool never checked ${fmt(n(r.never_checked_by_the_tool))} of them for that company, checked ${fmt(n(r.checked_before_sending))} before sending and ${fmt(n(r.checked_only_after_sending))} only after [${b.id}]. It said ${fmt(n(r.tool_said_must_haves_missing))} ${n(r.tool_said_must_haves_missing) === 1 ? "was" : "were"} missing must-have skills; ${fmt(n(r.of_those_rejected_at_resume_screening))} of those ${n(r.of_those_rejected_at_resume_screening) === 1 ? "was" : "were"} rejected at résumé screening [${b.id}].${est}`;
  }
  if (plan.recipe === "tool-outcome") {
    const by = (re: RegExp) => b.rows.find((r) => re.test(String(r.tool_said ?? "")));
    const [yes, no] = [by(/^shortlisted/), by(/^screened, not/)];
    const did = (r: Record<string, unknown>) => `${fmt(n(r.hired))} hired, ${fmt(n(r.rejected))} rejected, ${fmt(n(r.no_result_yet))} with no result yet`;
    // people, not person-company pairs; and only sends made after the tool's check (2026-12-26 review)
    // "checks" next to its number: "(263 times across companies)" was read as a count of the "tool" words near it (2026-12-27)
    const picks = (r: Record<string, unknown>) => (r.checks !== undefined && n(r.checks) !== n(r.people) ? ` (${fmt(n(r.checks))} checks across companies)` : "");
    const before = (r: Record<string, unknown>) => (n(r.sent_before_the_tool_checked) ? ` ${fmt(n(r.sent_before_the_tool_checked))} more had been sent before the tool checked them, so those results say nothing about the tool.` : "");
    const parts = [
      yes ? `Our screening tool shortlisted ${fmt(n(yes.people))} people${picks(yes)}; after it checked them, we sent ${fmt(n(yes.sent))} of those to that company: ${did(yes)} [${b.id}].${before(yes)}` : `Our screening tool has not shortlisted anyone here yet [${b.id}].`,
      no && (n(no.sent) || n(no.sent_before_the_tool_checked)) ? `Of the ${fmt(n(no.people))} people it checked but did not shortlist${picks(no)}, we sent ${fmt(n(no.sent))} after the check: ${did(no)} [${b.id}].${before(no)}` : "",
    ];
    return parts.filter(Boolean).join(" ");
  }
  if (plan.recipe === "driver") {
    const label = b.columns[0];
    if (label && b.columns.includes("hired_pct_of_people")) {
      // everyone in the pool by band (2026-12-27, n066): the answer from the top and the bottom band, then the bands between,
      // then the same over only the people we sent; every share and count is a SQL cell, each band named word for word
      const banded = b.rows.filter((r) => r[label] !== null && !/not recorded|not set/.test(String(r[label])));
      if (banded.length < 2) return null;
      const [top, low] = [banded[0], banded[banded.length - 1]];
      const pct = (r: Record<string, unknown>, k = "hired_pct_of_people") => n(r[k]);
      const of = (r: Record<string, unknown>, all = "people") => `${fmt(n(r.hired))} of ${fmt(n(r[all]))}`;
      const mids = banded.slice(1, -1);
      const higher = pct(top) >= pct(low) * 1.5 && pct(top) - pct(low) >= 2;
      const lower = pct(low) >= pct(top) * 1.5 && pct(low) - pct(top) >= 2;
      // a band in between doing as well as the top (or as badly as the bottom) makes it "partly"
      const uneven = mids.some((r) => pct(r) >= pct(top) || pct(r) <= pct(low));
      const steady = banded.every((r, i) => i === 0 || pct(r) <= pct(banded[i - 1]));
      const verdict = n(top.people) < MIN_BASE || n(low.people) < MIN_BASE ? "Too few people to say" : higher ? (uneven ? "Partly" : "Yes") : lower ? "No, the other way round" : "Not clearly";
      const named = (r: Record<string, unknown>) => String(r[label]);
      return [
        `**${verdict}**: **${pct(top)}%** of the people ${named(top)} were hired (${of(top)}), against **${pct(low)}%** of the people ${named(low)} (${of(low)}) [${b.id}].`,
        mids.length ? `In between: ${mids.map((r) => `${pct(r)}% of the people ${named(r)} (${of(r)})`).join(" and ")}${higher && !steady ? ", so the share does not rise step by step" : ""} [${b.id}].` : "",
        n(top.people_sent) && n(low.people_sent)
          ? `Counting only the people we sent to a company: ${pct(top, "hired_pct_of_sent")}% of those ${named(top)} were hired (${of(top, "people_sent")}), against ${pct(low, "hired_pct_of_sent")}% of those ${named(low)} (${of(low, "people_sent")}) [${b.id}].`
          : "",
      ]
        .filter(Boolean)
        .join(" ");
    }
    if (!label || !b.columns.includes("hired_pct")) return null;
    const line = (r: Record<string, unknown>) => {
      const [h, p] = [n(r.hired), n(r.people_with_a_decision)];
      return `- ${String(r[label])}: ${fmt(h)} of ${fmt(p)} hired${p >= MIN_BASE ? ` (${n(r.hired_pct)}%)` : " (too few to compare)"} [${b.id}]`;
    };
    const what = said.replace(/^Does /, "").replace(/ go with getting hired.*$/, "");
    return `**Hired share by ${what}** (people with at least one company decision; hired at least once):\n${b.rows.map(line).join("\n")}`;
  }
  if (plan.recipe === "hired-resume") {
    const day = (v: unknown) => {
      const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "");
      return /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(`${s.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "";
    };
    const when = (r: Record<string, unknown>) => (day(r.hired_on) ? ` on ${day(r.hired_on)}` : r.hired_month ? ` in ${ymLabel(r.hired_month)}` : "");
    const job = (r: Record<string, unknown>) => `**${String(r.company)}**${r.role ? ` (${String(r.role)})` : ""}${when(r)}`;
    const links = blocks[1] && !blocks[1].error && blocks[1].rows.length ? "" : " No résumé link is recorded for them.";
    if (/latest hire/.test(said) && b.rows.length === 1) return `Our latest hire is **${String(b.rows[0].name)}**: hired at ${job(b.rows[0])} [${b.id}].${links}`;
    // one person hired at two companies is two hires: "20 people" for 19 people was wrong (2026-12-26 review)
    const ppl = new Set(b.rows.map((r) => String(r.name))).size;
    const count = ppl === b.rows.length ? `${ppl} ${ppl === 1 ? "person was" : "people were"} hired` : `${b.rows.length} hires (${ppl} people: someone was hired at more than one company)`;
    return `${count}${/ at (.+)$/.exec(said) ? ` at ${/ at (.+)$/.exec(said)![1]}` : ""}${b.rows.length >= 20 ? " (the latest 20 hires)" : ""}, latest first:\n${b.rows.map((r) => `- **${String(r.name)}**: ${job(r).replace(/^\*\*(.+?)\*\*/, "$1")} [${b.id}]`).join("\n")}${links}`;
  }
  if (plan.recipe === "who-is") {
    const what = (r: Record<string, unknown>, one = false) => {
      const p = String(r.product ?? "");
      // one person: "no Edge record" is said too, so "is X an Edge candidate or an Academy one?" is answered both ways (2026-12-27)
      const also = r.also_in ? ` (also has an ${String(r.also_in)} record)` : one ? ", with no Edge 2.0 or Edge 1.0 record" : "";
      if (p === "Academy assessed") return `an **Academy assessed** student: in the Academy assessed pool${also}`;
      if (p === "Academy non-assessed") return `an **Academy non-assessed** student: they have Academy marks but are not in the Academy assessed pool${also}`;
      if (/^Edge/.test(p)) return `an **${p}** candidate${r.also_in ? also : ""}`;
      return `in our placement records, with no product recorded`;
    };
    if (b.rows.length === 1) {
      const r = b.rows[0];
      if (String(r.product ?? "") === "Academy assessed") {
        // our own score and stage, then where their profiles stand, every number from a SQL column (2026-12-27: n076)
        const pb = blocks.find((x) => x && x !== b && !x.error && x.columns.includes("profiles_sent"));
        const x = pb?.rows[0];
        const out = [`**${String(r.name)}** is ${what(r, true)} [${b.id}].`];
        const stage = String(r.internal_stage ?? "").replace(/^Academy\s*·\s*/, "").trim();
        // the round's own mark only when the stage IS that internal round ("Bucket A TR-2" and the bucket A round 2 record): a
        // DSA level or exam stage is not a mock round, and its marks are on other scales (2026-12-27 probe)
        const sr = /\bbucket ([a-z])\b.*\btr ?-?(\d)\b/i.exec(stage);
        const same = !!sr && !!x && n(x.latest_internal_round) === Number(sr[2]) && (x.latest_internal_bucket === null || x.latest_internal_bucket === undefined || String(x.latest_internal_bucket).toUpperCase() === sr[1].toUpperCase());
        const mark = same && x && x.latest_internal_round_mark !== null && x.latest_internal_round_mark !== undefined ? `, with a mark of ${n(x.latest_internal_round_mark)} in that round` : "";
        const score = r.internal_score !== null && r.internal_score !== undefined && r.internal_score !== "" ? `Their internal score (our own Academy score, out of 100) is **${n(r.internal_score)}**` : "";
        const st = stage ? `their latest internal stage (our own assessment, not a company interview) is ${stage}${mark}` : "";
        if (score || st) out.push(`${[score, st].filter(Boolean).join("; ").replace(/^their/, "Their")} [${b.id}${pb ? `, ${pb.id}` : ""}].`);
        if (x && pb) {
          const sent = n(x.profiles_sent);
          const groups = STANDING.filter(([k]) => k !== "hired" && n(x[k])).map(([k, , label]) => `${n(x[k])} ${label.charAt(0).toLowerCase()}${label.slice(1)}`);
          out.push(
            sent
              ? `We have sent **${fmt(sent)}** ${sent === 1 ? "profile" : "profiles"} of theirs to **${fmt(n(x.companies_sent_to))}** ${n(x.companies_sent_to) === 1 ? "company" : "companies"}${n(x.hired) ? `, hired **${fmt(n(x.hired))}** ${n(x.hired) === 1 ? "time" : "times"}` : ", with no hire yet"}${groups.length ? `: ${groups.join("; ")}` : ""} [${pb.id}].`
              : `We have not sent their profile to any company yet [${pb.id}].`,
          );
        }
        return out.join(" ");
      }
      // outside the pool: said by code, so no writer calls an Edge person "non-assessed" (2026-12-25)
      const stage = r.internal_stage ? ` Their own internal stage (our assessment, not a company interview): ${String(r.internal_stage)}${r.internal_score !== null && r.internal_score !== undefined && r.internal_score !== "" ? `; internal score ${n(r.internal_score)}` : ""} [${b.id}].` : "";
      return `**${String(r.name)}** is ${what(r)} [${b.id}].${stage} Company-by-company results are kept only for Academy assessed people, so their company rounds are not in this chat.`;
    }
    const typed = said.replace(/^Which product /, "").replace(/ is from$/, "");
    const more = (r: Record<string, unknown>) => [r.college, r.yog].filter((x) => x !== null && x !== undefined && x !== "").join(", ");
    // the list stops at 10: say how many match in all (2026-12-26 review)
    const all = Math.max(b.rows.length, n(b.rows[0]?.matches));
    return `${fmt(all)} people match "${typed}"${all > b.rows.length ? `; the first ${b.rows.length} by name` : ""}:\n${b.rows.map((r) => `- **${String(r.name)}**${more(r) ? ` (${more(r)})` : ""}: ${what(r)} [${b.id}]`).join("\n")}`;
  }
  if (plan.recipe === "product-compare") {
    if (!b.columns.includes("hired_pct_of_decisions")) return null;
    const company = typeof meta.company === "string" ? meta.company : said.includes(":") ? said.split(":")[0] : "";
    const asked = Array.isArray(meta.rounds) ? (meta.rounds as string[]) : [/, at (.+)$/.exec(said)?.[1] ?? (/cleared the first round$/.test(said) ? "first" : "")].filter(Boolean);
    const askedRound = asked.join(" and ");
    const countOnly = typeof meta.countOnly === "boolean" ? meta.countOnly : /(?:^|: )how many profiles/.test(said);
    // each block by its role (2026-12-27: the family, premise and people blocks came in); older plans keep the old order
    const get = blockGetter(meta, blocks, ["products", "rounds", "third"]);
    const atRound = asked.map((x) => roundLines(get("rounds"), x)).filter(Boolean).join("\n\n");
    const unmatched = (r: Record<string, unknown>) => /^not (?:matched|tied) to a product$/i.test(String(r.product));
    const line = (r: Record<string, unknown>) => {
      const d = n(r.company_decisions);
      const share = d >= MIN_BASE ? ` (${n(r.hired_pct_of_decisions)}% of ${fmt(d)} company decisions)` : d ? ` (${fmt(n(r.hired))} of ${fmt(d)} company decisions)` : "";
      // the unmatched rows with their hires (24), but never a rate to compare (2026-12-27: their hires were left out)
      return unmatched(r) ? `- ${String(r.product)} (sheet rows we could not tie to a product): ${fmt(n(r.hired))} hired of ${fmt(n(r.profiles))} profiles [${b.id}]` : `- ${String(r.product)}: ${fmt(n(r.hired))} hired of ${fmt(n(r.profiles))} profiles${share} [${b.id}]`;
    };
    const rows = b.rows.filter((r) => n(r.profiles) > 0);
    if (!rows.length) return null;
    const table = `**Profiles we sent${company ? ` to ${company}` : ""}, by product** (hired out of profiles; hired share of company decisions):\n${rows.map(line).join("\n")}`;
    const fam = get("family");
    const famOf = (re: RegExp) => fam?.rows.find((r) => re.test(String(r.family)) && n(r.profiles) > 0);
    const [acad, edge] = [famOf(/^Academy \(/), famOf(/^Edge \(/)];
    const together = fam && acad && edge ? `Each family together: Academy (assessed + non-assessed) ${fmt(n(acad.hired))} hired of ${fmt(n(acad.profiles))} profiles; Edge (2.0 + 1.0) ${fmt(n(edge.hired))} hired of ${fmt(n(edge.profiles))} profiles [${fam.id}].` : "";
    const never = "Companies never recorded why they hired or rejected anyone, so these numbers show where profiles fall behind, not why.";
    const pr = (p: string) => rows.find((r) => r.product === p);
    // "how many got placed, academy vs edge": the hires by product first, the families, then the people (2026-12-27)
    if (countOnly && !askedRound) {
      const hires = ["Academy assessed", "Academy non-assessed", "Edge 2.0", "Edge 1.0"].map(pr).filter((r): r is Record<string, unknown> => !!r);
      const ppl = get("people")?.rows[0];
      const lead = meta.hires && hires.length
        ? [
            `By hired profiles (rows in the company sheets, not people): ${hires.map((r) => `${String(r.product)} **${fmt(n(r.hired))}**`).join(", ")} [${b.id}].`,
            together,
            ppl ? `From our assessed pool, **${fmt(n(ppl.assessed_pool_people_hired))}** different people were hired [${get("people")!.id}].` : "",
          ].filter(Boolean).join(" ")
        : "";
      return [lead, table, lead ? "" : together].filter(Boolean).join("\n\n");
    }
    // one round asked ("résumé-stage rejection rate by product"): that round leads, the whole table only for "how many" (2026-12-26)
    if (atRound) return [countOnly || company ? `${table}\n\n${atRound}` : atRound, countOnly ? "" : never].filter(Boolean).join("\n\n");
    if (askedRound) return table;
    // "why do Edge students get placed more?": the premise first, each comparison's direction from SQL (2026-12-27: "its lower
    // count comes from fewer profiles sent" was said against Edge 1.0, where Academy assessed's rate is lower too)
    const pm = get("premise")?.rows[0];
    const aa = pr("Academy assessed");
    const premise: string[] = [];
    if (meta.premise && aa && edge && acad && fam) {
      premise.push(`Edge (2.0 + 1.0) profiles were hired **${fmt(n(edge.hired))}** times and Academy (assessed + non-assessed) profiles **${fmt(n(acad.hired))}** times [${fam.id}].`);
      const eds = (["Edge 2.0", "Edge 1.0"] as const).map((p) => [p, pr(p)] as const).filter(([, r]) => r && n(r.profiles) >= MIN_BASE);
      if (eds.length && n(aa.profiles) >= MIN_BASE) {
        premise.push(`Per profile sent, Academy assessed was hired at **${String(aa.hired_pct_of_profiles)}%**, against ${eds.map(([p, r]) => `${p} ${String(r!.hired_pct_of_profiles)}%`).join(" and ")} [${b.id}].`);
        for (const [p, r] of eds) {
          const higher = pm?.[p === "Edge 2.0" ? "academy_rate_higher_than_edge_2" : "academy_rate_higher_than_edge_1"];
          if (higher === true) premise.push(`Against ${p}, Academy assessed is hired more often per profile, so its fewer hires there come from fewer profiles sent: Academy assessed ${fmt(n(aa.profiles))}, ${p} ${fmt(n(r!.profiles))} [${b.id}].`);
          else if (higher === false) premise.push(`Against ${p}, Academy assessed is hired less often per profile too, so the gap there is not only how many profiles we sent [${b.id}].`);
        }
      }
    }
    // the rounds where Academy drops more than Edge, by code: the writer named the wrong round once (2026-12-25)
    const gaps = edgeGaps(get("rounds"), company ? MIN_BASE : 20);
    return [premise.length ? `${premise.join(" ")}\n\n${never}` : "", table, together, gaps, premise.length ? "" : never].filter(Boolean).join("\n\n");
  }
  if (plan.recipe === "why-sent") {
    const m = /^Why we sent (.+) to (.+)$/.exec(said);
    if (!m) return null;
    const r = b.rows[0];
    if ("people_screened" in r) {
      if (!n(r.people_screened)) return `Our screening tool has no scores for ${m[2]} (it is used from December 2026 on), so why each person was sent is not recorded [${b.id}].`;
      // the people we sent before the tool checked them: the tool was not why, and their reason is not recorded (2026-12-25)
      const [never, before] = [n(r.sent_never_checked_by_the_tool), n(r.sent_before_the_tool_checked_them)];
      const unknown = [never ? `${fmt(never)} ${never === 1 ? "was" : "were"} never checked by our tool` : "", before ? `${fmt(before)} ${before === 1 ? "was" : "were"} sent before it checked them` : ""].filter(Boolean).join(" and ");
      const rest = n(r.people_we_sent) ? ` We sent ${fmt(n(r.people_we_sent))} people to ${m[2]}${unknown ? `; ${unknown}, so why ${never + before === 1 ? "that one was" : "those were"} sent is not recorded` : ""} [${b.id}].` : "";
      // one fact per sentence: "81 people … every" read as 81 next to "every" for the number check (2026-12-26)
      return `Our screening tool checked ${fmt(n(r.people_screened))} people for ${m[2]} [${b.id}]. Of them, ${fmt(n(r.met_every_must_have))} met every must-have skill, and the average fit score was ${n(r.avg_fit_score)} [${b.id}].${rest}`;
    }
    if (r.fit_score === null || r.fit_score === undefined) return null;
    // sent before the tool checked them: the score came later, so it was not the reason (sent in Sep, checked in Dec, 2026-12-25)
    const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "").slice(0, 10));
    const checked = b.rows.map((x) => day(x.screened_on)).filter(Boolean).sort()[0] ?? "";
    const sentRows = blocks[1] && !blocks[1].error && blocks[1].columns.includes("shared_on") ? blocks[1].rows : [];
    const firstSent = sentRows.map((x) => day(x.shared_on)).filter(Boolean).sort()[0] ?? "";
    const plainDay = (s: string) => new Date(`${s}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    const late = checked && firstSent && firstSent < checked ? `We sent **${String(r.name)}** to ${m[2]} on ${plainDay(firstSent)}, before our screening tool checked them (${plainDay(checked)}), so the tool was not the reason for sending; that reason is not recorded [${blocks[1].id}]. ` : "";
    // screened more than once (two runs for the same company): every score, not only the first
    if (b.rows.length > 1) {
      const scores = b.rows.map((x) => n(x.fit_score));
      const met = b.rows.filter((x) => x.meets_must_haves === true).length;
      return `${late}Our screening tool checked **${String(r.name)}** ${b.rows.length} times for ${m[2]}: fit scores of ${scores.join(" and ")}, with every must-have skill found in ${met} of them [${b.id}].`;
    }
    const missing = r.must_haves_missing ? ` (missing: ${String(r.must_haves_missing)})` : "";
    const met = r.meets_must_haves === true ? "every must-have skill found" : `not every must-have skill found${missing}`;
    const extra = `${r.has_domain_experience === true ? ", with experience in the job's domain" : ""}${r.shortlisted_by_tool === true ? `, on the tool's shortlist${r.rank ? ` (rank ${n(r.rank)})` : ""}` : ""}`;
    return `${late}Our screening tool gave **${String(r.name)}** a fit score of ${n(r.fit_score)} for ${m[2]}${r.role ? ` (${String(r.role)})` : ""}: ${met}${extra} [${b.id}].`;
  }
  if (plan.recipe === "why-selected") {
    const names = Array.from(new Set(b.rows.map((r) => String(r.name))));
    const company = /^Who (.+) hired from our pool/.exec(said)?.[1];
    // the two groups side by side, every number from the comparison block (2026-12-27: the head gave only the hired count, and
    // a writer could round "70.4 vs 69.8" into "much higher")
    const g = blocks[1] && !blocks[1].error ? blocks[1] : undefined;
    const hiredG = g?.rows.find((r) => /^hired/.test(String(r.outcome ?? "")));
    const rejG = g?.rows.find((r) => /^rejected/.test(String(r.outcome ?? "")));
    const sk = blocks[2] && !blocks[2].error ? blocks[2].rows[0] : undefined;
    const vs =
      g && hiredG && rejG
        ? `\n\nNext to the **${fmt(n(rejG.people))}** ${company ? `people ${company} rejected and did not hire` : "people rejected and never hired"}: average internal score **${n(hiredG.avg_internal_score)}** for the hired against ${n(rejG.avg_internal_score)}; ${n(hiredG.score_80_plus_pct)}% of the hired had a score of ${n(hiredG.high_score_from ?? 80)} or more, against ${n(rejG.score_80_plus_pct)}%; on average ${n(hiredG.avg_profiles_sent)} ${n(hiredG.avg_profiles_sent) === 1 ? "profile" : "profiles"} sent for the hired against ${n(rejG.avg_profiles_sent)} [${g.id}].${
            sk && sk.all_skills_hired_found_pct !== null && sk.all_skills_hired_found_pct !== undefined ? ` The job's must-have skills were found in ${n(sk.all_skills_hired_found_pct)}% of the hired profiles' résumé checks and ${n(sk.all_skills_rejected_found_pct)}% of the rejected ones' (our word match) [${blocks[2].id}].` : ""
          }`
        : "";
    // no company count made up by code: a number the data doesn't hold can't be checked (2026-12-26); the count is the
    // comparison block's, so a hired list cut at 40 rows doesn't drop the head (2026-12-27)
    if (!company && hiredG && g) return `**${fmt(n(hiredG.people))}** ${n(hiredG.people) === 1 ? "person" : "people"} from the pool ${n(hiredG.people) === 1 ? "was" : "were"} hired at least once [${g.id}].${vs}`;
    if (b.rows.length >= 40) return null;
    if (company) return `${company} hired ${names.length} ${names.length === 1 ? "person" : "people"} from our pool${names.length <= 8 ? `: ${names.join(", ")}` : ""} [${b.id}].${vs}`;
    return `${fmt(names.length)} people from the pool were hired [${b.id}].`;
  }
  if (plan.recipe === "rejected-all") {
    const min = Number(meta.floor ?? /\((\d+) or more sent\)/.exec(said)?.[1] ?? 0);
    const floor = min > 1 ? ` (${min} or more sent)` : "";
    // the counts come from SQL (count over the companies, profiles summed), not from the rows shown (2026-12-27)
    const first = b.rows[0];
    // every profile closed / on hold / waiting / without a result: the count, the largest, the other ends next to it, the list
    // (2026-12-27, v-n037)
    const endKey = String(meta.end ?? "") as keyof typeof END_ALL_WORDS;
    const endW = END_ALL_WORDS[endKey];
    if (endW && b.columns.includes(endW.col)) {
      const cnt = n(first[endW.col]);
      const nb = blocks[1] && !blocks[1].error ? blocks[1].rows[0] : undefined;
      // the other ends, each its own SQL count; the one asked is not repeated
      const others = nb
        ? (
            [
              ["companies_every_profile_closed", "closed every profile"],
              ["companies_every_profile_on_hold", "have every profile on hold"],
              ["companies_every_profile_waiting", "have every profile still waiting"],
              ["companies_with_no_result_at_all", "have no result at all (no hire and no rejection) for any profile"],
              ["companies_every_profile_rejected", "rejected every profile"],
            ] as const
          )
            .filter(([c]) => c !== endW.col && nb[c] !== undefined && nb[c] !== null)
            .map(([c, w]) => `**${fmt(n(nb[c]))}** ${w}`)
        : [];
      const lineE = (r: Record<string, unknown>) => {
        const parts = [`${fmt(n(r.profiles_sent))} ${n(r.profiles_sent) === 1 ? "profile" : "profiles"}`, `${fmt(n(r.people))} ${n(r.people) === 1 ? "person" : "people"}`];
        // no result at all: what the profiles are instead
        if (endKey === "no_result") for (const [c, w] of [["closed", "closed"], ["on_hold", "on hold"], ["waiting", "waiting"], ["did_not_attend", "did not attend"]] as const) if (n(r[c])) parts.push(`${fmt(n(r[c]))} ${w}`);
        return `- ${String(r.company)}: ${parts.join(", ")}${r.role_state ? `; role ${String(r.role_state)} in the CRPs master` : ""} [${b.id}]`;
      };
      const shownE = b.rows.slice(0, 15);
      return [
        `**${fmt(cnt)}** ${cnt === 1 ? "company" : "companies"} ${cnt === 1 ? endW.none : endW.said}${floor}${b.columns.includes("profiles_at_these_companies") ? `: **${fmt(n(first.profiles_at_these_companies))}** profiles in all` : ""} [${b.id}].`,
        b.rows.length > 1 ? `The largest: ${b.rows.slice(0, 3).map((r, i) => `${i ? "" : "**"}${String(r.company)}${i ? "" : "**"} ${fmt(n(r.profiles_sent))}`).join(", ")} [${b.id}].` : "",
        others.length && nb ? `Next to them, of the **${fmt(n(nb.companies_sent_to))}** companies we sent profiles to: ${others.join(", ")} [${blocks[1].id}].` : "",
        `${shownE.map(lineE).join("\n")}${b.rows.length > shownE.length ? "\nThe rest are in the table below." : ""}`,
        `The companies did not write down why; the status is all their sheets record.`,
      ].filter(Boolean).join("\n\n");
    }
    const count = b.columns.includes("companies_that_rejected_every_profile") ? n(first.companies_that_rejected_every_profile) : b.rows.length;
    const top = b.rows.slice(0, 3);
    const quiet = blocks[2] && !blocks[2].error ? blocks[2].rows[0] : undefined;
    const shown = b.rows.slice(0, 15);
    const line = (r: Record<string, unknown>) => `- ${String(r.company)}: ${fmt(n(r.profiles_sent))} ${n(r.profiles_sent) === 1 ? "profile" : "profiles"}, ${fmt(n(r.people))} ${n(r.people) === 1 ? "person" : "people"}${r.all_rejected_before_any_interview === true ? "; all rejected before any interview (at résumé screening or a test)" : ""} [${b.id}]`;
    return [
      `**${fmt(count)}** ${count === 1 ? "company" : "companies"} rejected every profile we sent${floor}${b.columns.includes("profiles_at_these_companies") ? `: **${fmt(n(first.profiles_at_these_companies))}** profiles in all` : ""} [${b.id}].`,
      top.length > 1 ? `The largest: ${top.map((r, i) => `${i ? "" : "**"}${String(r.company)}${i ? "" : "**"} ${fmt(n(r.profiles_sent))}`).join(", ")} [${b.id}].` : "",
      quiet && blocks[2] ? `Counting every company with no hire and no one still in its process, **${fmt(n(quiet.companies_with_no_hire_nothing_active_some_rejected))}** have at least one rejection [${blocks[2].id}].` : "",
      `${shown.map(line).join("\n")}${b.rows.length > shown.length ? "\nThe rest are in the table below." : ""}`,
    ].filter(Boolean).join("\n\n");
  }
  if (plan.recipe === "rejected-most") {
    const r = b.rows[0];
    const base = b.columns.find((c) => /^people_with_\d+_or_more_company_decisions$/.test(c));
    const hit = b.columns.find((c) => /^rejected_in_\d+_pct_or_more_of_them$/.test(c));
    if (!base || !hit) return null;
    const [all, many, every, t, min] = [n(r[base]), n(r[hit]), n(r.rejected_in_every_decision), n(r.share_asked_pct), n(r.fewest_decisions_counted)];
    const sent = r.highest_rejected_pct_of_all_profiles_sent;
    const other = sent !== null && sent !== undefined && n(sent) < t ? ` Counted over every profile sent instead, nobody is at ${t}% (the highest is ${n(sent)}%), because many roles closed or are still running without a decision [${b.id}].` : "";
    if (!many) return `None of the ${fmt(all)} people with at least ${min} company decisions was rejected in ${t}% or more of them [${b.id}].${other}`;
    return `${fmt(many)} of the ${fmt(all)} people with at least ${min} company decisions ${many === 1 ? "was" : "were"} rejected in ${t}% or more of them${every === many ? (many === 1 ? ", in every one" : ", all of them in every one") : every ? ` (${fmt(every)} in every one)` : ""} [${b.id}].${other}`;
  }
  if (plan.recipe === "mentor-split") {
    // the whole table, by code: the writer left out the top two mentors once (2026-12-25)
    if (!b.columns.includes("people_sent")) return null;
    // the pool first, then sent with its profiles, then hired: "students, profiles sent and hires" asked in that order (2026-12-26)
    const line = (r: Record<string, unknown>) => {
      const who = !r.mentor || String(r.mentor) === "(not recorded)" ? "No mentor recorded" : String(r.mentor);
      const rejected = meta.rejections && r.rejected_at_least_once !== undefined ? `, ${fmt(n(r.rejected_at_least_once))} rejected at least once` : "";
      return `- ${who}: ${fmt(n(r.pool_people))} in the pool, ${fmt(n(r.people_sent))} sent${r.profiles_sent !== undefined ? ` (${fmt(n(r.profiles_sent))} profiles)` : ""}, ${fmt(n(r.hired))} hired, ${fmt(n(r.in_rounds_now))} in rounds now${rejected} [${b.id}]`;
    };
    const all = blocks[1] && !blocks[1].error ? blocks[1].rows[0] : undefined;
    // one mentor per line: a shared line put 309 next to "Varek" for the number check (2026-12-25)
    return [
      `**Each mentor's people** (different people, not profiles, except where it says profiles; no mentor recorded is missing data, not a mentor):`,
      ...b.rows.map(line),
      ...(all ? [`In all: **${fmt(n(all.pool_people))}** students in the pool, **${fmt(n(all.people_sent))}** sent (**${fmt(n(all.profiles_sent))}** profiles), **${fmt(n(all.hired))}** hired and ${fmt(n(all.in_rounds_now))} in rounds now [${blocks[1].id}].`] : []),
    ].join("\n");
  }
  if (plan.recipe === "mentor-outcome") return mentorOutcomeHead(meta, blocks);
  if (plan.recipe === "month-trace") {
    // the month's company interview rounds and the rounds open now, when the question asked for them too (2026-12-26, r32)
    const trace = monthTraceHead(meta, blocks);
    const iv = meta.pipeline ? interviewPipelineHead(meta, blocks) : null;
    return [trace, iv].filter(Boolean).join("\n\n") || null;
  }
  if (plan.recipe === "drill-company") {
    const r = b.rows[0];
    const company = String(plan.standalone ?? "").split(":")[0];
    if (!n(r.people_sent) || !company) return null;
    return `We sent ${fmt(n(r.people_sent))} ${n(r.people_sent) === 1 ? "person" : "people"} to ${company}: ${fmt(n(r.in_rounds_now))} in rounds now, ${fmt(n(r.hired))} hired and ${fmt(n(r.rejected))} rejected [${b.id}].`;
  }
  if (plan.recipe === "why-outcome") return whyOutcomeHead(meta, blocks, said);
  return null;
}

/**
 * Facts a recipe's answer must hold, checked after the writer is done and added by code when left out (the example person of a
 * why answer, 2026-12-25: one of three wordings had none).
 */
export function recipeFacts(plan: Pick<Plan, "recipe">, blocks: Array<{ id: string; title: string; rows: Array<Record<string, unknown>>; error?: string }>): Array<{ line: string; said: (answer: string) => boolean }> {
  if (plan.recipe !== "why-outcome") return [];
  const b = blocks.find((x) => x.title === "One example of each" && !x.error && x.rows.length);
  if (!b) return [];
  const say = (r: Record<string, unknown>) => {
    const name = String(r.name ?? "");
    const track = r.track ? `, ${String(r.track)} track` : "";
    return /^hired/.test(String(r.example_of))
      ? `**${name}**${track}: hired${r.hired_at ? ` at ${String(r.hired_at)}` : ""} after ${Number(r.profiles_sent)} profiles sent`
      : `**${name}**${track}: rejected ${Number(r.rejected)} times in ${Number(r.profiles_sent)} profiles sent, not hired yet`;
  };
  const names = b.rows.map((r) => String(r.name ?? "").toLowerCase()).filter(Boolean);
  return [{ line: `**For example** (one person each, not proof):\n${b.rows.map((r) => `* ${say(r)} [${b.id}]`).join("\n")}`, said: (a) => names.some((x) => a.toLowerCase().includes(x)) }];
}

// ---------------------------------------------------------------------------------------------------------------------------
// 16. The month a question is about ("december", "decemeber 2026", "this month"), for the recipes below (2026-12-26). The words
//     are read in periods.ts, with every other period ("1-15 Dec", "since 1 Nov", "Q4", "Oct to Dec"): spanOf() below.
// ---------------------------------------------------------------------------------------------------------------------------

export type { MonthAsked } from "./periods";
/** Every month a question names, in the order of the year ("november vs december" gives two); misspelt long names count too. */
export function monthsOf(question: string, today = istToday()): MonthAsked[] {
  const q = unaccent(question.toLowerCase());
  const y0 = Number(today.slice(0, 4));
  const m0 = Number(today.slice(5, 7)) - 1;
  if (/\b(?:this|current) month\b/.test(q)) return [monthAt(y0, m0)];
  if (/\b(?:last|previous|past) month\b/.test(q)) return [monthAt(y0, m0 - 1)];
  return monthsNamed(question, today).map((x) => x.month);
}
/** The one month a question is about; null when it names none or several. */
export function monthOf(question: string, today?: string): MonthAsked | null {
  const all = monthsOf(question, today);
  return all.length === 1 ? all[0] : null;
}
/** The months a question names, in the order it names them: "december vs november" puts December first (2026-12-26). */
export function monthsInOrder(question: string, today?: string): MonthAsked[] {
  const named = monthsNamed(question, today);
  const at = (m: MonthAsked) => named.find((x) => x.month.ym === m.ym)?.at ?? -1;
  return monthsOf(question, today).sort((a, b) => at(a) - at(b));
}
/**
 * The period a recipe counts (2026-12-26): a month, a month range, a day range, a since- or until-date, a quarter, a week, or two
 * months named apart. Null when none is named, and for "so far" / "overall" (the whole record is no filter).
 */
export function spanOf(question: string, today?: string): PeriodAsked | null {
  const p = periodAsked(question, today);
  return p && p.kind !== "all" ? p : null;
}
/** Two months named to be set side by side ("november vs december"): a comparison, which one combined count would hide. */
const PAIRED = (p: PeriodAsked | null, q: string) => !!p && p.kind === "list" && /\bvs\.?\b|\bversus\b|\bcompar\w*|\bagainst\b|\bdifferen\w*/.test(q);
/** The CRPs master lists roles by month: the months a period touches, in words ("December 2026"); a month range or list as said. */
const crpLabelOf = (p: PeriodAsked) => (["month", "months", "list"].includes(p.kind) ? p.label : p.kind === "until" ? p.label : crpMonthsWords(p));
/** "in December 2026", "from October to December 2026", "in November and December 2026", "up to November 2026" */
const crpDuringOf = (p: PeriodAsked) => (["month", "months", "list", "until"].includes(p.kind) ? p.during : `in ${crpMonthsWords(p)}`);
/** "since 1 November 2026" → "Since 1 November 2026", for a period that starts a heading */
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** One plain sentence when a day-level period is answered from CRP months (2026-12-26: the master has no day). */
// "till 15 Dec" counts every role up to the end of December; its month list stops at the last 24 months, so the note can't
// name them as "January 2025 to December 2026" (2026-12-26 self-test)
const crpNoteOf = (p: PeriodAsked) =>
  p.exact
    ? `The CRPs master lists roles by month, not by day, so these are all the roles ${p.from === OPEN_START ? `up to the end of ${p.months[p.months.length - 1]?.label ?? ""}` : `of ${crpMonthsWords(p)}`}, not only ${p.label}.`
    : "";
/** "2026-12" → "December 2026" for every head that prints a month (2026-12-26: a head printed "2026-12 3, 2026-11 2"). */
export function ymLabel(v: unknown): string {
  const s = String(v ?? "").trim();
  const m = /^(\d{4})-(\d{2})$/.exec(s);
  return m && MONTH_FULL[Number(m[2]) - 1] ? `${MONTH_FULL[Number(m[2]) - 1]} ${m[1]}` : s;
}
/** The month before ("January 2027" → "December 2026"). */
const monthBefore = (m: MonthAsked): MonthAsked => (m.ym.endsWith("-01") ? monthAt(m.year - 1, 11) : monthAt(m.year, Number(m.ym.slice(5, 7)) - 2));
/** The month it is now in India, YYYY-MM: a month still running has partial counts. */
const monthNow = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7);

/** A real HubSpot job id: "NA" and "-" are placeholders in the CRPs master, shared by two different roles of one company in October. */
const REAL_JOB = `case when job_id ~* '^[0-9a-f]{8}-' then job_id end`;
/** The first day of a requirement's CRP month ("Nov" 2026 → 2026-11-01); null, never an error, for a label that isn't a month. */
const CRP_START = `make_date(crp_year, (nullif(strpos('janfebmaraprmayjunjulaugsepoctnovdec', left(lower(crp_month), 3)), 0) + 2) / 3, 1)`;
/**
 * The CRPs master's roles, ONE row per role (2026-12-26). The master lists some jobs twice: a closed drive listed again as
 * open, or a second line with the role left blank. December had 42 lines for 40 jobs, so counting lines said "42 roles", put
 * one company's 237 applications down as 474 and called a re-opened role "a closed role and an open role". A role is
 * one HubSpot job (a placeholder id falls back to the company and the role's name); it is open when any of its lines is open,
 * else on hold, else closed; its numbers are the largest on any of its lines (a job listed twice with 14 profiles sent on each
 * line sent 14, not 28). crp_lines keeps the line count, for "how many requirements were in the CRP".
 */
export function rolesOnce(where: string): string {
  return `select company, coalesce(${REAL_JOB}, 'role:' || coalesce(role, '')) as role_key, crp_month, crp_year, max(${REAL_JOB}) as job_id, max(role) as role,
    max(openings) as openings, max(ctc_text) as ctc_text, max(ctc_min) as ctc_min, max(ctc_max) as ctc_max,
    case when bool_or(state = 'open') then 'open' when bool_or(state = 'on_hold') then 'on_hold' when bool_or(state = 'closed') then 'closed' else max(state) end as state,
    max(coalesce(academy_sent, 0)) as academy_sent, max(coalesce(profiles_in_sheet, 0)) as profiles_in_sheet,
    max(mandatory_tech) as mandatory_tech, max(optional_tech) as optional_tech, max(pass_out) as pass_out, count(*) as crp_lines
    from requirements where ${where} group by company, 2, crp_month, crp_year`;
}

/** The job a CRPs master line belongs to: its real HubSpot job id, else the company and the role's name (REAL_JOB). */
const JOB_KEY = `coalesce(${REAL_JOB}, 'role:' || coalesce(company, '') || '|' || coalesce(role, ''))`;
/**
 * The CRPs master's roles across months, ONE row per job (2026-12-27). rolesOnce is one row per job per CRP month, so an
 * all-time count still counted a job listed in October and again in November twice, and the skills, improve and GenAI answers
 * counted the master's lines ("Python is asked in 200 of the 319 role listings": 188 of 297 jobs; "64 open role listings": 62
 * open roles). Use this for every all-time or several-month role count, rolesOnce for one CRP month. `where` picks the lines
 * (a month, a skill, a company) before they are grouped. A job is in the state of its LATEST month's lines (open if any of
 * them is open, else on hold, else closed): a role listed as closed in October and open in December is open. Its openings
 * are counted once (the largest figure on any of its lines), likewise profiles sent; months_listed names the CRP months
 * that list it ("2026-10, 2026-12", for ymLabel), crp_months_listed counts them and crp_lines counts the lines, for "how many
 * requirements were in the CRP".
 */
export function jobsOnce(where: string): string {
  return `select max(company) as company, role_key, max(${REAL_JOB}) as job_id, max(role) as role,
    max(openings) as openings, max(ctc_text) as ctc_text, max(ctc_min) as ctc_min, max(ctc_max) as ctc_max,
    case when bool_or(state = 'open') filter (where latest) then 'open' when bool_or(state = 'on_hold') filter (where latest) then 'on_hold'
      when bool_or(state = 'closed') filter (where latest) then 'closed' else max(state) filter (where latest) end as state,
    max(coalesce(academy_sent, 0)) as academy_sent, max(coalesce(profiles_in_sheet, 0)) as profiles_in_sheet,
    max(mandatory_tech) as mandatory_tech, max(optional_tech) as optional_tech, max(pass_out) as pass_out, max(job_type) as job_type,
    count(*) as crp_lines, count(distinct crp_start) as crp_months_listed, min(crp_start) as first_listed, max(crp_start) as last_listed,
    string_agg(distinct to_char(crp_start, 'YYYY-MM'), ', ' order by to_char(crp_start, 'YYYY-MM')) as months_listed
    from (select l.*, coalesce(l.crp_start = max(l.crp_start) over (partition by l.role_key), max(l.crp_start) over (partition by l.role_key) is null) as latest
      from (select *, ${JOB_KEY} as role_key, ${CRP_START} as crp_start from requirements where ${where}) l) j
    group by role_key`;
}
/** The roles of a period's CRP months: one month = rolesOnce, several = jobsOnce (a job listed in two of them counts once). */
const rolesIn = (p: PeriodAsked) => (p.months.length === 1 ? rolesOnce : jobsOnce)(crpSql(p, CRP_START));

/** Each block of a plan by its role (meta.blocks lists them in call order), so a block added in the middle never shifts the rest. */
function blockGetter(meta: Record<string, unknown>, blocks: HeadBlock[], fallback: string[]) {
  const roles = Array.isArray(meta.blocks) ? (meta.blocks as string[]) : fallback;
  return (role: string): HeadBlock | undefined => {
    const b = roles.includes(role) ? blocks[roles.indexOf(role)] : undefined;
    return b && !b.error ? b : undefined;
  };
}

/**
 * What we sent to one to three companies, from the three places it is written (2026-12-27). `shares` holds the Academy assessed
 * pool only, so "we sent 1 profile to SalesDuo" hid the 6 Edge 2.0 profiles in its sheet, and a company whose sheet isn't
 * connected came out as "we sent 0" when the CRPs master counts 8 Academy profiles sent. The blocks, in this order (roles
 * "funnel", "statuses", "crp"):
 *  - every product in the company sheets (product_funnel, kind shared), with an "All products" row per company;
 *  - the Academy assessed profiles by status (shares): on hold and closed are not active, rows that repeat a person counted;
 *  - the CRPs master, each role once: Academy profiles sent as the team counts them, and the state of the roles.
 * A period cuts only the shares block: the sheets keep no send dates for the other products, and the head says so.
 */
export function sentBlocks(cos: string[], sm = "", during = "", where = "", crp?: { where: string; label: string }): PlanCall[] {
  // `where` picks the company in SQL instead ("the company with the most applications"), so no name is needed up front
  const inCos = where || `company in (${cos.map(lit).join(", ")})`;
  const sums = `sum(profiles) as profiles, sum(hired) as hired, sum(rejected) as rejected, sum(dropped) as candidate_left, sum(in_process) as no_result_yet`;
  const names = cos.length ? cos.join(", ") : "The company at the top of the list";
  return [
    sql(
      `${names}: profiles in the company sheets, every product (no send dates for products other than Academy assessed)`,
      `select company, product, profiles, hired, rejected, candidate_left, no_result_yet from (
        select company, product, ${sums}, min(${PRODUCT_ORDER}) as o from product_funnel where kind = 'shared' and ${inCos} group by company, product
        union all select company, 'All products' as product, ${sums}, 0 as o from product_funnel where kind = 'shared' and ${inCos} group by company) x order by company, o`,
    ),
    sql(
      `${names}: Academy assessed profiles we sent${during}, by status`,
      `select company, count(*) as profiles_sent, count(distinct uid) as people_sent, count(*) - count(distinct uid) as rows_repeating_a_person,
        count(*) filter (where status = 'selected') as hired, count(*) filter (where status = 'rejected') as rejected,
        count(*) filter (where status in ('in_process', 'awaiting')) as in_company_rounds, count(*) filter (where status = 'shared') as sent_no_reply_yet,
        count(*) filter (where status = 'on_hold') as on_hold, count(*) filter (where status = 'closed') as role_closed, count(*) filter (where status = 'no_show') as no_show
        from shares where ${inCos}${sm} group by company order by company`,
    ),
    // the roles are jobs across months (jobsOnce: Stan's two internships listed in October and November are 2 roles, not 4);
    // the profiles are added up month by month, as the master counts each month's sends (2026-12-27)
    sql(
      `${names} in the CRPs master (each role once)`,
      // (the open roles the company sheet doesn't show, with the Academy profiles the master counts for them: what happened to
      // those is not recorded, 2026-12-27)
      `select j.company, j.roles, j.open_roles, j.roles_on_hold, j.roles_closed, s.academy_sent_crps_master, s.sheet_rows_read, s.academy_sent_open_roles_not_in_sheet, s.open_roles_not_in_sheet
        from (select company, count(*) as roles, count(*) filter (where state = 'open') as open_roles, count(*) filter (where state = 'on_hold') as roles_on_hold,
          count(*) filter (where state = 'closed') as roles_closed from (${jobsOnce(inCos)}) r group by company) j
        join (select company, coalesce(sum(academy_sent), 0) as academy_sent_crps_master, coalesce(sum(profiles_in_sheet), 0) as sheet_rows_read,
          coalesce(sum(academy_sent) filter (where state = 'open' and profiles_in_sheet = 0), 0) as academy_sent_open_roles_not_in_sheet,
          count(*) filter (where state = 'open' and profiles_in_sheet = 0 and academy_sent > 0) as open_roles_not_in_sheet
          from (${rolesOnce(inCos)}) r group by company) s on s.company = j.company
        order by j.company`,
    ),
    // a month asked: the CRPs master's count for that month's roles too ("who got the most applications in october and how
    // many profiles did we send them": Zaggle's October roles count 23 Academy profiles sent), each month's roles once as
    // above (2026-12-27, v-n022: the count was printed only when no sheet is read)
    ...(crp
      ? [
          sql(
            `${names}: Academy profiles the CRPs master counts for its ${crp.label} roles`,
            `select company, coalesce(sum(academy_sent), 0) as academy_sent_crps_master_in_period from (${rolesOnce(`${inCos} and ${crp.where}`)}) r group by company order by company`,
          ),
        ]
      : []),
  ];
}
/**
 * One company's profiles by sheet tab, every product (a tab is a role or a drive in the company sheet): Evaratus' 255 are
 * "JD-1 || QA" 155 and "JD-2 || SDE" 100, and all 737 applications are for the QA post (2026-12-27, v-n027 / v-r19). Role
 * "tabs"; sentLines prints it when the sheet has two or more tabs.
 */
export function sentTabsCall(c: string): PlanCall {
  // the tab's name without its date ("Intern – Founder's Office || JD-3", not "...|| 24 Oct 2026 || JD-3"): the number check
  // blanks dates in the answer, so a dated name could never sit next to its own count (2026-12-27, Zaggle's tabs)
  const tab = `coalesce(nullif(trim(regexp_replace(role, '[[:space:]]*[|]*[[:space:]]*[0-9]{1,2}[[:space:]]+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[[:space:]]+[0-9]{4}[[:space:]]*', ' ', 'gi')), ''), role)`;
  return sql(
    `${c}: profiles in the company sheets by sheet tab, every product`,
    `select company, ${tab} as sheet_tab, sum(profiles) as profiles, coalesce(sum(profiles) filter (where product = 'Academy assessed'), 0) as academy_assessed, sum(in_process) as no_result_yet
      from product_funnel where kind = 'shared' and company = ${lit(c)} group by company, role order by profiles desc, role limit 8`,
  );
}
/**
 * Applications by HubSpot's own stage names, each with its count and, in brackets, how many came from our assessed pool:
 * '"Skill Profile Screening Round Rejected" 425 (44), "Applied" 171 (2)' (2026-12-27). The stage names are quoted, so each count
 * sits next to its own name for the number checker; "" when no row.
 */
/** 3 → "three" (up to ten), for "applied to all three" next to a column that says 3 */
const numberWord = (n: number) => ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n] ?? String(n);
function hubspotStagesLine(rows: Array<Record<string, unknown>>, id: string, cap = 10): string {
  const top = rows.filter((x) => nv(x.applications) > 0).slice(0, cap);
  if (!top.length) return "";
  return `${top.map((x) => `"${String(x.hubspot_stage ?? "stage not recorded")}" ${fv(x.applications)} (${fv(x.from_assessed_pool)})`).join(", ")} (in brackets, from our assessed pool) [${id}].`;
}
/** "Euler Motors'" and "Lokal's" */
const poss = (co: string) => (/s$/i.test(co) ? `${co}'` : `${co}'s`);
/** product_funnel's product names in words; "Not known" = a profile the sheet read could not tie to a product. */
const productWords = (p: unknown) => (String(p) === "Not known" ? "product not known" : String(p));
/** The statuses of a company's Academy assessed profiles (sentBlocks' statuses block), in words; on hold and closed are not active. */
function statusWords(s: Record<string, unknown>): string {
  const parts: Array<[string, string]> = [
    ["hired", "hired"],
    ["rejected", "rejected"],
    ["in_company_rounds", "in the company's rounds now"],
    ["sent_no_reply_yet", "sent with no reply yet"],
    ["on_hold", "on hold (the role is paused)"],
    ["role_closed", "closed by the company before a result"],
    ["no_show", "did not attend"],
  ];
  return parts.filter(([k]) => nv(s[k])).map(([k, w]) => `${fv(s[k])} ${w}`).join(", ");
}

/**
 * The "what we sent" sentences for one company, from sentBlocks' three blocks (2026-12-27). Every product first ("We sent **7**
 * profiles to SalesDuo counting every product (1 Academy assessed, 6 Edge 2.0)"), then the Academy assessed statuses when they
 * add something (Euler Motors: all 8 on hold), the roles that are paused or closed, and, when no sheet is read, the CRPs
 * master's count. Never "we sent 0" because a sheet isn't connected.
 */
/**
 * sentLines in one paragraph; a list among them (the sheet tabs, a line each) is a paragraph of its own: joined with a space,
 * the next sentence ran on after the last tab's count ("- \"2026 Graduates\": 5 The CRPs master counts...") (2026-12-27)
 */
function sentParagraphs(lines: string[]): string {
  return lines.reduce((a, l, i) => (i === 0 ? l : `${a}${l.includes("\n") || lines[i - 1].includes("\n") ? "\n\n" : " "}${l}`), "");
}

function sentLines(co: string, fb: HeadBlock | undefined, sb: HeadBlock | undefined, cb: HeadBlock | undefined, during = "", pb?: HeadBlock, crpLabel = "", tb?: HeadBlock): string[] {
  const prods = (fb?.rows ?? []).filter((x) => String(x.company) === co);
  const all = prods.find((x) => x.product === "All products");
  const each = prods.filter((x) => x.product !== "All products" && nv(x.profiles) > 0);
  const s = sb?.rows.find((x) => String(x.company) === co);
  const c = cb?.rows.find((x) => String(x.company) === co);
  // the CRPs master's count for the month asked (sentBlocks' crpPeriod block); never written when it is 0 (2026-12-27)
  const cp = pb?.rows.find((x) => String(x.company) === co);
  const periodSent = cp && crpLabel && nv(cp.academy_sent_crps_master_in_period) > 0 ? cp : undefined;
  let crpSaid = false;
  const out: string[] = [];
  // the people in a sentence of their own: inside "the 12 Academy assessed profiles (11 different people…)" the number checker
  // read 11 as a count of that product's profiles (2026-12-27)
  const people = (x: Record<string, unknown>, id: string) =>
    // "5 rows repeat a person sent for a second role" put 5 next to "sent" (27 / 22) and "role" (role closed: 4) in the number
    // check: those words come after the people count now (2026-12-27, Neurofin)
    nv(x.rows_repeating_a_person) > 0 ? ` ${fv(x.rows_repeating_a_person)} ${plural(x.rows_repeating_a_person, "row repeats", "rows repeat")} a person, so ${nv(x.people_sent) === 1 ? "**1** person was" : `**${fv(x.people_sent)}** different people were`} sent (a person can be sent for a second role or tab) [${id}].` : "";
  // a period cuts the Academy assessed sends only: their count for the period comes first, the sheet's all-time total after
  if (during.trim() && s && sb) out.push(`${cap(during.trim())} we sent **${fv(s.profiles_sent)}** Academy assessed ${plural(s.profiles_sent, "profile", "profiles")} to ${co} [${sb.id}]${statusWords(s) ? `: ${statusWords(s)}` : ""}.${people(s, sb.id)}`);
  else if (during.trim() && sb && !s && all) out.push(`${cap(during.trim())} no Academy assessed profile was sent to ${co} [${sb.id}].`);
  if (all && nv(all.profiles) && fb) {
    // the outcomes in a sentence of their own, each number next to its own word: next to the product list, the number
    // checker read "59 no result yet" as the count of "product not known" (2026-12-27)
    const ends = [nv(all.hired) ? `**${fv(all.hired)}** hired` : "none hired", nv(all.rejected) ? `${fv(all.rejected)} rejected` : "", nv(all.candidate_left) ? `${fv(all.candidate_left)} candidate left (backed out or did not attend)` : "", nv(all.no_result_yet) ? `**${fv(all.no_result_yet)}** no result yet (still in the company's process)` : ""].filter(Boolean);
    out.push(`${during.trim() ? "In all (the sheets keep no send dates for the other products), we" : "We"} sent **${fv(all.profiles)}** ${plural(all.profiles, "profile", "profiles")} to ${co} counting every product (${each.map((x) => `${fv(x.profiles)} ${productWords(x.product)}`).join(", ")}) [${fb.id}]. Where they stand: ${ends.join(", ")} [${fb.id}].`);
    // two or more sheet tabs: each tab's profiles, every product (2026-12-27: Evaratus "JD-1 || QA" 155 and "JD-2 || SDE" 100)
    const tabs = (tb?.rows ?? []).filter((x) => String(x.company) === co && nv(x.profiles) > 0);
    // a tab named with a date or a year ("Batch 4- Jul 1 ,2026", "Batch | 2027") can't be matched by the number checker, which
    // blanks dates: in one line its count was bound to the next tab's name, so such tabs get a line each (2026-12-27, Neurofin)
    const tabName = (x: Record<string, unknown>) => `"${String(x.sheet_tab ?? "tab not named")}"`;
    if (tb && tabs.length >= 2 && tabs.some((x) => /\b20\d\d\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(String(x.sheet_tab ?? ""))))
      out.push([`By sheet tab (every product) [${tb.id}]:`, ...tabs.map((x) => `- ${tabName(x)}: ${fv(x.profiles)}`)].join("\n"));
    else if (tb && tabs.length >= 2) out.push(`By sheet tab (every product): ${tabs.map((x) => `${tabName(x)} ${fv(x.profiles)}`).join(", ")} [${tb.id}].`);
    // the sheet holds profiles but none from our assessed pool: who they are and their rounds aren't in our data (2026-12-27, v-r19)
    if (!during.trim() && !s && sb && !sb.error) out.push(`No profile from our assessed pool was sent to ${co}, so names and rounds aren't known for these [${sb.id}].`);
    // the Academy assessed statuses say what the product counts can't: on hold, closed, no reply yet, repeats (2026-12-27)
    if (!during.trim() && s && sb && (nv(s.on_hold) || nv(s.role_closed) || nv(s.sent_no_reply_yet) || nv(s.in_company_rounds) || nv(s.rows_repeating_a_person)))
      out.push(`The **${fv(s.profiles_sent)}** Academy assessed ${plural(s.profiles_sent, "profile", "profiles")}: ${statusWords(s)} [${sb.id}].${people(s, sb.id)}`);
  } else if (!during.trim() && s && sb && nv(s.profiles_sent)) {
    out.push(`We sent **${fv(s.profiles_sent)}** Academy assessed ${plural(s.profiles_sent, "profile", "profiles")} to ${co} [${sb.id}]: ${statusWords(s) || "no result recorded"}.${people(s, sb.id)}`);
  } else if (!all && !s && cb) {
    // no sheet read and no assessed row: the CRPs master is the only count of what was sent (Lokal 8, CheQ 11); for the
    // month asked when it counts some there
    crpSaid = true;
    out.push(
      periodSent && pb
        ? `${poss(co)} company sheet isn't connected (or holds no profiles yet), so outcomes aren't recorded; the CRPs master counts **${fv(periodSent.academy_sent_crps_master_in_period)}** Academy ${plural(periodSent.academy_sent_crps_master_in_period, "profile", "profiles")} sent for its ${crpLabel} roles [${pb.id}].`
        : c && nv(c.academy_sent_crps_master)
          ? `${poss(co)} company sheet isn't connected (or holds no profiles yet), so outcomes aren't recorded; the CRPs master counts **${fv(c.academy_sent_crps_master)}** Academy ${plural(c.academy_sent_crps_master, "profile", "profiles")} sent [${cb.id}].`
          : c
            ? `No profile sent to ${co} is recorded: its company sheet isn't connected (or holds no profiles yet), and the CRPs master counts none [${cb.id}].`
            : `${co} isn't in the CRPs master and no company sheet of theirs is read, so nothing sent there is recorded [${cb.id}].`,
    );
  }
  // the sheet is read, but the CRPs master's own count for the month asked is a separate record of what was sent (2026-12-27,
  // v-n022: Zaggle's October roles count 23 Academy profiles sent, and it was never said)
  if (periodSent && pb && !crpSaid)
    out.push(`The CRPs master counts **${fv(periodSent.academy_sent_crps_master_in_period)}** Academy ${plural(periodSent.academy_sent_crps_master_in_period, "profile", "profiles")} sent for ${poss(co)} ${crpLabel} roles [${pb.id}].`);
  // a sheet is read, but the master counts Academy profiles for open roles that sheet doesn't show (Coherent Market Insights: its
  // only connected sheet is the June drive, its December roles count 7): what happened to them is not recorded (2026-12-27, v-n033)
  else if (!crpSaid && all && c && cb && nv(c.academy_sent_open_roles_not_in_sheet) > 0)
    out.push(`The CRPs master counts **${fv(c.academy_sent_open_roles_not_in_sheet)}** Academy ${plural(c.academy_sent_open_roles_not_in_sheet, "profile", "profiles")} sent for ${poss(co)} open roles that the company sheet we read doesn't show, so what happened to them is not recorded [${cb.id}].`);
  if (c && cb && (nv(c.roles_on_hold) || nv(c.roles_closed)))
    out.push(`${poss(co)} roles in the CRPs master: ${[nv(c.open_roles) ? `${fv(c.open_roles)} open` : "", nv(c.roles_on_hold) ? `${fv(c.roles_on_hold)} on hold` : "", nv(c.roles_closed) ? `${fv(c.roles_closed)} closed` : ""].filter(Boolean).join(", ")} [${cb.id}]; on hold and closed roles are not active.`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
// 16b. One company: "how many we sent", "how many profiles did we send to Calix and what happened to each", and its whole
//      funnel, "show me the Natoe.AI funnel", "what happened to everyone who applied to SalesDuo" (2026-12-27). These went to
//      the planner or the company overview, which counted the Academy assessed pool only ("we sent 1" when the sheet holds 7)
//      and never gave the applications or the rounds.
// ---------------------------------------------------------------------------------------------------------------------------

/** "each of them", "everyone we sent", "one by one": a line per person is asked for */
const EACH_ONE = /\beach\b|\bevery ?(?:one|body|profile|person|candidate|student)\b|\bwhat happened to (?:each|every|them|all)\b|\bone by one\b|\bindividually\b|\bper (?:person|candidate|profile)\b|\bwho all\b|\bnames?\b|\blist (?:them|the (?:people|profiles|candidates))\b/;
/** the whole picture of one company: applications, sends, rounds, hires */
const FUNNEL = /\bfunnel\b|\bpipeline\b|\bend[- ]?to[- ]?end\b|\bstage[- ]?(?:by[- ]?stage|wise)\b|\bfull (?:picture|journey|story)\b|\bfrom (?:application|applying|apply) to (?:hire|hiring|offers?|selection|placement)\b|\bwhat happened to (?:every(?:one|body)|all|the (?:people|candidates|applicants|students)|applicants)\b[^?]{0,40}\bappl\w*/;

/**
 * "how's the X process going for our people", "where are we with X", "how are things at X", "any update on X", "what is the
 * status at X": one company's progress, the people we sent and where each stands (2026-12-27, v-n041 went to the AI planner)
 */
const PROGRESS = /\bhow(?:'?s| is| are)\b[^?]{0,50}\b(?:going|progress\w*|coming along|moving|doing)\b|\bwhere (?:are|do) we (?:stand )?(?:with|at|on)\b|\bhow are things (?:at|with|going)\b|\b(?:any )?(?:updates?|progress|status)(?: updates?)? (?:on|at|with|for|from)\b|\bwhat(?:'?s| is) (?:the )?(?:latest |current )?(?:status|update|progress)\b/;

export function asksSentToCompany(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  if (APPS.test(q) || WHY.test(q) || FUNNEL.test(q)) return false;
  // a round or stage named ("how is the TR1 going at X") stays with the rounds and stage plans
  if (PROGRESS.test(q) && !/\b(?:stages?|rounds?|screening|shortlist\w*|level|interviews?|tr ?-?\d|hr|assignments?|assessments?|online tests?|applications?|applicants?)\b/.test(q) && !RATE_WORDS.test(q)) return true;
  // "moengage conversion? how many we sent vs got hired, and how did u calculate the %": a placement rate with its division,
  // the placements recipe's (2026-12-27, v-n007: the counts came without the rate or the formula)
  if (RATE_WORDS.test(q) && (HIRE_WORDS.test(q) || /\bhiring\b|\bhit\b|\bsuccess\b/.test(q))) return false;
  // "how many we sent", "no. of resumes shared with X", "total profiles forwarded", "what happened to each profile we sent";
  // "status of every candidate at X" says no "sent" but asks the same (the people of a company are the ones we sent)
  const ofPeople = SENT_WORDS.test(q) || /\b(?:people|persons?|candidates?|profiles?|students?|every(?:one|body))\b/.test(q);
  // "what happened to our profiles at Riverbed", "how did our candidates do with X": the people we sent, one company named
  // by the caller (2026-12-27 leftover: these went to the AI planner, needing an each/every word)
  // (a stage named, "at the CV screening round", is the stage-loss table's)
  const ours = !/\b(?:stages?|rounds?|screening|shortlist\w*|level)\b/.test(q) && /\bwhat happened to (?:all )?(?:our|the|those|these) (?:\w+ )?(?:people|persons|candidates|profiles|students|resumes|cvs)\b|\bhow (?:did|do|are|have|were) (?:all )?(?:our|the|those|these) (?:\w+ )?(?:people|candidates|profiles|students)\b[^?]{0,30}\b(?:do|doing|did|fare|faring|go|going|gone|perform\w*)\b/.test(q);
  return (COUNT_WORDS.test(q) && SENT_WORDS.test(q)) || ours || (ofPeople && EACH_ONE.test(q) && /\bwhat happened\b|\bstatus\w*|\boutcomes?\b|\bwhere (?:do|does|did) (?:they|each)\b|\bstands?\b|\bstanding\b|\bresults?\b/.test(q));
}

/**
 * Our screening tool's runs for one company: every applicant in each applicant tab it read, from any product or none, not only
 * our pool (2026-12-27: "were the rest weak?", "show me the X funnel" and "how many cleared screening" never said that the tool
 * checked 336 SalesDuo applicants and shortlisted its top 20). A re-run of the same tab is left out (latest_for_its_tab).
 */
export function toolRunsCall(c: string): PlanCall {
  return sql(
    `${c}: every applicant our screening tool checked (the latest run of each applicant tab)`,
    // where the others stopped (the tool's own first failed check) and the re-runs of a tab come with each run (2026-12-27)
    `select role, screened_on, applicant_tab, applicants_checked, met_every_must_have, passed_every_check, shortlisted, shortlist_cap, pool_people_checked, pool_people_shortlisted,
      below_fit_bar, fit_bar, missed_a_must_have, no_domain_experience, could_not_assess, runs_of_tab, shortlisted_across_runs_of_tab,
      count(*) over () as runs, sum(applicants_checked) over () as applicants_checked_in_all, sum(met_every_must_have) over () as met_every_must_have_in_all, sum(shortlisted) over () as shortlisted_in_all
      from screening_runs where company = ${lit(c)} and latest_for_its_tab order by applicants_checked desc limit 6`,
  );
}

/** The tool's runs for one company in one sentence (one tab) or a sentence and a list (several tabs); "" when it has none. */
function toolRunsLine(c: string, b: HeadBlock | undefined): string {
  const { head, rest } = toolRunsParts(c, b);
  return rest ? `${head} ${rest}` : head;
}

/** toolRunsLine in two parts: the count sentence, and the rest (its limit, where the others stopped, re-runs, the tabs' list). The
 * not-sent answer puts its verdict on our pool between them, so "of the 120 people we did not send" stays in the answer's first two
 * sentences (2026-12-27, r21). */
function toolRunsParts(c: string, b: HeadBlock | undefined): { head: string; rest: string } {
  const ru = b && !b.error ? b.rows : [];
  if (!b || !ru.length) return { head: "", rest: "" };
  const on = (x: Record<string, unknown>) => {
    const d = plainDate(String(x.screened_on ?? "").slice(0, 10));
    return d ? ` on ${d}` : "";
  };
  const r0 = ru[0];
  // where the others stopped, from the tool's own reason for each (the first check it failed), each count before its words:
  // "222 below its fit bar of 55" answers "were the rest weak?" with what the tool found (2026-12-27, v-n026)
  const stops = (x: Record<string, unknown>) =>
    [
      nv(x.below_fit_bar) ? `**${fv(x.below_fit_bar)}** scored below its fit bar${x.fit_bar !== null && x.fit_bar !== undefined ? ` of ${fv(x.fit_bar)}` : ""}` : "",
      nv(x.missed_a_must_have) ? `${fv(x.missed_a_must_have)} missed a must-have skill` : "",
      nv(x.no_domain_experience) ? `${fv(x.no_domain_experience)} had no internship or work in the job's domain` : "",
      nv(x.could_not_assess) ? `${fv(x.could_not_assess)} could not be assessed (the tool could not read the résumé)` : "",
    ].filter(Boolean);
  // a re-run of the same tab: the latest run is counted, and the different people shortlisted across the runs said (A.P. Moller:
  // 20 in the latest, 29 across both; 2026-12-27, v-n031)
  const reruns = (x: Record<string, unknown>) => (nv(x.runs_of_tab) > 1 ? `It ran **${fv(x.runs_of_tab)}** times on this tab (the counts are the latest run's); across the runs it shortlisted **${fv(x.shortlisted_across_runs_of_tab)}** different people` : "");
  if (ru.length === 1) {
    // the limit in a sentence of its own: "(up to 20 asked)" or "(its limit was 20)" next to "shortlisted" was read as a second
    // shortlist count by the number checker (2026-12-27)
    const capped = nv(r0.shortlist_cap) && nv(r0.shortlisted) !== nv(r0.shortlist_cap);
    const top = nv(r0.shortlist_cap) && !capped ? `its top **${fv(r0.shortlisted)}**` : nv(r0.shortlist_cap) ? `**${fv(r0.shortlisted)}**` : `**${fv(r0.shortlisted)}** (no limit set)`;
    const st = stops(r0);
    const rr = reruns(r0);
    return {
      head: `Our screening tool checked **${fv(r0.applicants_checked)}** ${c} applicants${on(r0)} (everyone in the applicant tab, not only our pool): **${fv(r0.met_every_must_have)}** met every must-have skill, ${fv(r0.passed_every_check)} passed every check, and it shortlisted ${top}, ${fv(r0.pool_people_shortlisted)} of them from our assessed pool [${b.id}].`,
      rest: `${capped ? `Its shortlist could hold up to ${fv(r0.shortlist_cap)} [${b.id}]. ` : ""}${st.length ? `Where the others stopped (the first check each failed, by our tool): ${st.join(", ")} [${b.id}]. ` : ""}${rr ? `${rr} [${b.id}].` : ""}`.trim(),
    };
  }
  // each tab by its role when the run names one (Coherent Market Insights: "AI & Innovation Intern" 224, "Full-stack Engineer" 211)
  const each = ru.map((x) => {
    const st = stops(x);
    const rr = reruns(x);
    return `${x.role ? `${String(x.role)} (tab "${String(x.applicant_tab ?? "not named")}")` : `"${String(x.applicant_tab ?? "a tab")}"`}${on(x)}: ${fv(x.applicants_checked)} checked, ${fv(x.met_every_must_have)} with every must-have, ${fv(x.shortlisted)} shortlisted${nv(x.shortlist_cap) ? ` (its limit was ${fv(x.shortlist_cap)})` : ""}${st.length ? `; of the others, ${st.join(", ").replace(/\*\*/g, "")}` : ""}${rr ? ` (${rr.charAt(0).toLowerCase()}${rr.slice(1).replace(/\*\*/g, "")})` : ""}`;
  });
  return {
    head: `Our screening tool checked **${fv(r0.applicants_checked_in_all)}** ${c} applicants in ${fv(r0.runs)} applicant tabs (everyone in each tab, not only our pool): **${fv(r0.met_every_must_have_in_all)}** met every must-have skill and ${fv(r0.shortlisted_in_all)} were shortlisted [${b.id}].`,
    rest: `By tab:\n${each.map((x) => `- ${x}`).join("\n")} [${b.id}].`,
  };
}

/** A line per person for one company's Academy assessed profiles: hired, rejected at which round, still in rounds (2026-12-27). */
function personOutcome(x: Record<string, unknown>): string {
  const last = x.last_round ? String(x.last_round) : "";
  switch (String(x.status)) {
    case "selected":
      return "hired";
    case "rejected":
      // "Resume Screening" becomes "resume screening" mid-sentence, but a short form stays as written: "rejected at TR1", not "tr1" (2026-12-27)
      return x.drop_stage ? `rejected at ${String(x.drop_stage).replace(/\b([A-Z])([a-z]+)\b/g, (_, a: string, b: string) => a.toLowerCase() + b)}` : "rejected (round not recorded)";
    case "in_process":
    case "awaiting":
      return `in the company's rounds now${last ? ` (latest round: ${last})` : ""}`;
    case "shared":
      return "sent, no reply yet";
    case "on_hold":
      return "on hold (the role is paused)";
    case "closed":
      return `closed by the company before a result${last ? ` (after ${last})` : ""}`;
    case "no_show":
      return `did not attend${last ? ` (${last})` : ""}`;
    default:
      return String(x.status ?? "status not recorded");
  }
}
const PERSON_ORDER = `case status when 'selected' then 0 when 'in_process' then 1 when 'awaiting' then 2 when 'shared' then 3 when 'rejected' then 4 else 5 end`;

export function sentToCompanyPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  // "what does X want and how many did we send?": the company's need, whose answer has the sends too (2026-12-27 probe)
  if (r.companies.length !== 1 || r.people.length || r.ambiguousPeople.length || !asksSentToCompany(question) || asksCompanyNeed(question)) return null;
  const q = unaccent(question.toLowerCase());
  const c = r.companies[0];
  const span = spanOf(question);
  const sm = span ? ` and ${periodSql(span, "shared_on", "shared_month")}` : "";
  const during = span ? ` ${span.during}` : "";
  const each = EACH_ONE.test(q);
  // a month asked: the CRPs master's count for that month's roles as well (2026-12-27)
  const crpLabel = span ? crpLabelOf(span) : "";
  const tagged: Array<[string, PlanCall]> = [
    ...sentBlocks([c], sm, during, "", span ? { where: crpSql(span, CRP_START), label: crpLabel } : undefined).map((x, i): [string, PlanCall] => [["funnel", "statuses", "crp", "crpPeriod"][i], x]),
    ["drops", sql(`${c}: where the rejected Academy assessed profiles stopped${during}`, `select drop_stage as round_of_rejection, count(*) as rejected_profiles, count(distinct uid) as people from shares where company = ${lit(c)} and status = 'rejected'${sm} group by 1 order by 2 desc`)],
    // the people still in the company's process come furthest round first (2026-12-27, v-n041: the one past the assessment first)
    ["people", sql(`${c}: each Academy assessed profile we sent${during}`, `select name, role, status, drop_stage, last_round, shared_on from shares where company = ${lit(c)}${sm} order by ${PERSON_ORDER}, nullif(${stageOrderExpr("last_round")}, 99) desc nulls last, name limit 40`)],
    ["tabs", sentTabsCall(c)],
  ];
  return {
    intent: "analysis",
    exact: true,
    recipe: "sent-to-company",
    standalone: `How many profiles we sent to ${c}${during}, from every product, and where they stand${each ? ", person by person" : ""}`,
    meta: { c, during, each, crpLabel, blocks: tagged.map(([role]) => role) },
    assume: `How I counted: every profile in ${poss(c)} company sheet, from every product (only Academy assessed profiles have names and send dates), with the CRPs master's count when no sheet is read.`,
    notes: [`The counts are above your text: do not repeat them. Say in one or two sentences what they mean (for example how many are still in the company's process, or that a paused role decides nothing), then 1-2 things to do. Names and dates are kept only for Academy assessed profiles.`],
    calls: tagged.map(([, x]) => x),
  };
}

function sentToCompanyHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const get = blockGetter(meta, blocks, ["funnel", "statuses", "crp", "drops", "people"]);
  const c = String(meta.c ?? "");
  const during = String(meta.during ?? "");
  const out = sentLines(c, get("funnel"), get("statuses"), get("crp"), during, get("crpPeriod"), String(meta.crpLabel ?? ""), get("tabs"));
  if (!out.length) return null;
  const s = get("statuses")?.rows[0];
  // "how's the X process going": the people still in it, furthest round first, whatever else was asked (2026-12-27, v-n041:
  // Zaggle's 22 profiles were above the 12 a list is printed for, so its 7 people in rounds were never named)
  const pr = get("people");
  const still = (pr?.rows ?? []).filter((x) => ["in_process", "awaiting"].includes(String(x.status)));
  if (pr && still.length && !(meta.each || pr.rows.length <= 12))
    out.push([`**Still in ${poss(c)} process, furthest round first** [${pr.id}]:`, ...still.slice(0, 20).map((x) => `- ${String(x.name)}: ${personOutcome(x)}`)].join("\n"));
  // "what happened to each": the Academy assessed statuses whatever they are, then the rounds, then a line per person
  if (meta.each && s && !out.some((x) => x.startsWith("The **"))) out.push(`The **${fv(s.profiles_sent)}** Academy assessed ${plural(s.profiles_sent, "profile", "profiles")}: ${statusWords(s)} [${get("statuses")!.id}].`);
  const drops = get("drops");
  const named = (drops?.rows ?? []).filter((x) => x.round_of_rejection);
  if (drops && named.length) out.push(`Where the rejected Academy assessed profiles stopped: ${named.map((x) => `${String(x.round_of_rejection)}: ${fv(x.rejected_profiles)}`).join("; ")}${(drops.rows.length > named.length) ? `, round not recorded ${fv(drops.rows.find((x) => !x.round_of_rejection)?.rejected_profiles)}` : ""} [${drops.id}].`);
  const people = get("people");
  if (people && people.rows.length && (meta.each || people.rows.length <= 12)) {
    const many = new Set(people.rows.map((x) => String(x.role ?? ""))).size > 1;
    out.push([`**Each Academy assessed profile${during}** [${people.id}]:`, ...people.rows.slice(0, 30).map((x) => `- ${String(x.name)}${many && x.role ? ` (${String(x.role)})` : ""}: ${personOutcome(x)}`)].join("\n"));
    if (people.rows.length > 30) out.push("The rest are in the table below.");
  }
  return out.join("\n\n");
}

export function asksCompanyFunnel(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  return FUNNEL.test(q) && !WHY.test(q);
}

export function companyFunnelPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (r.companies.length !== 1 || r.people.length || r.ambiguousPeople.length || !asksCompanyFunnel(question)) return null;
  const c = r.companies[0];
  const span = spanOf(question);
  const am = span ? ` and ${periodSql(span, "applied_on", "applied_month")}` : "";
  const sm = span ? ` and ${periodSql(span, "shared_on", "shared_month")}` : "";
  const during = span ? ` ${span.during}` : "";
  const atC = `company = ${lit(c)}`;
  const tagged: Array<[string, PlanCall]> = [
    [
      "apps",
      // the totals first, then one row per HubSpot stage name ("Skill Profile Screening Round Rejected" 425), from ONE read of
      // job_applications (each read of that entity costs about 1.5 s of the 6 s the batch may take): "what happened to all the
      // applicants" is answered stage by stage (2026-12-27, v-n027)
      sql(
        `${c}: applications in HubSpot${during}, in all and by HubSpot stage`,
        `with ja as (select stage_group, stage, uid, from_pool from job_applications where ${atC}${am})
        select 'total' as kind, null::text as hubspot_stage, count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool, count(distinct uid) as assessed_pool_people, count(*) filter (where not from_pool) as from_people_outside_the_pool,
          count(*) filter (where stage_group = 'applied') as still_at_applied, count(*) filter (where stage_group = 'rejected') as rejected_in_hubspot, count(*) filter (where stage_group in ('progressing', 'in_process')) as moved_ahead_or_waiting,
          count(*) filter (where stage_group = 'hired') as hired_in_hubspot, count(*) filter (where stage_group = 'closed') as role_closed_in_hubspot from ja
        union all select 'stage', stage, count(*), count(*) filter (where from_pool), null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint from ja group by stage_group, stage
        order by 1 desc, 3 desc, 2 limit 13`,
      ),
    ],
    ...sentBlocks([c], sm, during).map((x, i): [string, PlanCall] => [["funnel", "statuses", "crp"][i], x]),
    [
      "rounds",
      sql(
        `${c}: company rounds, Academy assessed people (from the company sheet)${during}`,
        `select round, count(distinct uid) as reached, count(distinct uid) filter (where result = 'cleared') as cleared, count(distinct uid) filter (where result = 'rejected') as rejected,
          count(distinct uid) filter (where result = 'no_show') as did_not_attend, count(distinct uid) filter (where result in ('upcoming', 'to_be_scheduled', 'result_awaited')) as waiting
          from interviews where ${atC} and round_type in ('interview', 'test')${span ? ` and uid in (select uid from shares where ${atC}${sm})` : ""} group by round order by min(${stageOrderExpr("round")}), round`,
      ),
    ],
    ["drops", sql(`${c}: where the rejected Academy assessed profiles stopped${during}`, `select drop_stage as round_of_rejection, count(*) as rejected_profiles, count(distinct uid) as people from shares where ${atC} and status = 'rejected'${sm} group by 1 order by 2 desc`)],
    ["hired", sql(`${c}: Academy assessed people hired${during}`, `select name, role, hired_month from shares where ${atC} and status = 'selected'${sm} order by name limit 20`)],
    // our screening tool sits between the applications and the profiles sent: every applicant it checked (2026-12-27)
    ["tool", toolRunsCall(c)],
    // the sheet's tabs: Evaratus' "JD-1 || QA" 155 and "JD-2 || SDE" 100 (2026-12-27, v-n027)
    ["tabs", sentTabsCall(c)],
  ];
  return {
    intent: "analysis",
    exact: true,
    recipe: "company-funnel",
    standalone: `${c}: the whole funnel${during}, from applications to profiles sent (every product), the company's rounds and hires`,
    meta: { c, during, blocks: tagged.map(([role]) => role) },
    assume: `How I counted: every application in HubSpot, every profile in ${poss(c)} company sheet from every product, and the rounds of our Academy assessed people (the only product with names and rounds in our data).`,
    notes: [`The funnel is above your text: do not repeat its numbers. Say in one or two sentences where most people stop and what that means, then 1-2 things to do. The company did not write down why it rejected anyone: if you talk about rejections, say so once.`],
    calls: tagged.map(([, x]) => x),
  };
}

function companyFunnelHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const get = blockGetter(meta, blocks, ["apps", "funnel", "statuses", "crp", "rounds", "drops", "hired"]);
  const c = String(meta.c ?? "");
  const during = String(meta.during ?? "");
  const out: string[] = [];
  const apps = get("apps");
  // the totals row, then one row per HubSpot stage name (kind 'stage'); a plan made before the stages came has one row
  const a = apps?.rows.find((x) => x.kind === "total") ?? apps?.rows.find((x) => x.kind === undefined);
  // applications first, in ONE sentence, so the profiles sent are the second sentence of the answer (2026-12-27)
  // where the applications stand in HubSpot goes in the same sentence: "what happened to everyone who applied" (337 of 339 still
  // show Applied) is answered first, and the people sent stay the second sentence
  // with HubSpot's own stage rows in the block, "Applied" is one of its row names (171 applications): "171 still at Applied, 565
  // rejected" put 565 next to it in the number check, so the words are "no decision yet" and the stage line names "Applied"
  // (2026-12-27, v-n027)
  const stageRows = !!apps?.rows.some((x) => x.kind === "stage");
  const stages: Array<[string, string]> = [["still_at_applied", stageRows ? "with no decision yet" : "still at Applied"], ["moved_ahead_or_waiting", "moved ahead or waiting for a result"], ["rejected_in_hubspot", "rejected"], ["hired_in_hubspot", "hired"], ["role_closed_in_hubspot", "role closed"]];
  if (apps && a && nv(a.applications))
    out.push(`**${c}** got **${fv(a.applications)}** applications in HubSpot${during} (${fv(a.from_assessed_pool)} from ${fv(a.assessed_pool_people)} people in our assessed pool, the other ${fv(a.from_people_outside_the_pool)} from people outside it); ${stages.filter(([k]) => nv(a[k])).map(([k, w], i) => `${i ? "" : "**"}${fv(a[k])}${i ? "" : "**"} ${w}`).join(", ")} [${apps.id}].`);
  else if (apps) out.push(`No application to ${c} is recorded in HubSpot${during} [${apps.id}].`);
  const s = get("statuses")?.rows[0];
  // the people we sent before the sheet's rows: a person in two tabs is one person (Rapyuta Robotics: 28 people, 33 rows); "our
  // assessed pool", not the product's name, which the number checker reads as the product row's count
  // the repeated rows in a sentence of their own: "(27 sheet rows: 5 rows repeat a person sent for a second role or tab)" put 5
  // next to "sent" and "role" in the number check (2026-12-27, Neurofin)
  if (s && get("statuses"))
    out.push(`**${fv(s.people_sent)}** ${nv(s.rows_repeating_a_person) ? "different " : ""}${plural(s.people_sent, "person", "people")} from our assessed pool ${nv(s.people_sent) === 1 ? "was" : "were"} sent${during} [${get("statuses")!.id}].${nv(s.rows_repeating_a_person) ? ` Their sheet rows number ${fv(s.profiles_sent)}: ${fv(s.rows_repeating_a_person)} ${plural(s.rows_repeating_a_person, "row repeats", "rows repeat")} a person [${get("statuses")!.id}]. (A person sent for a second role or tab has a row for each.)` : ""}`);
  const sent = sentLines(c, get("funnel"), get("statuses"), get("crp"), during, undefined, "", get("tabs")).filter((x) => !x.startsWith("The **"));
  out.push(...sent);
  // the tool's check of every applicant, after the sends so the profiles sent stay the second sentence (2026-12-27)
  const tool = toolRunsLine(c, get("tool"));
  if (tool) out.push(tool);
  // HubSpot's own stage names, so "what happened to all the applicants" is answered stage by stage (2026-12-27, v-n027)
  const stgLine = apps ? hubspotStagesLine(apps.rows.filter((x) => x.kind === "stage"), apps.id) : "";
  if (stgLine) out.push(`Where the applications stand in HubSpot, stage by stage: ${stgLine}`);
  if (s && get("statuses")) {
    const hired = get("hired");
    const names = (hired?.rows ?? []).map((x) => String(x.name));
    out.push(`The Academy assessed profiles: ${statusWords(s)} [${get("statuses")!.id}]${names.length ? `. Hired: ${names.join(", ")} [${hired!.id}]` : ""}.`);
  }
  const rounds = get("rounds");
  if (rounds && rounds.rows.length)
    out.push([`**Round by round** (Academy assessed people, from ${poss(c)} sheet) [${rounds.id}]:`, ...rounds.rows.map((x) => `- ${String(x.round)}: ${[`${fv(x.cleared)} cleared`, `${fv(x.rejected)} rejected`, nv(x.did_not_attend) ? `${fv(x.did_not_attend)} did not attend` : "", nv(x.waiting) ? `${fv(x.waiting)} waiting` : ""].filter(Boolean).join(", ")} of ${fv(x.reached)} reached`)].join("\n"));
  const drops = get("drops");
  const named = (drops?.rows ?? []).filter((x) => x.round_of_rejection);
  if (drops && named.length) out.push(`Where the rejected Academy assessed profiles stopped: ${named.map((x) => `${String(x.round_of_rejection)}: ${fv(x.rejected_profiles)}`).join("; ")} [${drops.id}].`);
  return out.length ? out.join("\n\n") : null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// 17. Applications received: "how many applications did SalesDuo get in December", "sort the December companies by
//     applications", "how many non-assessed vs assessed applied" (2026-12-26). The app counted assessed-pool applicants only
//     (SalesDuo: 124, when it got 339) and said no non-assessed person applied: most applicants are outside the assessed pool,
//     counted in HubSpot but not identified (job_applications).
// ---------------------------------------------------------------------------------------------------------------------------

const APPS = /\bapplications?\b|\bapplictaions?\b|\bapplicat\w*|\bappl(?:y|ied|ying)\b|\bapplicants?\b/;
/**
 * The companies taken on in a month (2026-12-27): "nov companies", "october's onboarded clients", "companies from september",
 * "firms that joined in december". Not "companies with the most applications in december" (applications made that month).
 */
const MONTH_CO = new RegExp(
  String.raw`\b(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*(?:'s|’s)?\s+(?:20\d\d\s+)?(?:onboarded\s+|listed\s+|crp\s+)?${CO}|\b${CO}\s+(?:(?:that\s+)?(?:came|joined|onboarded|listed|taken on|signed)\s+)?(?:of|from|in|for)\s+(?:the\s+month\s+of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\b`,
);
const NON_ASSESSED = /\bnon[- ]?as+es+\w*|\bnot as+es+\w*|\bunas+es+\w*/;
/** Companies taken on in a month (the CRPs master), not companies that got applications or profiles that month. */
// "JDs received last month", "roles that came in", "new clients" (2026-12-26)
// "new jobs added in december" too: it went to the AI planner, which counts a job listed twice as two (2026-12-27 probe)
const ONBOARDED = /\bonboard\w*|\bcrps?\b|\bpositions?\b|\bopenings?\b|\b(?:roles?|jobs?) (?:listed|opened|added)\b|\bnew (?:compan\w*|clients?|jds?|roles?|jobs?)\b|\b(?:jds?|job descriptions?|roles?|requirements?) (?:we )?(?:received|came|got|added|listed|opened)\b|\bjobs? (?:we )?(?:received|came|added|listed|opened)\b|\bjobs? we got\b/;
const BACK = /\b(?:them|those|these|they|their|it|that|rest|remaining)\b/;
/** "fewest first" — but "highest to lowest" is the other way round */
const MOST_FIRST = /\bhigh(?:est)? to low(?:est)?\b|\bmost to least\b|\bdescending\b|\b(?:most|highest|largest|biggest) first\b/;
const LEAST_RE = /\b(?:least|fewest|lowest|smallest|minimum|bottom)\b|\bascending\b|\blow(?:est)? to high(?:est)?\b/;
const LEAST = { test: (q: string) => !MOST_FIRST.test(q) && LEAST_RE.test(q) };
const ALL_ROWS = /\ball \d+\b|\ball of (?:them|it)\b|\bof all\b|\bevery (?:one|company|role)\b|\bwhole\b|\bfull (?:list|table)\b|\bentire\b|\bcomplete (?:list|table)\b|\btable\b|\bnot just\b|\blist all\b|\ball compan\w*|\beach compan\w*|\bevery compan\w*/;

/**
 * "are the rest duplicates", "why do X applications outnumber the people", "why are there more <company> applications than
 * people": more applications than people (2026-12-27: with the company's name between "more" and "applications" the why
 * exemption failed and the AI planner answered, v-n028).
 */
const DUP_ASK = /\boutnumber\w*|\bduplicat\w*|\bdupes?\b|\bmore (?:\w+ ){0,4}applications? than\b|\bapplications? (?:than|vs\.?|versus|compared to) (?:the )?(?:people|persons|applicants|candidates|students)\b|\bapplications by\b|\bapplied (?:twice|more than once|multiple times)\b/;

export function asksApplications(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  if (!APPS.test(q)) return false;
  // reasons, résumés and "applied but not sent" belong to other plans
  if ((WHY.test(q) && !DUP_ASK.test(q)) || /\bresumes? (?:links?|pdfs?|files?)\b|\b(?:give|share|show|send)\b[^?]{0,30}\bresumes?\b|\bnot (?:sent|shared|shortlisted)\b|\bdidn'?t (?:send|share)\b|\bdid (?:they|he|she|the\b[^?]{0,60}) apply\b|\bmatch\w*/.test(q)) return false;
  // "no. of applications", "applications oct vs nov", "client wise applications", "applications in december" (2026-12-26); a
  // question about who applied stays a people question, and so does "which students applied and got rejected"
  if (/\bwho\b|\bwhich (?:people|persons?|candidates?|students?|learners?)\b/.test(q) && REJECT_WORDS.test(q)) return false;
  // "which students do we forward most often after reviewing their applications" ranks people by our own screening (2026-12-27)
  const rank = rankingMode(question);
  if (rank === "screening-rate" || rank === "both-rates") return false;
  if (COUNT_WORDS.test(q) || /\bvs\.?\b|\bversus\b|\bcompar\w*/.test(q) || new RegExp(String.raw`\b${CO} ?-?wise\b|\b(?:by|per|each|every|which) ${CO}`).test(q)) return true;
  if (spanOf(question) && !/\bwho\b|\bwhom\b|\bwhose\b|\bnames?\b|\blist\b|\bwhich (?:people|persons?|candidates?|students?)\b/.test(q)) return true;
  // "which products have active applications", "pending applications" (2026-12-27: these went to the product comparison)
  return /\bhow many\b|\bnumber of\b|\bcount\b|\btotal\b|\bmost\b|\bfewest\b|\bleast\b|\blowest\b|\bhighest\b|\bsort\w*|\brank\w*|\border\b|\breceiv\w*|\bgot\b|\bcame\b|\bget\b|\bby compan\w*|\beach compan\w*|\bper compan\w*|\bwhich compan\w*|\bcompan\w* ?wise\b|\bsplit\b|\bstages?\b|\bat ?least\b|\bonce\b|\bwhat happened\b|\beveryone who applied\b|\bproducts?\b|\bactive\b|\bopen\b|\bpending\b|\bongoing\b/.test(q) || DUP_ASK.test(q);
}

export function applicationsPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, before = ""): Plan | null {
  const q = unaccent(question.toLowerCase());
  const b = unaccent(before.toLowerCase());
  // "what about the non-assessed pool?" right after a question about applications
  const followNon = NON_ASSESSED.test(q) && APPS.test(b) && !APPS.test(q) && q.length < 90;
  // "which open roles have no profiles sent yet": the open roles with nothing sent below, applicants named or not (2026-12-27
  // probe: without "applicants" it went to the AI planner, which counts the CRPs master's lines, not jobs)
  // ("open roles that match people we have not sent" is about our job matches, not roles with nothing sent)
  const openUnsent = !r.companies.length && ROLE_WORDS.test(q) && UNSENT.test(q) && /\b(?:open|active|live|running|current)\b/.test(q) && !/\bwho\b|\bwhich (?:people|persons?|candidates?|students?)\b|\bapplied but\b|\bmatch\w*/.test(q);
  if (!followNon && !openUnsent && !asksApplications(question)) return null;
  if (r.people.length || r.ambiguousPeople.length || r.companies.length > 3) return null;
  const back = BACK.test(q) || followNon;
  // any period by the application day and the send day, not only one month (2026-12-26: "applications between 1 and 15 dec"
  // counted all of December); a follow-up keeps the period of the question before
  const month = spanOf(question) ?? (back ? spanOf(before) : null);
  const am = month ? ` and ${periodSql(month, "applied_on", "applied_month")}` : "";
  const sm = month ? ` and ${periodSql(month, "shared_on", "shared_month")}` : "";
  const during = month ? ` ${month.during}` : "";
  const cos = r.companies;
  const inCos = cos.length ? ` and company in (${cos.map(lit).join(", ")})` : "";
  // "at least 5" is not "least" (2026-12-27)
  const dir = asksLeast(question) ? "asc" : "desc";
  const all = ALL_ROWS.test(q);
  // "which companies have at least 5 applications", "clients with 200+ applicants": a floor on each company's applications, not
  // the pool's reach ("applied at least once"); 2026-12-27 probe: it went to the pool's reach
  // ("more than 500" is kept as typed, > 500, so the answer can say it in the user's words with the number from a column)
  const cf = countFloorOf(question);
  const over = !!cf && /^(?:more than|over|above|greater than|>)/.test(cf.words);
  const appFloor = cf && cf.n >= 2 && COMPANY_WORDS.test(q) && /^\W*(?:\w+\s+)?(?:applications?|applicants?)\b/.test(q.slice(q.indexOf(cf.words) + cf.words.length)) ? cf.n - (over ? 1 : 0) : 0;
  const appOp = over ? ">" : ">=";
  const counts = `count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool, count(distinct uid) as assessed_pool_people`;
  const assume = `How I counted: every application in HubSpot${during}, by anyone (only people in our assessed pool can be matched to a name; everyone else who applied is counted but not identified).`;
  const base = { intent: "aggregate" as const, exact: true, recipe: "applications", assume };
  const outside = `Say plainly that most applicants are outside our assessed pool and that HubSpot does not tell us who they are, so their applications are counted but they can't be counted as people or tied to a product. Never say no non-assessed person applied.`;

  // "which open roles have the most applicants but no profile sent": open roles with nothing sent, most applicants first
  // (2026-12-27: this went to the plain by-company list, which ignored both "open roles" and "no profile sent")
  if (!cos.length && ROLE_WORDS.test(q) && UNSENT.test(q) && !/\bwho\b|\bwhich (?:people|persons?|candidates?|students?)\b|\bapplied but\b/.test(q)) {
    // one row per HubSpot job (jobsOnce), open now, with no Academy profile counted on ANY of its lines nor found in its sheet;
    // a pay floor keeps the roles paying it ("open roles paying 12 LPA or more ... nobody sent yet", 2026-12-27 v-n042)
    const floor = payFloorOf(question);
    const pay = floor !== null ? ` and ctc_min >= ${floor}` : "";
    const paying = floor !== null ? ` paying ${floor} LPA or more` : "";
    const jobs = `j as (select company, job_id, role, state = 'open' as is_open, academy_sent, profiles_in_sheet from (${jobsOnce("true")}) r where job_id is not null${pay})`;
    const apps = `a as (select job_id, count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool from job_applications where true${am} group by job_id)`;
    const unsent = `is_open and academy_sent = 0 and profiles_in_sheet = 0`;
    return {
      ...base,
      assume: `How I counted: the open roles${paying} in the CRPs master (each HubSpot job once) with no Academy profile sent, neither in the CRPs master's count nor in the company sheet, by every application each received in HubSpot${during}.`,
      standalone: `The open roles${paying} with no profile sent yet, most applicants first${during}`,
      meta: { mode: "open-unsent", during, paying, blocks: ["roles", "count"] },
      notes: [`The roles are listed above your text: do not list them again. Say in one or two sentences what stands out, then 1-2 things to do (for example: these applicants are waiting for a send from us). Profiles from other products in the same company sheet are counted for the whole company, not per role.`],
      calls: [
        sql(
          `Open roles${paying} with no Academy profile sent, by applications${during}`,
          `with ${jobs}, ${apps} select j.company, j.role, coalesce(a.applications, 0) as applications, coalesce(a.from_assessed_pool, 0) as from_assessed_pool,
            (select coalesce(sum(f.profiles), 0) from product_funnel f where f.kind = 'shared' and f.company = j.company) as profiles_from_any_product_in_the_company_sheets
            from j left join a on a.job_id = j.job_id where ${unsent} order by applications desc, j.company limit 40`,
        ),
        sql(`Open roles${paying}: with and without an Academy profile sent`, `with ${jobs} select count(*) filter (where is_open) as open_roles, count(*) filter (where ${unsent}) as open_roles_with_no_profile_sent from j`),
      ],
    };
  }

  // the assessed pool against everyone else (2026-12-27): one opening per ask, not one head for all of them. "how many assessed
  // applied at least once" is the pool's reach (500 / 399 / 101), "non-assessed vs assessed" both sides, "what about the
  // non-assessed" what can and can't be counted, "which products have active applications" the open ones
  const noNon = q.replace(/\b(?:non|not|un)[- ]?as+es+\w*(?:\s+(?:pool|students?|candidates?|people|learners?))?/g, " ");
  const assessedToo = /\bas+es+\w*|\bpool\b/.test(noNon);
  const openAsk = !cos.length && /\b(?:active|open|pending|ongoing|live|in[- ]process|in progress)\b/.test(q);
  if (followNon || NON_ASSESSED.test(q) || openAsk || (/\bas+es+\w*|\bpool\b|\bat ?least\b|\bonce\b|\bproducts?\b/.test(q) && !cos.length && !appFloor)) {
    const focus = openAsk ? "open" : (followNon || NON_ASSESSED.test(q)) && !assessedToo ? "non" : !NON_ASSESSED.test(q) && /\bat ?least\b|\bonce\b|\bnot (?:yet )?applied\b|\bnever applied\b|\bhaven'?t applied\b|\bdid ?n'?t apply\b|\bhow many (?:as+es+\w*|pool)\b[^?]{0,30}\b(?:there|have|are)\b/.test(q) ? "reach" : "both";
    // every subquery keeps the period: the pool's reach "in December" counts December applications only
    const reachCols = `(select count(*) from people) as assessed_pool_people, (select count(*) from people p where p.uid in (select uid from applications where true${am})) as applied_at_least_once,
      (select count(*) from people p where p.uid not in (select uid from applications where true${am} and uid is not null)) as not_applied_yet,
      round(100.0 * (select count(*) from people p where p.uid in (select uid from applications where true${am})) / nullif((select count(*) from people), 0), 1) as applied_pct`;
    const calls: PlanCall[] =
      focus === "open"
        ? [
            sql(
              `Open applications in HubSpot${during} (still at Applied, moving ahead or waiting): our assessed pool and everyone else`,
              `select count(*) as open_applications, count(*) filter (where from_pool) as open_from_assessed_pool, count(distinct uid) filter (where from_pool) as assessed_pool_people_with_open_applications,
                count(*) filter (where not from_pool) as open_from_people_outside_the_pool from job_applications where stage_group in ('applied', 'in_process', 'progressing')${am}`,
            ),
            sql(`Profiles we sent with no final result yet, by product (company sheets)`, `select product, sum(in_process) as no_result_yet, sum(profiles) as profiles from product_funnel where kind = 'shared' group by product order by min(${PRODUCT_ORDER})`),
          ]
        : [
            sql(
              `Applications${during}: our assessed pool and everyone else`,
              `select count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool, count(distinct uid) as assessed_pool_people_who_applied, count(*) filter (where not from_pool) as from_people_outside_the_pool,
                round(100.0 * count(*) filter (where from_pool) / nullif(count(*), 0), 1) as pct_from_assessed_pool from job_applications where true${am}`,
            ),
            sql(`The assessed pool, and the Academy non-assessed people we know of`, `select ${reachCols}, (select count(*) from all_candidates where product = 'Academy non-assessed') as academy_non_assessed_people_known`),
            ...(focus === "non"
              ? [sql(`Academy non-assessed profiles we sent and how they ended (company sheets)`, `select sum(profiles) as profiles_sent, sum(hired) as hired, sum(rejected) as rejected, sum(in_process) as no_result_yet from product_funnel where kind = 'shared' and product = 'Academy non-assessed'`)]
              : []),
          ];
    const assume =
      focus === "open"
        ? `How I counted: HubSpot applications still open${during} (at Applied, moving ahead or waiting), split by whether the applicant is in our assessed pool, and the profiles we sent that have no final result yet, by product (company sheets).`
        : focus === "reach"
          ? `How I counted: the people in our assessed pool now, and whether each has at least one application in HubSpot${during}.`
          : `How I counted: every application in HubSpot${during}; only people in our assessed pool can be matched to a name, so everyone else who applied is counted but not identified, and their product isn't known.`;
    return {
      ...base,
      assume,
      standalone:
        focus === "open"
          ? `Which products have applications still open${during}`
          : focus === "reach"
            ? `How many people are in our assessed pool and how many applied at least once${during}`
            : focus === "non"
              ? `How many Academy non-assessed people applied${during}`
              : `How many applications${during} came from our assessed pool and how many from everyone else`,
      meta: { mode: "pool", during, focus },
      notes: [outside, `The numbers are above your text: do not list them again. Say one thing that can be done, tied to a number (for example: assessed pool people who have not applied yet are worth a nudge).`],
      calls,
    };
  }

  // one to three companies: what each received, from whom, where the applications stand, and what we sent
  if (cos.length) {
    const dup = DUP_ASK.test(q) || /\bdifferen\w*|\bremain\w*|\brest\b|\bby people\b|\bsame (?:people|person)\b|\brepeat\w*|\btwice\b|\bcopies\b/.test(q);
    // one company: its applications by HubSpot's own stage names, by job post, who applied to more than one post, which of the
    // pool's applicants were sent, and the sheet's tabs, whatever the words (2026-12-27: these came only on "duplicates" words,
    // so "how many applied n how many we shared" never said 51 of 95 applied to both posts, v-n030 / v-r18 / v-r14)
    const one = cos.length === 1;
    // every block has a role (meta.blocks), so the head never reads a block by its place (2026-12-27)
    // one company: the totals, where the applications stand (by stage, by HubSpot's own stage names) and by job post, from ONE read
    // of job_applications (each read of that entity costs about 1.5 s of the 6 s a batch may take; with separate blocks the
    // Fute Services question ran out of time, 2026-12-27). Rows by kind: total, stage, hubspot, post.
    const oneApps = `with ja as (select company, stage_group, stage, role, job_id, uid, from_pool from job_applications where true${inCos}${am})
      select 'total' as kind, company, null::text as label, null::text as stage_group_of, count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool, count(distinct uid) as assessed_pool_people,
        count(*) filter (where not from_pool) as from_people_outside_the_pool, count(distinct uid) filter (where exists (select 1 from shares s where s.uid = ja.uid and s.company = ja.company)) as pool_applicants_sent, null::bigint as job_posts from ja group by company
      union all select 'stage', company, stage_group, null::text, count(*), count(*) filter (where from_pool), null::bigint, null::bigint, null::bigint, null::bigint from ja group by company, stage_group
      union all select 'hubspot', company, stage, stage_group, count(*), count(*) filter (where from_pool), null::bigint, null::bigint, null::bigint, null::bigint from ja group by company, stage_group, stage
      union all select 'post', company, role, null::text, count(*), count(*) filter (where from_pool), null::bigint, null::bigint, null::bigint, count(*) over () from ja group by company, role
      order by 1 desc, 5 desc, 3 limit 60`;
    const tagged: Array<[string, PlanCall]> = [
      one
        ? ["apps", sql(`Applications to ${cos[0]}${during}: in all, by stage, by HubSpot stage and by job post`, oneApps)]
        : ["apps", sql(`Applications to ${cos.join(", ")}${during}`, `select company, ${counts}, count(*) filter (where not from_pool) as from_people_outside_the_pool from job_applications where true${inCos}${am} group by company order by applications desc`)],
      ...(one ? [] : [["stage", sql(`Where the applications to ${cos.join(", ")} stand`, `select company, stage_group as stage, count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool from job_applications where true${inCos}${am} group by 1, 2 order by 1, 3 desc`)] as [string, PlanCall]]),
      // what we sent: every product, the Academy assessed statuses, the CRPs master (2026-12-27: shares alone said "we sent 0"
      // for a company whose sheet isn't connected, and 1 for a company whose sheet holds 7)
      ...sentBlocks(cos, sm, during).map((c, i): [string, PlanCall] => [["funnel", "statuses", "crp"][i], c]),
      ...(one ? [["tabs", sentTabsCall(cos[0])] as [string, PlanCall]] : []),
    ];
    // a sheet can have two "Screening Round" columns for one role: each role's round counted once (2026-12-27)
    if (/\bscreening\b|\bcleared\b|\bshortlisted by (?:the )?compan/.test(q))
      tagged.push([
        "screen",
        sql(
          `Résumé screening at ${cos.join(", ")} (company sheets; each role's round once)`,
          `select company, sum(reached) filter (where product = 'Academy assessed') as academy_assessed_reached, sum(cleared) filter (where product = 'Academy assessed') as academy_assessed_cleared,
            sum(rejected) filter (where product = 'Academy assessed') as academy_assessed_rejected, sum(reached) as all_products_reached, sum(cleared) as all_products_cleared, sum(rejected) as all_products_rejected, sum(pending) as all_products_waiting
            from (select company, role, product, max(reached) as reached, max(cleared) as cleared, max(rejected) as rejected, max(pending) as pending from product_rounds where round = ${lit(SCREEN_ROUND)}${inCos} group by company, role, product) x group by company order by company`,
        ),
      ]);
    // "how many cleared screening", "were the rest weak", "what did our tool say": our tool's check of every applicant of one
    // company (2026-12-27: CheQ's 242 checked and 20 shortlisted were never said)
    if (cos.length === 1 && /\bscreen\w*|\bshortlist\w*|\bcleared\b|\btool\b|\bfilter\w*|\bweak\b|\bstrong\b|\bfit\b|\bmust[- ]?haves?\b/.test(q)) tagged.push(["tool", toolRunsCall(cos[0])]);
    if (dup || one) {
      // the posts are counted in the same pass (a window over the role rows); job_applications is slow to scan, and five scans
      // at once hit the statement timeout in the eval (2026-12-27); one company has them in its apps block already
      if (!one) tagged.push(["roles", sql(`Applications to ${cos.join(", ")}${during}, by role`, `select company, role, ${counts}, count(*) over (partition by company) as job_posts from job_applications where true${inCos}${am} group by 1, 2 order by 1, 3 desc`)]);
      // "remaining are duplicates?": people who applied to two posts are not copies; a repeat is a second application to the
      // same post (2026-12-27: "27 people applied more than once" never said there were two posts, so it read as duplicates).
      // Pool people only, so the light `applications` view does it. applied_to_every_post is said only when the pool's posts
      // are all the company's posts (an equality of two columns, never a sum made here: 56 applied to all three of Fute's)
      tagged.push([
        "dup",
        sql(
          `People in our pool who applied to ${cos.join(", ")}${during}: more than one post, or twice to one post`,
          `select x.company, count(*) as pool_people, sum(x.apps) as pool_applications, count(*) filter (where x.posts >= 2) as applied_to_more_than_one_post,
            count(*) filter (where x.repeats > 0) as applied_twice_to_one_post, count(*) filter (where x.posts = p.pool_posts) as applied_to_every_post, max(p.pool_posts) as posts_with_pool_applicants
            from (select company, uid, count(*) as apps, count(distinct coalesce(job_id, role)) as posts, count(*) - count(distinct coalesce(job_id, role)) as repeats from applications where true${inCos}${am} group by company, uid) x
            join (select company, count(distinct coalesce(job_id, role)) as pool_posts from applications where true${inCos}${am} group by company) p on p.company = x.company
            group by x.company order by x.company`,
        ),
      ]);
    }
    return {
      ...base,
      standalone: `How many applications ${cos.join(", ")} received${during}${dup ? ", and why there are more applications than people" : ""}`,
      meta: { mode: "company", during, dup, cos: cos.join(", "), blocks: tagged.map(([role]) => role) },
      notes: [outside, `The counts are above your text: do not repeat them. Add what they mean in one or two sentences (for example how few of the applicants we sent, or that most are still at the applied stage), then 1-2 things to do.`],
      calls: tagged.map(([, c]) => c),
    };
  }

  // the companies taken on in a month, each with the applications its roles received (zero included)
  // "fewest first" alone keeps the list of applications made in the month: "give me least first" after "which companies got the
  // most applications in december" swapped it for the companies taken on in December (2026-12-27). Only "listed for December",
  // "include every company" or "zero" asks for every company of the month, zeros included.
  // "which nov companies got the least applications", "companies from september with the fewest": the month's companies,
  // so the ones with none are in it (2026-12-27, v-r17: the 4 November companies with no application were left out); an order
  // asked for ("sort the december companies by applications, fewest first") stays the list, as above
  const sortOnly = /\b(?:fewest|least|lowest|smallest|bottom)[- ]first\b|\bsort\w*|\border(?:ed)? by\b|\bascending\b/.test(q);
  const crp = month && (ONBOARDED.test(q) || (back && ONBOARDED.test(b)) || (asksLeast(question) && COMPANY_WORDS.test(q) && (/\blisted\b|\binclud\w* (?:every|all)\b|\bevery (?:single )?compan\w*|\ball (?:the )?compan\w*|\bzero\b|\bnone\b|\bno applications?\b|\b0 applications?\b/.test(q) || (MONTH_CO.test(q) && !sortOnly))));
  if (crp && month) {
    // one row per role: a job listed twice in the CRPs master doubled its applications (474 for 237 at one company, 2026-12-26)
    // the CRPs master has months only: a day-level period counts the roles of every month it touches, and says so (2026-12-26)
    // several months: each job once across them (2026-12-27)
    const roles = rolesIn(month);
    const crpLabel = crpLabelOf(month);
    const apps = `a as (select job_id, count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool from job_applications where job_id in (select job_id from q where job_id is not null) group by job_id)`;
    return {
      ...base,
      assume: `How I counted: the companies and roles taken on ${crpDuringOf(month)} (the CRPs master, each role once), each with every application its roles received in HubSpot, by anyone; in brackets, from our assessed pool.`,
      standalone: `The companies taken on ${crpDuringOf(month)}, by applications received${dir === "asc" ? ", fewest first" : ""}`,
      meta: { mode: "crp", during, dir, all: true, label: crpLabel, crpNote: crpNoteOf(month) },
      // "zero applications mean the links need checking" was made up (2026-12-26 review): no reason is recorded
      notes: [`Every company is listed above your text: do not list them again. Say in one or two sentences what stands out; do not guess why a company has few or no applications: the data does not say. Then 1-2 things to do.`],
      calls: [
        sql(
          `Companies taken on ${crpDuringOf(month)}, by applications received`,
          `with q as (${roles}), ${apps}
          select q.company, count(*) as roles, coalesce(sum(q.openings), 0) as openings, coalesce(sum(a.applications), 0) as applications, coalesce(sum(a.from_assessed_pool), 0) as from_assessed_pool
          from q left join a on a.job_id = q.job_id group by q.company order by applications ${dir}, q.company limit 80`,
        ),
        sql(
          `${cap(crpLabel)}: companies, roles, openings and applications`,
          `with q as (${roles}), ${apps}, c as (select q.company, coalesce(sum(a.applications), 0) as applications from q left join a on a.job_id = q.job_id group by q.company)
          select (select count(*) from c) as companies, (select count(*) from q) as roles, (select coalesce(sum(crp_lines), 0) from q) as crp_lines, (select coalesce(sum(openings), 0) from q) as openings,
          (select coalesce(sum(applications), 0) from a) as applications, (select coalesce(sum(from_assessed_pool), 0) from a) as from_assessed_pool, (select count(*) from c where applications = 0) as companies_with_no_applications`,
        ),
      ],
    };
  }

  // "clients", "firms" too (section 0, 2026-12-26); "top company by applications" is the list too (2026-12-27)
  const list = !!appFloor || new RegExp(String.raw`\bwhich ${CO}|\b${CO} (?:with|that|got|received|had|have)\b|\bby ${CO}|\beach ${CO}|\bper ${CO}|\b${CO} ?-?wise\b|\bsort\w*|\brank\w*|\border\b|\bmost\b|\bfewest\b|\bleast\b|\blowest\b|\bhighest\b|\btop\b|\ball ${CO}`).test(q);
  // a stage asked about ("still at applied", "how many were rejected", "moved ahead") is answered first (2026-12-27)
  const stage = /\bstages?\b|\bstill\b|\bstatus\b|\bstand\b|\bsplit\b|\bmoved (?:ahead|on|forward)\b|\bprogress\w*/.test(q) || REJECT_WORDS.test(q);
  const stageAsked = /\bstill\b|\bapplied (?:stage|status)\b|\bat applied\b/.test(q) ? "applied" : REJECT_WORDS.test(q) ? "rejected" : /\bmoved (?:ahead|on|forward)\b|\bprogress\w*/.test(q) ? "progressing" : "";
  const tagged: Array<[string, PlanCall]> = [
    [
      "totals",
      sql(
        `Applications${during}, in all`,
        `select count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool, count(distinct uid) as assessed_pool_people, count(*) filter (where not from_pool) as from_people_outside_the_pool, count(distinct company) as companies,
          count(*) filter (where stage_group <> 'applied') as past_applied, round(100.0 * count(*) filter (where from_pool) / nullif(count(*), 0), 1) as pct_from_assessed_pool${appFloor ? `, ${appFloor} as application_floor` : ""} from job_applications where true${am}`,
      ),
    ],
    // fewest first still names the company with the most, picked in SQL ("give me least first" after "which got the most", 2026-12-27)
    [
      "list",
      sql(
        `Applications${during}, by company${appFloor ? `, the ones with ${appOp === ">" ? `more than ${appFloor}` : `${appFloor} or more`}` : ""}`,
        // (the companies over the floor are counted by a window after HAVING: job_applications is slow to scan twice)
        `select company, ${counts}${dir === "asc" ? ", first_value(company) over (order by count(*) desc, company) as most_applications_company, max(count(*)) over () as most_applications" : ""}${appFloor ? ", count(*) over () as companies_over_the_floor" : ""} from job_applications where true${am} group by company${appFloor ? ` having count(*) ${appOp} ${appFloor}` : ""} order by applications ${dir}, company limit 80`,
      ),
    ],
    ["sentBy", sql(`Profiles we sent${during}, by company`, `select company, count(*) as profiles_sent from shares where true${sm} group by company order by 2 desc, 1 limit 80`)],
  ];
  if (stage) tagged.push(["stage", sql(`Applications${during}, by stage`, `select stage_group as stage, count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool from job_applications where true${am} group by 1 order by 2 desc`)]);
  // "applications oct vs nov": the months side by side, not only added up (2026-12-26)
  const paired = PAIRED(month, q);
  if (paired) tagged.push(["months", sql(`Applications${during}, month by month`, `select to_char(to_date(applied_month, 'YYYY-MM'), 'FMMonth YYYY') as month_applied, count(*) as applications, count(*) filter (where from_pool) as from_assessed_pool from job_applications where true${am} group by applied_month order by applied_month`)]);
  // "which company got the most applications and how many did we send them": what we sent to the company at the top of the list
  // (every product, the CRPs master when no sheet is read), picked in SQL by the list's own order (2026-12-27)
  const sendTop = list && SENT_WORDS.test(q);
  // with a month asked, the CRPs master's count for that company's roles of the month too (2026-12-27, v-n022)
  const crpLabel = sendTop && month ? crpLabelOf(month) : "";
  if (sendTop) {
    const top = `company in (select company from job_applications where true${am} group by company order by count(*) ${dir}, company limit 1)`;
    tagged.push(...sentBlocks([], sm, during, top, month ? { where: crpSql(month, CRP_START), label: crpLabel } : undefined).map((x, i): [string, PlanCall] => [["funnel", "statuses", "crp", "crpPeriod"][i], x]));
  }
  return {
    ...base,
    standalone: list ? `Applications${during} by company${appFloor ? `, the companies with ${appOp === ">" ? `more than ${appFloor}` : `${appFloor} or more`}` : ""}${dir === "asc" ? ", fewest first" : ", most first"}${sendTop ? `, and what we sent to the ${dir === "asc" ? "last" : "first"} one` : ""}` : `How many applications came${during || " in so far"}${paired ? ", month by month" : ""}`,
    meta: { mode: list ? "list" : "totals", during, dir, all, stage, stageAsked, paired, sendTop, crpLabel, ...(appFloor ? { appFloor, appOp } : {}), blocks: tagged.map(([role]) => role) },
    notes: [outside, `The counts are above your text: do not list them again. Add what they mean in one or two sentences, then 1-2 things to do.`],
    calls: tagged.map(([, c]) => c),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 18. A month at a glance: "december how many companies, how many applied, how many we shared, stage wise, adding up to 100%"
//     (2026-12-26: the app gave all-time stage counts for a December question and asked what "100%" meant)
// ---------------------------------------------------------------------------------------------------------------------------

export function asksMonthFunnel(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  // any period, not only one month: "1-15 Dec", "since 1 Nov", "Q4", "Oct to Dec" (2026-12-26); two months set side by side are a
  // comparison, which one combined funnel would hide
  const per = spanOf(question);
  // "selection rate per company for december sends" is each company's rate (placements), not the month's funnel (2026-12-27)
  if (!per || PAIRED(per, q) || WHY.test(q) || asksScreeningByCompany(question) || rateByCompany(q)) return false;
  // ("highest applications company in november, how many we sent": the company at the top of the list, 2026-12-27 probe)
  if (new RegExp(String.raw`\bwhich ${CO}|\bsort\w*|\brank\w*|\bmost\b|\bfewest\b|\bleast\b|\btop\b|\bhighest\b|\blowest\b`).test(q) && !/\bfunnel\b|\b100\b|%|\bpercent\w*|\bstage ?wise\b/.test(q)) return false;
  // the shared words (section 0): "resumes we forwarded", "clients", "dropped", "where are they now" (2026-12-26)
  const parts = [
    new RegExp(String.raw`\b${CO}|\bonboard\w*`),
    APPS,
    new RegExp(`${SENT_WORDS.source}|${PROFILE_WORDS.source}`),
    new RegExp(String.raw`\bstages?\b|\bselect\w*|\bfunnel\b|\b100\b|\bpercent\w*|%|\bwhat happened\b|\boutcomes?\b|\bhired\b|\binterviews?\b|${REJECT_WORDS.source}|${STAND_NOW.source}`),
  ].filter((re) => re.test(q)).length;
  // "the pipeline for oct-nov from applied to hired" is the funnel; "interviews in the pipeline" alone is not (one part only)
  return /\bfunnel\b|\bfrom appl\w* to\b/.test(q) || parts >= 3 || (parts >= 2 && (/\b100\b|\bpercent\w*|%|\bstage ?wise\b|\bwhat happened\b|\bpipeline\b/.test(q) || STAND_NOW.test(q)));
}
/** "where are they now", "where do those stand", "current status": where sent profiles stand today. */
const STAND_NOW = /\bwhere (?:are|do|did|does|is) (?:they|those|these|them|it|that)\b[^?]{0,20}?\b(?:now|stand\w*)\b|\bwhere (?:they|those) (?:stand|are now)\b|\bstand(?:s|ing)? now\b|\b(?:current|present) (?:status|stage)\b|\bstatus now\b|\bhow (?:did|do|have|are) (?:the |our |those |these )?(?:\w+ )?(?:profiles?|resumes?|cvs?)\b[^?]{0,60}\b(?:do|doing|done|go|going|gone|perform\w*|far(?:e|ed|ing))\b/;

/**
 * Where a month's profiles stand now, in groups that add up to 100% (2026-12-26: "22 rejected = 26.8%" was never said, because
 * the rejections were split by round only). Column, SQL test, words in the answer.
 */
const STANDING: Array<[string, string, string]> = [
  ["hired", "status = 'selected'", "Hired"],
  ["rejected", "status = 'rejected'", "Rejected"],
  ["in_company_rounds", "status in ('in_process', 'awaiting')", "In the company's rounds now or waiting for a result"],
  ["rounds_not_started", "status = 'shared'", "Sent, rounds not started yet"],
  ["role_on_hold", "status = 'on_hold'", "Role on hold"],
  ["role_closed", "status = 'closed'", "Role closed before a result"],
  ["did_not_attend", "status = 'no_show'", "Did not attend"],
  ["other_status", "status is null or status not in ('selected', 'rejected', 'in_process', 'awaiting', 'shared', 'on_hold', 'closed', 'no_show')", "Other or not known"],
];
/** One row: the profiles, and each group's count and share. One builder, so every recipe that says where a month's profiles stand gives the same groups. */
function standingSql(where: string, people = false): string {
  // with people: how many of the send dates are estimates (2026-12-27, v-r12: 194 of November's 195 sends were already in the
  // company sheet when we first read it, so "sent in November" is only roughly that month)
  return `select count(*) as profiles, ${people ? "count(distinct uid) as people, count(*) filter (where shared_on_estimated) as send_dates_estimated, " : ""}${STANDING.map(([c, test]) => `count(*) filter (where ${test}) as ${c}, round(100.0 * count(*) filter (where ${test}) / nullif(count(*), 0), 1) as ${c}_pct`).join(", ")} from shares where ${where}`;
}
/** Its lines: hired and rejected always, the other groups only when they hold a profile. */
function standingLines(s: Record<string, unknown>): string[] {
  return STANDING.filter(([c]) => c === "hired" || c === "rejected" || nv(s[c])).map(([c, , words]) => `- ${words}: **${fv(s[c])}** (${String(s[`${c}_pct`] ?? 0)}%)`);
}

export function monthFunnelPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksMonthFunnel(question) || r.people.length || r.ambiguousPeople.length || r.companies.length) return null;
  const q = unaccent(question.toLowerCase());
  // one month as before, or any period (2026-12-26): each table filtered on its own date (send day, application day, interview
  // day, hire day where the period cuts into a month), the CRP roles by the months the period touches
  const p = spanOf(question)!;
  const month = p.kind === "month";
  const label = p.label;
  const inP = p.during;
  const sm = periodSql(p, "shared_on", "shared_month");
  const smS = periodSql(p, "s.shared_on", "s.shared_month");
  const am = periodSql(p, "applied_on", "applied_month");
  const met = `exists (select 1 from interviews i where i.uid = s.uid and i.company = s.company and i.round_type = 'interview' and i.held)`;
  const held = `interviews where ${periodSql(p, "interview_on", "interview_month")} and round_type = 'interview' and held`;
  const hiredIn = periodSql(p, "outcome_on", "hired_month");
  const undated = undatedSql(p, "outcome_on", "hired_month");
  // what the question is about leads, and nothing unasked comes first (2026-12-26 review: "what happened to the profiles we sent"
  // and "the funnel from applied to hired" both opened with "Companies taken on: 31, with 42 roles")
  const focus = /\bfunnel\b|\bpipeline\b|\bfrom appl\w*|\bto interviews?\b/.test(q) ? "funnel" : /\bcompan\w*|\bonboard\w*|\broles?\b|\bopenings?\b/.test(q) || APPS.test(q) ? "glance" : "sent";
  const assume =
    focus === "funnel"
      ? `How I counted: each step is what happened ${inP} (applications made, profiles put in company sheets, company interviews held, hires), not one group of people moving down the steps.`
      : focus === "sent"
        ? `How I counted: the profiles of our assessed pool first put in a company sheet ${inP}, and where each of them stands now (these add up to 100%).`
        : month
          ? `How I counted ${label}: the companies and roles taken on that month (CRPs master, each role once), every HubSpot application made that month, and the profiles we put in company sheets that month with where each stands now (these add up to 100%).`
          : `How I counted ${label}: the companies and roles taken on ${crpDuringOf(p)} (CRPs master, each role once), every HubSpot application made ${inP}, and the profiles we put in company sheets ${inP} with where each stands now (these add up to 100%).`;
  return {
    intent: "analysis",
    exact: true,
    recipe: "month-funnel",
    standalone: focus === "funnel" ? `${month ? `${label} funnel` : `Funnel ${inP}`}: applied, sent, company interviews, hired` : focus === "sent" ? `The profiles we sent ${inP} and what happened to them` : `${month ? label : cap(label)} at a glance: companies, applications, profiles sent, and what happened to them`,
    // a day-level period says once that the CRPs master has only months and that some send or hire days are estimates (2026-12-26)
    meta: { label, focus, during: inP, month, exact: p.exact, crpNote: crpNoteOf(p), crpDuring: crpDuringOf(p), undatedMonths: andList(p.months.filter((x) => undated.includes(`'${x.ym}'`)).map((x) => x.label)) },
    assume,
    notes: [
      `The numbers are above your text: do not list them again. Say in two or three sentences what they mean (how many of the month's profiles are still waiting, where most rejections are), then 2 things to do, each tied to a number.`,
    ],
    calls: [
      sql(
        `${label}: companies, applications, profiles sent, interviews, hires`,
        `with r as (${rolesIn(p)})
          select (select count(distinct company) from r) as companies_taken_on, (select count(*) from r) as roles_taken_on, (select coalesce(sum(crp_lines), 0) from r) as crp_lines,
          (select count(*) from job_applications where ${am}) as applications, (select count(*) from job_applications where ${am} and from_pool) as applications_from_assessed_pool,
          (select count(distinct uid) from job_applications where ${am} and from_pool) as pool_people_who_applied,
          (select count(*) from shares where ${sm}) as profiles_sent, (select count(distinct uid) from shares where ${sm}) as people_sent, (select count(distinct company) from shares where ${sm}) as companies_sent_to,
          (select count(*) from shares s where ${smS} and ${met}) as profiles_that_reached_an_interview, (select count(distinct s.uid) from shares s where ${smS} and ${met}) as people_sent_who_reached_an_interview,
          (select count(distinct uid) from ${held}) as people_with_a_company_interview_in_the_month, (select count(*) from ${held}) as company_interview_rounds_in_the_month,
          (select count(*) from shares where status = 'selected' and ${hiredIn}) as hired_in_the_month${
            p.exact ? `, (select count(*) from shares where ${sm} and shared_on_estimated) as send_days_estimated${undated ? `, (select count(*) from shares where status = 'selected' and ${undated}) as hires_with_only_a_month` : ""}` : ""
          }`,
      ),
      // in rounds and awaiting a result are one group here, as in the 100% block: the same words with two numbers failed the number
      // check ("6 in the company's rounds now" beside a row of 5; 2026-12-26, profiles sent since 15 November)
      sql(
        `What happened to the profiles we sent ${inP}`,
        `select case when status = 'selected' then 'hired' when status = 'rejected' then 'rejected at ' || coalesce(lower(drop_stage), 'a round not written') when status in ('in_process', 'awaiting') then 'in the company''s rounds now or waiting for a result' when status = 'shared' then 'sent, rounds not started' when status = 'on_hold' then 'role on hold' when status = 'no_show' then 'did not attend' when status = 'closed' then 'role closed before a result' else coalesce(status, 'not known') end as outcome,
          count(*) as profiles, round(100.0 * count(*) / sum(count(*)) over (), 1) as pct
          from shares where ${sm} group by 1 order by 2 desc, 1`,
      ),
      sql(`Companies we sent profiles to ${inP}`, `select company, count(*) as profiles_sent, count(*) filter (where status = 'selected') as hired, count(*) filter (where status = 'rejected') as rejected from shares where ${sm} group by company order by 2 desc, 1 limit 30`),
      sql(`Where the profiles sent ${inP} stand now, in groups that add up to 100%`, standingSql(sm)),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 18b. "Which companies did we send the most profiles to in December?": a month's sends, company by company (2026-12-26: no
//      recipe took it, and the planner's answer never said that a profile's month is the day it first appeared in the
//      company's sheet, an estimate for the profiles already there when we first read the sheets)
// ---------------------------------------------------------------------------------------------------------------------------

export function asksSentByCompanyMonth(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  // any period, not only one month (2026-12-26); two months set side by side are a comparison, not one list
  const per = spanOf(question);
  if (!per || PAIRED(per, q) || APPS.test(q) || WHY.test(q)) return false;
  // outcomes, a funnel, people, and roles with nothing sent are other recipes' questions
  if (/\breject\w*|\bhir(?:e|ed|es|ing)\b|\bselect\w*|\bplace\w*|\binterview\w*|\bscreen\w*|\bfunnel\b|\bpipeline\b|\bstages?\b|\bstage ?wise\b|\bwhat happened\b|\boutcomes?\b|\b100\b|%|\bpercent\w*|\bwho\b|\bwhich (?:people|candidates|students|profiles|roles)\b|\b(?:not|no|never|nothing|without|zero|none)\b/.test(q)) return false;
  // the shared words (section 0): "forwarded", "submitted", "resumes", "CVs", "clients", "firms" (2026-12-26)
  if (REJECT_WORDS.test(q) || STAND_NOW.test(q) || (!SENT_WORDS.test(q) && !PROFILE_WORDS.test(q))) return false;
  return new RegExp(
    String.raw`\bwhich ${CO}|\btop (?:\d+ |ten |five )?${CO}|\b${CO}[^?]{0,60}\b(?:most|fewest|least)\b|\b(?:most|fewest|least)\b[^?]{0,60}\b${CO}|\b(?:by|per|each|every) ${CO}|\b${CO}[- ]?wise\b|\bhow many ${CO} (?:did|have|had) we\b|\bwhere (?:did|do|have) we (?:send|sent|share|shared|forward|forwarded|submit|submitted|push|pushed)\b|\bto (?:which|what|whom) ${CO}`,
  ).test(q);
}

export function sentByCompanyMonthPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksSentByCompanyMonth(question) || r.people.length || r.ambiguousPeople.length || r.companies.length) return null;
  const q = unaccent(question.toLowerCase());
  // one month as before, or any period by the send day ("from 1 to 15 December 2026", "since 1 November 2026"; 2026-12-26)
  const p = spanOf(question)!;
  const sm = periodSql(p, "shared_on", "shared_month");
  const inP = p.during;
  const m = { label: p.label };
  const dir = asksLeast(question) ? "asc" : "desc";
  return {
    intent: "list",
    exact: true,
    recipe: "sent-by-company",
    standalone: `The companies we sent profiles to ${inP}, ${dir === "asc" ? "fewest" : "most"} first`,
    meta: { label: m.label, dir, during: inP, exact: p.exact },
    assume: `How I counted: the profiles of our assessed pool that first appeared in a company's sheet ${inP}, company by company, with a send date estimated when the profile was already in the sheet the first time we read it.`,
    // 2026-12-26: asked to say "how many still have no result", the writer added the companies' rows up itself (30, then 35)
    // and both tries were stopped; where the profiles stand now is a block of its own, so no total is ever worked out by it
    notes: [
      `Every company, and where the profiles stand now, is listed above your text: do not list them again, and never add up the companies' rows yourself.`,
      `A profile's month is the day it first appeared in the company's sheet; for the profiles already there the first time we read a sheet, that day is an estimate and the real send day is not known.`,
      `Say in one or two sentences what stands out, then 1-2 things to do.`,
    ],
    calls: [
      sql(`Profiles sent ${inP}`, `select count(*) as profiles_sent, count(distinct uid) as people, count(distinct company) as companies, count(*) filter (where shared_on_estimated) as send_dates_estimated from shares where ${sm}`),
      sql(
        `Profiles sent ${inP}, company by company`,
        `select company, count(*) as profiles_sent, count(distinct uid) as people, min(shared_on) as first_seen_on, max(shared_on) as last_seen_on, count(*) filter (where shared_on_estimated) as send_dates_estimated,
          count(*) filter (where status = 'selected') as hired, count(*) filter (where status = 'rejected') as rejected, count(*) filter (where status in ('shared', 'in_process', 'awaiting')) as no_result_yet
          from shares where ${sm} group by company order by profiles_sent ${dir}, company limit 40`,
      ),
      sql(`Where the profiles sent ${inP} stand now, in groups that add up to 100%`, standingSql(sm)),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 19. Placements: "how many placements so far, overall", "in december", "company wise", "what's our placement rate"
//     (2026-12-25: the app led with "Selection rate: 2.2% (24 of 1,141)" when asked how many placements; the next question
//     was "what is that 2.2")
// ---------------------------------------------------------------------------------------------------------------------------

// placed, hired, selected and "got an offer / a job" are one thing; "selected for TR2" is a round, not a placement (2026-12-26:
// the words now live in HIRE_WORDS, section 0, with "recruited" and "landed")
// 2026-12-27: also "which cos took 3 of our students" (took / picked + our people), the singular "the first hire", "our latest
// hire", and "hiring / hit / success rate"; kept local, so other recipes keep HIRE_WORDS as it is
const PLACED = new RegExp(
  HIRE_WORDS.source +
    String.raw`|\b(?:took|taken|take|picked)\b(?=[^.?]{0,25}\b(?:of )?(?:our|the)\s+(?:students?|people|ppl|folks|candidates?|learners?|mentees?|grads?|freshers?|guys|kids)\b)|\b(?:first|last|latest|earliest|newest|recent|new|our|a|the|each|every|one|any)\s+hire\b|\bhir(?:e|ing) rates?\b|\bhit rate\b|\bsuccess rate\b`,
);
// "how many hires came from external" is a product (2026-12-27: it got the assessed pool's placements)
const EDGE = /\bedge\b|\bproducts?\b|\bnon[- ]?as+es+\w*|\bexternal\b/;
/** A company round or stage named ("which round has the fewest selections", "success rate in TR1"): the rounds recipe's. */
const ROUND_NAMED = /\brounds?\b|\bstages?\b|\binterviews?\b|\btr ?-?\d\b|\bassignments?\b|\bonline tests?\b/;
export function asksPlacements(question: string, mentorNamed = false): boolean {
  const q = unaccent(question.toLowerCase());
  if (!PLACED.test(q) || WHY.test(q) || EDGE.test(q) || asksImprove(question) || /\bresumes?\b|\bshortlist\w*|\bwhat do\b|\bdon'?t\b|\bvs\.? rejected\b/.test(q)) return false;
  // "success rate in TR1" is that round's clear rate: a rate word with no hire word stays with the rounds recipe (2026-12-27 sweep)
  if (!HIRE_WORDS.test(q) && /\b(?:hiring|hit|success) rate\b/.test(q) && ROUND_NAMED.test(q)) return false;
  // what the hired people share, rejections beside hires, pay floors, roles with no hire, contact details: other plans (2026-12-26)
  if (/\bin common\b|\bcommon (?:to|among|between|in)\b|\bsimilarit\w*|\bpatterns?\b|\btraits?\b|\bwhat did\b|\breject\w*|\bdifferen\w*|\blpa\b|\d\s*lpa|\bctc\b|\blakhs?\b|\bsalar\w*|\bpackages?\b|\brequirements?\b|\bno (?:candidates?|one|students?|people|hires?|selections?)\b|\bnobody\b|\bemails?\b|\be-mails?\b|\bphones?\b|\bmobile\b|\bcontacts?\b|\baddress\w*|\blinkedin\b|\bgithub\b/.test(q)) return false;
  // who is close to an offer (people in rounds now) and who was never selected are rankings of people, not counts of hires
  // (2026-12-27: both were answered with the placement count)
  if (/\bclose(?:st)? to (?:an? |the )?(?:offer|selection|hire|placement|getting)\b|\bnear(?:est|ly)? (?:to )?(?:an? )?offer\b|\bfinal rounds?\b|\bnever (?:got |been |getting )?(?:selected|hired|placed|an? offer)\b|\bnot (?:even )?once selected\b|\bzero (?:selections|hires|offers)\b/.test(q)) return false;
  // "Orrin's people who got placed - how many companies before the offer, how long": a mentor's hires, each with the road to the offer
  if (mentorNamed && /\b(?:who|which|list|people|students|mentees)\b/.test(q)) return true;
  // "no. of students selected between 1 and 15 dec", "placements from oct to dec", "client wise hires": a count, any period,
  // any name for a company (2026-12-26)
  if (REJECT_WORDS.test(q)) return false;
  // "how many may get placed next month" asks for a forecast: no record can count a period that has not started (2026-12-26)
  const per = spanOf(question);
  if (per && per.from > istToday()) return false;
  // "what actions should the team take this week to get more offers" asks for advice, not a count (2026-12-26 sweep)
  const advice = /\bshould\b|\bactions?\b|\bsteps?\b|\bget more\b|\bmore (?:offers?|hires?|placements?|selections?)\b|\bincrease\b|\bimprove\b|\bboost\b|\bstrateg\w*|\btips?\b|\badvice\b|\bsuggest\w*/.test(q);
  if (!advice && (COUNT_WORDS.test(q) || per || new RegExp(String.raw`\b${CO} ?-?wise\b|\bby ${CO}|\bwhich ${CO}|\b(?:each|every|per) ${CO}`).test(q))) return true;
  // 2026-12-27: a floor ("3 or more", "at least 2", "over 3"), "companies that took / gave", a batch ("'26 grads"), least /
  // fewest, first / earliest, a rate in other words (ratio, conversion, formula), a job type (full time, internship), "where";
  // "which round has the fewest selections" stays with the rounds recipe
  const roundy = ROUND_NAMED.test(q);
  // (number words, "two or more", and "top 3 companies" too: 2026-12-27 probes)
  const nw = String.raw`(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)`;
  if (!roundy && (new RegExp(String.raw`\b(?:at ?least|min(?:imum)?|no less than|more than|over|above)\s+${nw}\b|\b${nw}\s*(?:\+|or more|or above|and above|plus)|\b${CO}\s+(?:that\s+|which\s+|who\s+)?(?:hired|placed|took|gave|picked)\b|\b(?:top|bottom)\s+(?:\d{1,2}\s+)?${CO}`).test(q) || batchOf(question))) return true;
  if (!roundy && /\bwhich (?:mentors?|batch(?:es)?|tracks?)\b|\b(?:least|fewest|lowest|bottom|minimum)\b|\bfirst\b|\bearliest\b|\bnewest\b|\blatest\b|\bmost recent\b|\bratios?\b|\bconver(?:t|sion)\w*|\bformula\b|\bcalculat\w*|\bjob ?types?\b|\bfull[- ]?time\b|\bfte\b|\bintern(?:ship)?s?\b|\bpermanent\b|\bwhere\b|\bat which\b/.test(q)) return true;
  return /\bhow many\b|\bnumber of\b|\bcount\b|\btotal\b|\bso far\b|\boverall\b|\btill (?:now|date)\b|\bto date\b|\bin all\b|\brates?\b|\bpercent\w*|%|\bcompany ?wise\b|\bby compan\w*|\bwhich compan\w*|\bmonth ?wise\b|\bby month\b|\b(?:which|what) months?\b|\btrack ?wise\b|\bby track\b|\bwhich track\b|\bmentor ?wise\b|\bby mentor\b|\bby (?:colleges?|degrees?|courses?|branch(?:es)?|speciali[sz]ations?|locations?|city|cities)\b|\b(?:college|branch|degree|course|location|city) ?wise\b|\bwhich (?:colleges?|branch(?:es)?|degrees?|cities)\b|\bvs\.?\b|\bversus\b|\bcompared?\b|\bmost recent\w*|\blatest\b|\brecently\b|\bmore than (?:one|once|1)\b|\bbatch\b|\byog\b|\bthis month\b|\bin (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*|\bwho\b|\bnames?\b|\blist\b|\b20\d\d batch\b|\bfull ?-?stack\b|\bfront ?-?end\b|\bback ?-?end\b|\bai ?\/? ?ml\b/.test(q);
}

/** "selection rate by college": groupings that come from the pool sheet (people), joined to the profiles we sent */
const PERSON_BY: Array<[RegExp, string]> = [
  [/\bcolleges?\b|\binstitut\w*|\buniversit\w*|\bcampus\w*/, "college"],
  [/\bdegrees?\b|\bcourses?\b/, "course"],
  [/\bbranch\w*|\bspeciali[sz]ation\w*|\bstreams?\b|\bdepartments?\b/, "specialization"],
  [/\blocations?\b|\bcity\b|\bcities\b/, "location"],
];
const byName = (by: string) => (by === "hired_month" ? "month" : by === "yog" ? "year of graduation" : by === "course" ? "degree" : by === "specialization" ? "branch" : by);

/** The pool sheet's track codes in the answer's words, so a row's label and the sentence say the same ("Full Stack 3"). */
const TRACK_WORDS: Array<[RegExp, string, string]> = [
  [/\bfull ?-?stack\b|\bmern\b/, "fullstack", "Full Stack"],
  [/\bai ?(?:\/|-|and|&)? ?ml\b|\baiml\b|\bmachine learning\b/, "aiml", "AI/ML"],
  [/\bfront ?-?end\b/, "frontend", "Frontend"],
  [/\bback ?-?end\b/, "backend", "Backend"],
];
const trackSql = (col: string) => `case ${col} ${TRACK_WORDS.map(([, code, words]) => `when '${code}' then '${words}'`).join(" ")} else ${col} end`;
// "the 2026 batch", "batch of 2027", "'26 grads": batchOf (section 0) since 2026-12-27
const SO_FAR = /\bso far\b|\boverall\b|\btill (?:now|date|today)\b|\buntil (?:now|today)\b|\bup ?to (?:now|today|date)\b|\bas of (?:now|today)\b|\bto date\b|\bin all\b|\ball time\b/;
const DIM_PLURAL: Record<string, string> = { company: "companies", batch: "batches", branch: "branches", city: "cities", "month sent": "months" };

export function placementsPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = ""): Plan | null {
  if (!asksPlacements(question, !!mentor) || r.people.length || r.ambiguousPeople.length || r.companies.length > 1) return null;
  const q = unaccent(question.toLowerCase());
  // the period (2026-12-26): one month, months named apart ("november vs december", set side by side), or any other span
  // ("1-15 Dec", "since 1 Nov", "Q4", "Oct to Dec", "this week"), counted by the hire day where it cuts into a month. Before,
  // "hires before December" counted December and "how many hires this week" counted every hire so far.
  const per = spanOf(question);
  const span = per && per.kind !== "month" && per.kind !== "list" ? per : null;
  // one month from the reader itself, so "this month" and "last month" read the same as "december"; months named apart keep the
  // order they were typed in
  const months = span ? [] : per?.kind === "month" ? per.months : monthsInOrder(question);
  const m = months.length === 1 ? months[0] : null;
  const both = !!m && SO_FAR.test(q);
  const c = r.companies[0];
  const pby = PERSON_BY.find(([re]) => re.test(q))?.[1];
  const track = TRACK_WORDS.find(([re]) => re.test(q));
  // a batch (2026-12-27): a filter on every block when another dimension is asked ("for 2026 passouts which companies hired how
  // many", "track wise hires for 2026 passouts", "first hire of the 2026 batch"); alone ("how many of the placed ones are 2027
  // passouts") it is the group asked about, as before. Before, the batch became the grouping and the company split was lost, or
  // a track / mentor split dropped the batch without a word.
  const bt = batchOf(question);
  const year = bt?.year ?? 0;
  const end = endAsked(question);
  const jt = jobTypeOf(question);
  const floor = countFloorOf(question);
  // a floor on hires ("3 or more of our students", "2 or more offers"); a floor on profiles or decisions is a minimum base
  const hf = floor && floor.subject !== "base" ? floor : null;
  const least = asksLeast(question);
  const companyDim = new RegExp(String.raw`\b(?:which|what)\s+(?:\w+\s+)?${CO}|\b${CO}\s*-?\s*wise\b|\bby\s+${CO}|\b(?:each|every|per)\s+${CO}|\bwhere\b|\bat which\b|\bwho hired\b|\b${CO}\s+(?:that\s+|which\s+|who\s+)?(?:hired|placed|selected|took|gave|picked)\b`).test(q);
  const monthDim = months.length > 1 || /\bmonth ?wise\b|\bby month\b|\beach month\b|\bper month\b|\bmonthly\b|\b(?:which|what) months?\b/.test(q);
  const trackDim = /\btracks?\b/.test(q) || !!track;
  const mentorDim = /\bmentor/.test(q) && !mentor;
  const batchCut = year && (companyDim || trackDim || mentorDim || !!pby || monthDim || !!end || !!hf || !!jt?.type) ? ` and yog = ${year}` : "";
  // a job type as the CRP marks the role ("full time placements", "internship offers"); a split by job type cuts nothing
  const jobCut = jt?.type ? ` and job_type = ${lit(jt.type)}` : "";
  // one mentor's people ("Orrin's people who got placed", 2026-12-26 sweep): every block, not only a "by mentor" split
  const atNoJob = (c ? ` and company = ${lit(c)}` : "") + (mentor ? ` and uid in (select uid from people where mentor = ${lit(mentor)})` : "") + batchCut;
  const at = atNoJob + jobCut;
  const hireIn = span ? periodSql(span, "outcome_on", "hired_month") : "";
  // hires in a month the span cuts into that have only the month (no hire day before late November 2026): said, never guessed
  const undated = span ? undatedSql(span, "outcome_on", "hired_month") : "";
  const hm = span ? ` and ${hireIn}` : m && !both ? ` and hired_month = '${m.ym}'` : months.length > 1 ? ` and hired_month in (${months.map((x) => lit(x.ym)).join(", ")})` : "";
  // with a batch cut the grouping is the other dimension asked; a batch alone is still the group (value mode)
  const by = trackDim ? "track" : mentorDim ? "mentor" : pby ? pby : !batchCut && (year || /\bbatch\w*|\byog\b|\bgraduat\w*|\bpass ?-?outs?\b/.test(q)) ? "yog" : monthDim ? "hired_month" : "company";
  // a named track or batch ("how many full stack students got placed", "from the 2026 batch"): that group's count first (2026-12-26)
  const value = by === "track" && track ? { key: track[2], sql: `track = '${track[1]}'`, words: `${track[2]} track` } : by === "yog" && year ? { key: String(year), sql: `yog = ${year}`, words: `${year} batch` } : null;
  // college, degree, branch and location are in the pool sheet (people), not in the company sheets
  const src = pby && by === pby ? `(select s.*, p.${pby} from shares s left join people p on p.uid = s.uid) sp` : "shares";
  // "how did u calculate the %", "show the formula", "selection ratio" ask for the rate and its division too (2026-12-27)
  const rate = /\brates?\b|\bpercent\w*|%|\bconver(?:t|sion)\w*|\bout of\b|\bhow is it (?:worked|calculated)\b|\bratios?\b|\bformula\b|\bcalculat\w*|\bworked out\b/.test(q);
  // "who was the last person we placed" asks for the latest hire too (2026-12-26 probe), not "last month"; "first placement of
  // december" asks for the earliest (2026-12-27: it listed December's hires latest first, with no day in the lead)
  const latest = end === "last";
  const earliest = end === "first" && !rate;
  const when = span ? ` ${span.during}` : m ? ` in ${m.label}` : months.length > 1 ? ` in ${months.map((x) => x.label).join(" and ")}` : "";
  // "which colleges have 3 or more placements": a floor on each group's placements, not on one person's hires (2026-12-27 probe)
  const groupFloor = by !== "company" && by !== "hired_month" && hf && !/\b(?:offers|jobs|companies|times)\b/.test(q) ? hf.n : 0;
  // "which companies hired more than one of our students" (companies), not "who got placed twice" / "2 or more offers" (people)
  const twice = !groupFloor && ((/\bmore than once\b|\btwice\b|\b(?:two|2|multiple|several) (?:offers|companies|placements|jobs|times)\b/.test(q) && !/\bcompan\w* (?:that |which |who )?(?:hired|placed|selected|took|gave)\b/.test(q)) || hf?.subject === "person");
  const many = by === "company" && !c && !twice && (/\bmore than (?:one|1)\b|\b(?:2|two) or more\b|\bmultiple\b|\brepeat\w*/.test(q) || (hf?.subject === "company" && hf.n === 2));
  // "which cos took 3 or more of our students", "firms with over 3 hires" (= 4 or more): any floor above 2 (2026-12-27)
  const coFloor = by === "company" && !c && !twice && !many && hf?.subject === "company" && hf.n > 2 ? hf.n : 0;
  const personFloor = twice ? Math.max(2, hf?.subject === "person" ? hf.n : 2) : 0;
  const top = !MOST_FIRST.test(q) && !least && /\b(?:most|highest|top|best|maximum|max|leads?|leading|biggest|largest)\b/.test(q) && (by !== "company" || /\bwhich\b|\bwhat\b|\bwho\b/.test(q));
  const monthAt0 = m ? monthsNamed(question).find((x) => x.month.ym === m.ym)?.at ?? -1 : -1;
  const monthFirst = both && monthAt0 >= 0 && monthAt0 < (SO_FAR.exec(q)?.index ?? 0);
  const prev = m && !both ? monthBefore(m) : null;
  const dimCol = by === "company" || by === "hired_month" ? "" : by;
  const roles: string[] = [];
  const calls: PlanCall[] = [];
  const add = (role: string, title: string, query: string) => {
    roles.push(role);
    calls.push(sql(title, query));
  };
  // the bases a count needs (the pool, the people we sent), the share with the grouping recorded, and how fresh the data is
  const pool = `(select count(*) from people where true${mentor ? ` and mentor = ${lit(mentor)}` : ""}${batchCut})`;
  const sentPeople = `(select count(distinct uid) from shares where true${at})`;
  // the profiles sent too, hired or not (2026-12-27, v-n011: one mentor's answer had no "we sent 181 profiles of their students");
  // with one mentor named, the hires with no mentor recorded (over every mentor), as some of them may be that mentor's people
  const noMentorAt = (c ? ` and company = ${lit(c)}` : "") + batchCut + jobCut;
  const noMentor = mentor ? `, (select count(*) from shares where status = 'selected' and mentor is null${noMentorAt}${hm}) as placements_with_no_mentor_recorded, (select count(distinct uid) from shares where status = 'selected' and mentor is null${noMentorAt}${hm}) as people_with_no_mentor_recorded` : "";
  const bases = `${c ? "" : `, ${pool} as pool_people, round(100.0 * count(distinct uid) / nullif(${pool}, 0), 1) as placed_pct_of_pool`}, ${sentPeople} as people_sent, round(100.0 * count(distinct uid) / nullif(${sentPeople}, 0), 1) as placed_pct_of_people_sent, (select count(*) from shares where true${at}) as profiles_sent${noMentor}`;
  const recorded = (cond: string) => (dimCol ? `, count(*) filter (where ${cond}${dimCol} is not null) as placements_with_${dimCol}_recorded, count(distinct uid) filter (where ${cond}${dimCol} is not null) as people_with_${dimCol}_recorded` : "");
  const upTo = `, (select max(last_update_on) from shares) as data_up_to`;
  add(
    "totals",
    `Placements${c ? ` at ${c}` : ""}${both ? "" : when}`,
    span
      ? `select count(*) filter (where ${hireIn}) as placements, count(distinct uid) filter (where ${hireIn}) as people_hired, count(distinct company) filter (where ${hireIn}) as companies${undated ? `, count(*) filter (where ${undated}) as hires_with_only_a_month` : ""}${recorded(`${hireIn} and `)}${upTo} from ${src} where status = 'selected'${at}`
      : m && !both
      ? `select count(*) filter (where hired_month = '${m.ym}') as placements, count(distinct uid) filter (where hired_month = '${m.ym}') as people_hired, count(distinct company) filter (where hired_month = '${m.ym}') as companies, count(*) filter (where hired_month = '${prev!.ym}') as placements_prev_month${recorded(`hired_month = '${m.ym}' and `)}${upTo} from ${src} where status = 'selected'${at}`
      : both
        ? `select count(*) as placements, count(distinct uid) as people_hired, count(distinct company) as companies, count(*) filter (where hired_month = '${m!.ym}') as placements_in_month, count(distinct uid) filter (where hired_month = '${m!.ym}') as people_hired_in_month${bases}${recorded("")}${upTo} from ${src} where status = 'selected'${at}`
        : `select count(*) as placements, count(distinct uid) as people_hired, count(distinct company) as companies${months.length > 1 ? upTo : bases}${recorded("")} from ${src} where status = 'selected'${at}${hm}`,
  );
  // no "not recorded" label: a blank group stays blank, so it sorts last and is never read as a track or a mentor (2026-12-26)
  const key = by === "track" ? trackSql("track") : by === "yog" ? "yog::text" : by === "hired_month" ? "to_char(to_date(hired_month, 'YYYY-MM'), 'FMMonth YYYY')" : by;
  // a track, mentor, batch or college with no hire yet has a row too (counted over every profile sent), so "the track with the
  // least hires" can be one with none, and each group keeps its profiles sent (2026-12-27, v-n005: Backend, 0 hires from 146
  // profiles, was missing and the answer led with Frontend 1)
  const sentF = span ? ` filter (where ${periodSql(span, "shared_on", "shared_month")})` : m && !both ? ` filter (where shared_month = '${m.ym}')` : months.length > 1 ? ` filter (where shared_month in (${months.map((x) => lit(x.ym)).join(", ")}))` : "";
  add(
    "group",
    `Placements${both ? "" : when}, by ${byName(by)}${groupFloor ? `, the ones with ${groupFloor} or more` : ""}${dimCol ? ", with the profiles sent (hired or not)" : ""}`,
    dimCol
      ? `select ${key} as ${by}, count(*) filter (where status = 'selected'${hm}) as placements, count(distinct uid) filter (where status = 'selected'${hm}) as people, count(*)${sentF} as profiles_sent, count(distinct uid)${sentF} as people_sent from ${src} where true${at} group by 1${groupFloor ? ` having count(*) filter (where status = 'selected'${hm}) >= ${groupFloor}` : ""} order by bool_or(${by} is null), 2${least ? "" : " desc"}, 1 limit 40`
      : `select ${key} as ${by === "hired_month" ? "month" : by}, count(*) as placements, count(distinct uid) as people from ${src} where status = 'selected'${at}${hm} group by 1 order by ${by === "hired_month" ? "min(hired_month) nulls last" : `bool_or(${by} is null), 2${least ? "" : " desc"}, 1`} limit 40`,
  );
  // the first or the latest hire: each with how many hires its month has and how many of them have a hire day, so the answer
  // names the day only when the order inside the month is known (hire days are kept from late November 2026)
  const ends = latest || earliest ? `, count(*) over (partition by hired_month) as hires_that_month, count(outcome_on) over (partition by hired_month) as hires_with_a_day_that_month` : "";
  add(
    "people",
    `The people hired${both ? ` in ${m!.label}` : when}, ${earliest ? "earliest" : "latest"} first`,
    `select name, company, role, hired_month, outcome_on as hired_on, shared_on, shared_on_estimated, yog, ${trackSql("track")} as track, mentor${ends} from shares where status = 'selected'${at}${both ? ` and hired_month = '${m!.ym}'` : hm} order by ${earliest ? "hired_month asc nulls last, outcome_on asc nulls last" : "hired_month desc nulls last, outcome_on desc nulls last"}, name limit ${latest || earliest ? 8 : 30}`,
  );
  // the road to each offer: how many other companies we had sent them to, and months from the first send to the hire
  const journey = mentor || /\bbefore (?:the |their |an? )?(?:offer|hire|placement|selection|getting)\b|\bhow long\b|\btime to (?:offer|hire|placement|get)\b|\bhow many (?:companies|times|attempts|tries)\b/.test(q);
  if (journey)
    add(
      "journey",
      `Each hire: other companies we sent them to first, and months from the first send to the hire`,
      `select s.name, s.company as hired_at, s.hired_month, f.first_sent_month, f.other_companies_sent_by_then,
          (substr(s.hired_month, 1, 4)::int * 12 + substr(s.hired_month, 6, 2)::int) - (substr(f.first_sent_month, 1, 4)::int * 12 + substr(f.first_sent_month, 6, 2)::int) as months_from_first_send_to_hire,
          f.some_send_dates_estimated
        from shares s join lateral (select min(x.shared_month) as first_sent_month, count(distinct x.company) filter (where x.company <> s.company and x.shared_on <= s.shared_on) as other_companies_sent_by_then,
          bool_or(x.shared_on_estimated) as some_send_dates_estimated from shares x where x.uid = s.uid) f on true
        where s.status = 'selected'${c ? ` and s.company = ${lit(c)}` : ""}${mentor ? ` and s.uid in (select p.uid from people p where p.mentor = ${lit(mentor)})` : ""}${(batchCut + jobCut).replace(/\b(yog|job_type)\b/g, "s.$1")}${(both ? ` and hired_month = '${m!.ym}'` : hm).replace(/\b(hired_month|outcome_on)\b/g, "s.$1")} order by s.hired_month desc nulls last, s.name limit 30`,
    );
  // "which companies have the best selection rate, at least 5 sent", "which mentor has the best selection rate": a rate per group
  const groupRate = rate && (by !== "company" || /\bwhich compan\w*|\bby compan\w*|\bcompany ?wise\b|\bbest compan\w*|\bcompan\w* (?:with|that|have|has)\b|\beach compan\w*/.test(q));
  // the minimum base of profiles sent comes only from a floor on profiles ("at least 5 sent", "10+ profiles"), or any floor in a
  // rate ask; "which companies placed 4+ students" is a floor on hires, not on sends (2026-12-27)
  const minSent = (floor && (floor.subject === "base" || rate) ? floor.n : 0) || MIN_BASE;
  const sentIn = span ? ` and ${periodSql(span, "shared_on", "shared_month")}` : m && !both ? ` and shared_month = '${m.ym}'` : "";
  const dimWord = by === "yog" ? "batch" : by === "hired_month" ? "month sent" : byName(by);
  if (groupRate) {
    const raw = by === "hired_month" ? "shared_month" : by;
    const g = by === "track" ? trackSql("track") : by === "yog" ? "yog::text" : raw;
    const ppl = by === "company" ? "" : `, count(distinct uid) as people_sent, count(distinct uid) filter (where status = 'selected') as people_hired`;
    add(
      "groupRate",
      `Selection rate by ${dimWord} (${minSent} or more profiles sent)`,
      `select ${g} as ${by === "hired_month" ? "month_sent" : by}, count(*) as profiles_sent, count(*) filter (where status in ('selected','rejected')) as decided_by_the_company, count(*) filter (where status = 'selected') as placements,
          round(100.0 * count(*) filter (where status = 'selected') / nullif(count(*), 0), 1) as placed_pct_of_profiles_sent${ppl}
          from ${src} where true${at}${sentIn} group by 1 having count(*) >= ${minSent} order by placed_pct_of_profiles_sent desc, placements desc, profiles_sent desc, 1 limit 25`,
    );
    // how many groups reach the base, and how many of them have a hire: "15 of the 72 companies with 5 or more sent" (2026-12-26)
    const noun = (DIM_PLURAL[dimWord] ?? `${dimWord}s`).replace(/\W+/g, "_");
    add(
      "rateSummary",
      `How many ${noun.replace(/_/g, " ")} have ${minSent} or more profiles sent, and how many of them have a hire`,
      `select count(*) filter (where k is not null) as ${noun}_with_${minSent}_or_more_sent, count(*) filter (where k is not null and placements > 0) as of_them_with_a_hire, count(*) filter (where k is not null and placements = 0) as of_them_with_no_hire
          from (select ${raw} as k, count(*) filter (where status = 'selected') as placements from ${src} where true${at}${sentIn} group by 1 having count(*) >= ${minSent}) x`,
    );
  } else if (rate) {
    add(
      "rate",
      `Placements out of the profiles we sent${c ? ` to ${c}` : ""}${span ? ` ${span.during}` : sentIn ? ` in ${m!.label}` : ""}`,
      `select count(*) as profiles_sent, count(*) filter (where status in ('selected','rejected')) as decided_by_the_company, count(*) filter (where status = 'selected') as placements, count(*) filter (where status = 'rejected') as rejected,
          round(100.0 * count(*) filter (where status = 'selected') / nullif(count(*), 0), 1) as placed_pct_of_profiles_sent,
          round(100.0 * count(*) filter (where status = 'selected') / nullif(count(*) filter (where status in ('selected','rejected')), 0), 1) as placed_pct_of_decisions,
          count(distinct uid) as people_sent, count(distinct uid) filter (where status = 'selected') as people_hired, round(100.0 * count(distinct uid) filter (where status = 'selected') / nullif(count(distinct uid), 0), 1) as people_placed_pct
          from shares where true${at}${sentIn}`,
    );
    add("standing", `Where those profiles stand now, in groups that add up to 100%`, standingSql(`true${at}${sentIn}`));
  }
  // the pool by track, batch or mentor, so a group with no placement yet is named with its size, not left out (2026-12-26)
  if ((by === "track" || by === "yog" || by === "mentor") && !c && !groupRate) {
    const pk = by === "track" ? trackSql("track") : by === "yog" ? "yog::text" : "mentor";
    add(
      "roster",
      `Our pool by ${dimWord}: people, and how many of them are hired`,
      `select ${pk} as ${by}, count(*) as pool_people, count(*) filter (where uid in (select uid from shares where status = 'selected'${jobCut})) as placed_people from people where true${mentor ? ` and mentor = ${lit(mentor)}` : ""}${batchCut} group by 1 order by bool_or(${by} is null), 2 desc, 1`,
    );
  }
  // one person hired by two companies is two placements: name them, so "25 placements, 24 people" is never a puzzle; "students
  // who got 3 or more offers" names the people at that floor (2026-12-27)
  if (!groupRate && !rate && !latest && !earliest)
    add(
      "repeat",
      `People hired by ${personFloor > 2 ? `${personFloor} or more companies` : "more than one company"}${both ? "" : when}`,
      `select name, count(*) as hires, string_agg(company || ' (' || coalesce(to_char(to_date(hired_month, 'YYYY-MM'), 'FMMonth YYYY'), 'month not recorded') || ')', ', ' order by hired_month) as hired_at from shares where status = 'selected'${at}${hm} group by uid, name having count(*) >= ${Math.max(2, personFloor)} order by 2 desc, 1 limit 10`,
    );
  if (twice)
    add(
      "personFloor",
      `How many people were hired by ${personFloor} or more companies${both ? "" : when}`,
      `select count(*) as people_hired_${personFloor}_or_more_times, coalesce(max(n), 0) as most_hires_of_one_person, (select count(distinct uid) from shares where status = 'selected'${at}${hm}) as people_hired from (select uid, count(*) as n from shares where status = 'selected'${at}${hm} group by uid having count(*) >= ${personFloor}) x`,
    );
  if (many)
    add(
      "many",
      `Companies that hired more than one of our people${when}`,
      `select count(*) filter (where n > 1) as companies_hiring_more_than_one, coalesce(sum(n) filter (where n > 1), 0) as placements_at_them, count(*) filter (where n = 1) as companies_hiring_one from (select company, count(*) as n from shares where status = 'selected'${at}${hm} group by company) x`,
    );
  // "which cos took 3 or more of our students": the companies at the floor, their placements, and the rest (2026-12-27, v-n008)
  if (coFloor)
    add(
      "floor",
      `Companies that hired ${coFloor} or more of our people${when}`,
      `select count(*) filter (where n >= ${coFloor}) as companies_with_${coFloor}_or_more_placements, coalesce(sum(n) filter (where n >= ${coFloor}), 0) as placements_at_them, count(*) filter (where n < ${coFloor}) as other_companies_with_a_placement, coalesce(sum(n) filter (where n < ${coFloor}), 0) as placements_at_the_others, coalesce(max(n), 0) as most_placements_at_one_company from (select company, count(*) as n from shares where status = 'selected'${at}${hm} group by company) x`,
    );
  // "which company hired the least of our students": the companies we sent profiles to that hired nobody come first, then the
  // fewest among those that hired (2026-12-27: the list led with a company with 1 hire)
  if (by === "company" && least && !c && !rate) {
    add(
      "zeroCos",
      `Companies we sent profiles to${when ? `, hires${when}` : ""}: with no hire, and with a hire`,
      `select count(*) filter (where placements = 0) as companies_sent_to_with_no_hire, count(*) filter (where placements > 0) as companies_with_a_hire from (select company, count(*) filter (where status = 'selected'${hm}) as placements from shares where true${at} group by company) x`,
    );
    add(
      "zeroCoList",
      `Companies with no hire${when}, most profiles sent first`,
      `select company, count(*) as profiles_sent from shares where true${at} group by company having count(*) filter (where status = 'selected'${hm}) = 0 order by 2 desc, 1 limit 5`,
    );
  }
  // "full time placements", "internship offers": every job type in the same scope, so the cut is seen against the whole (2026-12-27,
  // v-r10: "full time placements so far" got all 25)
  if (jt)
    add(
      "jobType",
      `Placements${when} by job type, as the CRP marks the role`,
      `select job_type, count(*) as placements, count(distinct uid) as people, sum(count(*)) over () as all_placements from shares where status = 'selected'${atNoJob}${hm} group by 1 order by 2 desc, 1`,
    );
  // a span of several months ("Oct to Dec", "since 1 Nov") is split by month inside it, never by every month so far (2026-12-26)
  if (by === "company" && !c && months.length < 2 && (!m || both) && !groupRate && !rate && !latest && !earliest && !many && !coFloor && !twice && !least && !jt && (!span || span.months.length > 1))
    add("months", `Placements by month hired${span ? ` ${span.during}` : ""}`, `select to_char(to_date(hired_month, 'YYYY-MM'), 'FMMonth YYYY') as month_hired, count(*) as placements from shares where status = 'selected'${at}${span ? hm : ""} group by hired_month order by hired_month nulls last`);
  // "how many placements in December": the month's own sends too, a different group from the month's hires (2026-12-26)
  if (m && !both && !rate && !c) add("monthSends", `Profiles sent in ${m.label}: where they stand now, in groups that add up to 100%`, standingSql(`shared_month = '${m.ym}'${at}`, true));
  else if (span && !rate && !c) add("monthSends", `Profiles sent ${span.during}: where they stand now, in groups that add up to 100%`, standingSql(`${periodSql(span, "shared_on", "shared_month")}${at}`, true));
  const now = months.find((x) => x.ym === monthNow());
  return {
    intent: rate ? "analysis" : "aggregate",
    exact: true,
    recipe: "placements",
    standalone: `How many placements${batchCut ? ` of the ${bt!.words}` : ""}${jt?.type ? ` in ${jt.type} roles` : ""}${c ? ` at ${c}` : ""}${both ? ` so far, and in ${m!.label}` : when || " so far"}${by !== "company" ? ` by ${byName(by)}` : ""}`,
    meta: {
      by,
      both,
      when,
      latest,
      earliest,
      // the shared cuts (2026-12-27): a batch as a filter, a floor on hires, a job type
      batch: year ? { year, words: bt!.words, cut: !!batchCut } : null,
      floor: hf ? { n: hf.n, words: hf.words, subject: hf.subject } : null,
      coFloor,
      groupFloor,
      twice,
      personFloor,
      jobType: jt ? { type: jt.type, by: jt.by } : null,
      rate,
      groupRate,
      minSent,
      month: m?.label ?? "",
      prevMonth: prev?.label ?? "",
      months: months.map((x) => x.label),
      current: now?.label ?? "",
      c: c ?? "",
      mentor,
      all: ALL_ROWS.test(q),
      many,
      top,
      least,
      value: value ? { key: value.key, words: value.words } : null,
      people: /\bstudents?\b|\bpeople\b|\bcandidates?\b|\bmentees?\b|\blearners?\b|\bpersons?\b|\bfreshers?\b/.test(q),
      list: /\bwho\b|\bnames?\b|\blist\b|\bwhich (?:students?|people|candidates?)\b/.test(q),
      monthFirst,
      // "how many we sent vs got hired, and how did u calculate the %": the rate and its division lead (2026-12-27, v-n007)
      countToo: rate && /\bhow many\b|\bnumber of\b|\bcount\b|\btotal\b/.test(q) && !RATE_FIRST.test(q),
      blocks: roles,
      // a span other than one month: its words, and where its hires with only a month fall (2026-12-26)
      span: !!span,
      during: span?.during ?? "",
      undatedMonths: span && undated ? andList(span.months.filter((x) => undated.includes(`'${x.ym}'`)).map((x) => x.label)) : "",
      reachesToday: !!span && span.to >= istToday(),
    },
    // no number word in it: the number check reads "two companies" as 2 companies and flagged it beside 16 (2026-12-26)
    assume: `How I counted: a placement is a profile marked hired in a company sheet, for people in our assessed pool (a person hired by more than one company counts once for each company), and ${span?.exact ? `a hire counts by the day it was marked hired in a month the period only partly covers (hire days are kept from late November 2026) and by its month otherwise` : "the month is when they were hired"}${rate ? `; the rate is placements out of profiles we sent (and out of the profiles a company has decided on: hired or rejected)` : ""}${batchCut ? "; the batch is the year of graduation in our pool sheet" : ""}${jt ? "; the job type is as the CRP marks the role" : ""}.`,
    notes: [
      `The numbers are above your text: do not list them again. Add one or two sentences on what stands out, then 1-2 things to do.`,
      dimCol ? `People with no ${dimWord} recorded are missing data, not a ${dimWord}: never rank them with the ${DIM_PLURAL[dimWord] ?? `${dimWord}s`} or credit them to one; one thing to do is to record the ${dimWord} of every person in the pool sheet.` : "",
      journey ? `For each person hired, give from the block "Each hire: other companies we sent them to first" how many other companies we had sent them to by then and the months from their first send to the hire. Where some_send_dates_estimated is true, say the first send date is an estimate (the profile was already in the sheet when we first read it), and that exact offer days are not recorded, so time to offer is in months.` : "",
    ].filter(Boolean),
    calls,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 19b. A month's data doubted for named companies: "blend 360, mo engage are wrong data, go with only december data" (2026-12-26:
//      the companies in the complaint were dropped and nobody said where their December rows came from)
// ---------------------------------------------------------------------------------------------------------------------------

/** "why are Blend360 and MoEngage in the December data", "Quillon's november rows look wrong, check them": a company, a month, a doubt. */
export function asksMonthTrace(question: string, companies: string[]): boolean {
  if (!companies.length || !monthOf(question)) return false;
  const q = unaccent(question.toLowerCase());
  const doubt = /\bwrong\b|\bincorrect\b|\bshould(?:n'?t| not) be\b|\bdoes(?:n'?t| not) belong\b|\bnot (?:right|correct|accurate)\b|\bwhy (?:is|are|do|does)\b|\bcross[- ]?check\b|\bverify\b|\bcheck\b|\bcome from\b|\bhow come\b|\bsuspicious\b|\bdoubt\w*/.test(q);
  const data = /\bdata\b|\brows?\b|\brecords?\b|\bentr(?:y|ies)\b|\blisted\b|\bshowing\b|\bshows?\b|\bcounted\b|\bappear\w*|\bnumbers\b/.test(q);
  return doubt && data;
}

export function monthTracePlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (r.people.length || r.ambiguousPeople.length || !asksMonthTrace(question, r.companies)) return null;
  const m = monthOf(question)!;
  const cos = r.companies.slice(0, 5);
  const inCos = `company in (${cos.map(lit).join(", ")})`;
  const names = andList(cos);
  // "…go with only december data, and also let me know interviews in progress and what to do": the month's company interview
  // rounds and the rounds open now come after the check, from the interview tool (2026-12-26, r32: they were left out)
  const q = unaccent(question.toLowerCase());
  const pipeline = /\binterviews?\b|\brounds?\b/.test(q) && /\b(?:in progress|in process|pipeline|pending|ongoing|going on|lined up|upcoming|coming up|waiting|scheduled|what to do|to do for|next steps?|follow[- ]?ups?)\b/.test(q);
  const last = new Date(Date.UTC(Number(m.ym.slice(0, 4)), Number(m.ym.slice(5, 7)), 0)).getUTCDate();
  const ivCall = pipeline ? [{ tool: "interviews", title: "Company interviews", focus: "pipeline", from: `${m.ym}-01`, to: `${m.ym}-${String(last).padStart(2, "0")}` } as PlanCall] : [];
  return {
    intent: "analysis",
    exact: true,
    recipe: "month-trace",
    standalone: `Why ${names} ${cos.length === 1 ? "is" : "are"} in the ${m.label} data${pipeline ? ", and the company interviews in progress" : ""}`,
    meta: { companies: cos, month: m.label, pipeline, ask: "pipeline", during: `in ${m.label}` },
    assume: `How I checked: an interview counts in ${m.label} when its date is in that month, and a profile when it first appeared in the company's sheet that month.`,
    notes: [
      `The rows are above your text: do not list them again. Say plainly where these companies' ${m.label} rows come from, using only the blocks; never call a row old, duplicated or wrong unless a block shows it. Then 1-2 things to do (for example, fill in the missing interview dates in the company sheet).`,
    ],
    calls: [
      sql(`Interview rounds and tests of ${names}: dated in ${m.label}, and with no date`, `select count(*) filter (where interview_month = '${m.ym}') as interviews_dated_in_month, count(*) filter (where interview_on is null) as interviews_with_no_date, count(*) as interview_rows_in_all from interviews where ${inCos}`),
      sql(`Interview rounds and tests of ${names}, company by company`, `select company, count(*) as interview_rows, count(*) filter (where interview_month = '${m.ym}') as dated_in_month, count(*) filter (where interview_on is null) as with_no_date, min(interview_month) as first_month, max(interview_month) as last_month from interviews where ${inCos} group by company order by company`),
      sql(
        `Profiles of ${names} that first appeared in their company sheets in ${m.label}, and where they stand now`,
        `select company, count(*) as profiles, count(*) filter (where shared_on_estimated) as send_dates_estimated, min(shared_on) as first_seen_on, max(shared_on) as last_seen_on,
           count(*) filter (where status = 'selected') as hired, count(*) filter (where status = 'rejected') as rejected, count(*) filter (where status in ('in_process', 'awaiting')) as in_company_rounds,
           count(*) filter (where status = 'shared') as rounds_not_started, count(*) filter (where status = 'on_hold') as role_on_hold, count(*) filter (where status = 'closed') as role_closed
         from shares where shared_month = '${m.ym}' and ${inCos} group by company order by company`,
      ),
      sql(`All profiles of ${names}: first and last month sent`, `select company, count(*) as profiles_in_all, min(shared_month) as first_month_sent, max(shared_month) as last_month_sent from shares where ${inCos} group by company order by company`),
      ...ivCall,
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 20. A follow-up that only changes the month, the order or how much to show: "go with only december data", "give me least
//     first", "no all 42", "not just top 8, give me table of all" (2026-12-25: each of these lost the question before it)
// ---------------------------------------------------------------------------------------------------------------------------

const FOLLOW_FILLER = /\b(?:no|nope|ok|okay|so|then|now|and|but|please|pls|go|with|only|just|for|in|of|the|data|that|this|those|these|them|it|show|give|me|tell|what|about|instead|same|again|i|mean|want|need|use|consider|considering|can|could|you|here|month|wise|basis|on|by|from|to|a|an)\b/g;
/** Month names and short forms as whole words, with the "in" before them; "may" and "mar" only after in / during / for. */
const MONTH_WORDS = /\b(?:in |during |for )?(?:jan(?:uary)?|feb(?:ruary)?|march|apr(?:il)?|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?: 20\d\d)?\b|\b(?:in|during|for) (?:may|mar)(?: 20\d\d)?\b/gi;
export function mergedFollowUp(question: string, before: string): string | null {
  if (!before.trim()) return null;
  const q = unaccent(question.toLowerCase()).replace(/[?.!,;:]+/g, " ").replace(/\s+/g, " ").trim();
  if (!q || q.length > 90) return null;
  // any period, not only a month: "go with only 1-15 dec data", "what about Q3", "since 1 nov" (2026-12-26)
  const per = spanOf(q);
  const order = LEAST.test(q) ? "fewest first" : MOST_FIRST.test(q) ? "most first" : "";
  const all = ALL_ROWS.test(q) || /^(?:no |ok |okay )?all$/.test(q);
  const rest = (per ? q.replace(per.said, " ") : q)
    .replace(MONTH_WORDS, " ")
    .replace(/\b20\d\d\b/g, " ")
    .replace(/\b(?:least|fewest|lowest|smallest|minimum|bottom|most|highest|largest|biggest|first|last|top|ascending|descending|reverse|order|sort|sorted|high|low)\b/g, " ")
    .replace(/\b(?:all|every|each|one|whole|full|entire|complete|list|table|rows?|not|just|\d+)\b/g, " ")
    .replace(FOLLOW_FILLER, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (rest || (!per && !order && !all)) return null;
  let merged = before.replace(/[?.!]+\s*$/, "").trim();
  // the question before loses its own period ("from 1 to 15 dec", "in Q4", "this month") and takes the new one, in the reader's words
  const was = periodAsked(merged);
  // with the word that leads into it: "send in Q4" must not become "send in in Q3 2026"
  const at = was && was.said ? merged.indexOf(was.said) : -1;
  const lead = at >= 0 ? /\b(?:in|during|for|from|of|on|since|by)\s+$/i.exec(merged.slice(0, at)) : null;
  if (per)
    merged = `${(at >= 0 && was ? `${merged.slice(0, lead ? lead.index : at)} ${merged.slice(at + was.said.length)}` : merged)
      // whole month words only: "dec[a-z]*" also took "decisions", "mar[a-z]*" took "marks" and "may[a-z]*" took "maybe"
      .replace(MONTH_WORDS, " ")
      .replace(/\b(?:this|last) month\b|\bso far\b|\boverall\b|\btill (?:now|date)\b|\bto date\b|\bin all\b|\ball time\b/gi, " ")
      .replace(/\s*,\s*(?=,|$)/g, "")
      .replace(/\s+/g, " ")
      .trim()} ${per.during}`;
  if (order) merged += `, ${order}`;
  if (all) merged += ", list all of them";
  return merged;
}

// ---------------------------------------------------------------------------------------------------------------------------
// 21. Ranking people on what companies and our screening did, not internal score alone: "top 10 candidates in all
//     dimensions", "whose company selection rate is high, whose our screening rate is high, and both, with résumés",
//     "five or more profiles sent and high selection rates" (2026-12-25: the app ranked by internal score, then listed 0%
//     people as "high selection rates", then gave one random person's 30 résumés)
// ---------------------------------------------------------------------------------------------------------------------------

const RANK_WORDS = /\btop\b|\bbest\b|\bstrongest\b|\brank\w*|\bhighest\b|\bhigh\b|\bhigher\b|\bmost\b|\bleading\b|\bclosest\b|\bstar (?:candidates?|students?|performers?)\b|\bstand ?-?outs?\b|\bstand out\b/;
const PEOPLE_WORDS = /\bcandidat\w*|\bstudents?\b|\bpeople\b|\bpersons?\b|\bprofiles?\b|\blearners?\b|\bwho\b|\bwhose\b|\bwhoose\b|\bperformers?\b|\btalents?\b|\bmentees?\b|\bfreshers?\b/;
export type RankMode = "overall" | "company-results" | "company-rate" | "screening-rate" | "both-rates" | "rounds" | "never-selected" | "never-sent" | "fit" | "closest" | "internal";
/** The ranking words as typed, with the common typos read right ("sreening", "selction", "candiates"; 2026-12-27: r03). */
function rankText(question: string): string {
  return unaccent(question.toLowerCase())
    // "who got placed most recently" asks when, not who ranks highest (2026-12-27 sweep)
    .replace(/\bmost recent(?:ly)?\b/g, "recently")
    .replace(/\b(?:sreening|screeing|screning|scrrening|screaning|scrending|screenig|scerening|screnning)\b/g, "screening")
    .replace(/\b(?:selction|seletion|slection|selecton|selecion|selectoin)\b/g, "selection")
    .replace(/\b(?:candiates?|canidates?|candidtes?|candiadtes?|cadidates?)\b/g, "candidates");
}
/** "not just internal scores", "rather than internal", "never ever about only internal scores": internal score is pushed away. */
// "going by company results, not internal scores" and "don't go by internal scores" too (2026-12-27, v-n044 ranked by internal
// score)
const NOT_INTERNAL = /\bnot (?:just|only|merely|purely|solely)\b|\brather than\b|\binstead of\b|\bbeyond\b|\bother than\b|\bapart from\b|\bnever\b[^.?]{0,40}\bonly\b|\bnot (?:by |on |based on |going by )?(?:the |their |our )?internal\b|\b(?:don'?t|do not|dont)\s+(?:go|rank|judge|sort|look)\s+(?:by|on|at)\s+(?:the |their |our )?internal\b/;
const INTERNAL_SCORE = /\binternal (?:academy )?(?:scores?|marks?|ratings?)\b|\bacademy (?:scores?|marks?)\b/;
/** What companies decided as a rate: selection / clear / success / hit / conversion rate, "selection rejection rates", "company screening". */
const COMPANY_RATE = /\bcompan\w* (?:selection|select\w*|clear\w*|success|hire|hiring|pick|shortlist\w*) (?:rates?|ratios?|percentages?)\b|\b(?:selection|select\w*|clear(?:ance|ing)?|success|hit|conversion) (?:rates?|ratios?|percentages?)\b|\bselection (?:(?:and|or|\/|vs\.?|&) )?rejection (?:rates?|ratios?)\b|\bcompan\w* screening\b/;
/** What WE decided after reviewing an application: "our screening", "we shortlist and send them often", "our review". */
// 2026-12-27 probes: "which students do we forward most often after reviewing their applications", "who gets shortlisted by us
// the most after applying" went to the applications count. Any send word with "often" is our own screening; "by us" or "after
// (our review / they apply)" is too, when the question also ranks (OUR_CTX): "which candidates did we send to Calix after they
// applied" is a list, and a bare "who did we send the most" is a count of profiles sent, not a rate.
const OUR_SEND = String.raw`(?:send|sent|forward\w*|shar(?:e|ed|es|ing)|shortlist\w*|pick\w*|push\w*|recommend\w*|put forward)`;
const OUR_RATE = new RegExp(
  String.raw`\b(?:our|internal|we) (?:own )?(?:screening|shortlist\w*|reviews?|pre-?send reviews?)\b(?! tool)|\bscreening (?:rates?|ratios?)\b|(?<!\bcompan\w* )\bshortlist\w* (?:rates?|ratios?)\b|\bwe shortlist\b|\b(?:send|forward|share) them (?:often|most)\b|\b(?:sent|forwarded|shared) (?:often|most)\b` +
    String.raw`|\bwe ${OUR_SEND}(?: them| people| profiles| candidates| students| learners)? (?:the )?(?:most often|often|frequently)\b`,
);
const OUR_CTX = new RegExp(String.raw`\b${OUR_SEND} (?:on )?by us\b|\b${OUR_SEND}\b[^.?]{0,40}\bafter (?:our |we |they |their )?(?:review\w*|screen\w*|appl(?:y|ied|ying|ications?))\b|\bafter (?:our |we )?(?:review\w*|screen\w*)\b[^.?]{0,40}\b${OUR_SEND}\b`);
/** Company results as the basis: "going by company results", "rather than internal scores", "by hires", "industry exposure". */
const COMPANY_RESULTS = /\b(?:by|on) (?:the |their )?compan\w* (?:results?|outcomes?|decisions?|performance|feedback)\b|\bcompan\w* (?:results?|outcomes?)\b|\brather than (?:the |their |just |only )?internal\b|\binstead of (?:the |their )?internal\b|\bby (?:the )?(?:number of )?(?:hires|offers|placements)\b|\bmost (?:hires|offers|placements)\b|\bindustry\b|\bmarket\b|\bexposure\b|\b(?:selected|hired|placed|offered|converted) (?:the )?most\b|\b(?:most|highest|max\w*|largest|biggest|greatest) (?:number of )?(?:selections?|hires|offers|placements|conversions)\b/;
// "who got selected the most", "highest number of offers" are hires too (2026-12-27 probe: "which learners got selected the most"
// had no plan)
/** "who should we send next": the strongest people not hired yet (2026-12-27). */
// "the best people to send there next", "who to send to Calix first" too (2026-12-27 sweep)
const SEND_NEXT = /\bwho (?:should|shall|can|could|do) we (?:send|share|forward|push|recommend|put forward|pitch)\b|\b(?:send|share|forward|pitch)(?: (?:there|them|to [\w.&-]+(?: [\w.&-]+)?))? (?:next|first)\b|\bwho to (?:send|share|forward|pitch)\b/;
/** "who should we send to the open roles": the people our matching tool found open roles for. */
const TO_ROLES = /\b(?:open |current |live )?(?:roles?|openings?|positions?|jds?|vacanc\w*)\b/;
/** "never sent", "not with any company yet", "haven't been shared anywhere": no profile in any company sheet (2026-12-27 sweep). */
const NEVER_SENT = /\bnever (?:been |got |get )?(?:sent|shared|forwarded|submitted|pitched)\b|\bnot (?:yet )?(?:been )?(?:sent|shared|forwarded|submitted) (?:to )?(?:any|a single|anywhere)\b|\bno (?:company|profile) (?:sent|yet)\b|\bnot (?:yet )?(?:with|at|in) any compan\w*|\b(?:haven'?t|hasn'?t|have not|has not) (?:yet )?been (?:sent|shared|forwarded|submitted)\b|\bzero profiles? sent\b/;
/** A detail of one person ("the phone number of the top student", "what salary does the top candidate expect"), not a ranking. */
const PERSON_DETAIL = /\b(?:phone|mobile|contact (?:details?|numbers?|info\w*)|e-?mail|address|linkedin|salary|ctc|stipend|expected (?:pay|package)|notice period|date of birth|dob)\b/;
/** Not hired yet, beyond NOT_HIRED's "not placed yet" / "unplaced": "still without an offer", "yet to get a job", "no offer yet". */
// "who haven't got an offer yet", "didn't land a job", "without any offers" too (2026-12-27 probe: "strongest candidates who
// haven't got an offer yet" listed hired people)
const STILL_UNHIRED = /\bnot (?:yet )?converted\b|\bstill (?:looking|without (?:an? |any )?(?:offers?|jobs?|placements?))\b|\bwithout (?:an? |any )?(?:offers?|jobs?|placements?)\b|\byet to (?:get|receive|land) (?:an? |any )?(?:offers?|jobs?)\b|\bno offers? yet\b|\b(?:haven'?t|hasn'?t|have not|has not|didn'?t|did not|not) (?:yet )?(?:got|gotten|get|received|receive|landed|land) (?:an? |any )?(?:offers?|jobs?|placements?)\b/;
/**
 * Which ranking the question means (2026-12-27 review). `follow` is set for a follow-up right after a ranking question,
 * which needs no people word ("not just internal scores, … our screening or company screening" is the same ranking again).
 */
/**
 * A rate asked per company ("selection rate by company", "company-wise hiring rate", "conversion % for each company"): a list of
 * companies with their rates, answered by placements. "rank candidates by company selection rate" is not (the words after
 * "company" make it a measure of people). Shared by rankingMode and asksMonthFunnel (2026-12-27).
 */
function rateByCompany(q: string): boolean {
  return RATE_WORDS.test(q) && new RegExp(String.raw`\b(?:by|per|each|across|for each|for every) (?:the )?${CO}\b(?!\s+(?:selection |success |hit |conversion |rejection |hiring |hire )?(?:rates?|results?|outcomes?|decisions?|scores?|ratios?))|\b${CO} ?-?wise\b`).test(q);
}

export function rankingMode(question: string, follow = false): RankMode | null {
  const q = rankText(question);
  // "top 10 by academy score", "rank by rounds cleared": a measure only a person has, so no people word is needed (2026-12-27 probe)
  const personMeasure = /\b(?:top|best|rank\w*|highest)\b[^.?]{0,30}\bby (?:their |the )?(?:internal (?:academy )?(?:scores?|marks?)|academy (?:scores?|marks?)|fit scores?|(?:company )?rounds? (?:cleared|passed)|our screening)\b/.test(q);
  if ((!follow && !PEOPLE_WORDS.test(q) && !personMeasure) || WHY.test(q)) return null;
  // a detail of one person, or a mentor's people ("whose mentees got the most selections" ranks mentors) (2026-12-27 sweep)
  if (PERSON_DETAIL.test(q) || /\bwhose mentees\b/.test(q)) return null;
  // "how many people did our screening tool shortlist", "average internal score": a count or an average, not a ranking;
  // "mean" only as the average ("the mean score"), not "I mean we shortlist and send them often" (2026-12-27: n054); "the
  // highest number of offers" ranks
  if (/\bhow many\b|\bnumber of\b|\baverage\b|\bavg\b|\b(?:the|a) mean\b|\bmean (?:scores?|marks?|values?|of|rates?|internal|fit)\b|\bmedian\b|\bdistribution\b/.test(q) && !/\btop\b|\bbest\b|\brank\w*|\bstrongest\b|\b(?:most|highest|max\w*|largest|biggest|greatest) number of\b/.test(q)) return null;
  // about companies, rounds, skills or mentors, not people
  if (new RegExp(String.raw`\b(?:which|what|top|best)\s+(?:\w+\s+)?(?:${CO}|rounds?|stages?|skills?|tracks?|mentors?|colleges?|roles?)\b`).test(q)) return null;
  if (/\bfit scores?\b|\bscreening tool\b.*\b(?:highest|top|best)\b|\b(?:highest|top|best)\b.*\bscreening tool\b/.test(q)) return "fit";
  if (/\bclosest to (?:an? |the )?(?:offer|selection|hire|hiring|placement|getting (?:hired|placed|selected))\b|\bnear(?:est)? (?:to )?(?:an? )?offer\b|\bin (?:the )?final rounds?\b/.test(q)) return "closest";
  // "best selection rate by company, only where we sent 10+ profiles", "company-wise hiring rate": a rate per company is a
  // companies list (placements), not a person ranking; "rank candidates by company selection rate" stays here (2026-12-27, v-n038)
  if (rateByCompany(q)) return null;
  const company = COMPANY_RATE.test(q);
  const ours = OUR_RATE.test(q) || (OUR_CTX.test(q) && (RANK_WORDS.test(q) || /\boften\b|\bfrequent\w*/.test(q)));
  if (company && ours) return "both-rates";
  if (/\bmix of both\b|\bboth\b/.test(q) && (company || ours)) return "both-rates";
  if (ours) return "screening-rate";
  if (company) return "company-rate";
  // never selected / never sent come before internal score: "eligible people with internal score 80+ never sent to any
  // company" is the never-sent list with a score floor
  if (/\bnever (?:got |been |getting )?(?:selected|hired|placed|an? offer)\b|\bnot (?:even )?once selected\b|\bzero (?:selections|hires|offers)\b|\bnever (?:got|received|had) (?:an? |any |a single )?offers?\b/.test(q)) return "never-selected";
  // with or without "eligible": "students with internal score above 80 who are not with any company yet" is this list too
  if (NEVER_SENT.test(q)) return "never-sent";
  // "top candidates with internal score out of 100 along with their company outcomes" ranks by internal score; "not just
  // internal scores" pushes it away (2026-12-27: n048 got the company-results order with internal score as a tie-breaker)
  if (INTERNAL_SCORE.test(q) && !NOT_INTERNAL.test(q) && (RANK_WORDS.test(q) || /\b(?:who|which|list|show|names?)\b/.test(q))) return "internal";
  // "people who did not clear most of the time" are the people rejected most, not the ones who cleared most (2026-12-26)
  if (/\b(?:clear|pass)\w* (?:the )?most\b|\bmost (?:company |interview )?rounds\b|\brounds (?:cleared|passed)\b|\bby rounds\b/.test(q) && !REJECT_WORDS.test(q)) return "rounds";
  if (!RANK_WORDS.test(q) && !SEND_NEXT.test(q)) return null;
  if (COMPANY_RESULTS.test(q)) return "company-results";
  if (SEND_NEXT.test(q) || /\ball (?:the )?(?:dimensions?|measures?)\b|\bevery (?:possible )?(?:way|dimension|scenario|measure|angle)\b|\ball (?:possible )?(?:scenarios|ways|angles)\b|\bnot (?:just|only) (?:on |by )?internal\b|\bnever (?:ever )?(?:about )?only internal\b|\boverall\b|\bcollectively\b|\bholistic\w*|\bstrongest\b|\bbest\b|\btop\b|\bstar (?:candidates?|students?|performers?)\b|\bstand ?-?outs?\b|\bstand out\b/.test(q)) return "overall";
  return null;
}

/** "at least 5 decisions", "5 or more profiles", "5+ reviews", "minimum five", "more than 4 profiles" (= 5): the floor asked, or 0. */
function atLeastOf(q: string, nouns: string): number {
  const NUM = String.raw`(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty)`;
  const val = (s: string) => (/^\d+$/.test(s) ? Number(s) : ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].indexOf(s) >= 0 ? ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].indexOf(s) : s === "twelve" ? 12 : s === "fifteen" ? 15 : 20);
  const m = new RegExp(String.raw`\b(?:at ?least|minimum(?: of)?|min\.?|no fewer than|not less than)\s+${NUM}\s+(?:\w+\s+)?${nouns}|\b${NUM}\s*(?:or more|\+|and more|and above|plus)\s*(?:\w+\s+)?${nouns}|\b(more than|over)\s+${NUM}\s+(?:\w+\s+)?${nouns}`).exec(q);
  if (!m) return 0;
  return m[1] ? val(m[1]) : m[2] ? val(m[2]) : val(m[4]) + 1;
}

/**
 * One row per assessed person with what companies and WE decided (2026-12-27 review; the ranking card). Company selection
 * rate counts every company decision: a résumé shortlist (a profile hired, rejected after the résumé stage, or with a company
 * round) or a résumé rejection, and each company round cleared or rejected. Our screening rate comes from our shortlisting
 * reviews (applied and sent), never from applications matched to company sheets, which gave "we sent 36 of 71" for someone
 * with 26 profiles. The combined score is the average of company results (40 a hire, 8 a round, up to 100), internal score,
 * the selection rate (3 or more decisions, or 0 with 3 or more profiles and fewer decisions), the best fit score our tool gave
 * and DSA (50 when cleared, half a measure).
 */
function rankCard(atC: string, scope: string, withApps: boolean, roundAt = "", payAt = ""): string {
  // roundAt keeps the company rounds to the one round a "most rounds cleared" question names ("the most online tests"); payAt
  // keeps the profiles and rounds to roles paying the floor asked ("for 10 lpa+ roles"): our reviews, our tool and the
  // applications carry no pay, so they stay whole (2026-12-27)
  return `with s as (select x.uid, count(*) as profiles_sent, count(distinct x.company) as companies_sent_to, count(*) filter (where x.status = 'selected') as hired, count(*) filter (where x.status = 'rejected') as rejected_profiles, count(*) filter (where x.status in ('closed', 'on_hold')) as closed_or_on_hold, count(*) filter (where x.res = 1) as resume_shortlists, count(*) filter (where x.res = 0) as resume_rejections
    from (select y.uid, y.company, y.status, case when y.status = 'rejected' and y.drop_stage = 'Resume / profile screening' then 0 when y.status in ('selected', 'rejected') or exists (select 1 from interviews iv where iv.uid = y.uid and iv.company = y.company and (coalesce(iv.role, '') = coalesce(y.role, '') or iv.role is null)) then 1 end as res from shares y where true${atC}${payAt}) x group by x.uid),
  i as (select uid, count(*) filter (where result = 'cleared') as rc, count(*) filter (where result = 'rejected') as rr from interviews where true${atC}${roundAt}${payAt} group by uid),
  v as (select uid, count(*) filter (where applied) as ra, count(*) filter (where applied and sent) as rs from reviews where true${atC} group by uid),
  t as (select uid, count(*) as tool_checks, count(*) filter (where shortlisted_by_tool) as tool_shortlists, max(fit_score) as best_fit_score from screening where uid is not null and status = 'screened'${atC} group by uid),${withApps ? `
  a as (select uid, count(*) as applications from applications where true${atC} group by uid),` : ""}
  b as (select p.uid, p.name, p.track, p.internal_score, p.dsa_offline_cleared, p.job_eligible, coalesce(s.profiles_sent, 0) as profiles_sent, coalesce(s.companies_sent_to, 0) as companies_sent_to, coalesce(s.hired, 0) as hired, coalesce(s.rejected_profiles, 0) as rejected_profiles, coalesce(s.closed_or_on_hold, 0) as closed_or_on_hold, coalesce(s.resume_shortlists, 0) as resume_shortlists, coalesce(s.resume_rejections, 0) as resume_rejections, coalesce(i.rc, 0) as company_rounds_cleared, coalesce(i.rr, 0) as company_rounds_rejected, coalesce(i.rc, 0) + coalesce(i.rr, 0) as company_rounds_decided, coalesce(s.resume_shortlists, 0) + coalesce(i.rc, 0) as company_yes, coalesce(s.resume_shortlists, 0) + coalesce(s.resume_rejections, 0) + coalesce(i.rc, 0) + coalesce(i.rr, 0) as company_decisions, coalesce(v.ra, 0) as reviewed_applications, coalesce(v.rs, 0) as reviewed_sent, coalesce(t.tool_checks, 0) as tool_checks, coalesce(t.tool_shortlists, 0) as tool_shortlists, t.best_fit_score${withApps ? ", coalesce(a.applications, 0) as applications" : ""}
    from people p left join s on s.uid = p.uid left join i on i.uid = p.uid left join v on v.uid = p.uid left join t on t.uid = p.uid${withApps ? " left join a on a.uid = p.uid" : ""} where true${scope}),
  card as (select b.*, round(100.0 * company_yes / nullif(company_decisions, 0), 1) as company_selection_pct, round(100.0 * company_rounds_cleared / nullif(company_rounds_decided, 0), 1) as company_clear_pct, round(100.0 * reviewed_sent / nullif(reviewed_applications, 0), 1) as our_screening_pct,
    round((least(100, 40 * hired + 8 * company_rounds_cleared) + coalesce(internal_score, 0) + coalesce(case when company_decisions >= 3 then 100.0 * company_yes / company_decisions when profiles_sent >= 3 then 0 end, 0) + coalesce(best_fit_score, 0) + case when dsa_offline_cleared then 50 else 0 end) / (2.5 + case when company_decisions >= 3 or profiles_sent >= 3 then 1 else 0 end + case when best_fit_score is not null then 1 else 0 end), 1) as composite from b)`;
}

// a follow-up that keeps ranking: "and mix of both, with their résumés", "not just internal scores…"
const FOLLOW_RANK = /\bboth\b|\bmix\b|\bnot (?:just|only)\b|\bresumes?\b|\bcvs?\b|\binternal scores?\b|\bdimensions?\b|\bindustry\b|\bmarket\b|\bexposure\b/;
const PCT_BASE = 5; // a rate is shown as a percentage only on 5 or more decisions; below that only "X of Y" (2026-12-27)
/** Company rounds after the first technical round, and the managerial / HR end of a process (the interviews entity's names). */
const LATE_ROUNDS = ["Technical round 2", "Technical round 3", "Technical round 4", "Technical round 5", "Managerial round", "Culture fit round", "HR round", "Final round"];
const MANAGER_ROUNDS = ["Managerial round", "Culture fit round", "HR round", "Final round"];
/** One ranking: who it takes (where), its rank keys, the order inside a tie (then), the columns it prints, and its reading. */
type RankDef = { title: string; where: string; rank: string; then: string; cols: string; assume: string };

/**
 * "top 3 java candidates", "best python people": a skill the question names narrows the ranking to people whose résumé
 * mentions it as a word, a keyword search and not a fit check (2026-12-27 probe: the whole pool was ranked and read as the
 * Java list). A skill that is also a track ("machine learning") stays the track; "students who excel at rounds" is no skill.
 * 2026-12-27: the pattern is the skill's whole-word résumé pattern (SKILLS.words), the one the skills-demand counts use, so a
 * ranking and a count of "our people who know X" read the same résumés ("java" is not "javascript").
 */
function skillScopeOf(q: string, track: boolean): { name: string; re: string } | null {
  // "top DSA people" is our DSA offline exam, not a résumé word (2026-12-27: DSA joined SKILLS for the role counts)
  const s = skillsIn(q.replace(/\bexcel\w* (?:at|in)\b/g, " ")).filter((x) => !(track && x.name === "Machine learning") && x.name !== "DSA")[0];
  if (s) return { name: s.name, re: s.words };
  const d = DOMAIN_SCOPES.find((x) => x.re.test(q));
  return d ? { name: d.name, re: d.words } : null;
}
/**
 * Fields with no skill of their own in SKILLS ("best data science candidates"): ranked over the people whose résumé has the
 * field's words, a keyword search like a skill's, never the whole pool unscoped (2026-12-27 leftover). Not in SKILLS, so the
 * counts of skills companies ask for stay as they are.
 */
const DOMAIN_SCOPES: Array<{ name: string; re: RegExp; words: string }> = [
  // the name says what the words match, as the head reads it: "among people whose résumé mentions <name>"
  { name: "data science, machine learning or statistics", re: /\bdata scien\w*/, words: String.raw`\y(data scien[a-z]*|machine learning|deep learning|statistic[a-z]*)\y` },
  { name: "DevOps or cloud tools", re: /\bdev ?ops\b|\bcloud\b|\bsre\b/, words: String.raw`\y(dev ?ops|aws|azure|gcp|docker|kubernetes|ci ?/ ?cd|jenkins|terraform)\y` },
  // security before testing: "penetration testing", "security testing" are security work, not QA
  { name: "security or ethical hacking", re: /\bcyber ?security\b|\bsecurity\b|\bpen(?:etration)? ?test\w*/, words: String.raw`\y(cyber ?security|security|penetration testing|ethical hacking|vapt|siem)\y` },
  { name: "testing or QA tools", re: /\b(?:qa|testing|testers?|test automation|automation testing|sdet)\b/, words: String.raw`\y(selenium|testing|qa|test automation|automation testing|cypress|playwright|junit|pytest)\y` },
  { name: "embedded, IoT or VLSI work", re: /\bembedded\b|\biot\b|\bvlsi\b|\bfirmware\b/, words: String.raw`\y(embedded|iot|vlsi|firmware|microcontrollers?|arduino|raspberry pi|verilog)\y` },
  { name: "UI/UX design", re: /\bui ?\/ ?ux\b|\bux\b|\bproduct design\w*|\bfigma\b/, words: String.raw`\y(ui ?/ ?ux|ux|figma|wireframes?|user research|prototyp[a-z]*)\y` },
];

export function rankingPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, before = "", mentor = ""): Plan | null {
  let mode = rankingMode(question);
  // right after a ranking question the words alone decide, with no people word needed; "mix of both" after a rate question means
  // both rates (2026-12-27: r03 fell to one person's internal marks, "and mix of both" got the overall order)
  const prev = !mode && before ? rankingMode(before) : null;
  if (prev) {
    const q0 = rankText(question);
    mode = rankingMode(question, true) ?? (FOLLOW_RANK.test(q0) ? (/\bboth\b|\bmix\b/.test(q0) && /rate|both/.test(prev) ? "both-rates" : prev === "closest" ? null : "overall") : null);
  }
  if (!mode || r.people.length || r.ambiguousPeople.length || r.companies.length > 1) return null;
  const q = rankText(question);
  // people outside the Academy assessed pool are only counted in company sheets: no names, results or scores to rank (2026-12-27)
  const qp = q.replace(/\b(?:an|a competitive|competitive)\s+edge\b(?!\s*[12]\.0)|\bedge over\b/g, " ");
  // (External joined OTHER_PRODUCTS on 2026-12-27 for product hires; "external" alone does not stop a ranking)
  if (OTHER_PRODUCTS.some(([re, p]) => p[0] !== "External" && re.test(qp))) return null;
  const NUM_WORDS: Record<string, number> = { three: 3, five: 5, ten: 10, fifteen: 15, twenty: 20 };
  const kSaid = /\b(?:top|best|first|leading|strongest)\s+(\d{1,2}|three|five|ten|fifteen|twenty)\b|\b(\d{1,2}|three|five|ten|fifteen|twenty)\s+(?:best|top|strongest)\b/.exec(q);
  const kNum = kSaid ? (NUM_WORDS[kSaid[1] ?? kSaid[2]] ?? Number(kSaid[1] ?? kSaid[2])) : 0;
  const k = Math.min(30, Math.max(3, kNum || (mode === "never-sent" || mode === "never-selected" ? 25 : 10)));
  // "five or more profiles sent" filters on profiles; "at least 3 decisions" and "5+ reviewed applications" set a rate's base
  const minSent = atLeastOf(q, String.raw`(?:profiles?|shares?|times|sent)\b`);
  const minDecided = atLeastOf(q, String.raw`(?:decisions?|decided|results?|rounds?)\b`);
  const minReviewed = atLeastOf(q, String.raw`(?:applications?|reviews?|reviewed)\b`);
  const MIN_RATE = minDecided || PCT_BASE;
  const MIN_OURS = minReviewed || PCT_BASE;
  // the group asked about: a track, a batch, one mentor's people, people sent to one company (2026-12-27)
  const track = TRACK_WORDS.find(([re]) => re.test(q));
  // batchOf (section 0) also reads "'26 grads", "2026 freshers", "passed out in 2025" (2026-12-27)
  const year = batchOf(question)?.year ?? 0;
  const skill = skillScopeOf(q, !!track);
  const scope = `${track ? ` and p.track = ${lit(track[1])}` : ""}${year ? ` and p.yog = ${year}` : ""}${mentor ? ` and p.mentor = ${lit(mentor)}` : ""}${skill ? ` and p.uid in (select d.uid from documents d where d.doc_type = 'resume' and d.text ~* ${lit(skill.re)} offset 0)` : ""}`;
  // "who has cleared the most online tests": that one round at every company, not every company round (2026-12-27, v-n046
  // ranked all rounds); the cut the head counts by is 2 for one round, 5 for all of them
  const oneRound = mode === "rounds" ? roundNamed(q) : "";
  const roundNoun = oneRound ? (ROUND_NOUN[oneRound] ?? [oneRound, `${oneRound}s`]) : ["company round", "company rounds"];
  const many = oneRound ? 2 : 5;
  // "for 10 lpa+ roles who are our strongest": the profiles and rounds in roles paying that much (2026-12-27, v-n044)
  const payFloor = payFloorOf(question);
  const payAt = payFloor !== null ? ` and ctc_min >= ${payFloor}` : "";
  // "offset 0" keeps the résumé search one scan: without it a "limit 5" list ran the search once per person and the batch hit
  // its 6 s limit (2026-12-27)
  const c = r.companies[0];
  const eligibleAsked = /\beligib\w*/.test(q);
  // "who should we send to Calix next", "the best people to send there next": people not sent to that company yet, ranked on
  // everything they did, not on that company alone; "who should we send to the open roles": people our matching tool found an
  // open role for (2026-12-27 sweep: the people already sent to a company were listed as the ones to send there next)
  const sendNext = SEND_NEXT.test(q) && mode !== "closest";
  const sendTo = !!c && sendNext;
  const toRoles = sendNext && !c && TO_ROLES.test(q);
  // the group the counts are about (a track, a batch, a mentor's people, a skill), and the filter only the list has on top
  // "in Orrin's group" reads in every place the words go ("Of the 41 people in Orrin's group", not "people among Orrin's people")
  const groupWords = andList([track ? `in the ${track[2]} track` : "", year ? `in the ${year} batch` : "", mentor ? `in ${mentor}'s group` : "", skill ? `among people whose résumé mentions ${skill.name}` : ""].filter(Boolean));
  const scopeWords = [groupWords, payFloor !== null ? `in roles paying ${payFloor} LPA or more` : "", sendTo ? `among people not yet sent to ${c}` : "", toRoles ? "among people our matching tool found an open role for" : ""].filter(Boolean).join(", ");
  const wantsResumes = /\bresumes?\b|\bcvs?\b/.test(q);
  // "not placed yet", "who should we send next": people no company has hired yet
  const notHired = mode !== "never-selected" && mode !== "never-sent" && mode !== "closest" && (NOT_HIRED.test(q) || STILL_UNHIRED.test(q) || sendNext || /\bnever (?:got |been )?(?:selected|hired|placed)\b/.test(q));
  const atC = c && !sendTo ? ` and company = ${lit(c)}` : "";
  // the latest résumé of each person with where it was used, so a link never reads "company not recorded; applied" (2026-12-27)
  const card = `${rankCard(atC, scope, mode === "never-sent", oneRound ? ` and round = ${lit(oneRound)}` : "", payAt)}${wantsResumes ? `,
  rz as (select uid, resume_url, company as resume_company, via as resume_via, on_date as resume_on, row_number() over (partition by uid order by on_date desc nulls last, case when via = 'sent_by_us' then 0 else 1 end) as n from resumes)` : ""}`;
  const from = `card${wantsResumes ? " left join rz on rz.uid = card.uid and rz.n = 1" : ""}`;
  const resume = wantsResumes ? ", rz.resume_url, rz.resume_company, rz.resume_via, rz.resume_on" : "";
  // "eligible people with internal score 80+ never sent: what's blocking each one" (2026-12-26 sweep): the floor, and per person
  // what our data shows could hold them back (no readable résumé, no open-role match, our review said not to send, no applications)
  const floorM = mode === "never-sent" || mode === "internal" ? /\b(\d{2})\s*\+|(?:above|over|more than|at least|>=?|≥)\s*(\d{2})\b|\b(\d{2})\s*(?:or (?:more|above|higher)|and (?:above|more|up))\b/.exec(q) : null;
  const scoreFloor = floorM ? Number(floorM[1] ?? floorM[2] ?? floorM[3]) : null;
  const blockers = mode === "never-sent"
    ? `, exists (select 1 from documents d where d.uid = card.uid and d.doc_type = 'resume') as readable_resume, (select count(*) from job_matches j where j.uid = card.uid) as open_role_matches,
      (select count(*) from reviews v where v.uid = card.uid and not v.sent) as not_sent_reviews, (select v.primary_reason from reviews v where v.uid = card.uid and not v.sent order by v.reviewed_on desc nulls last limit 1) as latest_not_sent_reason`
    : "";
  if (mode === "closest") {
    const inRounds = `(select count(*) from interviews i where i.uid = s.uid and i.company = s.company and i.result = 'cleared')`;
    // which rounds they cleared there, and how many wait at round 2 or later: last_round is the round they are in now, which a
    // writer read as one they had cleared (2026-12-27 review: "already cleared two technical rounds" for one round cleared)
    const pending = `result in ('upcoming', 'to_be_scheduled', 'result_awaited')`;
    // the group asked about holds here too: "which backend candidates are closest to an offer" listed every track (2026-12-27 probe)
    const inScope = scope ? ` and uid in (select p.uid from people p where true${scope})` : "";
    const sw = scopeWords ? ` ${scopeWords}` : "";
    return {
      intent: "list",
      exact: true,
      recipe: "ranking",
      standalone: `Who is closest to an offer right now${sw}${c ? ` at ${c}` : ""}`,
      meta: { mode, k, scope: scopeWords, blocks: ["list", "cover", "late"] },
      assume: `How I ranked: profiles still in a company's process now (in its rounds, or a round done with the result awaited), most company rounds cleared at that company first.`,
      notes: [
        `The people are above your text with their numbers: do not list them again. Say who to follow up with first and why, in one or two sentences, then 1-2 things to do (for example prep for the next round).`,
        `last_round is the round each person is in now, not one they cleared; the rounds they cleared are in rounds_cleared_here. An online test or an assignment is a company round but not an interview.`,
      ],
      calls: [
        sql(
          `Closest to an offer${sw}: still in a company's process, most rounds cleared there`,
          `select s.name, s.company, s.role, s.status, s.last_round, ${inRounds} as company_rounds_cleared_here, (select string_agg(i.round, ', ') from interviews i where i.uid = s.uid and i.company = s.company and i.result = 'cleared') as rounds_cleared_here, s.last_update_on from shares s where s.status in ('in_process', 'awaiting')${c ? ` and s.company = ${lit(c)}` : ""}${inScope.replace(" and uid", " and s.uid")}
            order by company_rounds_cleared_here desc, s.last_update_on desc nulls last, s.name limit ${Math.max(k, 15)}`,
        ),
        sql(`Profiles still in a company's process now${sw}`, `select count(*) as profiles_in_process, count(distinct uid) as people, count(distinct company) as companies, count(*) filter (where status = 'awaiting') as result_awaited from shares where status in ('in_process', 'awaiting')${c ? ` and company = ${lit(c)}` : ""}${inScope}`),
        sql(
          `Company rounds still to come or waiting for a result${sw}`,
          `select count(distinct uid) filter (where ${pending}) as people_with_a_round_pending, count(distinct uid) filter (where ${pending} and round in (${LATE_ROUNDS.map(lit).join(", ")})) as people_at_round_2_or_later, count(*) filter (where ${pending} and round in (${MANAGER_ROUNDS.map(lit).join(", ")})) as rounds_pending_at_manager_or_hr from interviews where true${atC}${inScope}`,
        ),
      ],
    };
  }
  // what each mode ranks on (2026-12-27 review): the people it takes, the rank keys (a tie on every key is a tie, kept whole),
  // the order inside a tie, the columns its lines print (no applications or tool shortlists unless printed) and its reading
  // a named company: the people sent there (its screening and reviews are already that company's only)
  const base = (w: string) =>
    [
      w,
      c && !sendTo && (mode === "overall" || mode === "internal") ? "profiles_sent > 0" : "",
      notHired ? "hired = 0" : "",
      sendTo ? `card.uid not in (select uid from shares where company = ${lit(c)})` : "",
      toRoles ? "exists (select 1 from job_matches j where j.uid = card.uid)" : "",
    ]
      .filter(Boolean)
      .map((x) => `(${x})`)
      .join(" and ");
  const companyCols = "company_selection_pct, company_yes, company_decisions, resume_shortlists, company_rounds_cleared, company_rounds_decided, company_clear_pct, hired, profiles_sent";
  const by: Record<Exclude<RankMode, "closest">, RankDef> = {
    overall: {
      // the scale is in the title: "combined score 91.2 out of 100" is then read against the list, not against a column
      title: `Top ${k} on all the measures together (combined score out of 100)`,
      where: base("true"),
      rank: "composite desc",
      then: "hired desc",
      cols: "composite, hired, company_rounds_cleared, company_rounds_decided, company_yes, company_decisions, company_selection_pct, internal_score, best_fit_score, dsa_offline_cleared, profiles_sent",
      assume: `How I ranked: one combined score out of 100, the average of company results (40 points a hire and 8 a company round cleared, up to 100), internal score, the share of company decisions that went the person's way (once they have 3 or more decisions or 3 or more profiles sent), the best fit score our screening tool gave (when it scored them) and the DSA offline exam (half a measure, full marks when cleared).`,
    },
    "company-results": {
      title: `Top ${k} by what companies decided`,
      where: base("profiles_sent > 0"),
      rank: "hired desc, company_rounds_cleared desc, company_rounds_rejected asc",
      then: "profiles_sent desc",
      cols: "hired, company_rounds_cleared, company_rounds_rejected, company_rounds_decided, company_clear_pct, profiles_sent, companies_sent_to",
      assume: `How I ranked: what companies decided, most hires first, then most company rounds cleared, then fewest company rounds rejected; internal score is not used.`,
    },
    "company-rate": {
      title: `Highest company selection rate (${MIN_RATE} or more company decisions${minSent ? `, ${minSent} or more profiles sent` : ""})`,
      where: base(`company_decisions >= ${MIN_RATE}${minSent ? ` and profiles_sent >= ${minSent}` : ""}`),
      rank: "company_selection_pct desc, company_decisions desc",
      then: "hired desc",
      cols: companyCols,
      assume: `How I ranked: company selection rate, the company decisions that went the person's way (résumé shortlists and company rounds cleared) out of all company decisions on them (with résumé rejections and rounds rejected), for people with ${MIN_RATE} or more decisions${minSent ? ` and ${minSent} or more profiles sent` : ""}, more decisions first on a tie.`,
    },
    "screening-rate": {
      title: `Sent most often after our review (${MIN_OURS} or more reviewed applications)`,
      where: base(`reviewed_applications >= ${MIN_OURS}`),
      rank: "our_screening_pct desc, reviewed_sent desc",
      then: "reviewed_applications desc",
      cols: "our_screening_pct, reviewed_sent, reviewed_applications, hired",
      assume: `How I ranked: our screening rate, the applications we sent on to the company after our shortlisting review out of the applications we reviewed, for people with ${MIN_OURS} or more reviewed applications.`,
    },
    "both-rates": {
      title: `Highest company selection rate (${MIN_RATE} or more company decisions)`,
      where: base(`company_decisions >= ${MIN_RATE}${minSent ? ` and profiles_sent >= ${minSent}` : ""}`),
      rank: "company_selection_pct desc, company_decisions desc",
      then: "hired desc",
      cols: companyCols,
      assume: `How I ranked: company selection rate (company decisions that went the person's way out of all company decisions, ${MIN_RATE} or more) and our screening rate (reviewed applications we sent on, ${MIN_OURS} or more), each on its own, then the people high on both by the two rates added together.`,
    },
    rounds: {
      title: `Most ${roundNoun[1]} cleared`,
      where: base("company_rounds_cleared > 0"),
      rank: "company_rounds_cleared desc, company_rounds_rejected asc",
      then: "hired desc",
      cols: "company_rounds_cleared, company_rounds_rejected, company_rounds_decided, company_clear_pct, hired, profiles_sent",
      assume: oneRound
        ? `How I ranked: ${roundNoun[1]} cleared at every company, fewer rejected first on a tie; the other company rounds are left out.`
        : `How I ranked: company rounds cleared (tests, assignments and interviews of the company's own process), fewer rounds rejected first on a tie.`,
    },
    "never-selected": {
      title: `Sent to the most companies, never hired`,
      where: base("hired = 0 and profiles_sent > 0"),
      rank: "companies_sent_to desc, profiles_sent desc",
      then: "company_rounds_cleared desc",
      cols: "companies_sent_to, profiles_sent, rejected_profiles, closed_or_on_hold, company_rounds_cleared, hired, internal_score",
      assume: `How I ranked: the number of companies we sent each person to, for people no company has hired yet (some of their profiles may still be in process).`,
    },
    // "job-eligible" only when the question says so: "students … not with any company yet" is everyone in the pool (2026-12-27)
    "never-sent": {
      title: `${eligibleAsked ? "Job-eligible candidates" : "Candidates"}${scoreFloor !== null ? ` with internal score ${scoreFloor}+` : ""} never sent to any company`,
      where: base(`${eligibleAsked ? "job_eligible and " : ""}profiles_sent = 0${scoreFloor !== null ? ` and internal_score >= ${scoreFloor}` : ""}`),
      rank: "internal_score desc nulls last",
      then: "applications desc",
      cols: "internal_score, applications, hired",
      assume: `How I listed them: ${eligibleAsked ? "job-eligible people" : "people in our assessed pool"} with no profile in any company sheet, highest internal score first.`,
    },
    fit: {
      title: `Highest fit scores from our screening tool`,
      where: base("best_fit_score is not null"),
      rank: "best_fit_score desc",
      then: "tool_shortlists desc",
      cols: "best_fit_score, tool_checks, tool_shortlists, hired",
      assume: `How I ranked: the best fit score our screening tool gave each person (0-100, used from December 2026 on).`,
    },
    internal: {
      title: `Top ${k} by internal score (our own Academy score, out of 100)${scoreFloor !== null ? `, ${scoreFloor} or more` : ""}`,
      where: base(`internal_score is not null${scoreFloor !== null ? ` and internal_score >= ${scoreFloor}` : ""}`),
      rank: "internal_score desc",
      then: "hired desc, company_rounds_cleared desc",
      cols: "internal_score, profiles_sent, hired, company_rounds_cleared, company_rounds_decided, company_clear_pct, dsa_offline_cleared",
      assume: `How I ranked: internal score, our own Academy score out of 100 (not a company result), with what companies did beside it.`,
    },
  };
  const d = by[mode];
  // the top k by the mode's keys with every tie at the cut kept (18 people share the top fit score; the AI/ML top 5 is 6), up to
  // 30 rows, and how many more tie beyond that; only the columns the head prints (2026-12-27)
  const rankedSql = (x: RankDef) =>
    `${card}, ranked as (select name, track, ${x.cols}${resume}${mode === "never-sent" ? blockers : ""}${toRoles ? ", (select count(*) from job_matches j where j.uid = card.uid) as open_role_matches" : ""}, rank() over (order by ${x.rank}) as pos from ${from} where ${x.where})
    select *, count(*) over () as in_the_top, least(count(*) over (), 30) as rows_shown, greatest(count(*) over () - 30, 0) as more_tied_left_out, count(*) filter (where hired > 0) over () as hired_in_this_list, ${k} as top_asked from ranked where pos <= ${k} order by pos, ${x.then}, name limit 30`;
  const ours = by["screening-rate"];
  const bothDef: RankDef = {
    title: `High on both: company selection rate and our screening rate`,
    where: base(`company_decisions >= ${MIN_RATE} and reviewed_applications >= ${MIN_OURS}${minSent ? ` and profiles_sent >= ${minSent}` : ""}`),
    rank: "company_selection_pct + our_screening_pct desc",
    then: "company_decisions desc",
    cols: "company_selection_pct, company_yes, company_decisions, company_rounds_cleared, company_rounds_decided, company_clear_pct, our_screening_pct, reviewed_sent, reviewed_applications, hired",
    assume: "",
  };
  // how many people each list stands on, from the same card: the first line of the answer, before the list (2026-12-27)
  // the group's size is named after the group, so the number check reads "28 people in the backend track" against that column
  const pool = `count(*) as ${track ? "people_in_this_track" : year ? "people_in_this_batch" : mentor ? "people_in_this_group" : skill ? "people_whose_resume_mentions_it" : "people_in_scope"}, count(*) filter (where profiles_sent > 0) as people_sent_to_a_company, count(*) filter (where hired > 0) as people_hired, coalesce(sum(hired), 0) as hires_in_all, count(*) filter (where hired > 1) as people_hired_more_than_once, count(*) filter (where company_rounds_cleared > 0) as people_with_a_round_cleared, count(*) filter (where tool_checks > 0) as people_scored_by_our_tool, coalesce(sum(profiles_sent), 0) as profiles_sent_in_all`;
  const whole = track ? ", (select count(*) from people) as pool_people, (select count(track) from people) as people_with_a_track_recorded" : year ? ", (select count(*) from people) as pool_people, (select count(yog) from people) as people_with_a_batch_recorded" : mentor ? ", (select count(*) from people) as pool_people, (select count(mentor) from people) as people_with_a_mentor_recorded" : skill ? ", (select count(*) from people) as pool_people, (select count(distinct d.uid) from documents d where d.doc_type = 'resume' and d.uid in (select uid from people)) as people_with_a_readable_resume" : "";
  const reviewed = `coalesce(sum(reviewed_applications), 0) as reviewed_applications_in_all, coalesce(sum(reviewed_sent), 0) as reviewed_sent_in_all, round(100.0 * sum(reviewed_sent) / nullif(sum(reviewed_applications), 0), 1) as reviewed_sent_pct, count(*) filter (where reviewed_applications > 0) as people_reviewed, count(*) filter (where reviewed_sent > 0) as people_sent_after_review, count(*) filter (where ${ours.where}) as people_with_${MIN_OURS}_or_more_reviewed, (select min(reviewed_on) from reviews where true${atC}) as first_review_on, (select max(reviewed_on) from reviews where true${atC}) as last_review_on, (select count(distinct job_id) from reviews where true${atC}) as jobs_reviewed`;
  const cut = `(select internal_score from card where ${d.where} order by internal_score desc offset ${k - 1} limit 1)`;
  const extra: Partial<Record<RankMode, string>> = {
    // the people the rate is fair on are named by their base, so the number check reads "110 … 3 or more company decisions"
    "company-rate": minSent
      ? `count(*) filter (where profiles_sent >= ${minSent}) as people_with_${minSent}_or_more_profiles_sent, count(*) filter (where profiles_sent >= ${minSent} and hired > 0) as of_them_hired, count(*) filter (where profiles_sent >= ${minSent} and company_rounds_cleared > 0) as of_them_with_a_round_cleared, count(*) filter (where profiles_sent >= ${minSent} and hired = 0 and company_rounds_cleared = 0) as of_them_with_neither, count(*) filter (where ${d.where}) as of_them_with_${MIN_RATE}_or_more_company_decisions`
      : `count(*) filter (where ${d.where}) as people_with_${MIN_RATE}_or_more_company_decisions`,
    "screening-rate": reviewed,
    "both-rates": `${reviewed}, count(*) filter (where ${by["both-rates"].where}) as people_with_${MIN_RATE}_or_more_company_decisions, count(*) filter (where ${bothDef.where}) as people_with_both`,
    rounds: `coalesce(sum(company_rounds_cleared), 0) as company_rounds_cleared_in_all, coalesce(sum(company_rounds_rejected), 0) as company_rounds_rejected_in_all, count(*) filter (where company_rounds_cleared >= ${many}) as people_with_${many}_or_more_rounds_cleared`,
    "never-selected": `count(*) filter (where profiles_sent > 0 and hired = 0) as people_sent_never_hired, count(*) filter (where hired = 0 and companies_sent_to >= 10) as of_them_sent_to_10_or_more_companies, count(*) filter (where profiles_sent > 0 and hired = 0 and company_rounds_cleared = 0) as of_them_with_no_round_cleared`,
    "never-sent": `count(*) filter (where ${d.where}) as people_asked_about, count(*) filter (where profiles_sent = 0) as people_never_sent, count(*) filter (where profiles_sent = 0 and applications > 0) as never_sent_who_applied, count(*) filter (where job_eligible) as job_eligible_people, count(*) filter (where job_eligible and profiles_sent = 0) as job_eligible_never_sent, count(*) filter (where job_eligible and profiles_sent = 0 and applications > 0) as never_sent_who_applied_on_hubspot, count(*) filter (where ${d.where} and not exists (select 1 from job_matches j where j.uid = card.uid)) as of_them_with_no_open_role_match, count(*) filter (where ${d.where} and applications = 0) as of_them_who_never_applied, count(*) filter (where ${d.where} and exists (select 1 from reviews v where v.uid = card.uid and not v.sent)) as of_them_with_a_review_not_sent`,
    fit: `max(best_fit_score) as top_fit_score, count(*) filter (where best_fit_score = (select max(best_fit_score) from card where ${d.where})) as people_at_the_top_fit_score, count(*) filter (where best_fit_score >= 90) as people_with_fit_90_or_more`,
    internal: `max(internal_score) filter (where ${d.where}) as top_internal_score, ${cut} as cut_score, count(*) filter (where ${d.where} and internal_score >= ${cut}) as people_at_or_above_the_cut, count(*) filter (where ${d.where} and internal_score >= ${cut} and hired > 0) as of_them_hired`,
  };
  // who to send next: how many people the list chooses from (not hired yet, and not sent to that company / with an open-role match)
  const chooseFrom = sendTo || toRoles ? `count(*) filter (where ${d.where}) as people_to_choose_from` : "";
  const coverSql = `${card} select ${[pool + whole, extra[mode], chooseFrom].filter(Boolean).join(", ")} from card`;
  // the strongest people no company has hired yet: who to send next is never someone already hired (2026-12-27 review)
  const unhired = (mode === "overall" || mode === "company-results") && !notHired;
  const calls: PlanCall[] = [];
  const roles: string[] = [];
  const add = (role: string, title: string, q2: string) => {
    roles.push(role);
    calls.push(sql(title, q2));
  };
  const where = `${scopeWords ? ` ${scopeWords}` : ""}${c && !sendTo ? ` at ${c}` : ""}${notHired ? ", not hired yet" : ""}`;
  add("list", `${d.title}${where}`, rankedSql(d));
  if (mode === "both-rates") {
    add("ours", `${ours.title}${where}`, rankedSql(ours));
    add("both", `${bothDef.title}${where}`, rankedSql(bothDef));
  }
  // a fixed cut the head counts by ("5 or more rounds", "10 or more companies", "fit 90 or more") is named in the block's
  // title, so the number check reads it as part of the question asked of the data, not as a count (2026-12-27)
  // the same for the rules the one-sentence "How I ranked" states (40 points a hire, 8 a round, fit scores 0-100)
  const coverAlso: Partial<Record<RankMode, string>> = {
    overall: " (combined score: 40 points a hire and 8 a company round cleared, up to 100; a rate once there are 3 or more decisions or 3 or more profiles sent)",
    rounds: `, with the people who cleared ${many} or more ${roundNoun[1]}`,
    "never-selected": ", with the people sent to 10 or more companies",
    fit: ", with the people at a fit score of 90 or more (fit scores run from 0 to 100)",
  };
  add("cover", `How many people the list stands on${coverAlso[mode] ?? ""}${where}`, coverSql);
  if (unhired) add("unhired", `Strongest not hired yet${where}`, `${card} select name, track, ${d.cols} from card where ${d.where} and hired = 0 order by ${d.rank}, ${d.then}, name limit 5`);
  return {
    intent: "list",
    exact: true,
    recipe: "ranking",
    standalone: `${d.title}${where}`,
    meta: { mode, k, minSent, minRate: MIN_RATE, minOurs: MIN_OURS, scope: scopeWords, c: sendTo ? "" : (c ?? ""), notHired, floor: scoreFloor, blocks: roles, skill: skill?.name ?? "", eligible: eligibleAsked, group: groupWords, sendTo: sendTo ? c : "", toRoles, allDates: !!spanOf(question) && !/\b(?:as (?:of|on)|till|until|up ?to) (?:today|now|date)\b/.test(q), ...(mode === "rounds" ? { round: oneRound, roundNoun, many } : {}), ...(payFloor !== null ? { pay: `in roles paying ${payFloor} LPA or more` } : {}) },
    // still one sentence with a pay floor (the rule for "How I ranked")
    assume: payFloor !== null && d.assume ? d.assume.replace(/\.$/, `; only the profiles and company rounds in roles paying ${payFloor} LPA or more count.`) : d.assume,
    notes: [
      mode === "never-sent"
        ? `The people are above your text with what may be holding each back (no readable résumé, no open-role match, our review said not to send, no applications), with counts over all of them: do not list them again. Say in one or two sentences which blocker is most common going by those counts, that these come from our data (nobody recorded a decision not to send them), then 1-2 things to do (for example fix the résumés, or send them to their open-role matches).`
        : `The ranked people are above your text with their numbers and the group sizes: do not list, restate or compare them again. Say in one or two sentences what the list means, then 1-2 things to do (for example who to send next).`,
      `A profile is one person sent to one company's role: profile counts are not companies and not applications.`,
      mode !== "never-sent" && mode !== "never-selected" && !notHired ? `Some listed people are already hired (hired_in_this_list counts them): never suggest sending a hired person to more companies${unhired ? `; for who to send next use the block "Strongest not hired yet"` : ""}.` : "",
      mode === "overall" && /\bevery\b|\ball (?:the |possible )?(?:scenarios?|ways?|dimensions?|measures?|angles?)\b|\bcollectively\b/.test(q) ? `No one leads on every measure: the order is the combined score, and each line shows where the person is strong or weak.` : "",
      mode === "screening-rate" || mode === "both-rates" ? `Our screening rate covers only people with our shortlisting reviews; many hired people have no review, so a missing rate is not a low one.` : "",
    ].filter(Boolean),
    calls,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The first lines of sections 16-21, written by code from the rows (2026-12-26)
// ---------------------------------------------------------------------------------------------------------------------------

type HeadBlock = { id: string; columns: string[]; rows: Array<Record<string, unknown>>; error?: string };
const nv = (v: unknown) => Number(v ?? 0);
const fv = (v: unknown) => nv(v).toLocaleString("en-IN");
const STAGE_WORDS: Record<string, string> = { applied: "still at applied", progressing: "moved ahead", in_process: "waiting or scheduled", rejected: "rejected", no_show: "did not attend or submit", closed: "role closed", hired: "hired", other: "other stages" };
const plural = (n: unknown, one: string, many: string) => (nv(n) === 1 ? one : many);

function applicationsHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const [b1, b2, b3, b4, b5] = blocks;
  if (!b1 || b1.error) return null;
  const during = String(meta.during ?? "");
  // "In December 2026, jobs …", "From 1 to 15 December 2026, jobs …", "Since 1 November 2026, jobs …" (2026-12-26)
  const opener = during.trim() ? cap(during.trim()) : "So far";
  // "applications oct vs nov": each month on its own, from its own block (2026-12-26)
  const bm = meta.paired ? blocks.find((x) => x && !x.error && x.columns.includes("month_applied")) : undefined;
  const byMonth = bm && bm.rows.length ? `Month by month: ${bm.rows.map((x) => `${String(x.month_applied)} **${fv(x.applications)}** (${fv(x.from_assessed_pool)} from our assessed pool)`).join("; ")} [${bm.id}].` : "";
  if (meta.mode === "pool") {
    const r = b1.rows[0];
    const p = b2 && !b2.error ? b2.rows[0] : undefined;
    if (!r) return null;
    const focus = String(meta.focus ?? "both");
    // one opening per ask (2026-12-27 review: every pool question opened with the 43,595 total, which none of them asked for)
    if (focus === "open") {
      const prod = b2 && !b2.error ? b2.rows.filter((x) => nv(x.no_result_yet) > 0) : [];
      return [
        `In HubSpot, **${fv(r.open_from_assessed_pool)}** applications still open${during} (at Applied, moving ahead or waiting) are from **${fv(r.assessed_pool_people_with_open_applications)}** people in our assessed pool, and **${fv(r.open_from_people_outside_the_pool)}** are from people outside the pool, whose product isn't recorded [${b1.id}].`,
        prod.length && b2 ? `Profiles we sent that have no final result yet, by product: ${prod.map((x) => `${productWords(x.product)} ${fv(x.no_result_yet)}`).join(", ")} [${b2.id}].` : "",
      ].filter(Boolean).join("\n\n");
    }
    if (focus === "reach" && p)
      return [
        `**${fv(p.assessed_pool_people)}** people are in our assessed pool; **${fv(p.applied_at_least_once)}** of them (${String(p.applied_pct ?? 0)}%) applied at least once${during} and **${fv(p.not_applied_yet)}** have not [${b2.id}].`,
        `They made **${fv(r.from_assessed_pool)}** applications${during} [${b1.id}].`,
      ].join("\n\n");
    if (focus === "non" && p) {
      const sentNon = blocks[2] && !blocks[2].error ? blocks[2].rows[0] : undefined;
      return [
        `We know of **${fv(p.academy_non_assessed_people_known)}** Academy non-assessed learners, but how many of them applied can't be counted: HubSpot identifies only people in our assessed pool [${b2.id}].`,
        `The **${fv(r.from_people_outside_the_pool)}** applications${during} from people outside the assessed pool include theirs, but can't be tied to anyone, so their number is unknown, not zero [${b1.id}].`,
        sentNon && nv(sentNon.profiles_sent) ? `What is known: we sent **${fv(sentNon.profiles_sent)}** Academy non-assessed profiles to companies, and **${fv(sentNon.hired)}** were hired [${blocks[2].id}].` : "",
      ].filter(Boolean).join("\n\n");
    }
    return [
      `${opener}, **${fv(r.assessed_pool_people_who_applied)}** people from our assessed pool made **${fv(r.from_assessed_pool)}** of the **${fv(r.applications)}** applications in HubSpot (${String(r.pct_from_assessed_pool ?? 0)}%) [${b1.id}].`,
      `The other **${fv(r.from_people_outside_the_pool)}** came from people outside the pool, whom HubSpot doesn't identify: how many of them are Academy non-assessed learners is unknown, not zero [${b1.id}].`,
      p ? `We know of ${fv(p.academy_non_assessed_people_known)} Academy non-assessed people, but their applications can't be matched to them [${b2.id}].` : "",
    ].filter(Boolean).join("\n\n");
  }
  if (meta.mode === "open-unsent") {
    const t = b2 && !b2.error ? b2.rows[0] : undefined;
    const top = b1.rows.filter((x) => nv(x.applications) > 0).slice(0, 10);
    if (!b1.rows.length) return `Every open role${String(meta.paying ?? "")} has at least one Academy profile sent [${b1.id}${t ? `, ${b2.id}` : ""}].`;
    return [
      t ? `**${fv(t.open_roles_with_no_profile_sent)}** of the ${fv(t.open_roles)} open roles${String(meta.paying ?? "")} have no Academy profile sent yet (none in the CRPs master's count and none in their company sheet) [${b2.id}].` : "",
      top.length
        ? [`**Most applicants first** (every application${during}; in brackets, from our assessed pool) [${b1.id}]:`, ...top.map((x) => `- ${String(x.company)}, ${String(x.role ?? "role not named")}: ${fv(x.applications)} (${fv(x.from_assessed_pool)})${nv(x.profiles_from_any_product_in_the_company_sheets) ? `; ${fv(x.profiles_from_any_product_in_the_company_sheets)} profiles from other products are in ${poss(String(x.company))} sheets (all its roles)` : ""}`)].join("\n")
        : `None of them has an application in HubSpot${during} [${b1.id}].`,
    ].filter(Boolean).join("\n\n");
  }
  if (meta.mode === "company") {
    const cos = String(meta.cos ?? "");
    // blocks by role; a plan made before the roles were listed has apps, stage, sends, then the optional ones (2026-12-27)
    const get = blockGetter(meta, blocks, ["apps", "stage", "statuses"]);
    const apps = get("apps") ?? b1;
    const out: string[] = [];
    // "are the rest duplicates?": the answer first, in one sentence with its numbers (2026-12-27 review: it came fourth); one
    // company has these blocks whatever was asked, and then the posts come after the applications (2026-12-27, v-n030)
    const dupB = get("dup");
    // one company's apps block holds rows by kind (total, stage, hubspot, post: one read of job_applications); 2-3 companies
    // have the company rows there and the stages and posts in blocks of their own
    const kinded = apps.rows.some((x) => x.kind !== undefined && x.kind !== null);
    const ofKind = (k: string) => apps.rows.filter((x) => x.kind === k);
    const coRows = kinded ? ofKind("total") : apps.rows;
    const rolesOwn = get("roles");
    const rolesB: HeadBlock | undefined = rolesOwn ?? (kinded ? { ...apps, rows: ofKind("post").map((x) => ({ ...x, role: x.label })) } : undefined);
    const stageOwn = get("stage");
    const stage: HeadBlock | undefined = stageOwn ?? (kinded ? { ...apps, rows: ofKind("stage").map((x) => ({ ...x, stage: x.label })) } : undefined);
    const hub: Array<Record<string, unknown>> = kinded ? ofKind("hubspot").map((x) => ({ ...x, hubspot_stage: x.label })) : [];
    // "and **56** applied to all three": only when the pool's posts are all the company's posts (two columns equal)
    const everyPost = (d: Record<string, unknown>, r0: Record<string, unknown> | undefined) =>
      r0 && nv(r0.job_posts) >= 3 && nv(d.posts_with_pool_applicants) === nv(r0.job_posts) && nv(d.applied_to_every_post) ? `, and **${fv(d.applied_to_every_post)}** applied to all ${numberWord(nv(r0.job_posts))}` : "";
    const postsLine: Record<string, string> = {};
    for (const d of dupB?.rows ?? []) {
      const co = String(d.company);
      const many = nv(d.applied_to_more_than_one_post);
      const twice = nv(d.applied_twice_to_one_post);
      // the number of posts comes from the role rows (a SQL window column); without them the sentence leaves it out
      const r0 = rolesB?.rows.find((y) => String(y.company) === co);
      const posts = r0 && r0.job_posts !== undefined && r0.job_posts !== null ? `**${fv(r0.job_posts)}** job ${plural(r0.job_posts, "post", "posts")}` : "";
      const sum = `which makes **${fv(d.pool_applications)}** applications from **${fv(d.pool_people)}** people [${dupB!.id}]`;
      // after a long sentence the total is a sentence of its own: "...which makes 233 applications from 97 people; nobody
      // applied twice" put 97 next to "twice" (0), too far from the company's name to count as its row (2026-12-27, v-n028)
      const sumOwn = `That makes **${fv(d.pool_applications)}** applications from **${fv(d.pool_people)}** people [${dupB!.id}].`;
      // two posts: "applied to both" says plainly why there are more applications than people
      const which = !posts ? `more than one post at ${co}` : nv(r0!.job_posts) === 2 ? "both" : "more than one of them";
      if (!meta.dup) {
        // not asked: one sentence after the applications, when someone applied to more than one post. The company's name sits
        // next to the count: "51 of the 95 pool people who applied" bound 51 to "pool" (95) in the number check (2026-12-27)
        if (many && posts) postsLine[co] = `At ${co}, **${fv(many)}** of the **${fv(d.pool_people)}** pool people applied to ${nv(r0!.job_posts) === 2 ? "both of its" : "more than one of its"} ${posts}${everyPost(d, r0)} [${dupB!.id}].`;
        continue;
      }
      if (many && !twice) out.push(`They aren't duplicates: ${posts ? `${co} had ${posts}, and ` : ""}**${fv(many)}** of the ${fv(d.pool_people)} pool people applied to ${which}${everyPost(d, r0)}; nobody applied twice to the same post [${dupB!.id}]. ${sumOwn}`);
      else if (twice) out.push(`${posts ? `${co} had ${posts}: ` : `At ${co}, `}**${fv(twice)}** of the ${fv(d.pool_people)} pool people applied more than once to the same post (repeat applications in HubSpot) and ${fv(many)} applied to more than one post${everyPost(d, r0)} [${dupB!.id}]. ${sumOwn}`);
      else out.push(`There are no repeats: each of the **${fv(d.pool_people)}** pool people applied once to ${co}, ${sum}.`);
    }
    if (!coRows.length) out.push(`No application to ${cos} is recorded in HubSpot${during} [${apps.id}].`);
    for (const x of coRows) {
      const co = String(x.company);
      out.push(
        `**${co}** received **${fv(x.applications)}** applications${during} [${apps.id}]: ${fv(x.from_assessed_pool)} from ${fv(x.assessed_pool_people)} ${plural(x.assessed_pool_people, "person", "people")} in our assessed pool, and ${fv(x.from_people_outside_the_pool)} from people outside the pool, whose names HubSpot doesn't give us.`,
      );
      // which of the pool's applicants we actually sent (2026-12-27, v-r14: 12 of the 176). "applicants", not "people who
      // applied": the HubSpot stage "Applied" is a label of this block, and "95 ... who applied" read as 95 applications
      if (x.pool_applicants_sent !== undefined && x.pool_applicants_sent !== null && nv(x.assessed_pool_people))
        out.push(`We sent **${fv(x.pool_applicants_sent)}** of these ${fv(x.assessed_pool_people)} assessed-pool applicants to ${co} [${apps.id}].`);
      if (postsLine[co]) out.push(postsLine[co]);
      const st = (stage?.rows ?? []).filter((y) => String(y.company) === co).map((y) => `${STAGE_WORDS[String(y.stage)] ?? String(y.stage)} ${fv(y.applications)}`);
      // HubSpot's own stage names ("Resume Screening Round Rejected"), for one company (2026-12-27, v-r14 / v-n033); the
      // grouped line only when it is shorter than HubSpot's own ("still at applied 833" next to "Applied" 833 said it twice)
      const hubCo = hub.filter((y) => String(y.company) === co);
      const hl = hubspotStagesLine(hubCo, apps.id);
      if (st.length && stage && !(hl && hubCo.length <= st.length)) out.push(`Where those applications stand: ${st.join(", ")} [${stage.id}].`);
      if (hl) out.push(`By HubSpot stage: ${hl}`);
    }
    // asked after "did the people our matching tool found apply?": those people next to everyone (2026-12-27)
    const mt = get("matches")?.rows[0];
    // "of the matched people" next to the count: "2 applied and 0 were sent" read 2 as the sent count ("applied" is too common a
    // word to bind) (2026-12-27, v-n099)
    if (mt && get("matches")) out.push(nv(mt.people_matched) ? `Our matching tool suggests **${fv(mt.people_matched)}** people for ${cos}: **${fv(mt.matched_and_applied)}** of the matched people applied, and ${fv(mt.matched_and_sent)} ${plural(mt.matched_and_sent, "was", "were")} sent [${get("matches")!.id}].` : `Our matching tool suggests no one for ${cos} [${get("matches")!.id}].`);
    const byRole = rolesB;
    if (byRole && byRole.rows.length) out.push(`**By job post** (applications; in brackets, from our assessed pool): ${byRole.rows.map((y) => `${String(y.role ?? "role not named")} ${fv(y.applications)} (${fv(y.from_assessed_pool)})`).join("; ")} [${byRole.id}].`);
    // what we sent, for each company asked about, also one with no application (2026-12-27)
    const funnel = get("funnel");
    const crp = get("crp");
    for (const co of cos.split(", ").filter(Boolean)) {
      const lines = sentLines(co, funnel, get("statuses"), crp, during, undefined, "", get("tabs"));
      if (lines.length) out.push(sentParagraphs(lines));
    }
    // "how many cleared résumé screening": from the sheets when they record the round, else said not to be recorded
    const screen = get("screen");
    if (screen) {
      for (const co of cos.split(", ").filter(Boolean)) {
        const x = screen.rows.find((y) => String(y.company) === co);
        const sheet = (funnel?.rows ?? []).some((y) => String(y.company) === co);
        if (x && nv(x.all_products_reached))
          out.push(`Résumé screening at ${co} (from its sheet, each role's round once): ${nv(x.academy_assessed_reached) ? `Academy assessed ${fv(x.academy_assessed_cleared)} cleared and ${fv(x.academy_assessed_rejected)} rejected of ${fv(x.academy_assessed_reached)}; ` : ""}every product ${fv(x.all_products_cleared)} cleared and ${fv(x.all_products_rejected)} rejected of ${fv(x.all_products_reached)}${nv(x.all_products_waiting) ? `, ${fv(x.all_products_waiting)} waiting` : ""} [${screen.id}].`);
        else out.push(`How many cleared résumé screening at ${co} isn't recorded: ${sheet ? "its sheet has no résumé-screening round" : "its company sheet isn't connected"} [${screen.id}].`);
      }
    }
    // our own tool's check, named as ours (it is not the company's résumé screening)
    const tool = toolRunsLine(cos, get("tool"));
    if (tool) out.push(tool);
    return out.join("\n\n");
  }
  if (meta.mode === "crp") {
    const t = b2 && !b2.error ? b2.rows[0] : undefined;
    const label = String(meta.label ?? "");
    if (!b1.rows.length) return `No company is in the CRPs master for ${label} [${b1.id}].`;
    // the direct answer first, every number from a SQL column (2026-12-26 review: the total, the pool share and "4 companies
    // have none" were never said, and for "which have the fewest" that zero count IS the answer)
    const lead: string[] = [];
    if (t) {
      const cite = `[${b1.id}, ${b2.id}]`;
      const zero = b1.rows.filter((x) => !nv(x.applications)).map((x) => String(x.company));
      const roles = `the ${fv(t.roles)} roles${crpLinesNote(t, t.roles)} of the ${fv(t.companies)} ${label} companies`;
      const pool = t.from_assessed_pool !== undefined && t.from_assessed_pool !== null ? `, **${fv(t.from_assessed_pool)}** of them from our assessed pool` : "";
      // the zero count only from its own column: a count made here from the rows would be a number no SQL gave
      const none =
        t.companies_with_no_applications === undefined || t.companies_with_no_applications === null
          ? ""
          : nv(t.companies_with_no_applications)
            ? `**${fv(t.companies_with_no_applications)}** of the ${fv(t.companies)} ${label} companies have no applications yet for their ${label} roles: ${zero.join(", ")} ${cite}.`
            : `Every one of the ${fv(t.companies)} ${label} companies has at least one application to its ${label} roles ${cite}.`;
      const first =
        meta.dir === "asc"
          ? [none, `In all, ${roles} got **${fv(t.applications)}** applications${pool} ${cite}.`]
          : [`**${String(b1.rows[0].company)}** got the most applications to its ${label} roles: **${fv(b1.rows[0].applications)}**; ${roles} got **${fv(t.applications)}** in all${pool} ${cite}.`, none];
      lead.push(...first.filter(Boolean), "");
    }
    // a day-level period ("1-15 Dec") over the month-only CRPs master: say once that whole months were counted (2026-12-26)
    if (meta.crpNote) lead.push(String(meta.crpNote), "");
    const head = `**${label} companies, by applications received** (every application to their roles, by anyone; in brackets, from our assessed pool; ${meta.dir === "asc" ? "fewest" : "most"} first) [${b1.id}]:`;
    return [...lead, head, ...b1.rows.map((x) => `- ${String(x.company)}${nv(x.roles) > 1 ? ` (${fv(x.roles)} roles)` : ""}: ${fv(x.applications)}${nv(x.applications) ? ` (${fv(x.from_assessed_pool)})` : ""}`)].join("\n");
  }
  // list and totals: blocks by role; a plan made before the roles were listed has totals, list, sends, stage (2026-12-27)
  const get = blockGetter(meta, blocks, ["totals", "list", "sentBy", "stage"]);
  const tb = get("totals") ?? b1;
  const t = tb.rows[0];
  const stageB = meta.stage ? get("stage") : undefined;
  const byStage = stageB && stageB.rows.length ? `By stage (in brackets, from our assessed pool): ${stageB.rows.map((x) => `${STAGE_WORDS[String(x.stage)] ?? String(x.stage)} ${fv(x.applications)} (${fv(x.from_assessed_pool)})`).join(", ")} [${stageB.id}].` : "";
  if (meta.mode === "list") {
    const lb = get("list");
    const rows = lb?.rows ?? [];
    const sentBy = new Map((get("sentBy")?.rows ?? []).map((x) => [String(x.company), nv(x.profiles_sent)]));
    const show = meta.all || rows.length <= 12 ? rows : rows.slice(0, 10);
    const out: string[] = [];
    // a floor asked ("which companies have at least 5 applications"): how many companies are over it, first (2026-12-27); the
    // floor itself is a column of the totals, the count a window of the list
    const floored = !!meta.appFloor && !!t && t.application_floor !== undefined;
    if (floored) {
      const floor = meta.appOp === ">" ? `more than ${fv(t.application_floor)}` : `${fv(t.application_floor)} or more`;
      if (!rows.length) out.push(`No company got ${floor} applications${during} [${tb.id}].`);
      else out.push(`**${fv(rows[0].companies_over_the_floor)}** ${plural(rows[0].companies_over_the_floor, "company", "companies")} got ${floor} applications${during} [${lb!.id}] [${tb.id}].`);
    }
    // the answer first: the total and how many companies, then the company (or the tie) at the top of the order asked; the
    // list came first and the total last (2026-12-27 review)
    if (t) out.push(`In all${during}: **${fv(t.applications)}** applications to **${fv(t.companies)}** companies; ${fv(t.from_assessed_pool)} of them from ${fv(t.assessed_pool_people)} people in our assessed pool [${tb.id}].`);
    const first = rows[0];
    if (first && lb) {
      const tie = rows.filter((x) => nv(x.applications) === nv(first.applications));
      const who = tie.slice(0, 5).map((x) => `**${String(x.company)}**`);
      out.push(`${who.length > 1 ? `${who.slice(0, -1).join(", ")} and ${who[who.length - 1]}` : who[0]}${tie.length > 5 ? " and others" : ""} got the ${meta.dir === "asc" ? "fewest" : "most"}: **${fv(first.applications)}**${tie.length > 1 ? " each" : ` (${fv(first.from_assessed_pool)} from our assessed pool)`} [${lb.id}].`);
      if (meta.dir === "asc" && first.most_applications_company) out.push(`The most: **${String(first.most_applications_company)}** with ${fv(first.most_applications)} [${lb.id}].`);
      if (meta.sendTop) {
        const lines = sentLines(String(first.company), get("funnel"), get("statuses"), get("crp"), during, get("crpPeriod"), String(meta.crpLabel ?? ""));
        if (lines.length) out.push(sentParagraphs(lines));
      }
    }
    // (no company over the floor: no empty list under a heading)
    if (show.length || !floored) out.push("", `**Applications${during}, by company** (${meta.dir === "asc" ? "fewest" : "most"} first; every application by anyone, in brackets from our assessed pool) [${lb?.id ?? tb.id}]:`);
    for (const x of show) {
      const s = sentBy.get(String(x.company)) ?? 0;
      out.push(`- ${String(x.company)}: ${fv(x.applications)} (${fv(x.from_assessed_pool)})${s ? `; we sent ${fv(s)}` : ""}`);
    }
    if (show.length < rows.length) out.push("The full list is in the table below.");
    if (byStage) out.push(byStage);
    if (byMonth) out.push(byMonth);
    return out.join("\n");
  }
  // totals
  if (!t) return null;
  const top = (get("list")?.rows ?? []).slice(0, 3);
  const lines: string[] = [];
  // "how many are still at the applied stage": that stage first, every number from a column (2026-12-27: it came third)
  const asked = String(meta.stageAsked ?? "");
  const row = asked && stageB ? stageB.rows.find((x) => String(x.stage) === asked) : undefined;
  if (row && stageB && asked === "applied")
    // the number moved on in a sentence of its own: next to "Applied" the number checker reads it as that stage's count
    lines.push(`${opener}, **${fv(row.applications)}** of the **${fv(t.applications)}** applications are still at Applied [${stageB.id}, ${tb.id}]. Only **${fv(t.past_applied)}** have moved past that stage [${tb.id}].`);
  else if (row && stageB) lines.push(`${opener}, **${fv(row.applications)}** of the **${fv(t.applications)}** applications were ${STAGE_WORDS[asked] ?? asked} (${fv(row.from_assessed_pool)} of them from our assessed pool) [${stageB.id}, ${tb.id}].`);
  lines.push(`${row ? "In all" : opener}, jobs received **${fv(t.applications)}** applications in HubSpot${row ? during : ""} [${tb.id}]: ${fv(t.from_assessed_pool)} from ${fv(t.assessed_pool_people)} people in our assessed pool (${String(t.pct_from_assessed_pool ?? 0)}%), and ${fv(t.from_people_outside_the_pool)} from people outside the pool (counted, not identified).`);
  if (top.length) lines.push(`Most applications: ${top.map((x) => `${String(x.company)} ${fv(x.applications)}`).join(", ")} [${get("list")!.id}].`);
  if (byStage) lines.push(byStage);
  if (byMonth) lines.push(byMonth);
  return lines.join("\n");
}

/** "(42 CRP lines: some roles are listed twice)" when the CRPs master has more lines than roles; the roles are counted once. */
const crpLinesNote = (t: Record<string, unknown>, roles: unknown) => (nv(t.crp_lines) > nv(roles) ? ` (${fv(t.crp_lines)} CRP lines: some roles are listed twice)` : "");

function monthFunnelHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const [b1, b2, , b4] = blocks;
  const r = b1?.rows[0];
  if (!r || b1.error) return null;
  const label = String(meta.label ?? "");
  // any period, not only a month (2026-12-26): "in December 2026" as before, "from 1 to 15 December 2026", "since 1 November 2026"
  const month = meta.month !== false;
  const inP = String(meta.during || `in ${label}`);
  const out: string[] = [];
  const reached = `${fv(r.people_sent_who_reached_an_interview)} ${plural(r.people_sent_who_reached_an_interview, "person", "people")} (${fv(r.profiles_that_reached_an_interview)} ${plural(r.profiles_that_reached_an_interview, "profile", "profiles")}) reached a company interview so far`;
  if (meta.focus === "funnel") {
    // each step is that month's own count (2026-12-26 review: the interviews step was missing, and "7 of them" were profiles)
    out.push(
      `**${month ? `${label} funnel` : `Funnel ${inP}`}** (each step counts what happened in that ${month ? "month" : "period"}, not one group of people moving down) [${b1.id}]:`,
      `- Applied: **${fv(r.applications)}** applications; ${fv(r.applications_from_assessed_pool)} of them by ${fv(r.pool_people_who_applied)} people in our assessed pool`,
      `- Sent: **${fv(r.profiles_sent)}** profiles (${fv(r.people_sent)} people) to ${fv(r.companies_sent_to)} companies`,
      `- Company interviews held: **${fv(r.people_with_a_company_interview_in_the_month)}** of our people, in ${fv(r.company_interview_rounds_in_the_month)} rounds`,
      `- Hired ${inP}: **${fv(r.hired_in_the_month)}** (sent in any month)`,
      "",
      `Following only the ${fv(r.profiles_sent)} profiles sent ${inP}: ${reached} [${b1.id}].`,
    );
  } else if (meta.focus === "sent") {
    out.push(`**${fv(r.profiles_sent)}** profiles sent ${inP} (${fv(r.people_sent)} people), to ${fv(r.companies_sent_to)} companies; ${reached} [${b1.id}].`);
  } else {
    out.push(
      `**${month ? label : cap(label)} at a glance** [${b1.id}]:`,
      `- Companies taken on${month ? "" : ` ${String(meta.crpDuring ?? "")}`}: **${fv(r.companies_taken_on)}**, with ${fv(r.roles_taken_on)} roles${crpLinesNote(r, r.roles_taken_on)}`,
      `- Applications: **${fv(r.applications)}**, ${fv(r.applications_from_assessed_pool)} of them from our assessed pool`,
      `- Profiles we sent: **${fv(r.profiles_sent)}** (${fv(r.people_sent)} people), to ${fv(r.companies_sent_to)} companies; ${fv(r.profiles_that_reached_an_interview)} of them reached a company interview so far`,
      `- Hired ${inP}: **${fv(r.hired_in_the_month)}** (sent in any month)`,
    );
    if (meta.crpNote) out.push(String(meta.crpNote));
  }
  // a day-level period: the send days that are estimates and the hires with only a month, each said once with its own count
  if (meta.exact && nv(r.send_days_estimated))
    out.push(`For **${fv(r.send_days_estimated)}** of these profiles the send day is an estimate (the profile was already in the company's sheet when we first read it), so their real send days are not known [${b1.id}].`);
  if (meta.exact && nv(r.hires_with_only_a_month))
    out.push(`**${fv(r.hires_with_only_a_month)}** ${plural(r.hires_with_only_a_month, "hire", "hires")} in ${String(meta.undatedMonths ?? "")} ${nv(r.hires_with_only_a_month) === 1 ? "has" : "have"} only the month recorded, not the day (hire days are kept from late November 2026), so ${nv(r.hires_with_only_a_month) === 1 ? "it is" : "they are"} not counted [${b1.id}].`);
  const s = b4 && !b4.error ? b4.rows[0] : undefined;
  if (s && nv(s.profiles)) {
    // the groups add up to 100%; the rejections are one group, split by round from the stage rows
    const rej = (b2 && !b2.error ? b2.rows : []).filter((x) => /^rejected at /.test(String(x.outcome ?? "")));
    out.push("", `**Where the ${fv(s.profiles)} profiles sent ${inP} stand now** (these add up to 100%) [${b4.id}]:`, ...standingLines(s));
    // the split by round on a line of its own, each count next to its round's own words ("2 rejected at technical round 1"),
    // so the number check binds every count to its round and never the rejected total to a round
    if (rej.length) out.push(`Rejected, by round: ${rej.map((x) => `${fv(x.profiles)} ${String(x.outcome)} (${String(x.pct)}%)`).join(", ")} [${b2!.id}].`);
  } else if (b2 && !b2.error && b2.rows.length) {
    out.push("", `**Where the ${fv(r.profiles_sent)} profiles sent ${inP} stand now** (these add up to 100%) [${b2.id}]:`);
    for (const x of b2.rows) out.push(`- ${String(x.outcome)}: ${fv(x.profiles)} (${String(x.pct)}%)`);
  }
  return out.join("\n");
}

function sentByCompanyHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const [b1, b2, b3] = blocks;
  const t = b1?.rows[0];
  if (!t || b1.error) return null;
  const label = String(meta.label ?? "");
  // "in December 2026" as before, or any period's own words ("from 1 to 15 December 2026", 2026-12-26)
  const inP = String(meta.during || `in ${label}`);
  if (!nv(t.profiles_sent)) return `No profile from our pool first appeared in a company's sheet ${inP} [${b1.id}].`;
  const rows = b2 && !b2.error ? b2.rows : [];
  const order = meta.dir === "asc" ? "fewest" : "most";
  const top = rows.slice(0, 5).map((x) => `${String(x.company)} ${fv(x.profiles_sent)}`).join(", ");
  // the total and where most went first; then what the month means, since about a quarter of December's dates are estimates (2026-12-26)
  const out = [`${cap(inP)} we sent **${fv(t.profiles_sent)}** profiles (${fv(t.people)} people) to **${fv(t.companies)}** companies [${b1.id}]${top ? `; the ${order} went to ${top} [${b2!.id}]` : ""}.`];
  // the estimate can fall either side of the real day (a sheet first read later, or a résumé's own date), so no direction is said
  const allEstimated = nv(t.send_dates_estimated) === nv(t.profiles_sent);
  // a day-level period ("1-15 Dec") counts a profile by its day, not its month (2026-12-26)
  const counts = meta.exact ? "A profile counts on" : "A profile's month is";
  if (nv(t.send_dates_estimated))
    out.push(
      allEstimated
        ? `${counts} the day it first appeared in the company's sheet: all **${fv(t.profiles_sent)}** were already in the sheets the first time we read them, so every one of these days is an estimate and the real send days are not known [${b1.id}].`
        : `${counts} the day it first appeared in the company's sheet: for **${fv(t.send_dates_estimated)}** of the ${fv(t.profiles_sent)} that day is an estimate, because the profile was already in the sheet the first time we read it, so their real send days are not known [${b1.id}].`,
    );
  if (rows.length) {
    out.push("", `**Companies, by profiles sent ${inP}** (${order} first) [${b2!.id}]:`);
    for (const x of rows.slice(0, 25)) {
      const who = nv(x.people) !== nv(x.profiles_sent) ? ` (${fv(x.people)} people)` : "";
      const est = !allEstimated && nv(x.send_dates_estimated) ? `; ${fv(x.send_dates_estimated)} with an estimated date, first seen ${String(x.first_seen_on ?? "")}` : "";
      out.push(`- ${String(x.company)}: ${fv(x.profiles_sent)}${who}${est}`);
    }
  }
  // the same groups as the month's funnel, after the list that answers the question
  const s = b3 && !b3.error ? b3.rows[0] : undefined;
  if (s && nv(s.profiles)) out.push("", `**Where the ${fv(s.profiles)} profiles sent ${inP} stand now** (these add up to 100%) [${b3.id}]:`, ...standingLines(s));
  return out.join("\n");
}

/** "A, B and C" */
const andList = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/**
 * The placements answer, the specific ask first (2026-12-26 review): the best selection rate, the latest hire, the rate, the
 * companies with more than one hire, month against month, a named batch or track, the top track or mentor, then the counts.
 * A blank track, mentor or batch is missing data: it is said, after the named groups, and never leads or wins.
 */
function placementsHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  // each block by its role; a plan made before the roles were listed has its first four in this order
  const roles = Array.isArray(meta.blocks) ? (meta.blocks as string[]) : ["totals", "group", "people", meta.groupRate ? "groupRate" : "rate"];
  const get = (role: string): HeadBlock | undefined => {
    const b = roles.includes(role) ? blocks[roles.indexOf(role)] : undefined;
    return b && !b.error ? b : undefined;
  };
  const b1 = get("totals");
  const t = b1?.rows[0];
  if (!b1 || !t) return null;
  const by = String(meta.by ?? "company");
  const dim = by === "yog" ? "batch" : byName(by);
  const dims = DIM_PLURAL[dim] ?? `${dim}s`;
  const when = String(meta.when ?? "");
  const month = String(meta.month ?? "");
  // a batch cut is part of the scope of every sentence: "placements of the 2026 batch" (2026-12-27)
  const batch = meta.batch as { year: number; words: string; cut: boolean } | null | undefined;
  const scope = `${batch?.cut ? ` of the ${batch.words}` : ""}${meta.mentor ? ` of ${String(meta.mentor)}'s people` : ""}${meta.c ? ` at ${String(meta.c)}` : ""}`;
  const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "" || /^\(?not recorded\)?$/i.test(String(v).trim());
  const day = (v: unknown) => {
    const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "");
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(`${s.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "";
  };
  const job = (p: Record<string, unknown>) => `${String(p.company)}${p.role ? ` (${String(p.role)})` : ""}`;
  const hiredWhen = (p: Record<string, unknown>) => (day(p.hired_on) ? ` on ${day(p.hired_on)}` : p.hired_month ? ` in ${ymLabel(p.hired_month)}` : "");
  const cos = (n: unknown) => `${fv(n)} ${plural(n, "company", "companies")}`;
  // with one company named, "hired by 1 company" says it twice (2026-12-26 probe)
  const totalLine = `**${fv(t.placements)}** ${plural(t.placements, "placement", "placements")}${scope}${when || " so far"}: ${fv(t.people_hired)} ${plural(t.people_hired, "person", "people")} hired${meta.c ? "" : ` by ${cos(t.companies)}`} [${b1.id}].`;
  const pb = get("people");
  const people = pb?.rows ?? [];
  const grp = get("group");
  const key = grp?.columns[0] ?? "";
  // a track / mentor / batch group is counted over every profile sent (2026-12-27), so it can hold groups with no hire: those are
  // named only when the least is asked (or in their own sentence), never in "the most" or a list of hires
  const allNamed = grp ? grp.rows.filter((x) => !blank(x[key])) : [];
  const named = meta.least ? allNamed : allNamed.filter((x) => nv(x.placements) > 0);
  const unnamed = grp?.rows.find((x) => blank(x[key]));
  const rp = get("repeat");
  const repeatLines = rp?.rows.length ? rp.rows.map((x) => `**${String(x.name)}** was hired ${fv(x.hires)} times: ${String(x.hired_at)} [${rp.id}].`) : [];
  const notOver = meta.current && day(t.data_up_to) ? `${String(meta.current)} is not over yet: the latest change in the company sheets is from ${day(t.data_up_to)} [${b1.id}].` : "";
  // one mentor's pool is that mentor's people, not the whole pool (2026-12-26 probe); a batch's pool is that batch's people
  const poolPart = t.placed_pct_of_pool !== undefined ? `**${String(t.placed_pct_of_pool)}%** of ${meta.mentor ? `${String(meta.mentor)}'s` : "the"} **${fv(t.pool_people)}** ${meta.mentor ? "people " : batch?.cut ? `people of the ${batch.words} ` : ""}in our pool and ` : "";
  const out: string[] = [];

  // 1. "which companies / which mentor has the best selection rate": the best named group first, the blank group last
  const gr = meta.groupRate ? get("groupRate") : undefined;
  if (gr) {
    const k = gr.columns[0];
    const name = k === "month_sent" ? "month sent" : dim;
    const names = DIM_PLURAL[name] ?? `${name}s`;
    const min = String(meta.minSent ?? MIN_BASE);
    const lab = (x: Record<string, unknown>) => (k === "month_sent" ? ymLabel(x[k]) : String(x[k]));
    const pct = (x: Record<string, unknown>) => `${String(x.placed_pct_of_profiles_sent ?? 0)}%`;
    const rows = gr.rows.filter((x) => !blank(x[k]));
    const none = gr.rows.find((x) => blank(x[k]));
    if (!rows.length) return `No ${name} has ${min} or more profiles sent yet [${gr.id}].`;
    const best = rows[0];
    const tied = rows.filter((x) => String(x.placed_pct_of_profiles_sent) === String(best.placed_pct_of_profiles_sent));
    if (!nv(best.placements)) out.push(`None of the ${names} with ${min} or more profiles sent has a placement yet [${gr.id}].`);
    else if (tied.length > 1) out.push(`${andList(tied.map((x) => `**${lab(x)}**`))} share the best selection rate, **${pct(best)}**: ${tied.map((x) => `${lab(x)} ${fv(x.placements)} of ${fv(x.profiles_sent)} profiles sent`).join(", ")} [${gr.id}].`);
    else out.push(`**${lab(best)}** has the best selection rate: **${fv(best.placements)}** of the **${fv(best.profiles_sent)}** profiles sent ${nv(best.placements) === 1 ? "was" : "were"} hired (**${pct(best)}**) [${gr.id}].`);
    const sb = get("rateSummary");
    const s = sb?.rows[0];
    const sCol = sb?.columns.find((col) => /_with_\d+_or_more_sent$/.test(col));
    if (s && sCol) out.push(`Of the **${fv(s[sCol])}** ${plural(s[sCol], name, names)} with ${min} or more profiles sent, **${fv(s.of_them_with_a_hire)}** ${nv(s.of_them_with_a_hire) === 1 ? "has" : "have"} at least one hire and ${fv(s.of_them_with_no_hire)} ${nv(s.of_them_with_no_hire) === 1 ? "has" : "have"} none yet [${sb!.id}].`);
    // a handful of placements decides the order between mentors or tracks: say what it rests on
    const rec = t[`placements_with_${by}_recorded`];
    if (rec !== undefined && by !== "company") out.push(`These rates rest on the **${fv(rec)}** placements with a ${name} recorded, so one hire more or less can change the order [${b1.id}].`);
    const list = rows.length <= 8 || !s ? rows : rows.filter((x) => nv(x.placements) > 0);
    const line = (x: Record<string, unknown>) => `- ${lab(x)}: ${fv(x.placements)} of ${fv(x.profiles_sent)} (${pct(x)})${x.people_sent !== undefined ? `; people: ${fv(x.people_hired)} of ${fv(x.people_sent)} hired` : ""}`;
    out.push("", `**Selection rate by ${name}** (placements out of profiles sent; ${min} or more sent; best first) [${gr.id}]:`, ...list.slice(0, 15).map(line));
    if (list.length < rows.length && s) out.push(`- The other ${names} with ${min} or more sent have no hire yet (${fv(s.of_them_with_no_hire)} in all) [${sb!.id}]`);
    if (none) out.push(`- No ${name} recorded: ${fv(none.placements)} of ${fv(none.profiles_sent)} (${pct(none)}); missing data, not a ${name} [${gr.id}]`);
    out.push("", `In all: **${fv(t.placements)}** placements${scope}${when || " so far"}, ${fv(t.people_hired)} people hired by ${cos(t.companies)} [${b1.id}].`);
    return out.join("\n");
  }

  // 2. "who got placed most recently": the person, the day, when we sent them, then the two before. 2b. "first placement of
  // december": the same, earliest first (2026-12-27, v-n006). The day is named only when every hire of that month has one (or
  // the month has one hire); else the month's hires are named together and the order inside the month is said to be unknown.
  const dayKnown = (p: Record<string, unknown>) => p.hires_that_month === undefined || nv(p.hires_that_month) <= 1 || nv(p.hires_with_a_day_that_month) === nv(p.hires_that_month);
  const sameMonth = (p: Record<string, unknown>) => people.filter((x) => String(x.hired_month ?? "") === String(p.hired_month ?? ""));
  const together = (xs: Array<Record<string, unknown>>) => (new Set(xs.map((x) => String(x.company))).size === 1 && xs.length > 1 ? `${andList(xs.map((x) => `**${String(x.name)}**`))}, all at ${String(xs[0].company)}` : andList(xs.map((x) => `**${String(x.name)}** at ${String(x.company)}`)));
  if ((meta.latest || meta.earliest) && people[0]) {
    const p = people[0];
    const first = !!meta.earliest;
    const lead = dayKnown(p) ? [p] : sameMonth(p);
    if (lead.length > 1)
      out.push(`The ${first ? "first" : "latest"} placements${scope}${when || " so far"} ${first ? "were" : "are"} in **${ymLabel(p.hired_month)}**: **${fv(p.hires_that_month)}** hires, and the hire day is not recorded, so which came ${first ? "first" : "last"} is not known: ${together(lead)} [${pb!.id}].`);
    else if (first) out.push(`The first placement${scope}${when || " so far"} was **${String(p.name)}** at ${job(p)}${day(p.hired_on) ? `, marked hired on ${day(p.hired_on)}` : p.hired_month ? `, hired in ${ymLabel(p.hired_month)} (the exact day is not recorded)` : ""} [${pb!.id}].`);
    else {
      const sent = day(p.shared_on) ? `; we sent the profile on ${day(p.shared_on)}${p.shared_on_estimated === true ? " (an estimate: it was already in the sheet when we first read it)" : ""}` : "";
      out.push(`Our latest hire is **${String(p.name)}**: ${job(p)}${day(p.hired_on) ? `, marked hired on ${day(p.hired_on)}` : p.hired_month ? `, hired in ${ymLabel(p.hired_month)} (the exact day is not recorded)` : ""}${sent} [${pb!.id}].`);
    }
    const next = people.filter((x) => !lead.includes(x)).slice(0, 2);
    if (next.length) out.push(`${first ? "After" : "Before"} that: ${next.map((x) => `**${String(x.name)}** at ${job(x)}${hiredWhen(x)}`).join("; ")} [${pb!.id}].`);
    out.push(totalLine);
    return out.join("\n");
  }

  // 3. "what's our placement rate, how is it worked out": the rate and its division first, then the other two bases
  const rb = meta.rate ? get("rate") : undefined;
  const rt = rb?.rows[0];
  const sentIn = meta.span ? ` ${String(meta.during)}` : month && !meta.both ? ` in ${month}` : "";
  if (rt && !meta.countToo) {
    out.push(`Our placement rate${scope}${sentIn} is **${String(rt.placed_pct_of_profiles_sent ?? 0)}%**: **${fv(rt.placements)}** of the **${fv(rt.profiles_sent)}** profiles we sent${sentIn ? (meta.span ? " then" : " that month") : ""} ${nv(rt.placements) === 1 ? "was" : "were"} hired (placements divided by profiles sent) [${rb!.id}].`);
    out.push(`Counting only the **${fv(rt.decided_by_the_company)}** profiles a company has decided on (hired or rejected), it is **${String(rt.placed_pct_of_decisions ?? 0)}%** [${rb!.id}]. By people, **${fv(rt.people_hired)}** of the **${fv(rt.people_sent)}** people we sent ${nv(rt.people_hired) === 1 ? "was" : "were"} hired at least once (**${String(rt.people_placed_pct ?? 0)}%**) [${rb!.id}].`);
    const sb = get("standing");
    const s = sb?.rows[0];
    if (s && nv(s.profiles)) out.push("", `**Where the ${fv(s.profiles)} profiles stand now** (these add up to 100%) [${sb!.id}]:`, ...standingLines(s));
    return out.join("\n");
  }

  // 3b. "students who got 2 or more offers", "who got placed twice": the people at that floor first (2026-12-27)
  const pf = meta.twice ? get("personFloor") : undefined;
  const pfr = pf?.rows[0];
  if (pfr) {
    const n = String(meta.personFloor ?? 2);
    const col = pf!.columns.find((x) => /^people_hired_\d+_or_more_times$/.test(x)) ?? "";
    if (!nv(pfr[col])) out.push(`No one${scope}${when} was hired by ${n} or more companies [${pf!.id}].${nv(pfr.most_hires_of_one_person) ? ` The most for one person is **${fv(pfr.most_hires_of_one_person)}** [${pf!.id}].` : ""}`);
    else {
      out.push(`**${fv(pfr[col])}** of the **${fv(pfr.people_hired)}** people hired${scope}${when || " so far"} ${nv(pfr[col]) === 1 ? "was" : "were"} hired by ${n} or more companies [${pf!.id}]:`);
      if (rp?.rows.length) out.push(...rp.rows.map((x) => `- **${String(x.name)}**: ${String(x.hired_at)}`));
    }
    out.push(totalLine);
    return out.join("\n");
  }

  // 4. "which companies hired more than one of our students": how many, who, and their share of all placements
  const mb = meta.many ? get("many") : undefined;
  const mn = mb?.rows[0];
  const ours = `of our people${batch?.cut ? ` from the ${batch.words}` : ""}`;
  if (mn && grp) {
    const multi = named.filter((x) => nv(x.placements) >= 2);
    if (!nv(mn.companies_hiring_more_than_one)) out.push(`No company hired more than one ${ours}${when}: ${cos(mn.companies_hiring_one)} hired one each [${mb!.id}].`);
    else {
      out.push(`**${fv(mn.companies_hiring_more_than_one)}** ${plural(mn.companies_hiring_more_than_one, "company", "companies")} hired more than one ${ours}${when}: ${multi.map((x) => `${String(x[key])} **${fv(x.placements)}**`).join(", ")} [${grp.id}].`);
      out.push(`Together they made **${fv(mn.placements_at_them)}** of our **${fv(t.placements)}** placements; the other ${cos(mn.companies_hiring_one)} hired one each [${mb!.id}] [${b1.id}].`);
      const who = multi.slice(0, 8).map((x) => [x, people.filter((p) => String(p.company) === String(x[key]))] as const).filter(([, h]) => h.length);
      if (who.length) out.push("", `**Who they hired** [${pb!.id}]:`, ...who.map(([x, h]) => `- ${String(x[key])}: ${h.map((p) => `${String(p.name)}${p.hired_month ? ` (${ymLabel(p.hired_month)})` : ""}`).join(", ")}`));
    }
    return out.join("\n");
  }

  // 4b. "which cos took 3 or more of our students": the companies at the floor with their hires, then what they add up to and the
  // rest (2026-12-27, v-n008); the floor is said as "N or more", so "more than 2" and "over 2" read the same
  const fb = meta.coFloor ? get("floor") : undefined;
  const fr = fb?.rows[0];
  if (fr && grp) {
    const n = nv(meta.coFloor);
    const col = fb!.columns.find((x) => /^companies_with_\d+_or_more_placements$/.test(x)) ?? "";
    const atFloor = named.filter((x) => nv(x.placements) >= n);
    if (!nv(fr[col])) {
      const most = named.filter((x) => named[0] && nv(x.placements) === nv(named[0].placements));
      out.push(`No company hired ${n} or more ${ours}${when}; the most any company hired is **${fv(fr.most_placements_at_one_company)}**${most.length ? ` (${andList(most.map((x) => String(x[key])))})` : ""} [${fb!.id}] [${grp.id}].`);
    } else {
      out.push(`**${fv(fr[col])}** ${plural(fr[col], "company", "companies")} hired ${n} or more ${ours}${when}: ${atFloor.map((x) => `${String(x[key])} **${fv(x.placements)}**`).join(", ")} [${grp.id}].`);
      out.push(`Together they made **${fv(fr.placements_at_them)}** of our **${fv(t.placements)}** placements${scope}${when}; the other **${fv(fr.placements_at_the_others)}** placements are at **${fv(fr.other_companies_with_a_placement)}** ${plural(fr.other_companies_with_a_placement, "company", "companies")} that hired fewer [${fb!.id}] [${b1.id}].`);
      const who = atFloor.slice(0, 8).map((x) => [x, people.filter((p) => String(p.company) === String(x[key]))] as const).filter(([, h]) => h.length);
      if (who.length) out.push("", `**Who they hired** [${pb!.id}]:`, ...who.map(([x, h]) => `- ${String(x[key])}: ${h.map((p) => `${String(p.name)}${p.hired_month ? ` (${ymLabel(p.hired_month)})` : ""}`).join(", ")}`));
    }
    return out.join("\n");
  }

  // 4c. "which company hired the least of our students": the companies we sent to that hired nobody first, then the fewest among
  // the companies that hired (2026-12-27); a company with no hire has no row in the group block, so it has its own blocks
  const zc = meta.least && by === "company" && !meta.c ? get("zeroCos") : undefined;
  const z = zc?.rows[0];
  if (z && grp) {
    const zl = get("zeroCoList");
    if (nv(z.companies_sent_to_with_no_hire)) out.push(`**${fv(z.companies_sent_to_with_no_hire)}** companies we sent profiles to have hired none ${ours}${when} yet${zl?.rows.length ? `; the most profiles went to ${zl.rows.map((x) => `${String(x.company)} (${fv(x.profiles_sent)})`).join(", ")}` : ""} [${zc!.id}]${zl?.rows.length ? ` [${zl.id}]` : ""}.`);
    if (named.length) {
      const low = named[0];
      const tied = named.filter((x) => nv(x.placements) === nv(low.placements));
      out.push(`Of the **${fv(z.companies_with_a_hire)}** companies that hired${when}, the fewest placements is **${fv(low.placements)}**, at ${andList(tied.slice(0, 15).map((x) => String(x[key])))}${tied.length > 15 ? " and more (the full list is in the table below)" : ""} [${grp.id}].`);
    }
    out.push(totalLine);
    return out.join("\n");
  }

  // 4d. "full time placements so far", "internship offers", "full time vs internship": the job type as the CRP marks the role,
  // against every placement in the same scope (2026-12-27, v-r10: all 25 placements were given as full time)
  const jb = meta.jobType ? get("jobType") : undefined;
  if (jb?.rows.length) {
    const jt = meta.jobType as { type: string; by: boolean };
    const row = jt.type ? jb.rows.find((x) => String(x.job_type) === jt.type) : undefined;
    const all = jb.rows[0].all_placements;
    if (jt.type)
      out.push(row ? `**${fv(row.placements)}** of our **${fv(all)}** placements${scope}${when || " so far"} are in roles marked ${jt.type} (${fv(row.people)} ${plural(row.people, "person", "people")} hired) [${jb.id}].` : `None of our **${fv(all)}** placements${scope}${when || " so far"} is in a role marked ${jt.type} [${jb.id}].`);
    out.push(`By job type, as the CRP marks the role: ${jb.rows.map((x) => `${blank(x.job_type) ? "not marked" : String(x.job_type)} **${fv(x.placements)}**`).join(", ")} [${jb.id}].`);
    if (jt.type && row && by === "company" && !meta.c && named.length) {
      const topRow = named[0];
      const tied = named.filter((x) => nv(x.placements) === nv(topRow.placements));
      const rest = named.filter((x) => !tied.includes(x)).slice(0, 10);
      out.push(`${andList(tied.map((x) => `**${String(x[key])}**`))} hired the most in ${jt.type} roles: **${fv(topRow.placements)}**${tied.length > 1 ? " each" : ""}${rest.length ? `; then ${rest.map((x) => `${String(x[key])} ${fv(x.placements)}`).join(", ")}` : ""} [${grp!.id}].`);
    }
    if (jt.type && people.length && people.length <= 12) out.push("", `**Who was hired in ${jt.type} roles** [${pb!.id}]:`, ...people.map((p) => `- **${String(p.name)}**: ${job(p)}${hiredWhen(p)}`));
    return out.join("\n");
  }

  // 5. "placements in november vs december": the months in the order asked, then who was hired in each
  const asked = Array.isArray(meta.months) ? (meta.months as string[]) : [];
  if (asked.length > 1 && by === "hired_month" && grp) {
    const row = (label: string) => grp.rows.find((x) => String(x[key]) === label);
    out.push(`${asked.map((label) => { const x = row(label); return x ? `**${label}**: **${fv(x.placements)}** ${plural(x.placements, "placement", "placements")} (${fv(x.people)} ${plural(x.people, "person", "people")} hired)` : `**${label}**: no placements`; }).join(" vs ")} [${grp.id}].`);
    out.push(`In all, **${fv(t.placements)}** placements${scope} in these months: ${fv(t.people_hired)} people hired by ${cos(t.companies)} [${b1.id}].`);
    for (const label of asked) {
      const hires = people.filter((p) => ymLabel(p.hired_month) === label);
      if (hires.length && hires.length <= 12) out.push("", `**Hired in ${label}** [${pb!.id}]:`, ...hires.map((p) => `- **${String(p.name)}**: ${job(p)}${day(p.hired_on) ? `, on ${day(p.hired_on)}` : ""}`));
    }
    if (people.some((p) => !day(p.hired_on))) out.push("", "Some of these hires have only the month recorded, not the day.");
    if (notOver) out.push(notOver);
    return out.join("\n");
  }

  // 6. "how many of the placed students were from the 2026 batch", "how many full stack students got placed": that group first
  const val = meta.value as { key: string; words: string } | null | undefined;
  const roster = get("roster");
  if (val && grp) {
    // the group's row is there with no hire too (counted over every profile sent since 2026-12-27): that is still "none"
    const xg = grp.rows.find((r) => String(r[key]) === val.key);
    const x = xg && nv(xg.placements) > 0 ? xg : undefined;
    const pool = roster?.rows.find((r) => String(r[roster.columns[0]]) === val.key);
    // the group's count and the total in two sentences: "3 of the 24 placed students are from the Full Stack track" put 24
    // beside "Full Stack" and the number check read it as that track's count (2026-12-26)
    // with some hires missing the field, "none is from the AI/ML track" says more than the data: the record is what we know
    // (2026-12-27 leftover)
    if (!x) out.push(`None of the **${fv(t.people_hired)}** people hired${scope}${when || " so far"} ${unnamed && nv(unnamed.placements) ? "is recorded in" : "is from"} the ${val.words} [${grp.id}] [${b1.id}].`);
    else out.push(`**${fv(x.people)}** of the people we placed${scope}${when} ${nv(x.people) === 1 ? "is" : "are"} from the ${val.words} (**${fv(x.placements)}** ${plural(x.placements, "placement", "placements")}) [${grp.id}]. That is out of **${fv(t.people_hired)}** people hired${scope}${when} in all (**${fv(t.placements)}** placements) [${b1.id}].`);
    if (pool) out.push(`The ${val.words} has **${fv(pool.pool_people)}** people in our pool; **${fv(pool.placed_people)}** of them ${nv(pool.placed_people) === 1 ? "is" : "are"} placed [${roster!.id}].`);
    // what we sent for that group, hired or not (2026-12-27): "backend track placements" had no "we sent 146 profiles".
    // "people sent" names the count, so the label check doesn't bind it to "profiles" (dev run 1: "104 next to profiles")
    if (xg && xg.profiles_sent !== undefined && nv(xg.profiles_sent)) out.push(`We sent **${fv(xg.profiles_sent)}** profiles of people in the ${val.words}${month && !meta.both ? ` in ${month}` : meta.span ? ` ${String(meta.during)}` : ""} (**${fv(xg.people_sent)}** ${plural(xg.people_sent, "person", "people")} sent), hired or not [${grp.id}].`);
    const others = named.filter((r) => String(r[key]) !== val.key);
    if (others.length) out.push(`Other ${dims}: ${others.map((r) => `${String(r[key])}: ${fv(r.people)} ${plural(r.people, "person", "people")}${nv(r.people) !== nv(r.placements) ? ` (${fv(r.placements)} placements)` : ""}`).join("; ")} [${grp.id}].`);
    if (unnamed && nv(unnamed.placements)) out.push(`**${fv(unnamed.placements)}** placements (${fv(unnamed.people)} people hired) have no ${dim} recorded: missing data, not a ${dim} [${grp.id}].`);
    // "who got hired in october and which of them are fullstack": everyone, each with the group; else only that group's people
    const col = by === "yog" ? "yog" : by;
    const mine = people.filter((p) => String(p[col]) === val.key);
    const who = meta.list && people.length <= 30 ? people : mine.length <= 8 ? mine : [];
    if (who.length) out.push("", `**${meta.list ? "Who was hired" : "Who"}** [${pb!.id}]:`, ...who.map((p) => `- **${String(p.name)}**: ${job(p)}${hiredWhen(p)}${meta.list ? `; ${blank(p[col]) ? `no ${dim} recorded` : by === "yog" ? `${String(p[col])} batch` : String(p[col])}` : ""}`));
    if (repeatLines.length) out.push("", ...repeatLines);
    return out.join("\n");
  }

  // 7. "which track has the most placements", "mentor wise placements": the named groups, then the blank group as missing data
  if (grp && by !== "company" && by !== "hired_month") {
    const rec = t[`placements_with_${by}_recorded`];
    const shown = meta.all ? named : named.slice(0, 12);
    const more = shown.length < named.length ? "; the full list is in the table below" : "";
    const lead = named[0];
    // a batch is a year: "2026 has the most placements" reads as the year hired, so it says "the 2026 batch" (2026-12-26)
    const lab = (x: Record<string, unknown>) => (by === "yog" ? `${String(x[key])} batch` : String(x[key]));
    // a mentor's number goes after the possessive ("Kasif's people 150"): "Kasif 150" reads as Kasif's own hires (2026-12-27)
    const labN = (x: Record<string, unknown>, n: unknown, first = true) => (by === "mentor" ? `${String(x[key])}'s${first ? " people" : ""} ${fv(n)}` : `${lab(x)} ${fv(n)}`);
    // with a floor, an empty list means no group reaches it, not that nothing is recorded (2026-12-27 probe)
    if (!named.length && meta.groupFloor) out.push(`No ${dim} has ${String(meta.groupFloor)} or more placements${scope}${when} [${grp.id}].`);
    else if (!named.length) out.push(`None of the **${fv(t.placements)}** placements${scope}${when} has a ${dim} recorded [${b1.id}].`);
    else if (meta.least) {
      // "track with the least hires": the group with the fewest, ties named, groups with no hire included, its profiles sent
      // beside it (2026-12-27, v-n005: the answer led with Frontend 1 and Backend's 0 came four sentences later)
      const tied = named.filter((x) => nv(x.placements) === nv(lead.placements));
      const rest = named.filter((x) => !tied.includes(x)).slice(0, 12);
      const restText = rest.length ? `, then ${andList(rest.map((x) => labN(x, x.placements)))}` : "";
      const sentOf = (x: Record<string, unknown>) => (by === "mentor" ? `${String(x[key])}'s people: **${fv(x.profiles_sent)}** profiles sent` : `${lab(x)}: **${fv(x.profiles_sent)}** profiles sent`);
      if (tied.length === 1)
        out.push(`**${lab(lead)}** has the fewest placements${scope}${when} of the ${dims}: **${fv(lead.placements)}**${lead.profiles_sent !== undefined ? `, with **${fv(lead.profiles_sent)}** profiles sent (${fv(lead.people_sent)} ${plural(lead.people_sent, "person", "people")})` : ""}${restText} [${grp.id}].`);
      else out.push(`${andList(tied.slice(0, 12).map((x) => `**${lab(x)}**`))} have the fewest placements${scope}${when} of the ${dims}: **${fv(lead.placements)}** each${lead.profiles_sent !== undefined ? ` (${tied.slice(0, 12).map(sentOf).join("; ")})` : ""}${restText} [${grp.id}].`);
      if (rec !== undefined) out.push(nv(rec) === nv(t.placements) ? `All **${fv(rec)}** placements have a ${dim} recorded [${b1.id}].` : `These are the **${fv(rec)}** of the **${fv(t.placements)}** placements with a ${dim} recorded [${b1.id}].`);
    } else if (meta.top) {
      // the base in its own sentence: a total next to a group's name reads as that group's count
      const tied = named.filter((x) => nv(x.placements) === nv(lead.placements));
      const rest = shown.filter((x) => !tied.includes(x));
      const first = tied.length > 1 ? andList(tied.map((x) => `**${lab(x)}**`)) : `**${lab(lead)}**`;
      out.push(`${by === "yog" ? "The " : ""}${tied.length > 1 ? `${first} have the most placements${scope}${when} among those with a ${dim} recorded, **${fv(lead.placements)}** each` : `${first} has the most placements${scope}${when} among those with a ${dim} recorded: **${fv(lead.placements)}**`}${rest.length ? `, then ${andList(rest.map((x) => `${lab(x)} ${fv(x.placements)}`))}` : ""}${more} [${grp.id}].`);
      if (rec !== undefined) out.push(nv(rec) === nv(t.placements) ? `All **${fv(rec)}** placements have a ${dim} recorded [${b1.id}].` : `Only **${fv(rec)}** of the **${fv(t.placements)}** placements have a ${dim} recorded [${b1.id}].`);
    } else if (meta.groupFloor) {
      // "which colleges have 3 or more placements": only the groups at the floor are in the block (2026-12-27 probe)
      out.push(`**The ${dims} with ${String(meta.groupFloor)} or more placements${scope}${when}:** ${shown.map((x) => `${String(x[key])} **${fv(x.placements)}**`).join(", ")}${more} [${grp.id}].`);
    } else {
      out.push(`**Placements${scope}${when} by ${dim}:** ${shown.map((x) => `${String(x[key])} **${fv(x.placements)}**`).join(", ")}${more} [${grp.id}].`);
      if (rec !== undefined) out.push(nv(rec) === nv(t.placements) ? `All **${fv(rec)}** placements have a ${dim} recorded [${b1.id}].` : `These are the **${fv(rec)}** of the **${fv(t.placements)}** placements with a ${dim} recorded [${b1.id}].`);
    }
    if (unnamed && nv(unnamed.placements)) out.push(`The other **${fv(unnamed.placements)}** placements (${fv(unnamed.people)} ${plural(unnamed.people, "person", "people")} hired) have no ${dim} recorded: that is missing data, not a ${dim}, so this order can change once the ${dim} is filled in [${grp.id}].`);
    // what each group was sent, hired or not, the group with nothing recorded last (2026-12-27)
    if (!meta.least && (by === "track" || by === "mentor" || by === "yog") && grp.columns.includes("profiles_sent")) {
      const sent = [...allNamed].filter((x) => nv(x.profiles_sent) > 0).sort((a, b) => nv(b.profiles_sent) - nv(a.profiles_sent)).slice(0, 12);
      if (sent.length) out.push(`Profiles sent${meta.both ? "" : when}, hired or not [${grp.id}]: ${sent.map((x, i) => labN(x, x.profiles_sent, i === 0)).join(", ")}${unnamed && nv(unnamed.profiles_sent) ? `; ${by === "mentor" ? "people with no mentor recorded" : `with no ${dim} recorded`} ${fv(unnamed.profiles_sent)}` : ""}.`);
    }
    if (roster) {
      const rk = roster.columns[0];
      const zero = roster.rows.filter((x) => !blank(x[rk]) && !nv(x.placed_people));
      if (zero.length) out.push(`${andList(zero.map((x) => `${String(x[rk])} (${fv(x.pool_people)} in the pool)`))} ${zero.length === 1 ? "has" : "have"} no placement yet [${roster.id}].`);
      const nb = roster.rows.find((x) => blank(x[rk]));
      if (nb && nv(nb.pool_people)) out.push(`**${fv(nb.pool_people)}** ${nv(nb.pool_people) === 1 ? "person in our pool has" : "people in our pool have"} no ${dim} recorded [${roster.id}].`);
    }
    const col = by === "yog" ? "yog" : by;
    const who = people.length && people.length <= 30 && people[0][col] !== undefined ? named.map((x) => [x, people.filter((p) => String(p[col]) === String(x[key]))] as const).filter(([, h]) => h.length) : [];
    if (who.length && who.reduce((n, [, h]) => n + h.length, 0) <= 8) out.push("", `**Who** [${pb!.id}]:`, ...who.map(([x, h]) => `- ${String(x[key])}: ${h.map((p) => `${String(p.name)} at ${String(p.company)}${p.hired_month ? ` (${ymLabel(p.hired_month)})` : ""}`).join("; ")}`));
    if (repeatLines.length) out.push("", ...repeatLines);
    return out.join("\n");
  }

  // 8-11. the counts: so far and a month together, one month, the people, or the placements
  if (meta.both)
    out.push(
      meta.monthFirst
        ? `**${fv(t.placements_in_month)}** ${plural(t.placements_in_month, "placement", "placements")}${scope} in ${month} (${fv(t.people_hired_in_month)} ${plural(t.people_hired_in_month, "person", "people")} hired); **${fv(t.placements)}** so far overall: ${fv(t.people_hired)} people hired by ${cos(t.companies)} [${b1.id}].`
        : `**${fv(t.placements)}** placements${scope} so far: ${fv(t.people_hired)} people hired by ${cos(t.companies)}; **${fv(t.placements_in_month)}** of them in ${month} [${b1.id}].`,
    );
  else if (month) {
    out.push(nv(t.placements) ? `**${fv(t.placements)}** ${plural(t.placements, "placement", "placements")}${scope} in ${month}: ${fv(t.people_hired)} ${plural(t.people_hired, "person", "people")} hired by ${cos(t.companies)} [${b1.id}].` : `No placement${scope} is recorded in ${month} [${b1.id}].`);
    if (meta.prevMonth && t.placements_prev_month !== undefined) out.push(`${String(meta.prevMonth)} had **${fv(t.placements_prev_month)}** [${b1.id}].`);
  } else if (!nv(t.placements)) out.push(`No placement${scope} is recorded${when || " yet"} [${b1.id}].`);
  else {
    // "for 2026 passouts which companies hired how many": the batch's own totals first, then its companies (2026-12-27, v-n004:
    // the batch became the grouping and the companies were lost)
    const batchLead = !!batch?.cut && by === "company" && !meta.c;
    if (batchLead) out.push(`Our **${batch!.words}**${meta.mentor ? ` (${String(meta.mentor)}'s people)` : ""} has **${fv(t.placements)}** ${plural(t.placements, "placement", "placements")}${when || " so far"}: **${fv(t.people_hired)}** ${plural(t.people_hired, "person", "people")} hired by **${fv(t.companies)}** ${plural(t.companies, "company", "companies")} [${b1.id}].`);
    // "which company hired the most of our students": that company first
    const top = meta.top && by === "company" && !meta.c ? named[0] : undefined;
    const whom = batch?.cut ? `the ${batch.words}` : "our people";
    if (top) {
      const tied = named.filter((x) => nv(x.placements) === nv(top.placements));
      out.push(tied.length > 1 ? `${andList(tied.map((x) => `**${String(x[key])}**`))} hired the most of ${whom}${when}: **${fv(top.placements)}** each [${grp!.id}].` : `**${String(top[key])}** hired the most of ${whom}${when}: **${fv(top.placements)}** ${plural(top.placements, "placement", "placements")} [${grp!.id}].`);
    }
    // "which month had the most hires": the months come in time order, so the biggest is picked here, not the first (2026-12-26)
    const most = meta.top && by === "hired_month" && named.length ? Math.max(...named.map((x) => nv(x.placements))) : 0;
    if (most) {
      const tied = named.filter((x) => nv(x.placements) === most);
      out.push(`${andList(tied.map((x) => `**${String(x[key])}**`))} had the most placements${scope}: **${fv(tied[0].placements)}**${tied.length > 1 ? " each" : ""} [${grp!.id}].`);
    }
    // "which month had the fewest hires": a month with no hire has no row, so a month missing between the first and the last
    // is the answer (none recorded); else the smallest month of the list (2026-12-27 leftover: "fewest" was not answered)
    const fewest = meta.least && by === "hired_month" && named.length > 1 ? Math.min(...named.map((x) => nv(x.placements))) : 0;
    if (fewest) {
      const at = (s: string) => {
        const m = /^([A-Za-z]+) (\d{4})$/.exec(s.trim());
        const i = m ? MONTH_FULL.findIndex((x) => x.toLowerCase() === m[1].toLowerCase()) : -1;
        return m && i >= 0 ? Number(m[2]) * 12 + i : NaN;
      };
      const seen = named.map((x) => at(String(x[key])));
      const gaps: string[] = [];
      if (seen.every(Number.isFinite)) for (let i = Math.min(...seen) + 1; i < Math.max(...seen) && gaps.length < 13; i++) if (!seen.includes(i)) gaps.push(`${MONTH_FULL[i % 12]} ${Math.floor(i / 12)}`);
      const tied = named.filter((x) => nv(x.placements) === fewest);
      out.push(
        gaps.length
          ? `No placement${scope} is recorded in ${andList(gaps.map((g) => `**${g}**`))}, between ${String(named[0][key])} and ${String(named[named.length - 1][key])}; of the months with one, ${andList(tied.map((x) => String(x[key])))} had the fewest: ${fv(fewest)} [${grp!.id}].`
          : `${andList(tied.map((x) => `**${String(x[key])}**`))} had the fewest placements${scope}: **${fv(fewest)}**${tied.length > 1 ? " each" : ""}; every month from ${String(named[0][key])} to ${String(named[named.length - 1][key])} had at least one [${grp!.id}].`,
      );
    }
    // one mentor's or one company's: "3 of Orrin's students", "we sent to Emergent", not "3 students of Orrin's people"
    // or "we sent to companies" (2026-12-26 probes)
    const sentTo = meta.c ? String(meta.c) : "companies";
    const whoHired = meta.mentor ? `of ${String(meta.mentor)}'s ${plural(t.people_hired, "student", "students")}${meta.c ? ` at ${String(meta.c)}` : ""}` : `${plural(t.people_hired, "student", "students")}${scope}`;
    if (meta.people && t.placed_pct_of_people_sent !== undefined)
      out.push(`**${fv(t.people_hired)}** ${whoHired} hired${when || " so far"} (**${fv(t.placements)}** ${plural(t.placements, "placement", "placements")} at **${fv(t.companies)}** ${plural(t.companies, "company", "companies")}): ${poolPart}**${String(t.placed_pct_of_people_sent)}%** of the **${fv(t.people_sent)}** we sent to ${sentTo} [${b1.id}].`);
    else {
      if (!batchLead) out.push(totalLine);
      if (t.placed_pct_of_people_sent !== undefined) out.push(`The **${fv(t.people_hired)}** people hired are ${poolPart}**${String(t.placed_pct_of_people_sent)}%** of the **${fv(t.people_sent)}** we sent to ${sentTo} [${b1.id}].`);
    }
  }
  // one mentor's people: the profiles we sent for them, hired or not (2026-12-27, v-n011: "how many of Faraaz's students got
  // placed and where" had no profiles count and no names)
  if (meta.mentor && !meta.c && t.profiles_sent !== undefined) out.push(`In all we sent **${fv(t.profiles_sent)}** profiles of ${String(meta.mentor)}'s students (**${fv(t.people_sent)}** ${plural(t.people_sent, "person", "people")} sent), hired or not [${b1.id}].`);
  // a day-level span over months whose hires have only a month (hire days are kept from late November 2026): one plain
  // sentence with its own count, never a guess either way (2026-12-26)
  if (meta.span && nv(t.hires_with_only_a_month))
    out.push(`**${fv(t.hires_with_only_a_month)}** ${plural(t.hires_with_only_a_month, "hire", "hires")} in ${String(meta.undatedMonths)} ${nv(t.hires_with_only_a_month) === 1 ? "has" : "have"} only the month recorded, not the day (hire days are kept from late November 2026), so I can't tell if ${nv(t.hires_with_only_a_month) === 1 ? "it falls" : "they fall"} ${String(meta.during)} and ${nv(t.hires_with_only_a_month) === 1 ? "it is" : "they are"} not counted [${b1.id}].`);
  // "how many placements so far, and what's the rate": the rate after the count
  if (rt && meta.countToo)
    out.push(`Of the **${fv(rt.profiles_sent)}** profiles we sent${scope}${sentIn}, **${fv(rt.placements)}** were hired: **${String(rt.placed_pct_of_profiles_sent ?? 0)}%** [${rb!.id}]. Counting only the ${fv(rt.decided_by_the_company)} profiles a company has decided on (hired or rejected), it is **${String(rt.placed_pct_of_decisions ?? 0)}%** [${rb!.id}].`);
  const showWho = people.length > 0 && people.length <= (meta.list ? 30 : 12) && !!(month || meta.list || meta.span || meta.mentor);
  if (showWho) out.push("", `${meta.both ? `Hired in ${month}` : "Who was hired"} [${pb!.id}]:`, ...people.map((p) => `- **${String(p.name)}**: ${job(p)}${day(p.hired_on) ? `, on ${day(p.hired_on)}` : !meta.both && !month && p.hired_month ? `, in ${ymLabel(p.hired_month)}` : ""}`));
  // the hires with no mentor recorded may include this mentor's people: said with its own count, never added to theirs
  if (meta.mentor && t.placements_with_no_mentor_recorded !== undefined && nv(t.placements_with_no_mentor_recorded))
    out.push("", `**${fv(t.placements_with_no_mentor_recorded)}** ${plural(t.placements_with_no_mentor_recorded, "placement", "placements")} (${fv(t.people_with_no_mentor_recorded)} ${plural(t.people_with_no_mentor_recorded, "person", "people")} hired) ${nv(t.placements_with_no_mentor_recorded) === 1 ? "has" : "have"} no mentor recorded, so some of them may be ${String(meta.mentor)}'s students too [${b1.id}].`);
  // "how many placements in December": the month's own sends too, a different group from its hires
  // one line in the column's own words, no shares: "3 in rounds (3.7%)" next to a month's 3 hires read as a hire rate (2026-12-26)
  const ms = get("monthSends");
  const s = ms?.rows[0];
  if (s && nv(s.profiles)) {
    const parts = [
      [s.rejected, "rejected"],
      [s.in_company_rounds, "in company rounds now"],
      [s.rounds_not_started, "with rounds not started"],
      [s.role_on_hold, "with the role on hold"],
      [s.role_closed, "with the role closed before a result"],
      [s.did_not_attend, "did not attend"],
      [s.other_status, "in other states"],
    ].filter(([n]) => nv(n));
    // two sentences: "of the 82 sent, 1 is hired" put 82 beside "hired" and the number check flagged it (2026-12-26)
    // the people too, and how many of the send dates are estimates, so "sent in November" is not read as exact (2026-12-27, v-r12)
    const est = nv(s.send_dates_estimated);
    const estLine = !est ? "" : est === nv(s.profiles) ? ` All **${fv(s.send_dates_estimated)}** send dates are estimates (the profiles were already in the company's sheet when we first read it), so the month is not exact [${ms!.id}].` : ` For **${fv(s.send_dates_estimated)}** of them the send date is an estimate (the profile was already in the company's sheet when we first read it), so the month is not exact [${ms!.id}].`;
    out.push("", `**${fv(s.profiles)}** profiles${s.people !== undefined ? ` (**${fv(s.people)}** ${plural(s.people, "person", "people")})` : ""} were sent ${meta.span ? String(meta.during) : `in ${month}`} [${ms!.id}].${estLine} They are a different group from the hires above: so far **${fv(s.hired)}** of them ${nv(s.hired) === 1 ? "is" : "are"} hired${parts.length ? `, ${andList(parts.map(([n, w]) => `${fv(n)} ${String(w)}`))}` : ""} [${ms!.id}].`);
  }
  if (repeatLines.length) out.push("", ...repeatLines);
  const mo = get("months");
  const byMonth = mo?.rows.length ? mo.rows.map((x) => `${blank(x.month_hired) ? "month not recorded" : String(x.month_hired)}: ${fv(x.placements)}`) : by === "hired_month" && named.length ? named.map((x) => `${String(x[key])}: ${fv(x.placements)}`) : [];
  if (byMonth.length) out.push("", `**Placements by month hired** [${(mo?.rows.length ? mo : grp)!.id}]: ${byMonth.join(", ")}.`);
  if (by === "company" && grp && named.length && !meta.c && !showWho) {
    const all = meta.all || named.length <= 25;
    const several = named.filter((x) => nv(x.placements) > 1);
    const ones = named.filter((x) => nv(x.placements) === 1);
    out.push(
      "",
      all && !meta.least
        ? `**By company** (most first) [${grp.id}]: ${several.map((x) => `${String(x[key])} ${fv(x.placements)}`).join(", ")}${ones.length ? `${several.length ? "; " : ""}one each: ${ones.map((x) => String(x[key])).join(", ")}` : ""}.`
        : `**By company** (${meta.least ? "fewest" : "most"} first) [${grp.id}]: ${(all ? named : named.slice(0, 10)).map((x) => `${String(x[key])} ${fv(x.placements)}`).join(", ")}${all ? "" : "; the full list is in the table below"}.`,
    );
  }
  if (notOver) out.push("", notOver);
  else if (meta.reachesToday && day(t.data_up_to)) out.push("", `This runs up to today: the latest change in the company sheets is from ${day(t.data_up_to)} [${b1.id}].`);
  return out.join("\n");
}

/**
 * Rejections by mentor (2026-12-26): "which mentor's … most" leads with the named mentor with the most, with its base and its
 * share; otherwise the total first. Every mentor with their base; no mentor recorded last, as missing data; then the companies
 * that rejected people of two or more mentors.
 */
function mentorOutcomeHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const [b1, b2, b3] = blocks;
  if (!b1 || b1.error || !b1.columns.includes("rejected_profiles")) return null;
  const t = b2 && !b2.error ? b2.rows[0] : undefined;
  const at = meta.round ? ` at ${String(meta.round)}` : "";
  const by = meta.c ? ` by ${String(meta.c)}` : "";
  const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "";
  const named = b1.rows.filter((x) => !blank(x.mentor));
  const none = b1.rows.find((x) => blank(x.mentor));
  const pct = (x: Record<string, unknown>) => `${String(x.rejected_pct_of_profiles_sent ?? 0)}%`;
  const out: string[] = [];
  const top = named[0];
  if (meta.most && top && nv(top.rejected_profiles)) {
    out.push(`**${String(top.mentor)}**'s students have the most rejections${at}${by}: **${fv(top.rejected_profiles)}** profiles (${fv(top.people_rejected)} ${plural(top.people_rejected, "person", "people")}), **${pct(top)}** of the ${fv(top.profiles_sent)} profiles sent for them [${b1.id}].`);
    // the most by count can be a mentor with more people sent: the share decides that (picked here, never computed)
    const byShare = named.filter((x) => nv(x.profiles_sent) >= MIN_BASE).sort((a, b) => nv(b.rejected_pct_of_profiles_sent) - nv(a.rejected_pct_of_profiles_sent))[0];
    if (byShare && byShare !== top) out.push(`As a share of the profiles sent, **${String(byShare.mentor)}** is highest: **${pct(byShare)}** (${fv(byShare.rejected_profiles)} of ${fv(byShare.profiles_sent)}) [${b1.id}].`);
    else out.push(`${String(top.mentor)} is also highest as a share of the profiles sent [${b1.id}].`);
    if (t) out.push(`In all, **${fv(t.rejected_profiles)}** ${plural(t.rejected_profiles, "profile", "profiles")} of ${fv(t.people_rejected)} ${plural(t.people_rejected, "person", "people")} ${nv(t.rejected_profiles) === 1 ? "was" : "were"} rejected${at}${by} [${b2!.id}].`);
    // "rejected by Emergent, by 1 company" said the company twice (2026-12-26 probe): the count of companies only without one
  } else if (t) out.push(`**${fv(t.rejected_profiles)}** ${plural(t.rejected_profiles, "profile", "profiles")} of **${fv(t.people_rejected)}** ${plural(t.people_rejected, "person", "people")} ${nv(t.rejected_profiles) === 1 ? "was" : "were"} rejected${at}${by}${meta.c ? "" : `, by **${fv(t.companies_rejecting)}** ${plural(t.companies_rejecting, "company", "companies")}`} [${b2!.id}].`);
  const sent = (x: Record<string, unknown>) => `${fv(x.profiles_sent)} ${plural(x.profiles_sent, "profile", "profiles")} sent`;
  out.push(
    "",
    `**Rejected profiles${at}${by}, by mentor** (most first; out of the profiles sent for each mentor's people) [${b1.id}]:`,
    ...named.map((x) => `- ${String(x.mentor)}: **${fv(x.rejected_profiles)}** of ${sent(x)} (${pct(x)}); people: ${fv(x.people_rejected)} of ${fv(x.people_sent)} sent [${b1.id}]`),
  );
  if (none) out.push(`- No mentor recorded: **${fv(none.rejected_profiles)}** of ${sent(none)} (${pct(none)}); people: ${fv(none.people_rejected)} of ${fv(none.people_sent)} sent; missing data, not a mentor [${b1.id}]`);
  const cs = b3 && !b3.error ? b3.rows : [];
  if (cs.length)
    out.push(
      "",
      `**Companies that rejected people of two or more mentors** (rejected profiles there, by mentor) [${b3!.id}]:`,
      ...cs.slice(0, 8).map((x) => `- ${String(x.company)}: **${fv(x.rejected_profiles)}** (${String(x.by_mentor ?? "")}${nv(x.with_no_mentor_recorded) ? `; ${fv(x.with_no_mentor_recorded)} with no mentor recorded` : ""}) [${b3!.id}]`),
    );
  return out.join("\n");
}

/** Where named companies' rows in a month come from (2026-12-26): their interviews dated that month, then the profiles first seen that month. */
function monthTraceHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const [b1, b2, b3, b4] = blocks;
  const t = b1 && !b1.error ? b1.rows[0] : undefined;
  if (!t) return null;
  const cos = Array.isArray(meta.companies) ? (meta.companies as string[]) : [];
  const month = String(meta.month ?? "");
  const one = cos.length === 1;
  const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}/.test(String(v ?? "")) ? new Date(`${String(v).slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "");
  const out = [`${andList(cos.map((c) => `**${c}**`))} ${one ? "has" : "have"} **${fv(t.interviews_dated_in_month)}** interview ${plural(t.interviews_dated_in_month, "round or test", "rounds or tests")} dated in ${month} [${b1!.id}].`];
  if (nv(t.interviews_with_no_date)) out.push(`**${fv(t.interviews_with_no_date)}** of ${one ? "its" : "their"} ${fv(t.interview_rows_in_all)} interview rows have no date recorded, so no month can be given for them [${b1!.id}].`);
  const sends = b3 && !b3.error ? b3.rows : [];
  const now = (x: Record<string, unknown>) =>
    andList(
      (
        [
          [x.hired, "hired"],
          [x.rejected, "rejected"],
          [x.in_company_rounds, "in company rounds now"],
          [x.rounds_not_started, "with rounds not started"],
          [x.role_on_hold, "with the role on hold"],
          [x.role_closed, "with the role closed"],
        ] as Array<[unknown, string]>
      )
        .filter(([n]) => nv(n))
        .map(([n, w]) => `${fv(n)} ${w}`),
    );
  if (sends.length)
    out.push(
      "",
      `**${one ? "Its" : "Their"} rows in the ${month} data** are profiles that first appeared in ${one ? "its company sheet" : "their company sheets"} that month [${b3!.id}]:`,
      ...sends.map((x) => `- ${String(x.company)}: ${fv(x.profiles)} ${plural(x.profiles, "profile", "profiles")}, first seen ${day(x.first_seen_on)}${day(x.last_seen_on) && day(x.last_seen_on) !== day(x.first_seen_on) ? ` to ${day(x.last_seen_on)}` : ""}${nv(x.send_dates_estimated) ? `; for ${fv(x.send_dates_estimated)} that day is an estimate (already in the sheet when we first read it)` : ""}; now ${now(x) || "with no status recorded"} [${b3!.id}]`),
    );
  else out.push(`No profile first appeared in ${one ? "its company sheet" : "their company sheets"} in ${month} [${(b3 ?? b1)!.id}].`);
  const ivs = b2 && !b2.error ? b2.rows : [];
  // "from December 2026 to December 2026" and "0 with no date" read oddly (2026-12-26 probes): one month is said once
  const span = (x: Record<string, unknown>) => (!x.first_month ? "" : String(x.first_month) === String(x.last_month) ? `all dated in ${ymLabel(x.first_month)}` : `dated from ${ymLabel(x.first_month)} to ${ymLabel(x.last_month)}`);
  if (ivs.length) out.push("", `**Interview rows**: ${ivs.map((x) => `${String(x.company)} ${fv(x.interview_rows)} (${[nv(x.with_no_date) ? `${fv(x.with_no_date)} with no date` : "", nv(x.with_no_date) && span(x) ? `the others ${span(x)}` : span(x)].filter(Boolean).join("; ")})`).join("; ")} [${b2!.id}].`);
  const all = b4 && !b4.error ? b4.rows : [];
  if (all.length) out.push(`**All profiles sent**: ${all.map((x) => `${String(x.company)} ${fv(x.profiles_in_all)}, first seen ${ymLabel(x.first_month_sent)}${x.last_month_sent !== x.first_month_sent ? `, last ${ymLabel(x.last_month_sent)}` : ""}`).join("; ")} [${b4!.id}].`);
  return out.join("\n");
}

/**
 * The ranking card's head (2026-12-27 review): the direct answer first (who leads, on the number the list is ranked by), then how
 * many people the list stands on, then the list with ties kept whole, how many listed are already hired, the strongest not
 * hired yet, and each person's résumé with where it was used when résumés are asked for. Every number is a block column.
 */
function rankingHead(meta: Record<string, unknown>, blocks: HeadBlock[], title: string): string | null {
  const b1 = blocks[0];
  if (!b1 || b1.error) return null;
  // each block by its role; a plan made before the roles were listed has the list first and the counts second
  const roles = Array.isArray(meta.blocks) ? (meta.blocks as string[]) : ["list", "cover"];
  const get = (role: string): HeadBlock | undefined => {
    const b = roles.includes(role) ? blocks[roles.indexOf(role)] : undefined;
    return b && !b.error ? b : undefined;
  };
  const cb = get("cover");
  const t = cb?.rows[0];
  if (meta.mode === "closest") {
    if (!b1.rows.length) return `No one is in a company's process right now [${b1.id}].`;
    const STATUS: Record<string, string> = { in_process: "in the company's rounds", awaiting: "round done, result awaited" };
    const lb = get("late");
    const late = lb?.rows[0];
    return [
      // how far the furthest ones are: "2 people wait at a second round or later; 0 of the rounds waiting are managerial or HR"
      ...(late ? [`**${fv(late.people_at_round_2_or_later)}** ${plural(late.people_at_round_2_or_later, "person is", "people are")} waiting at a company's second round or a later one, of the ${fv(late.people_with_a_round_pending)} with a company round still to come or waiting for a result; ${fv(late.rounds_pending_at_manager_or_hr)} of the rounds waiting are managerial or HR rounds [${lb!.id}].`] : []),
      `**${title}** (most company rounds cleared there first) [${b1.id}]:`,
      ...b1.rows.slice(0, 15).map((x) => `- **${String(x.name)}**: ${String(x.company)}${x.role ? ` (${String(x.role)})` : ""}, ${fv(x.company_rounds_cleared_here)} ${plural(x.company_rounds_cleared_here, "round", "rounds")} cleared there${x.rounds_cleared_here ? ` (${String(x.rounds_cleared_here)})` : ""}; ${STATUS[String(x.status)] ?? String(x.status)}${x.last_round ? `, now at ${String(x.last_round)}` : ""}`),
      // "1 profile of 1 person … at 1 company", not "1 profiles of 1 people" (2026-12-27 probe)
      ...(t ? [`In all, ${fv(t.profiles_in_process)} ${plural(t.profiles_in_process, "profile", "profiles")} of ${fv(t.people)} ${plural(t.people, "person is", "people are")} still in a company's process at ${fv(t.companies)} ${plural(t.companies, "company", "companies")}; ${fv(t.result_awaited)} ${plural(t.result_awaited, "is", "are")} waiting for a result [${cb!.id}].`] : []),
    ].join("\n");
  }
  const list = get("list");
  if (!list) return null;
  const mode = String(meta.mode ?? "overall");
  // a rate as a percentage only on 5 or more (or the smaller base the question asked for); below that "X of Y" alone
  const pctOf = (p: unknown, base: unknown, min = PCT_BASE) => (p !== null && p !== undefined && nv(base) >= min ? ` (${String(p)}%)` : "");
  const of = (a: unknown, b: unknown, p: unknown, min = PCT_BASE) => `${fv(a)} of ${fv(b)}${pctOf(p, b, min)}`;
  const minOurs = nv(meta.minOurs) || PCT_BASE;
  const trackName = (v: unknown) => TRACK_WORDS.find(([, code]) => code === v)?.[2] ?? String(v);
  const times = (v: unknown) => `${fv(v)} ${plural(v, "time", "times")}`;
  const hiredTxt = (x: Record<string, unknown>) => (nv(x.hired) ? `hired ${times(x.hired)}` : "no hire yet");
  const roundsTxt = (x: Record<string, unknown>) => (nv(x.company_rounds_decided) ? `cleared ${of(x.company_rounds_cleared, x.company_rounds_decided, x.company_clear_pct)} company rounds` : "");
  const decisionsTxt = (x: Record<string, unknown>) => (nv(x.company_decisions) ? `${of(x.company_yes, x.company_decisions, x.company_selection_pct, 3)} company decisions went their way` : "");
  const sentTxt = (x: Record<string, unknown>) => `${fv(x.profiles_sent)} ${plural(x.profiles_sent, "profile", "profiles")} sent`;
  // the round a "most rounds cleared" list counts: every company round, or the one round asked ("online assessments")
  const rNoun = Array.isArray(meta.roundNoun) && meta.roundNoun.length === 2 ? (meta.roundNoun as [string, string]) : ["company round", "company rounds"];
  const companyRate = (x: Record<string, unknown>) => `**${String(x.company_selection_pct)}%** of company decisions (${fv(x.company_yes)} of ${fv(x.company_decisions)}: ${fv(x.resume_shortlists)} résumé ${plural(x.resume_shortlists, "shortlist", "shortlists")}, ${fv(x.company_rounds_cleared)} ${plural(x.company_rounds_cleared, "round", "rounds")} cleared)`;
  const oursTxt = (x: Record<string, unknown>) => `we sent ${of(x.reviewed_sent, x.reviewed_applications, x.our_screening_pct, Math.min(PCT_BASE, minOurs))} reviewed applications`;
  // the latest résumé with where it was used; a row with no company or no way recorded says only what it has (2026-12-27)
  const link = (x: Record<string, unknown>): string => {
    const url = String(x.resume_url ?? "");
    if (!/^https?:\/\//.test(url)) return "";
    const how = x.resume_via === "sent_by_us" ? "sent by us" : x.resume_via === "applied" ? "applied" : "";
    const when = x.resume_on ? plainDate(String(x.resume_on).slice(0, 10)) ?? "" : "";
    const where = [x.resume_company ? String(x.resume_company) : "", [how, when].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    return `résumé: [Open resume](${url})${where ? ` (${where})` : ""}`;
  };
  const line = (x: Record<string, unknown>, kind: string): string => {
    const parts: string[] = [];
    const score = x.internal_score !== null && x.internal_score !== undefined ? `internal score ${String(x.internal_score)}` : "";
    const dsa = x.dsa_offline_cleared === true ? "DSA offline exam cleared" : "";
    switch (kind) {
      case "overall": parts.push(`combined score ${String(x.composite)}`, hiredTxt(x), roundsTxt(x), decisionsTxt(x), score, x.best_fit_score !== null && x.best_fit_score !== undefined ? `best fit score ${String(x.best_fit_score)}` : "", dsa, sentTxt(x)); break;
      case "company-results": parts.push(hiredTxt(x), nv(x.company_rounds_decided) ? `${fv(x.company_rounds_cleared)} company ${plural(x.company_rounds_cleared, "round", "rounds")} cleared, ${fv(x.company_rounds_rejected)} rejected` : "no company round yet", `${sentTxt(x)} to ${fv(x.companies_sent_to)} ${plural(x.companies_sent_to, "company", "companies")}`); break;
      case "company-rate": parts.push(companyRate(x), roundsTxt(x), hiredTxt(x), sentTxt(x)); break;
      case "screening-rate": parts.push(oursTxt(x), nv(x.hired) ? `hired ${times(x.hired)}` : ""); break;
      case "both": parts.push(`${String(x.company_selection_pct)}% of company decisions (${fv(x.company_yes)} of ${fv(x.company_decisions)})`, roundsTxt(x), oursTxt(x)); break;
      case "rounds": parts.push(`${fv(x.company_rounds_cleared)} ${plural(x.company_rounds_cleared, rNoun[0], rNoun[1])} cleared, ${fv(x.company_rounds_rejected)} rejected${pctOf(x.company_clear_pct, x.company_rounds_decided)}`, hiredTxt(x), sentTxt(x)); break;
      case "never-selected": parts.push(`sent to ${fv(x.companies_sent_to)} ${plural(x.companies_sent_to, "company", "companies")} (${fv(x.profiles_sent)} ${plural(x.profiles_sent, "profile", "profiles")})`, `${fv(x.rejected_profiles)} rejected, ${fv(x.closed_or_on_hold)} closed or on hold`, `${fv(x.company_rounds_cleared)} company ${plural(x.company_rounds_cleared, "round", "rounds")} cleared`, score); break;
      case "never-sent":
        parts.push(score, nv(x.applications) ? `${fv(x.applications)} ${plural(x.applications, "application", "applications")}` : "no applications");
        if (x.readable_resume === false) parts.push("no readable résumé on file");
        if ("open_role_matches" in x) parts.push(nv(x.open_role_matches) ? `${fv(x.open_role_matches)} open-role ${plural(x.open_role_matches, "match", "matches")}` : "no open-role match");
        if (nv(x.not_sent_reviews)) parts.push(`our review said not to send${x.latest_not_sent_reason ? ` (${String(x.latest_not_sent_reason)})` : ""}`);
        break;
      case "fit": parts.push(`best fit score ${String(x.best_fit_score)}`, `shortlisted in ${fv(x.tool_shortlists)} of ${fv(x.tool_checks)} screening-tool ${plural(x.tool_checks, "check", "checks")}`, nv(x.hired) ? `hired ${times(x.hired)}` : ""); break;
      case "internal": parts.push(score, sentTxt(x), hiredTxt(x), roundsTxt(x), dsa); break;
    }
    // "who should we send to the open roles": the open roles our matching tool found for them (2026-12-27)
    if (kind !== "never-sent" && "open_role_matches" in x) parts.push(`${fv(x.open_role_matches)} open-role ${plural(x.open_role_matches, "match", "matches")}`);
    return `**${String(x.name)}**${x.track ? ` (${trackName(x.track)})` : ""}: ${[...parts, link(x)].filter(Boolean).join("; ")}`;
  };
  // one list with ties kept whole: "12 shown for the 10 asked for: a tie at the cut", "… and 3 more tied"
  const listOf = (b: HeadBlock, heading: string, kind: string): string[] => {
    if (!b.rows.length) return [`**${heading}**: no one reaches the base yet [${b.id}].`];
    const r0 = b.rows[0];
    // "asked" sits next to the number it names (the top_asked column), so the number check reads it right; a tie wider than
    // the 30 rows shown says how many are shown, from its own column (2026-12-27: "34 shown" when 30 were)
    const tie = nv(r0.more_tied_left_out) && r0.rows_shown !== undefined
      ? ` (${fv(r0.in_the_top)} people make the top ${fv(r0.top_asked)} asked for, because of a tie at the cut; the first ${fv(r0.rows_shown)} are shown)`
      : nv(r0.in_the_top) > nv(r0.top_asked) ? ` (${fv(r0.in_the_top)} shown for the ${fv(r0.top_asked)} asked for: a tie at the cut)` : "";
    return [
      `**${heading}**${tie} [${b.id}]:`,
      ...b.rows.map((x) => `- ${line(x, kind)}`),
      ...(nv(r0.more_tied_left_out) ? [`- … and ${fv(r0.more_tied_left_out)} more tied with the last one listed [${b.id}]`] : []),
    ];
  };
  const rows = list.rows;
  const x0 = rows[0];
  const top = x0 ? rows.filter((x) => nv(x.pos) === nv(x0.pos)).slice(0, 5) : [];
  const one = top.length === 1;
  const names = andList(top.map((x) => `**${String(x.name)}**`));
  const sc = `${meta.scope ? ` ${String(meta.scope)}` : ""}${meta.c ? ` at ${String(meta.c)}` : ""}`;
  // the counts are about the group (track, batch, mentor, skill), not the list's own filter ("not yet sent to Calix")
  const gsc = meta.group === undefined ? sc : `${meta.group ? ` ${String(meta.group)}` : ""}${meta.c ? ` at ${String(meta.c)}` : ""}`;
  const L = `[${list.id}]`;
  const E = cb ? `[${cb.id}]` : "";
  const have = (v: unknown) => plural(v, "has", "have");
  // the group the list stands on (a track, a batch, a mentor's people): its size, its hires and rounds, and how many have the
  // field recorded, so "28 in the backend track" is read against the 191 of 500 with a track (2026-12-27)
  // a skill group ("top 3 java candidates") is a keyword search of résumés, said as such, with how many have a résumé on file
  const groupKey = t ? Object.keys(t).find((x) => /^people_in_this_|^people_whose_resume_mentions_it$/.test(x)) : undefined;
  const recordedKey = t ? Object.keys(t).find((x) => /^people_with_a_\w+_recorded$/.test(x)) : undefined;
  // 2026-12-27 (v-r02): the group's people our screening tool scored are said too, and the pool-wide count of people with the
  // field recorded is its own sentence: "42 people are in Varek's group (191 of the 500 ...)" bound 191 to the group
  const toolN = t && nv(t.people_scored_by_our_tool) ? `, and our screening tool has scored ${fv(t.people_scored_by_our_tool)} of them` : "";
  const groupLine = t && groupKey
    ? `${groupKey === "people_whose_resume_mentions_it"
        ? `**${fv(t[groupKey])}** people have a résumé that mentions ${String(meta.skill)}, going by a keyword search of the résumés, not a fit check${t.people_with_a_readable_resume !== undefined ? ` (of the ${fv(t.pool_people)} people in our assessed pool, ${fv(t.people_with_a_readable_resume)} have a readable résumé on file)` : ""}`
        : `**${fv(t[groupKey])}** people are${gsc}`}; ${nv(t.people_hired) ? `${fv(t.people_hired)} of them ${have(t.people_hired)} been hired` : "none of them has been hired yet"}${meta.pay ? ` ${String(meta.pay)}` : ""}${toolN ? "," : ", and"} ${fv(t.people_with_a_round_cleared)} ${have(t.people_with_a_round_cleared)} cleared at least one ${rNoun[0]}${toolN} ${E}.${recordedKey ? ` (A ${recordedKey.replace(/^people_with_a_|_recorded$/g, "")} is recorded for ${fv(t[recordedKey])} of the ${fv(t.pool_people)} people in our assessed pool ${E}.)` : ""}`
    : "";
  // the profiles counted: the group's, and only those in roles paying the floor asked (2026-12-27)
  const sentScope = [meta.group ?? meta.scope, meta.pay].filter(Boolean).map(String).join(", ");
  const poolLine = t
    ? groupLine ||
      // "sent to Calix", not "sent to a company at Calix"; the hires-between-them clause only when someone was hired twice
      // a pay floor asked: the profiles in those roles too ("514 profiles to 10 LPA+ roles", 2026-12-27 v-n044)
      `Of the **${fv(t.people_sent_to_a_company)}** people we have sent to ${meta.c ? String(meta.c) : "a company"}${sentScope ? ` ${sentScope}` : ""}${meta.pay && t.profiles_sent_in_all !== undefined ? ` (**${fv(t.profiles_sent_in_all)}** profiles)` : ""}, **${fv(t.people_hired)}** ${have(t.people_hired)} been hired and **${fv(t.people_with_a_round_cleared)}** ${have(t.people_with_a_round_cleared)} cleared at least one ${rNoun[0]} ${E}.${nv(t.hires_in_all) > nv(t.people_hired) ? ` Those hired people have **${fv(t.hires_in_all)}** hires between them (${fv(t.people_hired_more_than_once)} hired more than once) ${E}.` : ""}${nv(t.people_scored_by_our_tool) ? ` Our screening tool has scored **${fv(t.people_scored_by_our_tool)}** people${meta.c ? ` for ${String(meta.c)}` : ""} ${E}.` : ""}`
    : "";
  const reviewsLine = t && t.reviewed_applications_in_all !== undefined
    ? `Overall we sent **${fv(t.reviewed_sent_in_all)}** of the **${fv(t.reviewed_applications_in_all)}** applications we reviewed (**${String(t.reviewed_sent_pct)}%**), and sent **${fv(t.people_sent_after_review)}** of the **${fv(t.people_reviewed)}** people we reviewed at least once ${E}.${t.first_review_on ? ` Our reviews cover ${fv(t.jobs_reviewed)} jobs from ${plainDate(String(t.first_review_on).slice(0, 10)) ?? String(t.first_review_on)} to ${plainDate(String(t.last_review_on).slice(0, 10)) ?? String(t.last_review_on)} ${E}.` : ""}`
    : "";
  // who to send next: how many people the list chose from, from its own column
  const chooseLine = t && t.people_to_choose_from !== undefined
    ? `The list chooses from **${fv(t.people_to_choose_from)}** ${plural(t.people_to_choose_from, "person", "people")}${gsc} not hired yet${meta.sendTo ? ` and not yet sent to ${String(meta.sendTo)}` : " with at least one open-role match from our matching tool"} ${E}.`
    : "";
  const out: string[] = [];
  const hiredInList = x0 && nv(x0.hired_in_this_list) && !["never-selected", "never-sent", "screening-rate"].includes(mode) ? [`${fv(x0.hired_in_this_list)} of the ${fv(x0.in_the_top)} people listed ${have(x0.hired_in_this_list)} already been hired ${L}.`] : [];
  if (!x0) {
    out.push(`No one in the data fits this yet ${L}.`, ...(mode === "never-sent" || mode === "screening-rate" || mode === "both-rates" ? [] : [poolLine]));
  } else if (mode === "overall") {
    out.push(`${names} ${one ? "ranks" : "rank"} first${sc} on all the measures together, with a combined score of **${String(x0.composite)}** out of 100${one ? `: ${[hiredTxt(x0), roundsTxt(x0)].filter(Boolean).join(", ")}` : " each"} ${L}.`, chooseLine, poolLine, ...listOf(list, title, mode), ...hiredInList);
  } else if (mode === "company-results") {
    out.push(`${names} ${one ? "leads" : "lead"} on what companies decided${sc}: ${hiredTxt(x0)}${one ? "" : " each"}, with ${fv(x0.company_rounds_cleared)} company ${plural(x0.company_rounds_cleared, "round", "rounds")} cleared and ${fv(x0.company_rounds_rejected)} rejected${one ? "" : " each"} ${L}.`, chooseLine, poolLine, ...listOf(list, title, mode), ...hiredInList);
  } else if (mode === "company-rate" || mode === "both-rates") {
    const minSent = nv(meta.minSent);
    const bb = mode === "both-rates" ? get("both") : undefined;
    const y0 = bb?.rows[0];
    const bothTop = bb ? bb.rows.filter((x) => nv(x.pos) === nv(y0?.pos)).slice(0, 5) : [];
    const lead =
      y0 && bb
        ? bothTop.length === 1
          ? `**${String(y0.name)}** is highest on both${sc}: ${String(y0.company_selection_pct)}% of company decisions went their way (${fv(y0.company_yes)} of ${fv(y0.company_decisions)}), and we sent ${fv(y0.reviewed_sent)} of their ${fv(y0.reviewed_applications)} reviewed applications (${String(y0.our_screening_pct)}%) [${bb.id}].`
          : `${andList(bothTop.map((x) => `**${String(x.name)}**`))} are highest on both${sc} [${bb.id}].`
        : `${names} ${one ? "has" : "have"} the highest company selection rate${sc}${minSent ? ` among people with ${fv(minSent)} or more profiles sent` : ""}: **${String(x0.company_selection_pct)}%** (${fv(x0.company_yes)} of ${fv(x0.company_decisions)} company decisions${one ? "" : " each"}) ${L}.`;
    const rateLine = t
      ? mode === "both-rates"
        ? `${reviewsLine} **${fv(t[`people_with_${nv(meta.minRate) || PCT_BASE}_or_more_company_decisions`])}** people have ${fv(nv(meta.minRate) || PCT_BASE)} or more company decisions, **${fv(t[`people_with_${nv(meta.minOurs) || PCT_BASE}_or_more_reviewed`])}** have ${fv(nv(meta.minOurs) || PCT_BASE)} or more reviewed applications, and **${fv(t.people_with_both)}** have both ${E}.`
        : minSent && t[`people_with_${minSent}_or_more_profiles_sent`] !== undefined
          ? `Of the **${fv(t[`people_with_${minSent}_or_more_profiles_sent`])}** people with ${fv(minSent)} or more profiles sent, **${fv(t.of_them_hired)}** ${have(t.of_them_hired)} been hired at least once, **${fv(t.of_them_with_a_round_cleared)}** ${have(t.of_them_with_a_round_cleared)} cleared at least one company round and **${fv(t.of_them_with_neither)}** ${have(t.of_them_with_neither)} neither ${E}. **${fv(t[`of_them_with_${nv(meta.minRate) || PCT_BASE}_or_more_company_decisions`])}** of them have ${fv(nv(meta.minRate) || PCT_BASE)} or more company decisions, the base for a fair rate ${E}.`
          : `**${fv(t[`people_with_${nv(meta.minRate) || PCT_BASE}_or_more_company_decisions`])}** of the ${fv(t.people_sent_to_a_company)} people we have sent to a company${sc} have ${fv(nv(meta.minRate) || PCT_BASE)} or more company decisions, the base for a fair rate ${E}.`
      : "";
    out.push(lead, rateLine, ...listOf(list, title, "company-rate"), ...hiredInList);
    const ob = get("ours");
    if (ob) out.push(...listOf(ob, ob === list ? title : `Sent most often after our review (${fv(nv(meta.minOurs) || PCT_BASE)} or more reviewed applications)`, "screening-rate"));
    if (bb) out.push(...listOf(bb, `High on both: company selection rate and our screening rate`, "both"));
  } else if (mode === "screening-rate") {
    out.push(`${names} ${one ? "is the one" : "are the ones"} we send most often after our review${sc}: we sent ${fv(x0.reviewed_sent)} of ${fv(x0.reviewed_applications)} reviewed applications (**${String(x0.our_screening_pct)}%**)${one ? "" : " each"} ${L}.`, reviewsLine, ...(t ? [`**${fv(t[`people_with_${nv(meta.minOurs) || PCT_BASE}_or_more_reviewed`])}** people have ${fv(nv(meta.minOurs) || PCT_BASE)} or more reviewed applications, the base for a fair rate; people with no review are not in it ${E}.`] : []), ...listOf(list, title, mode));
  } else if (mode === "rounds") {
    // one round asked: its clears and rejections in all, and the people with 2 or more of it (2026-12-27, v-n046)
    const many = nv(meta.many) || 5;
    const atLeast = t?.[`people_with_${many}_or_more_rounds_cleared`];
    const roundsAll = !t
      ? ""
      : groupLine ||
        (meta.round
          ? `In all, **${fv(t.company_rounds_cleared_in_all)}** ${rNoun[1]} have been cleared (by **${fv(t.people_with_a_round_cleared)}** people${sc}) and **${fv(t.company_rounds_rejected_in_all)}** rejected; **${fv(atLeast)}** ${plural(atLeast, "person has", "people have")} cleared ${many} or more ${E}.`
          : `In all, **${fv(t.company_rounds_cleared_in_all)}** company rounds have been cleared by **${fv(t.people_with_a_round_cleared)}** people${sc}; **${fv(atLeast)}** of them have cleared ${many} or more ${E}.`);
    out.push(`${names} cleared the most ${rNoun[1]}${sc}: **${fv(x0.company_rounds_cleared)}**${one ? `, with ${fv(x0.company_rounds_rejected)} rejected` : " each"} ${L}.`, roundsAll, ...listOf(list, title, mode), ...hiredInList);
  } else if (mode === "never-selected") {
    out.push(`${names} ${one ? "has" : "have"} been sent to the most companies without a hire${sc}: **${fv(x0.companies_sent_to)}** companies${one ? ` (${fv(x0.profiles_sent)} profiles)` : " each"} ${L}.`, ...(t ? [`**${fv(t.people_sent_never_hired)}** of the **${fv(t.people_sent_to_a_company)}** people we have sent to a company${sc} have no hire yet; **${fv(t.of_them_sent_to_10_or_more_companies)}** of them were sent to 10 or more companies, and **${fv(t.of_them_with_no_round_cleared)}** have never cleared a company round ${E}.`] : []), ...listOf(list, title, mode));
  } else if (mode === "never-sent") {
    out.push(
      // job-eligible people only when the question said "eligible"; otherwise everyone in the group (2026-12-27)
      ...(t
        ? [
            meta.eligible === false && t.people_never_sent !== undefined
              ? `Of the **${fv(t[groupKey ?? "people_in_scope"] ?? t.people_in_scope)}** people${gsc || " in our assessed pool"}, **${fv(t.people_never_sent)}** have never been sent to any company; **${fv(t.never_sent_who_applied)}** of them have applied to jobs on HubSpot themselves ${E}.`
              : `**${fv(t.job_eligible_never_sent)}** of the **${fv(t.job_eligible_people)}** job-eligible people${sc} have never been sent to any company; **${fv(t.never_sent_who_applied_on_hubspot)}** of them have applied to jobs on HubSpot themselves ${E}.`,
          ]
        : []),
      `The highest internal score among them is **${String(x0.internal_score ?? "not recorded")}** (${names}) ${L}.`,
      ...(t ? [`Of the **${fv(t.people_asked_about)}** people this question asks about, ${fv(t.of_them_with_no_open_role_match)} have no open-role match, ${fv(t.of_them_who_never_applied)} never applied to a job on HubSpot and ${fv(t.of_them_with_a_review_not_sent)} have a review where we did not send them ${E}.`] : []),
      ...listOf(list, title, mode),
    );
  } else if (mode === "fit") {
    // each count right after its own words, and no "out of 100" beside a fit score (it is a match score, not marks)
    out.push(...(t ? [`**${fv(t.people_at_the_top_fit_score)}** ${plural(t.people_at_the_top_fit_score, "person has", "people have")} the highest fit score our screening tool has given${sc}: **${String(t.top_fit_score)}** ${E}. **${fv(t.people_with_fit_90_or_more)}** people have a fit score of 90 or more, of the **${fv(t.people_scored_by_our_tool)}** people our screening tool has scored ${E}.`] : [`${names} ${one ? "has" : "have"} the highest fit score from our screening tool: **${String(x0.best_fit_score)}** ${L}.`]), ...listOf(list, title, mode), ...hiredInList);
  } else if (mode === "internal") {
    out.push(`The highest internal score (our own Academy score, out of 100)${sc} is **${String(x0.internal_score)}**: ${one ? `${names}, ${sentTxt(x0)}, ${hiredTxt(x0)}` : `${names} share it`} ${L}.`, ...(t && t.cut_score !== null && t.cut_score !== undefined ? [`**${fv(t.people_at_or_above_the_cut)}** people score ${String(t.cut_score)} or more; ${fv(t.of_them_hired)} of them ${have(t.of_them_hired)} been hired ${E}.`] : []), groupLine, ...listOf(list, title, mode), ...hiredInList);
  }
  // the card counts every date: a period named in the question is said not to cut it, never silently dropped (2026-12-27 probe:
  // "who cleared the most rounds this month" got all-time counts with no word about it); the period's own words are not
  // repeated, so no number of it ("last 30 days") reaches the number check
  if (meta.allDates === true && x0) out.splice(1, 0, `These numbers cover all dates: the ranking does not cut by the period you named.`);
  // only when the list has hired people: with none hired, the list is already who to send next (2026-12-27: the backend top 10
  // had no hire, and the same five names came again under "Strongest not hired yet")
  const ub = get("unhired");
  if (ub && ub.rows.length && nv(x0?.hired_in_this_list)) out.push(`**Strongest not hired yet** [${ub.id}]: ${ub.rows.map((x) => `${String(x.name)} (${mode === "overall" ? `combined score ${String(x.composite)}` : `${fv(x.company_rounds_cleared)} company ${plural(x.company_rounds_cleared, "round", "rounds")} cleared`})`).join("; ")}.`);
  return out.filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------------
// 22. The companies and roles taken on in a month (the CRPs master): "all the companies onboarded in december", "total openings
//     in december", "which december roles have no profile sent yet", "open, on hold and closed", "which pay 8 LPA or more"
//     (2026-12-25: the app said "42 companies or roles" for 31 companies with 42 roles)
// ---------------------------------------------------------------------------------------------------------------------------

// ROLE_WORDS is shared (section 0): "JDs", "job descriptions" and "postings" are roles too (2026-12-26)
const PAY_WORDS = /\bpay\w*|\blpa\b|\bctc\b|\bsalar\w*|\bpackages?\b|\d\s*l\b/;
// "which companies did we not send any profile to", "haven't sent" are the same question (2026-12-26 sweep)
// "nobody sent yet", "no one forwarded" (2026-12-27, v-n042: "nobody sent" went to the plain applications list)
// "havent got even one profile sent", "not a single cv forwarded", "zero profiles shared", "nobody pitched", "without any cvs"
// (2026-12-27, v-n019 went to the AI planner); "no." stays out, so "no. of profiles sent" is a count of what was sent
const UNSENT = new RegExp(
  /\bno profiles? (?:sent|shared|forwarded)\b|\bnot (?:yet )?(?:sent|shared|forwarded)\b|\bnothing (?:sent|shared|forwarded)\b|\bwithout (?:any |a )?profiles?\b|\b(?:no ?one|nobody|none) (?:(?:has |have |had )?(?:was|been|got|is|are) )?(?:sent|shared|forwarded)\b|\bzero profiles?\b|\bno profiles? yet\b|\b(?:not|never) (?:yet )?(?:send|share|forward)\b|\bnever (?:sent|shared|forwarded)\b|\b(?:didn|haven|hasn)['’]?t (?:we |they )?(?:yet )?(?:sen[dt]|shared?|forwarded)\b/.source +
    String.raw`|\b(?:not (?:even )?(?:one|a single)|no(?!\.?\s*of\b)(?!\s*[,!])|zero|0|nobody|no ?one|none)\b[^.?]{0,25}\b(?:sent|shared|forwarded|submitted|pushed|pitched)\b|\b(?:haven['’]?t|havent|hasn['’]?t|hasnt|didn['’]?t|didnt|never|not yet)\s+(?:been\s+)?(?:got|gotten|received|had|seen)\s+(?:even\s+)?(?:one|a single|any)\b[^.?]{0,20}\b(?:profiles?|cvs?|resumes?|candidates?|sent|shared|forwarded|submitted)\b|\bwithout (?:any |a )?(?:profiles?|cvs?|resumes?|candidates?|sends?)\b`,
);
/** "8 LPA", "8+ LPA", "8 lakh", "8l": the pay floor asked about, or null */
export function payFloorOf(question: string): number | null {
  const m = /(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:lpa|l\b|lakhs?|lacs?)/i.exec(question);
  return m ? Number(m[1]) : null;
}

export function asksOnboarded(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  // any period the CRPs master can answer by month: "in december", "oct-dec", "in Q4", "since 1 nov" (2026-12-26)
  if (APPS.test(q) || WHY.test(q) || !spanOf(question)) return false;
  if (/\bplace\w*|\bhire[sd]?\b|\bhiring\b|\bselect\w*|\binterviews?\b|\bskills?\b|\btech\b/.test(q) || HIRE_WORDS.test(q) || REJECT_WORDS.test(q)) return false;
  // "which candidates got new jobs in december" asks who was hired, not which roles came in; "did we get new jobs" still counts
  // the roles (2026-12-27 probe)
  if (/\b(?:who|candidates?|students?|people|ppl|learners?|mentees?|any ?one|anybody|some ?one)\b[^.?!]{0,40}?\b(?:got|gets?|getting|landed|secured|found)(?: (?:an?|the|new))* jobs?\b/.test(q)) return false;
  // "how many openings need python in december": the roles that ask for the skill, not every role of the month (2026-12-27 probe)
  if (skillsIn(question).length && asksSkillsDemand(question)) return false;
  // "how many companies did we send profiles to": the profiles we sent, not the companies taken on
  if ((SENT_WORDS.test(q) || PROFILE_WORDS.test(q)) && !UNSENT.test(q)) return false;
  // the shared words (section 0): "clients", "JDs", "job descriptions", "no. of openings" (2026-12-26)
  const counted = COUNT_WORDS.test(q) || /\b(?:list|which|all)\b/.test(q);
  // "oct roles paying 5 lpa or more", "nov jds with ctc": a month's roles by pay need no "which" (2026-12-27, went to the AI
  // planner); "nov roles with zero profiles shared", "roles from september with nobody sent": roles with nothing sent
  // (2026-12-27, v-n019); a person subject ("students with no profile sent") is not a role question
  // ("students not sent to any company in november" asks about people: the not-sent list's, 2026-12-27 probe)
  const peopleFirst = new RegExp(String.raw`^\W*(?:(?:which|list|show|all|the|our|how many|no\.? of|number of)\s+)*${PEOPLE_NOUNS.source}`).test(q);
  const unsentRoles = UNSENT.test(q) && (ROLE_WORDS.test(q) || COMPANY_WORDS.test(q)) && !PEOPLE_NOUNS.test(q);
  return ONBOARDED.test(q) || (COMPANY_WORDS.test(q) && (ROLE_WORDS.test(q) || PAY_WORDS.test(q) || (UNSENT.test(q) && !peopleFirst) || /\bonboard\w*|\blist\b|\ball\b/.test(q) || COUNT_WORDS.test(q))) || (counted && ROLE_WORDS.test(q)) || (ROLE_WORDS.test(q) && PAY_WORDS.test(q)) || unsentRoles;
}

export function onboardedPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksOnboarded(question) || r.people.length || r.ambiguousPeople.length || r.companies.length) return null;
  const q = unaccent(question.toLowerCase());
  // the CRPs master lists roles by month, so a period counts every month it touches; one month gives the same SQL as before
  // (2026-12-26: "how many roles came in oct-dec" and "companies onboarded in Q4" went to the AI planner)
  const p = spanOf(question)!;
  const label = crpLabelOf(p);
  const inP = crpDuringOf(p);
  const crpNames = [...new Set(p.months.map((x) => x.crp))];
  const floor = payFloorOf(question);
  const mode = UNSENT.test(q)
    ? "unsent"
    : floor !== null || PAY_WORDS.test(q)
      ? "pay"
      : /\bopen\b|\bon ?hold\b|\bclosed\b|\bactive\b|\brunning\b|\bstatus\b/.test(q)
        ? "state"
        : /\btheir roles\b|\beach role\b|\broles? and\b|\bwith (?:their |the )?roles\b|\brole ?wise\b|\bper role\b|\bevery role\b|\bjds?\b|\bjob descriptions?\b|\bjob posts?\b|\bpostings?\b/.test(q)
          ? "roles"
          : /\bopenings?\b|\bpositions?\b|\bvacanc\w*|\bheadcount\b/.test(q) && !COMPANY_WORDS.test(q)
            ? "openings"
            : "companies";
  // every block reads the month's roles once each, never the CRP lines (2026-12-26 review: "42 roles", "36 open, 4 on hold and
  // 2 closed", "17 roles with no profile sent" were all line counts; the month has 40 roles: 35 open, 4 on hold, 1 closed)
  const crpIn = crpSql(p, CRP_START);
  // several months ("October to December", "Q4", "till 15 Dec"): each job once across them (jobsOnce), a job listed in October
  // and again in November is one role (2026-12-27); one month: rolesOnce
  const roles = `(${rolesIn(p)}) r`;
  const unsent = `r.academy_sent = 0 and r.profiles_in_sheet = 0`;
  // the company's own sheet for that month already holds other profiles (Edge, Academy non-assessed, not identified), so for
  // that role "no profile sent" is false even when no assessed profile went (4 of December's roles); crp_months has no year
  const sheetMonths = crpNames.length === 1 ? `\\y${crpNames[0]}\\y` : `\\y(?:${crpNames.join("|")})\\y`;
  const sheetAt = (a: string) => `${a}.kind = 'shared' and ${a}.profiles > 0 and ${crpNames.length ? `${a}.crp_months ~ ${lit(sheetMonths)}` : "true"}`;
  const sheet = sheetAt("pf");
  // which ROLE the sheet's profiles are for (2026-12-27, v-n019): a tab names a role when the CRP role is inside the tab's name
  // ("JD - 1 || Data apprentice" is AHEAD's Data Apprentice), so AHEAD's SDE Intern, with no tab of its own while its other
  // November roles have theirs, has nothing sent. When the tabs can't be told apart (the company has one role in the period,
  // or no tab names any of its roles: "JD-1", "Batch 1"), the company's sheet counts for each of its roles, as before
  // (December: 11 roles at 8 companies either way; November: 3 roles at 3 companies, not 2)
  // (the CRP lines are read straight from requirements here, and the flag once per role below: the guard caps SQL at 6,000 chars)
  const names = (a: string, role: string) => `position(lower(${role}) in lower(${a}.role)) > 0`;
  const blind = `((select count(distinct coalesce(${REAL_JOB}, 'role:' || coalesce(role, ''))) from requirements q2 where q2.company = r.company and ${crpIn}) = 1 or not exists (select 1 from requirements q3 join product_funnel pf3 on pf3.company = q3.company where q3.company = r.company and ${crpIn} and ${sheetAt("pf3")} and ${names("pf3", "q3.role")}))`;
  const forRole = `pf.company = r.company and (${names("pf", "r.role")} or ${blind})`;
  const inSheet = `exists (select 1 from product_funnel pf where ${sheet} and ${forRole})`;
  const flagged = `(select r.*, ${inSheet} as in_sheet from ${roles}) r`;
  const pay =
    floor !== null
      ? `, ${floor} as pay_floor_lpa, count(distinct company) filter (where ctc_min >= ${floor}) as companies_at_or_above_pay_floor, count(*) filter (where ctc_min >= ${floor}) as roles_at_or_above_pay_floor, count(*) filter (where ctc_min < ${floor}) as roles_below_pay_floor`
      : "";
  const totals = sql(
    `${cap(label)}: companies, roles and openings taken on (CRPs master, each role once)`,
    `select count(distinct company) as companies, count(*) as roles, coalesce(sum(crp_lines), 0) as crp_lines, coalesce(sum(openings), 0) as openings,
      (select coalesce(sum(openings), 0) from requirements where ${crpIn}) as openings_on_all_crp_lines,
      count(*) filter (where state = 'open') as open_roles, count(*) filter (where state = 'on_hold') as on_hold_roles, count(*) filter (where state = 'closed') as closed_roles,
      count(distinct company) filter (where state = 'open') as companies_with_open_roles, min(ctc_min) as lowest_ctc_lpa, max(ctc_max) as highest_ctc_lpa,
      count(*) filter (where ${unsent}) as roles_with_no_assessed_profile_sent, count(*) filter (where ${unsent} and not r.in_sheet) as roles_with_nothing_sent_at_all,
      count(distinct company) filter (where ${unsent} and not r.in_sheet) as companies_with_nothing_sent_at_all, count(*) filter (where ${unsent} and r.in_sheet) as roles_with_only_other_profiles_in_the_sheet,
      count(distinct company) filter (where ${unsent}) as companies_with_no_assessed_profile_sent${pay}
      from ${flagged}`,
  );
  const calls: PlanCall[] = [totals];
  if (mode === "unsent")
    calls.push(
      sql(
        `${cap(label)} roles with no profile from our assessed pool yet, and the other profiles already in the company's sheet for them`,
        `select * from (select r.company, r.role, r.openings, r.state, r.ctc_text,
          (select string_agg(distinct pf.product, ', ' order by pf.product) from product_funnel pf where ${sheet} and ${forRole}) as other_profiles_in_the_company_sheet
          from ${roles} where ${unsent}) x order by (other_profiles_in_the_company_sheet is not null), company, role`,
      ),
    );
  else if (mode === "pay") {
    // the parsed LPA before the CTC as written (2026-12-27, v-n021 with no AI writer): the table under the head reads a row's
    // first number to see whether the head gave it, and "50000" (a monthly rupee amount the head prints as 6 LPA) came out
    // again as "50,000 CTC"
    calls.push(sql(`${cap(label)} roles${floor !== null ? ` paying ${floor} LPA or more` : ", by pay"}`, `select company, role, ctc_min, ctc_max, ctc_text, openings, state from ${roles}${floor !== null ? ` where ctc_min >= ${floor}` : ""} order by ctc_min desc nulls last, ctc_max desc nulls last, company, role limit 60`));
    if (floor !== null) calls.push(sql(`${cap(label)} roles paying less than ${floor} LPA`, `select company, role, ctc_min, ctc_max, ctc_text from ${roles} where ctc_min < ${floor} order by ctc_min, company, role limit 20`));
  } else if (mode === "state") calls.push(sql(`${cap(label)} roles that are not open now (on hold or closed)`, `select coalesce(state, 'not recorded') as state, company, role, openings from ${roles} where state is null or state <> 'open' order by 1, company, role limit 60`));
  else if (mode === "roles") calls.push(sql(`${cap(label)} roles, company by company`, `select company, role, openings, ctc_text, state from ${roles} order by company, role limit 80`));
  else if (mode === "openings") calls.push(sql(`${cap(label)} roles by openings`, `select company, role, openings from ${roles} where openings > 0 order by openings desc, company, role limit 60`));
  else calls.push(sql(`${cap(label)} companies (CRPs master)`, `select company, count(*) as roles, coalesce(sum(openings), 0) as openings, count(*) filter (where state = 'open') as open_roles from ${roles} group by company order by openings desc, roles desc, company limit 80`));
  return {
    intent: mode === "state" ? "aggregate" : "list",
    exact: true,
    recipe: "onboarded",
    standalone:
      mode === "unsent"
        ? `${cap(label)} roles with no profile sent yet`
        : mode === "pay"
          ? `${cap(label)} roles${floor !== null ? ` paying ${floor} LPA or more` : " and their pay"}`
          : mode === "state"
            ? `How many ${label} roles are open, on hold and closed`
            : mode === "openings"
              ? `How many openings the ${label} roles have`
              : `The companies and roles taken on ${inP}`,
    meta: { mode, label, during: inP, crpNote: crpNoteOf(p), floor, byCompany: COMPANY_WORDS.test(q) },
    assume:
      mode === "unsent"
        ? `How I counted: the ${label} roles in the CRPs master, each role once; nothing sent means the CRPs count, the role's own sheet and the role's tab in the company's sheet for that month show no profile (when the tabs don't say which role they are for, the company's whole sheet counts).`
        : mode === "pay"
          ? `How I counted: the ${label} roles in the CRPs master, each role once, by the lower end of each role's CTC in LPA (lakh rupees a year).`
          : `How I counted: the companies and roles in the CRPs master ${p.kind === "until" ? inP : `for ${label}`}, each role once (a role listed on two lines counts once).`,
    notes: [`Everything is listed above your text: do not list it again. Say in one or two sentences what stands out, then 1-2 things to do, each tied to a number.`],
    calls,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 23. What companies ask for: "what skills do companies need most", "most asked skills in december roles", "how many roles need
//     python and how many of our people know it", "which companies are hiring for GenAI or LLM roles"
// ---------------------------------------------------------------------------------------------------------------------------

/**
 * Skills a question can name: the must-have tags that ARE the skill in a role's list (2026-12-27: a role counts only when the
 * skill is one of its must-haves, the way the team counts; "%java%" also found JavaScript roles and "%rag%" found "storage"),
 * and the words that find it in a résumé (Postgres regex, whole words).
 */
type Skill = { name: string; re: RegExp; tags: string[]; words: string };
// `parts`: the separate must-have tags inside a group. Counting roles, a question that names only one of them means that one
// (2026-12-27: "how many roles need docker" counted the Kubernetes-only role too); ranking keeps the whole group.
const SKILLS: Array<Skill & { parts?: Skill[] }> = [
  {
    name: "GenAI / LLM", re: /\bgen ?ai\b|\bgenerative ai\b|\bllms?\b|\blarge language\b/, tags: ["genai", "gen ai", "generative ai", "llm", "llms"], words: String.raw`\y(gen ?ai|generative ai|llms?|large language models?)\y`,
    parts: [
      { name: "GenAI", re: /\bgen ?ai\b|\bgenerative ai\b/, tags: ["genai", "gen ai", "generative ai"], words: String.raw`\y(gen ?ai|generative ai)\y` },
      { name: "LLM", re: /\bllms?\b|\blarge language\b/, tags: ["llm", "llms"], words: String.raw`\y(llms?|large language models?)\y` },
    ],
  },
  { name: "RAG", re: /\brag\b/, tags: ["rag"], words: String.raw`\yrag\y` },
  { name: "Agentic AI", re: /\bagentic\b|\bai agents?\b/, tags: ["agentic ai", "ai agents", "agentic"], words: String.raw`\y(agentic|ai agents?)\y` },
  { name: "LangChain", re: /\blangchain\b/, tags: ["langchain"], words: String.raw`\ylangchain\y` },
  { name: "Python", re: /\bpython\b/, tags: ["python"], words: String.raw`\ypython[0-9]*\y` },
  { name: "Java", re: /\bjava\b(?!\s*script)/, tags: ["java"], words: String.raw`\yjava\y(?! ?script)` },
  // "js" alone, not the end of "node.js" / "react js" (2026-12-27 probe: "companies needing Node.js" counted JavaScript roles too)
  { name: "JavaScript", re: /\bjavascript\b|(?<!\b(?:react|node|next|vue|express|angular)[ .]?)\bjs\b/, tags: ["javascript", "js"], words: String.raw`\yjavascript\y` },
  { name: "TypeScript", re: /\btypescript\b/, tags: ["typescript"], words: String.raw`\ytypescript\y` },
  { name: "React", re: /\breact(?:\.?js)?\b/, tags: ["react", "react js", "reactjs", "react.js"], words: String.raw`\yreact(\.?js| js)?\y` },
  { name: "Node.js", re: /\bnode(?:\.?js)?\b/, tags: ["node js", "nodejs", "node.js", "node"], words: String.raw`\ynode(\.?js| js)?\y` },
  { name: "SQL", re: /\bsql\b|\bmysql\b|\bpostgres\w*/, tags: ["sql"], words: String.raw`\y(sql|mysql|postgres(ql)?|sqlite|mssql)\y` },
  { name: "MongoDB", re: /\bmongo\w*/, tags: ["mongodb", "mongo db", "mongo"], words: String.raw`\ymongo ?db\y|\ymongo\y` },
  { name: "Django", re: /\bdjango\b/, tags: ["django"], words: String.raw`\ydjango\y` },
  { name: "Spring Boot", re: /\bspring\b/, tags: ["spring boot", "springboot", "spring"], words: String.raw`\yspring( ?boot)?\y` },
  { name: "AWS", re: /\baws\b|\bcloud\b/, tags: ["aws"], words: String.raw`\yaws\y` },
  {
    name: "Docker / Kubernetes", re: /\bdocker\b|\bkubernetes\b|\bk8s\b/, tags: ["docker", "kubernetes", "k8s"], words: String.raw`\y(docker|kubernetes|k8s)\y`,
    parts: [
      { name: "Docker", re: /\bdocker\b/, tags: ["docker"], words: String.raw`\ydocker\y` },
      { name: "Kubernetes", re: /\bkubernetes\b|\bk8s\b/, tags: ["kubernetes", "k8s"], words: String.raw`\y(kubernetes|k8s)\y` },
    ],
  },
  { name: "Machine learning", re: /\bmachine learning\b|\bml\b|\bai ?\/ ?ml\b|\bdeep learning\b/, tags: ["machine learning", "ml", "ai/ml", "deep learning"], words: String.raw`\y(machine learning|ml|deep learning)\y` },
  { name: "Data analysis", re: /\bdata analy\w*|\bpower ?bi\b|\btableau\b|\bexcel\b/, tags: ["data analysis", "data analytics", "power bi", "tableau", "excel"], words: String.raw`\y(data analy[a-z]*|power ?bi|tableau|excel)\y` },
  // the master writes it "DSA" on 63 roles; "how many roles need DSA" went to the AI planner, which counted lines (2026-12-27).
  // A ranking's "DSA" is our DSA offline exam, so skillScopeOf leaves this one out.
  { name: "DSA", re: /\bdsa\b|\bdata structures?\b/, tags: ["dsa", "data structures", "data structures and algorithms"], words: String.raw`\y(dsa|data structures?)\y` },
  { name: "C++", re: /\bc\+\+/, tags: ["c++"], words: String.raw`c\+\+` },
  { name: "Go", re: /\bgolang\b/, tags: ["golang", "go"], words: String.raw`\ygolang\y` },
  { name: "Flutter", re: /\bflutter\b/, tags: ["flutter"], words: String.raw`\yflutter\y` },
  { name: "Android", re: /\bandroid\b|\bkotlin\b/, tags: ["android", "kotlin"], words: String.raw`\y(android|kotlin)\y` },
];
/** A role listing whose must-haves include one of the tags (the must-haves are written "a, b, c"). */
const tagMatch = (tags: string[]) => `(${tags.map((t) => `', ' || lower(mandatory_tech) || ', ' like ${lit(`%, ${t}, %`)}`).join(" or ")})`;
export function skillsIn(question: string): Array<(typeof SKILLS)[number]> {
  const q = unaccent(question.toLowerCase());
  return SKILLS.filter((s) => s.re.test(q));
}
/** The skills a question names, as the must-have tags to count roles by: one part of a group when only that part is named. */
function skillsAsked(question: string): Skill[] {
  const q = unaccent(question.toLowerCase());
  return skillsIn(question).flatMap((s) => {
    const named = (s.parts ?? []).filter((x) => x.re.test(q));
    return named.length && named.length < (s.parts ?? []).length ? named : [s];
  });
}

export function asksSkillsDemand(question: string): "all" | "one" | "hiring-for" | null {
  const q = unaccent(question.toLowerCase());
  if (WHY.test(q) || /\bmiss\w*|\black\w*|\bgaps?\b|\bweak\w*|\breject\w*/.test(q)) return null;
  const named = skillsIn(question).length > 0;
  // "how many roles need docker n how many of our ppl have it on their resume": the roles and our people's résumés, the
  // one-skill count (2026-12-27, v-n071). Any other résumé question is about our people, not what companies ask for.
  // "how many AI/ML roles came in december", "how many python jobs": the skill may sit between the count and the roles (2026-12-27
  // probe: it went to the month's list of every role)
  const roleCount = new RegExp(String.raw`(?:${COUNT_WORDS.source})\s+(?:of\s+)?(?:(?:open|active|live|current|new)\s+)?(?:[a-z0-9.+#/-]+\s+){0,2}(?:roles?|jobs?|openings?|positions?|jds?|postings?|${CO})\b|\b(?:roles?|jobs?|openings?|positions?|jds?|${CO}) (?:that |which )?(?:need|want|ask(?:s|ing)? for|requir|look(?:s|ing)? for)\w*`);
  const resume = /\bresumes?\b|\bcvs?\b/.test(q);
  // "companies that need React" asks for the companies, as "which companies need React" does: the list, not a count with our
  // people's résumés beside it (2026-12-27, golden h10). A count ("how many companies need X") or our people named keeps the count.
  const companiesNeeding = new RegExp(String.raw`\b${CO} (?:that |which |who )?(?:are |is )?(?:need|want|ask(?:s|ing)? for|requir|look(?:s|ing)? for|hiring)\w*`);
  const ourPeople = /\bour (?:people|ppl|candidates?|students?|pool|learners?)\b|\b(?:know|knows|have|has) it\b/;
  if (named && !resume && companiesNeeding.test(q) && !COUNT_WORDS.test(q) && !ourPeople.test(q)) return "hiring-for";
  if (named && !resume && /\bhiring for\b|\bwhich compan\w* (?:are |is )?(?:hiring|looking|need|want|ask)\w*|\b(?:roles?|jobs?|openings?) (?:in|for|on|with|that need|needing)\b/.test(q)) return "hiring-for";
  if (named && roleCount.test(q)) return "one";
  if (resume) return null;
  const skill = /\bskills?\b|\btech(?:nolog\w*|s)?\b|\btech ?stacks?\b|\bstacks?\b|\blanguages?\b|\bframeworks?\b|\bneeds?\b|\bneeded\b|\bask(?:ed|s)?\b|\bdemand\w*|\bwants?\b|\brequire\w*|\blooking for\b/;
  // the order asked either way: most / top / in demand, or least / rarest (2026-12-27)
  const most = /\bmost\b|\bcommon\w*|\btop\b|\bfrequent\w*|\bpopular\b|\bdemand\b|\bin demand\b|\bhighest\b|\bbiggest\b|\btrending\b|\bleast\b|\brare(?:st|ly)?\b|\bfewest\b/;
  const where = new RegExp(`${ROLE_WORDS.source}|${COMPANY_WORDS.source}|\\bcos\\b|\\bmarket\\b|\\bindustry\\b`);
  return skill.test(q) && most.test(q) && where.test(q) ? "all" : null;
}

export function skillsDemandPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  const kind = asksSkillsDemand(question);
  if (!kind || r.people.length || r.ambiguousPeople.length || r.companies.length) return null;
  const q = unaccent(question.toLowerCase());
  // the CRP months asked: one month, a range, a quarter, "last 3 months" (2026-12-27: only one month was read)
  const p = spanOf(question);
  const floor = payFloorOf(question);
  const open = /\bopen\b|\bright now\b|\bcurrently\b|\bactive\b|\brunning\b|\blive\b|\bat the moment\b|\b(?:rn|atm)\b/.test(q);
  // "which companies are hiring for X" = open roles, unless a month is named (2026-12-27, n072)
  const openOnly = open || (kind === "hiring-for" && !p);
  // 2026-12-27: each JOB once (jobsOnce), not each CRPs master line: the master lists some jobs twice in a month or again in a
  // later month, so "200 of the 319 role listings ask for Python" was 188 of 297 roles, December's "42 roles" 40 and the open
  // GenAI / LLM roles 26 for 24. The lines are picked by month and pay (a role paying the floor on any of its lines), the jobs by
  // their state now (open = open on its latest month's lines).
  const lines = [p ? crpSql(p, CRP_START) : "", floor !== null ? `ctc_min >= ${floor}` : ""].filter(Boolean).join(" and ") || "true";
  const jobs = openOnly ? "state = 'open'" : "true";
  const scopeWords = [openOnly ? "open" : "", p ? crpLabelOf(p) : "", "roles"].filter(Boolean).join(" ");
  const when = p || openOnly || floor !== null ? ` in ${scopeWords}${floor !== null ? ` paying ${floor} LPA or more` : ""}` : "";
  // "every open December 2026 role in the CRPs master paying 12 LPA or more", for the one-line "How I counted"
  const every = `every ${scopeWords.replace(/roles$/, "role")} in the CRPs master${floor !== null ? ` paying ${floor} LPA or more` : ""}`;
  // 2026-12-27 (n069-n072): a role counts when the skill is one of its MUST-HAVES, and our people by their résumé text:
  // people.tech_stack is the sheet's track label, so it said "0 of our 500 people know Python" when 441 résumés mention it
  if (kind !== "all") {
    const skills = skillsAsked(question);
    const label = skills.map((s) => s.name).join(" or ");
    const has = tagMatch(skills.flatMap((s) => s.tags));
    const words = skills.map((s) => s.words).join("|");
    const roles = `(${jobsOnce(`${has} and ${lines}`)}) r where ${jobs}`;
    const tagged: Array<[string, PlanCall]> = [
      [
        "roles",
        sql(
          `Roles with ${label} as a must-have${when} (each job once)`,
          `select count(*) as roles, count(distinct company) as companies, count(*) filter (where state = 'open') as open_roles, coalesce(sum(openings), 0) as openings from ${roles}`,
        ),
      ],
    ];
    if (kind === "hiring-for")
      tagged.push([
        "companies",
        sql(
          `Companies with roles that ask for ${label}${when}`,
          // two jobs with the same name (Zaggle's "SDE" at two pay bands) are both named, so "6 (…)" lists 6 roles, not 5 names;
          // a count next to the name ("SDE (2 roles)") was read by the number check as the company's count (2026-12-27 probe)
          `select company, count(*) as roles, string_agg(coalesce(role, 'role not named'), '; ' order by coalesce(role, 'role not named')) as role_names from ${roles} group by company order by roles desc, company limit 30`,
        ),
      ]);
    else
      tagged.push(
        [
          "people",
          sql(
            `Our assessed pool people whose résumé mentions ${label}`,
            `select count(*) as assessed_pool_people, count(*) filter (where d.uid is not null) as with_resume_on_file, count(*) filter (where d.has_it) as resume_mentions_it, count(*) filter (where d.uid is null) as no_resume_on_file
            from people p left join (select uid, bool_or(text ~* ${lit(words)}) as has_it from documents where doc_type = 'resume' group by uid) d on d.uid = p.uid`,
          ),
        ],
        ["list", sql(`The roles that ask for ${label}${when}`, `select company, role, openings, state, ctc_text from ${roles} order by state = 'open' desc, last_listed desc nulls last, company limit 40`)],
      );
    return {
      intent: "list",
      exact: true,
      recipe: "skills-demand",
      standalone: kind === "one" ? `How many roles ask for ${label}${when}, and how many of our people know it` : `Companies hiring for ${label}${when}`,
      // openings: "how many openings need X" gets the openings beside the roles (2026-12-27)
      meta: { mode: kind, label, when, open: openOnly, month: p ? crpLabelOf(p) : "", floor, openings: /\bopenings?\b|\bvacanc\w*|\bpositions?\b|\bheadcount\b/.test(q), crpNote: p ? crpNoteOf(p) : "", blocks: tagged.map(([role]) => role) },
      assume: `How I searched: ${every} with ${label} among its must-have skills, each job once${kind === "one" ? `, and our assessed pool people whose résumé mentions it (a word match)` : ""}.`,
      notes: [`The numbers${kind === "hiring-for" ? " and the companies" : ""} are above your text: do not list them again. Say what this means for who we send, in one or two sentences, then 1-2 things to do.`],
      calls: tagged.map(([, call]) => call),
    };
  }
  // "which skills are asked least": the same count, fewest roles first (2026-12-27)
  const least = /\bleast\b|\brare(?:st|ly)?\b|\bfewest\b|\bless(?:er)? (?:asked|common|wanted|needed)\b/.test(q);
  const roles = `(${jobsOnce(lines)}) r where ${jobs}`;
  return {
    intent: "aggregate",
    exact: true,
    recipe: "skills-demand",
    standalone: `The skills companies ask for ${least ? "least" : "most"}${when}`,
    meta: { mode: "all", when, least, crpNote: p ? crpNoteOf(p) : "" },
    assume: `How I counted: ${every}, each job once (a job listed twice, or in two months, counts once), by its must-have skills one at a time.`,
    notes: [`The skills are listed above your text: do not list them again. Say in one or two sentences what this means for our candidates (for example a skill many roles need), then 1-2 things to do.`],
    calls: [
      // each role once per skill (a skill written twice on one role counts once); the share is out of every role in scope
      sql(
        `Must-have skills companies ask for ${least ? "least" : "most"}${when} (each job once)`,
        `select max(written) as skill, count(distinct role_key) as roles, count(distinct company) as companies, max(all_roles) as all_roles,
          round(100.0 * count(distinct role_key) / nullif(max(all_roles), 0), 1) as pct_of_roles
        from (select j.role_key, j.company, j.all_roles, lower(trim(x)) as skill_key, trim(x) as written
          from (select role_key, company, mandatory_tech, count(*) over () as all_roles from ${roles}) j
          cross join lateral unnest(string_to_array(j.mandatory_tech, ',')) as x where trim(x) <> '') t
        group by skill_key order by roles ${least ? "asc" : "desc"}, companies ${least ? "asc" : "desc"}, skill_key limit 20`,
      ),
      sql(
        `Roles${when}: how many give their must-have skills`,
        `select count(*) as roles, count(*) filter (where nullif(trim(mandatory_tech), '') is not null) as roles_with_must_haves, count(*) filter (where nullif(trim(mandatory_tech), '') is null) as roles_without_must_haves from ${roles}`,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 24. A company's résumé screening: "which companies had the most profile screening rejections", "zero rejections at profile
//     screening: real or not recorded?" (2026-12-25: the app listed two companies as "zero" that had decided nothing yet)
// ---------------------------------------------------------------------------------------------------------------------------

const SCREEN_ROUND = "Resume / profile screening";
const SCREEN_WORDS = /\b(?:profile|resume|cv)s? screening\b|\bscreening (?:stage|round)\b|\bat (?:the )?screening\b|\bscreening rejections?\b|\bshortlist\w* (?:stage|round)\b|\b(?:resume|cv)[- ](?:stage|round)\b/;
// "no TR2 rejections", "haven't rejected anyone in TR1", "rejected no one at the resume stage" too (2026-12-27 probes had no plan)
// "companies with 0 online test rejections" too (2026-12-27 probe)
const ZERO_REJECT = /\bzero\b|\bno (?:rejections?|one rejected)\b|\bno (?:[\w-]+ ){1,3}rejections?\b|\bnone rejected\b|\bnever reject\w*|\b0 rejections?\b|\b0 (?:[\w-]+ ){1,3}rejections?\b|\bnot reject\w*|\b(?:haven'?t|hasn'?t|have not|has not|didn'?t|did not) (?:yet )?reject\w*|\breject\w* (?:no ?one|nobody|none)\b/;
// a company putting our people out at a round, said many ways: "knocking out", "cutting", "eliminating", "filtering out" (2026-12-27)
const KNOCK_OUT = /\breject\w*|\bknock\w*(?: \w+){0,4} out\b|\bknock(?:s|ed|ing)? out\b|\bcut(?:s|ting)?\b|\beliminat\w*|\bdrop(?:s|ped|ping)?\b|\bfilter\w*(?: \w+){0,4} out\b|\bscreen\w* out\b|\bweed\w*(?: \w+){0,4} out\b|\bturn\w* down\b|\bfail\w*/;
export function asksScreeningByCompany(question: string): "most" | "zero" | null {
  const q = unaccent(question.toLowerCase());
  // "0 TR1 rejections everywhere: real, or just not filled in?" asks about the companies without naming them (2026-12-27)
  const coWord = /\bcompan\w*|\bcos\b|\bclients?\b|\bfirms?\b/.test(q) || (ZERO_REJECT.test(q) && /\breal\b|\brecorded\b|\bfilled\b|\bgenuine\b|\bactual\b/.test(q));
  if (!coWord || WHY.test(q)) return null;
  // "any cos that never rejected anyone at the assignment round", "0 rejections in TR1 for our ppl": the same zero, at the round
  // named (2026-12-27, v-r08 / v-n035 went to the AI planner). "Which companies reject our people the most at the assignment
  // stage", "knocking out most of our ppl at TR1": the most, at the round named (2026-12-27, v-n036 / v-r07)
  if (!SCREEN_WORDS.test(q)) {
    if (!roundNamed(q)) return null;
    if (ZERO_REJECT.test(q)) return "zero";
    return KNOCK_OUT.test(q) && /\bmost\b|\bhighest\b|\btop\b|\bmax\w*|\bworst\b|\bcounts?\b|\bhow many\b|\bmore\b|\bbiggest\b|\blargest\b/.test(q) ? "most" : null;
  }
  // "top companies by résumé-stage rejections" is the same question (2026-12-27 probe)
  if (ZERO_REJECT.test(q)) return "zero";
  if (/\bmost\b|\bhighest\b|\btop\b|\bmax\w*|\bworst\b|\bcounts?\b|\bhow many\b|\bmore\b/.test(q)) return "most";
  return null;
}

export function screeningByCompanyPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  const kind = asksScreeningByCompany(question);
  if (!kind || r.people.length || r.ambiguousPeople.length || r.companies.length) return null;
  const m = monthOf(question);
  // the round a zero is asked about: résumé screening, or the round named ("the assignment round", "TR1") (2026-12-27)
  const lq = unaccent(question.toLowerCase());
  const stage = SCREEN_WORDS.test(lq) ? SCREEN_ROUND : roundNamed(lq);
  if (!stage || (stage !== SCREEN_ROUND && m)) return null;
  // a month: the profiles sent that month, round of rejection from the company sheets (product_rounds has no month)
  if (m) {
    const sm = `shared_month = '${m.ym}'`;
    const atScreen = `status = 'rejected' and drop_stage = ${lit(SCREEN_ROUND)}`;
    return {
      intent: "list",
      exact: true,
      recipe: "screening-by-company",
      standalone: kind === "zero" ? `Companies that rejected none of the profiles we sent in ${m.label} at résumé screening` : `Companies that rejected the most profiles we sent in ${m.label} at résumé screening`,
      meta: { mode: `${kind}-month`, label: m.label },
      assume: `How I counted: the profiles we sent in ${m.label}, company by company, and how many of them each company rejected at résumé / profile screening (from the company sheets).`,
      notes: [`The companies are listed above your text: do not list them again. Say what stands out in one or two sentences, then 1-2 things to do.`],
      calls: [
        sql(
          `Profiles we sent in ${m.label}, by company: rejected at résumé screening`,
          `select company, count(*) as profiles_sent, count(*) filter (where ${atScreen}) as rejected_at_resume_screening, count(*) filter (where status = 'rejected') as rejected_in_all,
            count(*) filter (where status = 'selected') as hired, count(*) filter (where status in ('shared', 'in_process', 'awaiting')) as no_result_yet
            from shares where ${sm} group by company having ${kind === "zero" ? `count(*) filter (where ${atScreen}) = 0` : `count(*) filter (where ${atScreen}) > 0`} order by ${kind === "zero" ? "profiles_sent desc, company" : "rejected_at_resume_screening desc, company"} limit 40`,
        ),
        sql(`Profiles we sent in ${m.label}: in all`, `select count(*) as profiles_sent, count(distinct company) as companies, count(*) filter (where ${atScreen}) as rejected_at_resume_screening, count(*) filter (where status in ('shared', 'in_process', 'awaiting')) as no_result_yet from shares where ${sm}`),
      ],
    };
  }
  // every company we sent to, from the profiles themselves (shares), not from the sheets that happen to have the round
  // (2026-12-27 review: "at 55 companies" counted sheets with the column, a repeated column counted a profile twice, and the
  // zero list held only the 13 sheets where our profiles reached the round). The sheets (product_rounds) say only whether a
  // company's sheet has the round at all, and what every product did there.
  // another round ("Assignment", "Technical round 1"): the same counts, its own column names, and a clear read from the
  // interview rounds (the layer every rounds answer uses) for the profile at that company (2026-12-27, v-r08 / v-n035)
  const screen = stage === SCREEN_ROUND;
  const slug = screen ? "screening" : stage.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const rejCol = screen ? "rejected_at_resume_screening" : `rejected_at_${slug}`;
  const clrCol = `profiles_that_cleared_${slug}`;
  const atScreen = `status = 'rejected' and drop_stage = ${lit(stage)}`;
  // a pass at screening written in the profile's own round history ("Resume shortlisting: Selected")
  const passed = screen
    ? `rounds ~* '(resume|screening|skill profile|shortlist)[^:;]*: *(selected|cleared|shortlisted|pass)'`
    : `exists (select 1 from interviews i where i.uid = s.uid and i.company = s.company and i.round = ${lit(stage)} and i.result = 'cleared')`;
  const perCo = `c as (select company, count(*) as profiles_sent, count(*) filter (where ${atScreen}) as ${rejCol}, count(*) filter (where status = 'rejected') as rejected_in_all,
      count(*) filter (where ${passed}) as ${clrCol}, count(*) filter (where status = 'selected') as hired, count(*) filter (where status = 'no_show') as did_not_attend
      from ${screen ? "shares" : "shares s"} group by company), r as (select company from product_rounds where round = ${lit(stage)} group by company)`;
  const roleState = `(select case when bool_or(q.state = 'open') then 'open' when bool_or(q.state = 'on_hold') then 'on hold' when bool_or(q.state = 'closed') then 'closed' end from requirements q where q.company = c.company) as role_state`;
  // the round in words: "résumé-screening" as before, else "assignment", "Technical round 1"
  const stageW = screen ? "résumé-screening" : (ROUND_SAID[stage] ?? stage).replace(/^the /, "");
  const stageR = /\bround\b/i.test(stageW) ? stageW : `${stageW} round`;
  return {
    intent: "list",
    exact: true,
    recipe: "screening-by-company",
    standalone: kind === "zero" ? (screen ? "Companies with zero rejections at résumé / profile screening, and what that means" : `Companies with zero rejections at the ${stageR}, and what that means`) : screen ? "Companies that reject the most of our profiles at résumé / profile screening" : `Companies that reject the most of our profiles at the ${stageR}`,
    meta: { mode: kind, ...(screen ? {} : { stage, slug, stageW }), blocks: kind === "zero" ? ["counts", "list"] : ["list", "totals", "products"] },
    assume:
      kind === "zero"
        ? `How I counted: every company we sent assessed-pool profiles to, split by whether its sheet has a${screen ? " résumé-screening round" : `${/^[aeiou]/i.test(stageR) ? "n" : ""} ${stageR}`} at all and whether our profiles' own records show them clearing it.`
        : `How I counted: every assessed-pool profile a company rejected, and the round it was rejected at, from the profiles we sent; the last list counts every product in the company sheets.`,
    notes: [
      `The companies are listed above your text: do not list them again. Say what stands out in one or two sentences, then 1-2 things to do.`,
      `The companies never wrote down why they rejected anyone: if you talk about reasons, say they are ours.`,
    ],
    calls:
      kind === "zero"
        ? [
            sql(
              `Companies we sent assessed-pool profiles to: ${stageW} rejections, and what a zero means`,
              `with ${perCo} select count(*) as companies_sent_to, count(*) filter (where c.${rejCol} = 0) as with_no_${slug}_rejection,
                count(*) filter (where c.${rejCol} = 0 and r.company is null) as of_them_no_${slug}_round_in_sheet,
                count(*) filter (where c.${rejCol} = 0 and r.company is not null) as of_them_${slug}_round_in_sheet,
                count(*) filter (where c.${rejCol} = 0 and c.${clrCol} = 0 and r.company is not null) as of_them_round_but_no_result_yet,
                count(*) filter (where c.${rejCol} = 0 and c.${clrCol} > 0 and r.company is not null) as of_them_cleared_with_none_rejected,
                count(*) filter (where c.${rejCol} = 0 and c.${clrCol} > 0 and r.company is null) as of_them_cleared_with_no_round_in_sheet,
                count(*) filter (where c.rejected_in_all = 0) as with_no_rejection_at_any_round, count(*) filter (where c.${rejCol} > 0) as with_a_${slug}_rejection
                from c left join r on r.company = c.company`,
            ),
            // another round: the companies where most of our profiles cleared it come first (2026-12-27, v-n035)
            sql(
              `The zero-rejection companies whose sheet has the round: cleared, or no result yet (with the role's state)`,
              // a clear in our records at a company whose sheet has no such round (Emergent's TR1 is in our interview schedule only)
              // is its own group: counted among the "cleared" it made "34 + 8" of the 41 sheets with the round (2026-12-27)
              `with ${perCo} select c.company, case when c.${clrCol} > 0 and c.company in (select company from r) then 'cleared it, none rejected' when c.${clrCol} > 0 then 'cleared it, no such round in the sheet' else 'round in the sheet, no result yet' end as what_it_means,
                c.profiles_sent, c.${clrCol}, c.hired, c.did_not_attend, ${roleState}
                from c where c.${rejCol} = 0 and (c.${clrCol} > 0 or c.company in (select company from r))
                order by (c.${clrCol} > 0) desc, ${screen ? "" : `c.${clrCol} desc, `}c.profiles_sent desc, c.company limit 40`,
            ),
          ]
        : [
            // any round named, not only résumé screening: its own column names, so the head and the number check read the round
            // asked (2026-12-27, v-n036 assignment / v-r07 TR1 went to the AI planner)
            sql(
              `Companies that rejected the most of our assessed-pool profiles at ${screen ? "résumé / profile screening" : `the ${stageR}`}`,
              `with ${perCo} select c.company, c.${rejCol}, c.profiles_sent, c.rejected_in_all, ${roleState} from c where c.${rejCol} > 0 order by c.${rejCol} desc, c.profiles_sent desc, c.company limit 15`,
            ),
            sql(
              `Rejections of our assessed-pool profiles: at ${screen ? "résumé / profile screening" : `the ${stageR}`} and in all`,
              `select count(*) filter (where ${atScreen}) as ${rejCol}, count(*) filter (where status = 'rejected') as rejected_in_all, count(distinct company) filter (where ${atScreen}) as companies_rejecting_at_${slug},
                round(100.0 * count(*) filter (where ${atScreen}) / nullif(count(*) filter (where status = 'rejected'), 0), 1) as pct_of_rejections from shares`,
            ),
            sql(
              `Every product (company sheets): profiles rejected at ${screen ? "résumé / profile screening" : `the ${stageR}`}, by company`,
              `select company, sum(rejected) as rejected_at_${slug}_all_products, sum(reached) as reached_${slug}_all_products from product_rounds where round = ${lit(stage)} group by company having sum(rejected) > 0 order by 2 desc, company limit 8`,
            ),
          ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 25. "We got so many applicants but sent very few: were the rest weak?", "why we sent only 1 profile", "cross check whether the
//     remaining people were bad" (2026-12-25: the app could not say; our screening tool and reviews hold the answer)
// ---------------------------------------------------------------------------------------------------------------------------

export function asksNotSent(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  return (
    /\b(?:remaining|the rest|rest of (?:them|the \w+)|others?)\b[^?]{0,60}\b(?:bad|weak|poor|good|strong|fit|unfit|eligible|not good|not fit|right)\b|\bwere the rest\b|\bwhy (?:did )?we (?:only )?(?:sen[dt]|share[d]?) only\b|\bwhy (?:only|just) (?:\d+|one|a few|few) (?:profiles?|people|candidates?)\b|\b(?:sent|shared) (?:very |so )?few\b|\bonly (?:\d+|one) (?:profiles?|people|candidates?)(?: (?:sent|shared))?\b[^?]{0,20}\bwhy\b|\bcross ?check\b[^?]{0,50}\b(?:remaining|rest|others|not sent)\b|\bwho (?:applied but )?(?:was|were) not sent\b|\bapplied but (?:were |was )?not (?:sent|shared)\b|\bnot sent\b[^?]{0,40}\b(?:why|reasons?|weak|good|fit)\b/.test(q) ||
    // the people who applied and were never sent, said other ways (2026-12-27 probes): "applied to X but was not sent", "the people
    // we didn't send to X", "people not sent to X", "why didn't we send more profiles to X"
    /\bapplied\b[^?]{0,40}\b(?:and|but) (?:were |was |are |is )?(?:not|never) (?:sent|shared)\b|\b(?:people|candidates|students|ones|profiles|applicants) (?:that )?(?:we|we've) (?:did ?n['’]?t|did not|never|have ?n['’]?t|have not) (?:send|sent|share|shared)\b|\b(?:people|candidates|students|profiles|applicants) (?:who were |that were )?not (?:sent|shared)\b|\bwhy (?:did ?n['’]?t|did not|don'?t|do not) we (?:send|share)\b/.test(q) ||
    // "cross check if those pool ppl were actually weak", "were the people we didn't send actually bad?" after a company's
    // applications (2026-12-27, v-r21 went to the AI planner)
    /\bcross ?-?check\b[^?]{0,60}\b(?:those|these|them|pool (?:people|candidates|students|applicants))\b|\b(?:those|these|the) (?:pool )?(?:people|candidates|students|applicants|ones)\b[^?]{0,40}\b(?:weak|bad|poor|unfit|not good|not fit|actually (?:weak|bad|good|strong))\b/.test(q) ||
    // "...shortlisted by the tool for X, why not sent?", "X had lots of applicants but we shared only a few, why?" (2026-12-27 probes)
    /\bwhy (?:were |was )?not (?:sent|shared)\b|\bwhy (?:were|was) (?:they|them|these|those|he|she) not (?:sent|shared)\b|\bwhy (?:weren'?t|wasn'?t) (?:they|these|those|he|she) (?:sent|shared)\b|\b(?:sent|shared|forwarded) (?:only|just) (?:a )?(?:few|handful|couple|\d+|one|two|three)\b[^?]{0,40}\bwhy\b/.test(q)
  );
}

export function notSentPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, before = ""): Plan | null {
  if (!asksNotSent(question) || r.companies.length !== 1 || r.people.length || r.ambiguousPeople.length) return null;
  const c = r.companies[0];
  const atC = `company = ${lit(c)}`;
  const month = monthOf(question) ?? (BACK.test(unaccent(question.toLowerCase())) || !question.trim() ? monthOf(before) : null);
  const am = month ? ` and applied_month = '${month.ym}'` : "";
  const during = month ? ` in ${month.label}` : "";
  const applied = `(select distinct uid from applications where ${atC}${am})`;
  const sent = `(select uid from shares where ${atC})`;
  // one row per person our tool checked for the company (re-runs folded): its best verdict, the checks it passed, its rank
  // (2026-12-27: buckets from the tool's own reason, so "were the rest weak?" is answered with what it found, never a word)
  const tool = `(select uid, max(fit_score) as fit, bool_or(shortlisted_by_tool) as tool_pick, bool_or(meets_must_haves) as musts, max(must_haves_missing) as missing,
    bool_or(excluded_reason like 'Cleared every gate%') as cleared, bool_or(excluded_reason = 'No domain internship / experience') as no_domain, min(rank) as tool_rank,
    bool_and(status = 'failed') as failed_only, bool_or(status = 'failed') as failed_some
    from screening where ${atC} group by uid)`;
  // a person the tool could not assess (it could not read the résumé) is a tool error, not a missed must-have (2026-12-27, v-r21)
  const bucket = `case when t.tool_pick then '1 on our tool''s shortlist' when t.cleared then '2 passed every check, ranked below its shortlist' when t.no_domain then '3 met every must-have, no internship or work in the job''s domain' when t.musts then '4 met every must-have, below its fit bar' when t.failed_only then '5 our tool could not assess (it could not read the résumé)' else '6 missing a must-have skill' end`;
  // "why didn't we send anyone from our pool", "cross check if those pool people were weak": the pool's own counts lead (2026-12-27, v-r20)
  // but "were the rest weak? check what the tool said" wants the tool's verdict first, even when it names our pool (2026-12-27,
  // v-n026: "we barely sent anyone from our pool, were the rest just weak?" led with the HubSpot counts)
  const poolFocus =
    /\b(?:any ?one|any ?body|nobody|no ?one|none|any) (?:from|of|in) (?:our|the) (?:assessed )?pool\b|\bpool (?:people|candidates|students|applicants)\b/.test(unaccent(question.toLowerCase())) &&
    !/\b(?:weak|bad|poor|not good|good enough|cross ?check|(?:screening )?tool (?:said|says|say|found|thinks?))\b/.test(unaccent(question.toLowerCase()));
  // "why we sent only 1 profile": the premise is checked first, counting every product (SalesDuo: 7 profiles, 6 of them Edge 2.0;
  // 2026-12-27 review: the answer accepted "only 1")
  // ("sent very few, were the rest weak?" asks about the rest: our checks of them come first there)
  const premise = /\bwhy\b[^?]{0,40}\b(?:only|just)\b|\b(?:only|just) (?:\d+|one|two|three|a few|few) (?:profiles?|people|candidates?|resumes?|cvs?)\b/.test(unaccent(question.toLowerCase()));
  return {
    intent: "analysis",
    exact: true,
    recipe: "not-sent",
    standalone: `${c}: the people from our pool who applied${during} but were not sent, and what our screening said about them`,
    meta: { c, during, premise, poolFocus, blocks: ["counts", "tool", "reviews", "strongest", "sent", "funnel", "statuses", "crp", "runs", "pool", "apps"] },
    assume: `How I checked: our screening tool's runs for ${c} (every applicant in the company's applicant tab, December 2026 on), then the people from our assessed pool it checked or who applied in HubSpot and were never sent, with our own reviews, which are OUR checks (the company never saw these people).`,
    notes: [
      `The counts are above your text: do not repeat them. Answer the question first: were the people not sent weaker, by our own checks? Say it plainly ("most of them were not checked by our tool, so I can't say they were weak" or "the tool rated most of them below …"), tied to the numbers.`,
      `Never call a person weak: say what our tool found (fit score, must-haves met or missing). Our reviews are OUR reasons, not the company's.`,
      `End with 1-2 things to do (for example: send the not-sent people our tool shortlisted, if the role is still open).`,
    ],
    calls: [
      // each set read once (2026-12-27: the subqueries were repeated up to seven times, and with every application to the company
      // in the same statement it ran past the time limit under load, which left the answer without its counts; that slow count of
      // every application is a call of its own, the last one)
      sql(
        `${c}${during}: who applied from our pool, who we sent, who we didn't`,
        `with a as ${applied}, s as (select distinct uid from shares where ${atC}), n as (select a.uid from a where not exists (select 1 from s where s.uid = a.uid)), t as ${tool}
        select (select count(*) from a) as pool_people_who_applied, (select count(*) from a where exists (select 1 from s where s.uid = a.uid)) as applied_and_sent,
          (select count(*) from n) as applied_not_sent, (select count(*) from s) as people_we_sent_in_all,
          (select count(*) from t join n on n.uid = t.uid) as not_sent_checked_by_our_tool, (select count(*) from t join n on n.uid = t.uid where t.tool_pick) as not_sent_but_on_our_tools_shortlist,
          (select count(*) from t join n on n.uid = t.uid where t.musts) as not_sent_met_every_must_have, (select count(*) from people p join n on n.uid = p.uid where p.job_eligible) as not_sent_job_eligible`,
      ),
      sql(
        `The people from our pool our screening tool checked for ${c} and we did not send: what it found`,
        `select substr(${bucket}, 3) as our_tool_said, count(*) as people, round(avg(t.fit)) as avg_fit_score
          from ${tool} t where t.uid not in ${sent} group by ${bucket} order by ${bucket}`,
      ),
      sql(`OUR reviews of the people we did not send to ${c} (our reasons)`, `select primary_reason as our_reason, count(distinct uid) as people from reviews where ${atC} and sent = false and primary_reason is not null group by 1 order by 2 desc limit 6`),
      sql(
        `The strongest people not sent, by our tool's rank`,
        `select p.name, t.tool_rank, t.fit as fit_score, t.tool_pick as on_our_tools_shortlist, t.musts as met_every_must_have, t.missing as must_haves_missing, p.internal_score, p.job_eligible
          from people p join ${tool} t on t.uid = p.uid where p.uid not in ${sent} order by t.tool_pick desc, t.tool_rank nulls last, t.fit desc nulls last, p.name limit 10`,
      ),
      sql(`The people we sent to ${c}, and what happened`, `select s.name, s.role, s.shared_on, s.status, s.drop_stage, s.last_round, t.fit as fit_score from shares s left join ${tool} t on t.uid = s.uid where s.${atC} order by s.shared_on desc, s.name limit 20`),
      ...sentBlocks([c]),
      // every applicant the tool checked, not only our pool (2026-12-27: "were the rest weak?" for SalesDuo: 336 checked, 171
      // with every must-have, its top 20 shortlisted); a re-run of the same tab is not new applicants
      toolRunsCall(c),
      sql(
        `${c}: the people from our pool our tool checked and we did not send`,
        `select count(*) as tool_checked_not_sent, count(*) filter (where t.musts) as of_them_met_every_must_have, count(*) filter (where not coalesce(t.musts, false) and not t.failed_only) as of_them_missed_a_must_have,
          count(*) filter (where t.failed_only) as of_them_could_not_assess, count(*) filter (where t.failed_some) as of_them_not_assessed_in_a_run,
          (select string_agg(name || ' (#' || rk || ')', ', ' order by rk, name) from (select p.name, x.tool_rank as rk from ${tool} x join people p on p.uid = x.uid where x.cleared and not x.tool_pick and x.uid not in ${sent}) s) as passed_every_check_not_sent,
          count(*) filter (where t.tool_pick) as of_them_on_the_tools_shortlist, count(*) filter (where t.cleared and not t.tool_pick) as of_them_passed_every_check_below_the_shortlist,
          count(*) filter (where t.no_domain and not t.tool_pick and not t.cleared) as of_them_no_domain_work,
          (select string_agg(name || ' (#' || rk || ')', ', ' order by rk, name) from (select p.name, x.tool_rank as rk from ${tool} x join people p on p.uid = x.uid where x.tool_pick and x.uid not in ${sent}) s) as shortlisted_not_sent
          from ${tool} t where t.uid not in ${sent}`,
      ),
      sql(`${c}${during}: every application in HubSpot, by anyone`, `select count(*) as applications_in_all from job_applications where ${atC}${am}`),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 26. Our matching tool against who applied: "did the people our matching tool found for SalesDuo apply to it?", and "what about
//     all of them, not just the matches?" after it
// ---------------------------------------------------------------------------------------------------------------------------

export function asksMatchesApplied(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  return /\bmatch\w*/.test(q) && APPS.test(q) && !WHY.test(q);
}

export function matchesAppliedPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, before = ""): Plan | null {
  if (r.companies.length !== 1 || r.people.length || r.ambiguousPeople.length) return null;
  const q = unaccent(question.toLowerCase());
  const c = r.companies[0];
  const atC = `company = ${lit(c)}`;
  // "what about all of them, not just the matches?" right after: everyone who applied, and the matches kept next to them
  // (2026-12-27: the answer dropped "of the 10 people our matching tool suggests, 0 applied")
  if (asksMatchesApplied(before) && /\ball of them\b|\bnot (?:just|only) (?:the )?match\w*|\beveryone\b|\ball (?:the )?applicants\b|\bwhole\b/.test(q)) {
    const p = applicationsPlan(`how many applications did ${c} receive`, r);
    if (!p) return null;
    const matches = sql(
      `People our matching tool suggests for ${c}`,
      `select count(distinct uid) as people_matched, count(distinct uid) filter (where uid in (select uid from applications where ${atC})) as matched_and_applied, count(distinct uid) filter (where uid in (select uid from shares where ${atC})) as matched_and_sent from job_matches where ${atC}`,
    );
    const roles = Array.isArray(p.meta?.blocks) ? (p.meta!.blocks as string[]) : [];
    return { ...p, standalone: `${p.standalone}: everyone who applied, not only the people our matching tool found`, meta: { ...p.meta, blocks: [...roles, "matches"] }, calls: [...p.calls, matches] };
  }
  if (!asksMatchesApplied(question)) return null;
  return {
    intent: "analysis",
    exact: true,
    recipe: "matches-applied",
    standalone: `Did the people our matching tool found for ${c} apply, and did we send them`,
    meta: { c },
    assume: `How I matched: the people our job-matching tool found for ${c}'s roles, against their HubSpot applications to ${c} and the profiles we sent there.`,
    notes: [`The counts are above your text: do not repeat them. Say what this means in one or two sentences (for example matched people who never applied are worth a nudge), then 1-2 things to do.`],
    calls: [
      sql(
        `People our matching tool found for ${c}`,
        `select count(distinct uid) as people_matched, count(distinct uid) filter (where uid in (select uid from applications where ${atC})) as matched_and_applied,
          count(distinct uid) filter (where uid not in (select uid from applications where ${atC})) as matched_not_applied, count(distinct uid) filter (where uid in (select uid from shares where ${atC})) as matched_and_sent,
          string_agg(distinct role, ' | ') as roles_matched_to, count(distinct role) as open_roles_matched_to
          from job_matches where ${atC}`,
      ),
      sql(
        `Each person matched to ${c}`,
        `select m.name, max(m.match_pct) as match_pct, bool_or(m.uid in (select uid from applications where ${atC})) as applied, bool_or(m.uid in (select uid from shares where ${atC})) as sent
          from job_matches m where m.${atC} group by m.uid, m.name order by match_pct desc nulls last, m.name limit 30`,
      ),
      // the posts the matched people applied to, and every post's applications (one read of HubSpot): "4 of them applied" was
      // read as applying to the role they were matched to, when all 4 applied to an older post (2026-12-27, v-n029)
      sql(
        `${c}'s job posts in HubSpot: applications, and the matched people who applied to each`,
        `select role as job_post, min(applied_month) as first_applied_month, count(*) as applications,
          count(distinct uid) filter (where uid in (select uid from job_matches where ${atC})) as matched_people_who_applied,
          sum(count(*)) over () as applications_in_all, count(*) over () as job_posts
          from job_applications where ${atC} group by role order by matched_people_who_applied desc, applications desc, role limit 8`,
      ),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 27. "What does Riverbed need and how many of our people fit?": the company's roles and must-haves, and our matches
// ---------------------------------------------------------------------------------------------------------------------------

export function asksCompanyNeed(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  // "what roles does Avashya have", "Avashya roles and what they need", "how many roles has Euler Motors given us": the same list
  // of the company's roles, each job once (2026-12-27 probes: these went to the AI planner, whose company list counts CRP lines).
  // A month named is left out: this list is every month's.
  const roles = /\bwhat (?:roles?|jobs?|positions?|openings?) (?:does|do|did|has|have|is|are)\b|\b(?:roles?|jobs?) and what (?:they|it|each) (?:needs?|wants?|asks? for|requires?)\b|\bhow many (?:open )?(?:roles?|jobs?|positions?) (?:does|do|did|has|have)\b[^?]{0,40}\b(?:have|got|give\w*|list\w*|open|shared?)\b/;
  // "what skills is X looking for", "what kind of profiles does X want" too (2026-12-27 probe went to the AI planner)
  return (/\bwhat (?:(?:skills?|(?:tech\w* )?stack|tech\w*|profiles?|kind of (?:people|candidates|profiles|students)) )?(?:does|do|did|is|are)\b[^?]{0,40}\b(?:need|needs|want|wants|looking for|look for|require|requires|ask(?:ing)? for)\b|\brequirements? (?:of|for|at)\b|\bneeds? of\b|\bwhat skills? (?:does|do)\b[^?]{0,30}\b(?:need|want|ask)\b/.test(q) || (roles.test(q) && !spanOf(question))) && !WHY.test(q);
}

export function companyNeedPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksCompanyNeed(question) || r.companies.length !== 1 || r.people.length || r.ambiguousPeople.length) return null;
  const c = r.companies[0];
  const atC = `company = ${lit(c)}`;
  // 2026-12-26 review: a closed September role read as a current need and two same-named roles (Nov, Dec) as one listed twice;
  // so open roles come first, each with its state and CRP month, and the sends are counted from the month the open roles came in
  const since = `(select min(${CRP_START}) from requirements where ${atC} and state = 'open')`;
  // résumés are stored in chunks: the chunks of one person are joined before a skill is looked for, and a skill must stand as a
  // word ("java" must not hit "javascript"); a hit only means the word is there, so it is labelled as a keyword hit, never a fit
  const resumes = `res as (select d.uid, lower(string_agg(d.text, ' ')) as text from documents d where d.doc_type = 'resume' and d.uid in (select uid from people) group by d.uid)`;
  const missing = `select 1 from unnest(string_to_array(lower(r.mandatory_tech), ',')) skill where trim(skill) <> '' and res.text !~ ('(^|[^a-z])' || regexp_replace(trim(skill), '([^a-z0-9 ])', '\\\\\\1', 'g') || '($|[^a-z])')`;
  return {
    intent: "analysis",
    exact: true,
    recipe: "company-need",
    standalone: `What ${c} needs, and how many of our people fit`,
    // blocks by role: the six first ones as before, then the tool's shortlist by name and what we sent from the three places it
    // is written (2026-12-27, v-n040: "we have not sent any profile to CheQ" when the CRPs master counts 11 Academy profiles)
    meta: { c, blocks: ["roles", "matches", "best", "sent", "tool", "keywords", "shortlist", "funnel", "statuses", "crp"] },
    assume: `How I read this: ${c}'s roles in the CRPs master with their must-have skills (open roles first, each role once), our screening tool's check of our pool for ${c}, and a plain keyword search of our pool's résumés, which is not a fit check.`,
    notes: [
      `The roles and counts are above your text: do not repeat them.`,
      `A keyword hit only means the skill's name appears in the résumé; it is not a fit check, and our matching tool's list is not a fit check either.`,
      `Say in one or two sentences what this means for ${c}'s open roles, then 1-2 things to do.`,
    ],
    calls: [
      sql(
        `${c}'s roles, open first (each role once)`,
        // one row per job with every CRP month that lists it, in the state of its latest month (2026-12-27: a job listed in
        // October and again in December was two roles, and its October line could read as a second open role)
        `with j as (${jobsOnce(atC)})
          select company, role, months_listed, openings, ctc_text, ctc_min, ctc_max, state, mandatory_tech, optional_tech, pass_out, (select count(*) from j where state = 'open') as open_roles, (select count(*) from j) as roles_listed
          from j order by (state = 'open') desc, last_listed desc nulls last, role limit 8`,
      ),
      // the 70% is in the title so the answer may name the line it counts at
      sql(`People our matching tool found for ${c} (all, and those at a 70% match or more)`, `select count(distinct uid) as people_matched, count(distinct uid) filter (where match_pct >= 70) as matched_70_pct_or_more, round(avg(match_pct)) as avg_match_pct, max(match_pct) as best_match_pct from job_matches where ${atC}`),
      sql(`Best matches for ${c}`, `select name, role, match_pct, matched_skills, missing_skills, status from job_matches where ${atC} order by match_pct desc nulls last, name limit 10`),
      sql(
        `What we sent to ${c}, in all and since its open roles came in`,
        `select count(*) as profiles_sent, count(*) filter (where status = 'selected') as hired, count(*) filter (where status = 'rejected') as rejected, count(*) filter (where status in ('shared', 'in_process', 'awaiting')) as no_result_yet,
          to_char(${since}, 'Mon YYYY') as open_roles_came_in, count(*) filter (where shared_on >= ${since}) as sent_since_the_open_roles_came_in,
          count(*) filter (where shared_on >= ${since} and status = 'selected') as hired_since_then, count(*) filter (where shared_on >= ${since} and status = 'rejected') as rejected_since_then,
          count(*) filter (where shared_on >= ${since} and status in ('shared', 'in_process', 'awaiting')) as no_result_yet_since_then
          from shares where ${atC}`,
      ),
      sql(
        `Our screening tool's check of our pool for ${c} (used from December 2026 on)`,
        `select count(distinct uid) as pool_people_scored, max(fit_score) as best_fit_score, round(avg(fit_score)) as avg_fit_score, count(distinct uid) filter (where meets_must_haves) as met_every_must_have, count(distinct uid) filter (where shortlisted_by_tool) as shortlisted_by_tool from screening where ${atC}`,
      ),
      sql(
        `Pool résumés that mention every must-have skill of each open ${c} role (a keyword hit, not a fit check)`,
        `with ${resumes}
          select r.role, r.months_listed, r.mandatory_tech, (select count(*) from res where not exists (${missing})) as pool_resumes_mentioning_every_must_have, (select count(*) from res) as pool_people_with_a_resume
          from (${jobsOnce(atC)}) r where r.state = 'open' and r.mandatory_tech is not null order by r.last_listed desc nulls last, r.role limit 4`,
      ),
      // the people our tool shortlisted, best fit first, each once (their best run) (2026-12-27, v-n040)
      sql(
        `People from our pool our screening tool shortlisted for ${c}, best fit first`,
        `select name, max(fit_score) as fit_score, min(rank) as best_rank, bool_or(uid in (select uid from shares where ${atC})) as sent
          from screening where ${atC} and shortlisted_by_tool group by uid, name order by fit_score desc nulls last, best_rank nulls last, name limit 12`,
      ),
      ...sentBlocks([c]),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// The first lines of sections 22-27, written by code from the rows
// ---------------------------------------------------------------------------------------------------------------------------

function onboardedHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const h = onboardedLines(meta, blocks);
  // a day-level period over the month-only CRPs master: say once, after the answer, that whole months were counted (2026-12-26)
  return h && meta.crpNote ? `${h}\n\n${String(meta.crpNote)}` : h;
}
function onboardedLines(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const [b1, b2, b3] = blocks;
  const t = b1?.rows[0];
  if (!t || b1.error) return null;
  const label = String(meta.label ?? "");
  const during = String(meta.during ?? `in ${label}`);
  const rows = b2 && !b2.error ? b2.rows : [];
  const cut = rows.length > 45 ? rows.slice(0, 40) : rows;
  const more = cut.length < rows.length ? ["The full list is in the table below."] : [];
  const role = (x: Record<string, unknown>) => String(x.role ?? "role not named");
  const openings = (x: Record<string, unknown>) => (nv(x.openings) ? `${fv(x.openings)} ${plural(x.openings, "opening", "openings")}` : "");
  const notOpen = (x: Record<string, unknown>) => (x.state && x.state !== "open" ? String(x.state).replace("_", " ") : "");
  // the roles are counted once each; the CRP line count and the line-summed openings are said only where they differ (2026-12-26)
  const lines = crpLinesNote(t, t.roles);
  const allLines = t.openings_on_all_crp_lines !== undefined && nv(t.openings_on_all_crp_lines) !== nv(t.openings) ? ` (${fv(t.openings_on_all_crp_lines)} if every CRP line is added up)` : "";
  const cites = `[${b1.id}]${rows.length ? ` [${b2.id}]` : ""}`;
  if (meta.mode === "unsent") {
    if (!nv(t.roles_with_no_assessed_profile_sent)) return `Every one of the ${fv(t.roles)} ${label} roles has at least one profile from our assessed pool sent [${b1.id}].`;
    // three answers, each from its own column: nothing at all, other profiles only, and no assessed profile (2026-12-26 review:
    // "17 roles have no profile sent" mixed them up and counted two CRP lines of one role twice)
    const none = cut.filter((x) => !x.other_profiles_in_the_company_sheet);
    const other = cut.filter((x) => x.other_profiles_in_the_company_sheet);
    const line = (x: Record<string, unknown>) => `- ${String(x.company)}: ${role(x)}${openings(x) || notOpen(x) ? ` (${[openings(x), notOpen(x)].filter(Boolean).join(", ")})` : ""}`;
    const out = [
      nv(t.roles_with_nothing_sent_at_all)
        ? `**${fv(t.roles_with_nothing_sent_at_all)}** of the ${fv(t.roles)} ${label} roles, at **${fv(t.companies_with_nothing_sent_at_all)}** ${plural(t.companies_with_nothing_sent_at_all, "company", "companies")}, have no profile sent at all yet ${cites}:`
        : `Every one of the ${fv(t.roles)} ${label} roles has some profile in its company's sheet ${cites}.`,
      ...none.map(line),
    ];
    if (other.length)
      out.push(
        // "holds profiles", not "other profiles": a company's month sheet can list assessed-pool people for another of its roles
        `**${fv(t.roles_with_only_other_profiles_in_the_sheet)}** more ${plural(t.roles_with_only_other_profiles_in_the_sheet, "role has", "roles have")} no profile from our assessed pool by the CRPs count and the role's own sheet, but the company's sheet for ${label} already holds profiles ${cites}:`,
        ...other.map((x) => `${line(x)}; in the sheet: ${String(x.other_profiles_in_the_company_sheet).replace(/\bNot known\b/g, "not identified")}`),
      );
    // with their companies (2026-12-27, v-n019 asks "companies of those 8 roles")
    const atCos = t.companies_with_no_assessed_profile_sent !== undefined ? ` at **${fv(t.companies_with_no_assessed_profile_sent)}** ${plural(t.companies_with_no_assessed_profile_sent, "company", "companies")}` : "";
    out.push(`In all, **${fv(t.roles_with_no_assessed_profile_sent)}** ${plural(t.roles_with_no_assessed_profile_sent, "role", "roles")}${atCos} ${plural(t.roles_with_no_assessed_profile_sent, "has", "have")} no profile from our assessed pool yet, by the CRPs count and the role's own sheet [${b1.id}].`);
    return [...out, ...more].join("\n");
  }
  if (meta.mode === "pay") {
    const floor = meta.floor;
    const lpa = (x: Record<string, unknown>) => (x.ctc_text ? `, ${lpaOf(x)}` : "");
    if (floor === null || floor === undefined) {
      if (!rows.length) return `No ${label} role has its pay written in the CRPs master [${b1.id}].`;
      const range = t.lowest_ctc_lpa !== null && t.lowest_ctc_lpa !== undefined && t.highest_ctc_lpa !== null && t.highest_ctc_lpa !== undefined ? `: from ${lpaText(t.lowest_ctc_lpa)} to ${lpaText(t.highest_ctc_lpa)}` : "";
      return [`**${fv(t.roles)}** ${label} roles${lines}, highest pay first${range} [${b1.id}] [${b2.id}]:`, ...cut.map((x) => `- ${String(x.company)}: ${role(x)}${lpa(x)}`), ...more].join("\n");
    }
    // "which companies pay 8 LPA or more" is answered in companies, with the roles and the ones below the line (2026-12-26 review)
    const co = `${nv(t.companies_at_or_above_pay_floor) === nv(t.companies) && nv(t.companies) > 1 ? "All " : ""}**${fv(t.companies_at_or_above_pay_floor)}** ${label} ${plural(t.companies_at_or_above_pay_floor, "company has", "companies have")} at least one role paying ${String(floor)} LPA or more`;
    const ro = `**${fv(t.roles_at_or_above_pay_floor)}** of the ${fv(t.roles)} roles${lines}`;
    const out = [meta.byCompany ? `${co}; ${ro} pay that much [${b1.id}].` : `${ro} pay ${String(floor)} LPA or more, at **${fv(t.companies_at_or_above_pay_floor)}** of the ${fv(t.companies)} ${label} companies [${b1.id}].`];
    const below = b3 && !b3.error ? b3.rows : [];
    // the count on its own line, the roles under it: a count written next to a company's name reads as that company's number
    if (below.length) out.push(`Below ${String(floor)} LPA: **${fv(t.roles_below_pay_floor)}** ${plural(t.roles_below_pay_floor, "role", "roles")} [${b1.id}]; lowest paid first [${b3.id}]:`, ...below.map((x) => `- ${String(x.company)}: ${role(x)}, ${lpaOf(x)}`));
    if (rows.length) out.push("", `**${label} roles paying ${String(floor)} LPA or more**, highest first [${b2.id}]:`, ...cut.map((x) => `- ${String(x.company)}: ${role(x)}${lpa(x)}`), ...more);
    return out.join("\n");
  }
  if (meta.mode === "state") {
    // every role counted once, open if any of its lines is open; the roles not open are named (2026-12-26 review)
    const named = (s: string | null) => {
      const xs = rows.filter((x) => (s ? String(x.state) === s : !["on_hold", "closed"].includes(String(x.state))));
      return xs.length ? `${xs.slice(0, 15).map((x) => `${String(x.company)} (${role(x)})`).join(", ")}${xs.length > 15 ? "; the full list is in the table below" : ""}` : "";
    };
    const head = meta.byCompany
      ? `**${fv(t.companies_with_open_roles)}** of the ${fv(t.companies)} ${label} companies have open roles: **${fv(t.open_roles)}** of the ${fv(t.roles)} roles are open, **${fv(t.on_hold_roles)}** on hold and **${fv(t.closed_roles)}** closed${lines} [${b1.id}].`
      : `Of the **${fv(t.roles)}** ${label} roles, **${fv(t.open_roles)}** are open (at ${fv(t.companies_with_open_roles)} companies), **${fv(t.on_hold_roles)}** on hold and **${fv(t.closed_roles)}** closed${lines} [${b1.id}].`;
    const out = [head];
    if (named("on_hold")) out.push(`- On hold: ${named("on_hold")} [${b2.id}]`);
    if (named("closed")) out.push(`- Closed: ${named("closed")} [${b2.id}]`);
    if (named(null)) out.push(`- State not recorded: ${named(null)} [${b2.id}]`);
    if (lines) out.push(`A role listed on more than one CRP line counts once here, as open if any of its lines is open.`);
    return out.join("\n");
  }
  if (meta.mode === "openings")
    return [`**${fv(t.openings)}** openings${allLines} in the ${fv(t.roles)} ${label} roles${lines}, at ${fv(t.companies)} companies (CRPs master) ${cites}:`, ...cut.map((x) => `- ${String(x.company)}: ${role(x)}, ${openings(x)}`), ...more].join("\n");
  const head = `**${fv(t.companies)}** companies were taken on ${during}, with **${fv(t.roles)}** roles${lines} and **${fv(t.openings)}** openings${allLines} (CRPs master) ${cites}:`;
  if (meta.mode === "roles") return [head, ...cut.map((x) => `- ${String(x.company)}: ${role(x)}${openings(x) ? `, ${openings(x)}` : ""}`), ...more].join("\n");
  return [head, ...cut.map((x) => `- ${String(x.company)}: ${fv(x.roles)} ${plural(x.roles, "role", "roles")}, ${fv(x.openings)} ${plural(x.openings, "opening", "openings")}`), ...more].join("\n");
}

/** "15 - 18" → "15 - 18 LPA"; a stipend ("40-50K") or a blank ("-") stays as written (2026-12-26: "Quant Researcher, 100" had no unit). */
function lpaText(v: unknown): string {
  const s = String(v ?? "").trim();
  // a rupee amount ("50000", "6,00,000") is not lakhs: "50000 LPA" was printed for a monthly 50,000 (2026-12-27)
  if (rupeeAmount(s)) return "pay written as a rupee amount";
  return !s || s === "-" ? "pay not written" : /\d$/.test(s) && !/k\b/i.test(s) ? `${s} LPA` : s;
}

/** The largest amount when a pay cell is only a rupee amount or a range of them ("50000", "Rs. 6,00,000", "40000-50000"), else 0. */
function rupeeAmount(s: string): number {
  const amt = s.toLowerCase().replace(/,/g, "").replace(/\b(?:rs\.?|inr)\s*|₹|\/-/g, "").trim();
  if (!/^\d{4,}(?:\.\d+)?(?:\s*(?:-|–|to)\s*\d{4,}(?:\.\d+)?)?$/.test(amt)) return 0;
  return Math.max(...(amt.match(/\d+(?:\.\d+)?/g) ?? ["0"]).map(Number));
}

/**
 * A role's pay in LPA from its row (2026-12-27): a cell written as a rupee amount is read the way the requirements view reads it
 * (ctcExpr in semantic-model.ts: 1,000 to 99,999 is a monthly amount, 1,00,000 and up is rupees a year), so the row's own
 * ctc_min / ctc_max are printed. "Deccan AI: SDE, 50000 LPA" was printed for a CRP cell of 50000, which is 6 LPA.
 */
function lpaOf(x: Record<string, unknown>): string {
  const raw = String(x.ctc_text ?? "").trim();
  const big = rupeeAmount(raw);
  if (!big) return lpaText(raw);
  const has = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== "";
  if (!has(x.ctc_min)) return "pay written as a rupee amount";
  const range = has(x.ctc_max) && nv(x.ctc_max) !== nv(x.ctc_min) ? `${String(x.ctc_min)}–${String(x.ctc_max)}` : String(x.ctc_min);
  return `${range} LPA (the CRP writes it as ${big >= 100000 ? "rupees a year" : "a monthly amount in rupees"})`;
}

function skillsDemandHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const [b1, b2] = blocks;
  if (!b1 || b1.error) return null;
  const when = String(meta.when ?? "");
  const note = String(meta.crpNote ?? "");
  // 2026-12-27: ROLES (each job once, jobsOnce) with the skill as a must-have, every number a SQL cell (the old head summed two
  // columns in code, a number the check could not find; before that it counted the master's lines as "role listings")
  if (meta.mode === "all") {
    if (!b1.columns.includes("roles")) return null;
    const t = b2 && !b2.error ? b2.rows[0] : undefined;
    if (!b1.rows.length) return `No role${when} gives its must-have skills [${b1.id}].`;
    const top = b1.rows[0];
    return [
      `**${String(top.skill)}** is the must-have skill companies ask for ${meta.least ? "least" : "most"}${when}: **${fv(top.roles)}** of the ${fv(top.all_roles)} roles ${plural(top.roles, "asks", "ask")} for it (${String(top.pct_of_roles)}%), at ${fv(top.companies)} ${plural(top.companies, "company", "companies")} [${b1.id}].`,
      ...b1.rows.slice(1, 12).map((x) => `- ${String(x.skill)}: ${fv(x.roles)} ${plural(x.roles, "role", "roles")} at ${fv(x.companies)} ${plural(x.companies, "company", "companies")} [${b1.id}]`),
      t && nv(t.roles_without_must_haves) ? `${fv(t.roles_without_must_haves)} of the ${fv(t.roles)} roles ${plural(t.roles_without_must_haves, "gives", "give")} no must-have skills [${b2.id}].` : "",
      note,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const get = blockGetter(meta, blocks, ["roles", "people", "list"]);
  const rb = get("roles");
  const t = rb?.rows[0];
  const label = String(meta.label ?? "");
  if (!rb || !t || !rb.columns.includes("open_roles")) return null;
  if (!nv(t.roles)) return `No role${when} in the CRPs master has ${label} as a must-have skill [${rb.id}].${note ? ` ${note}` : ""}`;
  if (meta.mode === "hiring-for") {
    const cb = get("companies");
    return [
      `**${fv(t.companies)}** ${plural(t.companies, "company has", "companies have")} ${meta.open ? "open " : ""}roles${meta.month ? ` in ${String(meta.month)}` : ""}${typeof meta.floor === "number" ? ` paying ${String(meta.floor)} LPA or more` : ""} that ask for ${label} as a must-have: **${fv(t.roles)}** ${meta.open ? "open " : ""}${plural(t.roles, "role", "roles")} [${rb.id}].`,
      ...(cb?.rows ?? []).slice(0, 15).map((x) => `- ${String(x.company)}: ${fv(x.roles)} (${String(x.role_names ?? "")}) [${cb!.id}]`),
      cb && cb.rows.length > 15 ? "The rest are in the table below." : "",
      note,
    ]
      .filter(Boolean)
      .join("\n");
  }
  // 2026-12-27 probe: "18 open roles at 14 companies", not "18 roles in open roles ..., 18 of them open now"; the openings when asked
  const scope = `${meta.open ? "open " : ""}${plural(t.roles, "role", "roles")}${meta.month ? ` in ${String(meta.month)}` : ""}${typeof meta.floor === "number" ? ` paying ${String(meta.floor)} LPA or more` : ""}`;
  const openNow = meta.open ? "" : `, ${nv(t.roles) === 1 ? (nv(t.open_roles) ? "open now" : "not open now") : `${fv(t.open_roles)} of them open now`}`;
  const out = [
    `**${fv(t.roles)}** ${scope}${meta.openings ? ` (${fv(t.openings)} openings)` : ""} at ${fv(t.companies)} ${plural(t.companies, "company", "companies")} ${plural(t.roles, "asks", "ask")} for ${label} as a must-have${openNow} [${rb.id}].`,
  ];
  const pb = get("people");
  const p = pb?.rows[0];
  // "file" next to both counts: "446 people" was bound to the "mention" before it ("people" is too common a word to bind)
  if (pb && p)
    out.push(
      `**${fv(p.resume_mentions_it)}** of our ${fv(p.assessed_pool_people)} assessed pool people ${plural(p.resume_mentions_it, "mentions", "mention")} ${label} in their résumé; ${fv(p.with_resume_on_file)} ${plural(p.with_resume_on_file, "has", "have")} a résumé on file and ${fv(p.no_resume_on_file)} ${plural(p.no_resume_on_file, "has", "have")} none [${pb.id}].`,
    );
  return out.join(" ");
}

function screeningByCompanyHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const [b1, b2] = blocks;
  if (!b1 || b1.error) return null;
  const t = b2 && !b2.error ? b2.rows[0] : undefined;
  const mode = String(meta.mode ?? "");
  if (mode.endsWith("-month")) {
    const label = String(meta.label ?? "");
    const zero = mode.startsWith("zero");
    if (!b1.rows.length) return zero ? `Every company we sent profiles to in ${label} rejected at least one of them at résumé screening [${b1.id}].` : `No profile we sent in ${label} is recorded as rejected at résumé screening [${b1.id}].`;
    return [
      zero
        ? `**${fv(b1.rows.length)}** companies rejected none of the profiles we sent in ${label} at résumé screening [${b1.id}]; "none" often means no result yet, so the waiting count is next to each:`
        : `**Companies that rejected the most of the profiles we sent in ${label} at résumé screening** [${b1.id}]:`,
      ...b1.rows.slice(0, 15).map((x) => (zero ? `- ${String(x.company)}: ${fv(x.profiles_sent)} sent, ${fv(x.hired)} hired, ${fv(x.rejected_in_all)} rejected at later rounds, ${fv(x.no_result_yet)} with no result yet` : `- ${String(x.company)}: ${fv(x.rejected_at_resume_screening)} of ${fv(x.profiles_sent)} sent`)),
      ...(t ? [`In all, ${label}: ${fv(t.profiles_sent)} profiles sent to ${fv(t.companies)} companies; ${fv(t.rejected_at_resume_screening)} rejected at résumé screening; ${fv(t.no_result_yet)} with no result yet [${b2.id}].`] : []),
    ].join("\n");
  }
  // zero: what a zero means, every company we sent to counted (2026-12-27); the answer first, the companies after
  if (mode === "zero") {
    const z = b1.rows[0];
    if (!z) return null;
    const list = b2 && !b2.error ? b2.rows : [];
    const group = (w: string) => list.filter((x) => String(x.what_it_means) === w);
    // another round asked ("the assignment", "Technical round 1"): its own columns and words (2026-12-27, v-r08 / v-n035)
    const slug = String(meta.slug ?? "screening");
    const w = meta.stageW ? String(meta.stageW) : "résumé-screening";
    // "Technical round 1", not "Technical round 1 round"
    const wr = /\bround\b/i.test(w) ? w : `${w} round`;
    const clr = `profiles_that_cleared_${slug}`;
    const say = (x: Record<string, unknown>) =>
      `${String(x.company)}: ${fv(x[clr])} of ${fv(x.profiles_sent)} cleared it${nv(x.hired) ? `, ${fv(x.hired)} hired` : ""}${nv(x.did_not_attend) ? `, ${fv(x.did_not_attend)} did not attend` : ""}`;
    const waiting = group("round in the sheet, no result yet");
    const inSheet = z[`of_them_${slug}_round_in_sheet`];
    // "None show ..." for another round with no such company, not "Only 0 show ..." (2026-12-27)
    const cleared = nv(z.of_them_cleared_with_none_rejected);
    // the companies that did reject someone there are part of the direct answer, in the first sentence (2026-12-27, v-n035: "is
    // that real?" is answered by the 34 that rejected at least one at TR1 next to the 79 with none, not only at the end)
    const rejAt = z[`with_a_${slug}_rejection`];
    const atR = meta.slug ? `the ${wr}` : "screening";
    return [
      // the number next to its own words: "76 of the 113 companies" read as a count of the companies we sent to
      `**${fv(z[`with_no_${slug}_rejection`])}** companies have no ${w} rejection recorded, out of the **${fv(z.companies_sent_to)}** companies we sent assessed-pool profiles to${rejAt !== undefined && rejAt !== null ? `; **${fv(rejAt)}** ${plural(rejAt, "has", "have")} ${/^(?:[aeiou]|hr\b)/i.test(w) ? "an" : "a"} ${w} rejection recorded` : ""} [${b1.id}].`,
      `For most of them that is not a real zero: **${fv(z[`of_them_no_${slug}_round_in_sheet`])}** have no ${wr} in their sheet, so a${meta.slug ? " result for it" : " screening result"} isn't recorded at all [${b1.id}].`,
      // the companies whose sheet has the round, as a SQL count of its own (2026-12-27: "26" was only 16 + 10 in the reader's head)
      inSheet !== undefined && inSheet !== null
        ? `The other **${fv(inSheet)}** have the round in their sheet, but **${fv(z.of_them_round_but_no_result_yet)}** of them show no result for our profiles yet [${b1.id}].`
        : `**${fv(z.of_them_round_but_no_result_yet)}** have the round but no result for our profiles yet [${b1.id}].`,
      `${cleared || !meta.slug ? `Only **${fv(z.of_them_cleared_with_none_rejected)}** show` : "None show"} our profiles clearing it with none rejected [${b1.id}]. (${fv(z.with_no_rejection_at_any_round)} companies have no rejection at any round [${b1.id}].)`,
      // a clear only in our own records, at a company whose sheet has no such round: said apart, so the groups add up (2026-12-27)
      nv(z.of_them_cleared_with_no_round_in_sheet)
        ? `**${fv(z.of_them_cleared_with_no_round_in_sheet)}** ${plural(z.of_them_cleared_with_no_round_in_sheet, "company", "companies")} with no such round in ${plural(z.of_them_cleared_with_no_round_in_sheet, "its", "their")} sheet ${plural(z.of_them_cleared_with_no_round_in_sheet, "has", "have")} a clear in our own records [${b1.id}]${group("cleared it, no such round in the sheet").length && b2 ? `: ${group("cleared it, no such round in the sheet").slice(0, 5).map(say).join("; ")} [${b2.id}]` : ""}.`
        : "",
      group("cleared it, none rejected").length && b2 ? [`**Cleared it, none rejected** [${b2.id}]:`, ...group("cleared it, none rejected").slice(0, 12).map((x) => `- ${say(x)}`)].join("\n") : "",
      waiting.length && b2 ? `**Round in the sheet, no result for our profiles yet** [${b2.id}]: ${waiting.slice(0, 16).map((x) => `${String(x.company)}${x.role_state && x.role_state !== "open" ? ` (role ${String(x.role_state)})` : ""}`).join(", ")}${waiting.length > 16 ? ", and others in the table below" : ""}.` : "",
    ].filter(Boolean).join("\n\n");
  }
  // most: the share of all rejections that happen at screening, then the companies, then every product (2026-12-27)
  const tot = t;
  // the round asked: résumé screening (no slug in the meta), or the round named ("the assignment", "Technical round 1"), with the
  // block's own column names (2026-12-27, v-n036 / v-r07)
  const slug = meta.slug ? String(meta.slug) : "screening";
  const rejCol = meta.slug ? `rejected_at_${slug}` : "rejected_at_resume_screening";
  const sw = meta.stageW ? String(meta.stageW) : "";
  // "the assignment round", but "Technical round 1" (a round's own name) without "the"
  const atW = sw ? (/^[A-Z]/.test(sw) ? sw : `the ${/\bround\b/i.test(sw) ? sw : `${sw} round`}`) : "résumé / profile screening";
  if (!b1.rows.length) return `No company is recorded as rejecting our profiles at ${atW} [${b1.id}].`;
  const top = b1.rows.slice(0, 4);
  const allProducts = blocks[2] && !blocks[2].error ? blocks[2].rows.slice(0, 5) : [];
  return [
    tot ? `**${fv(tot[rejCol])}** of the **${fv(tot.rejected_in_all)}** rejected assessed-pool profiles (${String(tot.pct_of_rejections ?? 0)}%) were rejected at ${atW}, at **${fv(tot[`companies_rejecting_at_${slug}`])}** companies [${b2.id}].` : "",
    `The most: ${top.map((x, i) => `${i ? "" : "**"}${String(x.company)}${i ? "" : "**"} ${fv(x[rejCol])}`).join(", ")} [${b1.id}].`,
    [`**Companies that rejected the most of our profiles at ${atW}** (of the profiles we sent them) [${b1.id}]:`, ...b1.rows.slice(0, 10).map((x) => `- ${String(x.company)}: ${fv(x[rejCol])} of ${fv(x.profiles_sent)} sent (${fv(x.rejected_in_all)} rejected in all)${x.role_state && x.role_state !== "open" ? `; role ${String(x.role_state)}` : ""}`)].join("\n"),
    allProducts.length ? `Counting every product in the company sheets, the most rejected at ${sw ? atW : "résumé screening"}: ${allProducts.map((x) => `${String(x.company)} ${fv(x[`rejected_at_${slug}_all_products`])} of ${fv(x[`reached_${slug}_all_products`])}`).join(", ")} [${blocks[2].id}].` : "",
    `Companies never wrote down why they rejected anyone, so this shows where our profiles stop, not why.`,
  ].filter(Boolean).join("\n\n");
}

/**
 * Why-outcome (2026-12-27): what happened to the profiles in scope comes first, from one SQL row, so it is written also when no
 * one was hired; then the rounds of rejection, and for one company the names, the must-haves in the résumés (OUR check) and
 * what was missing. Every number is a block column; a rate is "X of Y" or a percentage column, never a word.
 */
function whyOutcomeHead(meta: Record<string, unknown>, blocks: HeadBlock[], said: string): string | null {
  const get = blockGetter(meta, blocks, ["groups", "track", "stages", "reviews", "example"]);
  const groups = get("groups");
  const by = (re: RegExp) => groups?.rows.find((r) => re.test(String(r.outcome ?? "")));
  const [hired, rejected] = [by(/^hired/), by(/^rejected/)];
  const whose = meta.mentor ? String(meta.mentor) : /^(?:Why|What is different about) (\S+)'s people/.exec(said)?.[1];
  const base = get("base");
  const t = base?.rows[0];
  // a plan from before 2026-12-27 has no baseline: the per-person groups only
  if (!base || !t) {
    if (!groups || !hired || !rejected) return null;
    return `${whose ? `Of ${whose}'s people, ` : ""}${fv(hired.people)} ${whose ? "were" : nv(hired.people) === 1 ? "person was" : "people were"} hired at least once, and ${fv(rejected.people)} were rejected and not hired yet [${groups.id}].`;
  }
  const c = String(meta.c ?? "");
  const floor = meta.floor !== null && meta.floor !== undefined && meta.floor !== "" ? Number(meta.floor) : null;
  const month = meta.month ? ` in ${String(meta.month)}` : "";
  const out: string[] = [];
  const said1 = (x: Record<string, unknown>) => (x.round_of_rejection ? (ROUND_SAID[String(x.round_of_rejection)] ?? String(x.round_of_rejection)) : "a round not recorded");
  // the companies that both hired and rejected: their own comparison leads
  const mx = meta.same ? get("mixed")?.rows[0] : undefined;
  if (mx && nv(mx.companies_that_both_hired_and_rejected)) {
    const [hi, lo] = [nv(mx.companies_where_the_hired_scored_higher), nv(mx.companies_where_the_hired_scored_lower)];
    const verdict = hi <= lo ? "so our internal score does not explain who a company picks" : "so the people hired scored higher at more of these companies, but not at all of them";
    out.push(
      `At **${fv(mx.companies_that_both_hired_and_rejected)}** companies that both hired and rejected our people (${fv(mx.hired_profiles_there)} hired and ${fv(mx.rejected_profiles_there)} rejected profiles there), the people hired had the higher average internal score at **${fv(hi)}** of them and the lower at **${fv(lo)}** [${get("mixed")!.id}], ${verdict}.`,
    );
    const ms = get("mixedStages");
    const top = (ms?.rows ?? []).filter((x) => x.round_of_rejection).slice(0, 2);
    if (ms && top.length) out.push(`At those companies most rejections came at ${top.map((x) => `${said1(x)} (${fv(x.rejections)} of ${fv(x.all_rejections)}, ${nv(x.pct_of_rejections)}%)`).join(", then ")} [${ms.id}]. The companies did not write down why they rejected anyone.`);
    return out.join("\n\n");
  }
  const stages = get("stages");
  const st = (stages?.rows ?? []).filter((x) => x.round_of_rejection);
  const ppl = (v: unknown) => `${fv(v)} ${plural(v, "person", "people")}`;
  const active = [nv(t.in_company_rounds) ? `**${fv(t.in_company_rounds)}** ${plural(t.in_company_rounds, "is", "are")} in the company's rounds now` : "", nv(t.sent_no_reply_yet) ? `${fv(t.sent_no_reply_yet)} sent with no reply yet` : "", nv(t.closed_or_on_hold) ? `${fv(t.closed_or_on_hold)} ended with the role closed or on hold` : "", nv(t.no_shows) ? `${fv(t.no_shows)} did not attend` : ""].filter(Boolean);
  if (c) {
    // one company: every profile, by name and round, said plainly also when no one was hired (2026-12-27: n067, r26)
    const names = get("names");
    const hiredNames = (names?.rows ?? []).filter((x) => x.status === "selected").map((x) => String(x.name));
    const stageList = st.length ? ` (${st.map((x) => `${fv(x.rejections)} at ${said1(x)}`).join(", ")})` : "";
    const outcome = nv(t.hired_profiles)
      ? `**${fv(t.hired_profiles)}** hired${hiredNames.length && hiredNames.length <= 6 ? ` (${hiredNames.join(", ")})` : ""}, **${fv(t.rejected)}** rejected${stageList}`
      : `none has been hired yet; **${fv(t.rejected)}** ${plural(t.rejected, "was", "were")} rejected${stageList}`;
    // the profiles still open in their own sentence: "7 are in rounds" right after "1 at Technical round 1" read as that
    // round's count for the number check (2026-12-27)
    out.push(`We sent **${fv(t.profiles_sent)}** ${plural(t.profiles_sent, "profile", "profiles")} to ${c}${month} (${ppl(t.people_sent)}): ${outcome} [${base.id}]${st.length ? ` [${stages!.id}]` : ""}.${active.length ? ` Of the rest, ${active.join(", ")} [${base.id}].` : ""} ${c} did not write down why it rejected anyone.`);
    const sk = get("skills")?.rows[0];
    if (sk && nv(sk.people_checked))
      out.push(`By our own résumé check (not ${poss(c)} reason), **${fv(sk.people_with_every_must_have)}** of the ${ppl(sk.people_checked)} we sent with a readable résumé show every must-have skill of their role in it [${get("skills")!.id}].`);
    const miss = get("missing");
    // the role as the sheet names it, without its batch / date / JD tags ("Software Intern (SDET)|| 24 Oct 2026 || JD-2")
    const roleName = (v: unknown) => String(v ?? "role not named").split("||")[0].trim();
    if (miss && miss.rows.length)
      out.push(`Must-have skills missing from the résumés of the profiles rejected at résumé screening: ${miss.rows.slice(0, 4).map((x) => `${cap(String(x.skill))} (${roleName(x.role)}) missing in ${fv(x.rejected_at_resume_screening_missing_it)} of ${fv(x.rejected_at_resume_screening_checked)}`).join("; ")} [${miss.id}].`);
    return out.join("\n\n");
  }
  // many companies (a pay floor, a month, a mentor, or everyone): the profiles first, then where the rejections came
  const to = floor !== null ? ` to roles paying ${floor} LPA or more` : "";
  const of = whose ? ` for ${whose}'s people` : "";
  if (meta.kind === "compare" && hired && rejected && groups)
    out.push(`${whose ? `Of ${whose}'s people, ` : ""}**${fv(hired.people)}** ${whose ? "were" : nv(hired.people) === 1 ? "person was" : "people were"} hired at least once (average internal score ${nv(hired.avg_internal_score)}), and **${fv(rejected.people)}** were rejected and not hired yet (average internal score ${nv(rejected.avg_internal_score)}) [${groups.id}].`);
  out.push(
    `We sent **${fv(t.profiles_sent)}** profiles (${ppl(t.people_sent)})${to ? `${to}, at` : " to"} ${fv(t.companies)} ${plural(t.companies, "company", "companies")}${of}${month}: **${fv(t.hired_profiles)}** ${plural(t.hired_profiles, "was", "were")} hired (${nv(t.hired_pct)}% of the profiles, ${ppl(t.hired_people)}), **${fv(t.rejected)}** ${plural(t.rejected, "was", "were")} rejected (${fv(t.rejected_at_resume_screening)} of them at résumé screening, ${nv(t.resume_share_of_rejections_pct)}%), and **${fv(t.closed_or_on_hold)}** (${nv(t.closed_or_on_hold_pct)}%) ended with the role closed or on hold [${base.id}].`,
  );
  const top = st.slice(0, 3);
  if (stages && top.length) out.push(`The rejections by round: ${top.map((x) => `${said1(x)} ${fv(x.rejections)} of ${fv(x.all_rejections)} (${nv(x.pct_of_rejections)}%)`).join(", ")} [${stages.id}]. The companies did not write down why they rejected anyone.`);
  else out.push("The companies did not write down why they rejected anyone.");
  return out.join("\n\n");
}

function notSentHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const get = blockGetter(meta, blocks, ["counts", "tool", "reviews", "strongest", "sent"]);
  const b1 = get("counts");
  const b2 = get("tool");
  const b3 = get("reviews");
  // the counts block failing (a statement timeout) drops only its own lines: the tool's runs, its check of our pool and every
  // product we sent are still said (2026-12-27: a timeout there left the whole answer to the writer)
  const t: Record<string, unknown> | undefined = b1?.rows[0];
  const c = String(meta.c ?? "");
  const during = String(meta.during ?? "");
  // every product we sent (the premise "only 1" checked), first when the question says "only" / "very few"
  const sends = sentLines(c, get("funnel"), get("statuses"), get("crp")).filter((x) => !x.startsWith("The **"));
  const out = meta.premise ? [...sends] : [];
  // every application to the company is its own call now (the slow one); older plans had it in the counts
  const ab = get("apps");
  const all = t && b1 ? (ab && !ab.error && ab.rows[0] ? { v: ab.rows[0].applications_in_all, id: ab.id } : t.applications_in_all !== undefined ? { v: t.applications_in_all, id: b1.id } : null) : null;
  const countsLine =
    t && b1
      ? `**${c}**${during}: ${all ? `${fv(all.v)} applications in all${all.id === b1.id ? "" : ` [${all.id}]`}; ` : ""}**${fv(t.pool_people_who_applied)}** people from our assessed pool applied, we sent **${fv(t.applied_and_sent)}** of them and **${fv(t.applied_not_sent)}** were not sent [${b1.id}].${nv(t.people_we_sent_in_all) > nv(t.applied_and_sent) ? ` (We sent ${fv(t.people_we_sent_in_all)} people to ${c} in all; the others did not apply in HubSpot.)` : ""}`
      : "";
  // "why didn't we send anyone from our pool": how many of our pool applied and how many we sent lead (2026-12-27, v-r20)
  if (meta.poolFocus && countsLine) out.push(countsLine);
  // the tool's verdict first, on every applicant and then on our pool's people it checked and we did not send (2026-12-27:
  // "were the rest weak?" was answered "not checked by our tool" because the run keyed people by phone)
  const run = toolRunsParts(c, get("runs"));
  if (run.head) out.push(run.head);
  const pool = get("pool")?.rows[0];
  if (pool && nv(pool.tool_checked_not_sent)) {
    const [k, met] = [nv(pool.tool_checked_not_sent), nv(pool.of_them_met_every_must_have)];
    // the verdict as "X of Y", never a word the numbers don't hold (2026-12-27)
    const share = met / k;
    const word =
      share >= 0.6
        ? "Most of the people we did not send were not weak by our tool's check"
        : share >= 0.4
          ? "About half of the people we did not send were not weak by our tool's check"
          : met
            ? "By our tool's check, fewer than half of the people we did not send met every must-have skill"
            : "By our tool's check, none of the people we did not send met every must-have skill";
    // each count right before its own words, and the names in their own sentence: a rank next to "passed" read as a wrong
    // count for the number check (2026-12-27)
    const extra = [
      nv(pool.of_them_on_the_tools_shortlist) ? `**${fv(pool.of_them_on_the_tools_shortlist)}** were on its shortlist` : "",
      nv(pool.of_them_passed_every_check_below_the_shortlist) ? `${fv(pool.of_them_passed_every_check_below_the_shortlist)} passed every check but ranked below its shortlist` : "",
      nv(pool.of_them_no_domain_work) ? `${fv(pool.of_them_no_domain_work)} had no internship or work in the job's domain (they met every must-have)` : "",
    ].filter(Boolean);
    const id = get("pool")!.id;
    // the names' lists start a sentence of their own: a tool rank ("Zorvik T (#21)") next to "not sent" or "them" was read as a
    // count of those columns (2026-12-27, CheQ)
    out.push(
      `${word}: of the **${fv(k)}** ${plural(k, "person", "people")} from our assessed pool it checked and we did not send, **${fv(met)}** met every must-have skill and ${fv(pool.of_them_missed_a_must_have)} missed at least one [${id}].${nv(pool.of_them_not_assessed_in_a_run) ? ` Our tool could not assess **${fv(pool.of_them_not_assessed_in_a_run)}** of them in at least one of its runs (it could not read the résumé: a tool error, not a verdict) [${id}].` : ""}${extra.length ? ` Of them, ${extra.join("; ")} [${id}].` : ""}${pool.shortlisted_not_sent ? `\n- On its shortlist, and we did not send them. Best first: ${String(pool.shortlisted_not_sent)} [${id}].` : ""}${pool.passed_every_check_not_sent ? `\n- Passed every check but ranked below its shortlist, and we did not send them. By rank: ${String(pool.passed_every_check_not_sent)} [${id}].` : ""}`,
    );
  }
  // the rest of the tool's runs after the verdict on our pool (where every applicant stopped, re-runs, the tabs' list)
  if (run.rest) out.push(run.rest);
  if (!t || !b1) {
    const sent0 = meta.premise ? [] : sends;
    return out.length || sent0.length ? [...out, ...sent0].join("\n") : null;
  }
  if (!meta.poolFocus) out.push(countsLine);
  if (nv(t.applied_not_sent) && !(pool && nv(pool.tool_checked_not_sent))) {
    // no tool check at all is said as such: "0 met every must-have skill" read as if every one of them had failed it (2026-12-27
    // probe, a company the tool was never run for)
    const runs = get("runs");
    out.push(
      nv(t.not_sent_checked_by_our_tool)
        ? `- Of the ${fv(t.applied_not_sent)} not sent, our screening tool checked **${fv(t.not_sent_checked_by_our_tool)}**: ${fv(t.not_sent_but_on_our_tools_shortlist)} were on its shortlist and ${fv(t.not_sent_met_every_must_have)} met every must-have skill; ${fv(t.not_sent_job_eligible)} are job-eligible [${b1.id}].`
        : `- Our screening tool has no check of the ${fv(t.applied_not_sent)} not sent${runs && !runs.error && !runs.rows.length ? ` (it has not been run for ${c})` : ""}, so it can't say whether they were weak; ${fv(t.not_sent_job_eligible)} ${plural(t.not_sent_job_eligible, "is", "are")} job-eligible [${b1.id}].`,
    );
  } else if (pool && nv(t.applied_not_sent)) out.push(`- Of the ${fv(t.applied_not_sent)} who applied in HubSpot and were not sent, our tool checked ${fv(t.not_sent_checked_by_our_tool)}; ${fv(t.not_sent_job_eligible)} are job-eligible [${b1.id}].`);
  if (b2 && b2.rows.length && !(pool && nv(pool.tool_checked_not_sent))) out.push(`- What our tool found about the people it checked and we did not send [${b2.id}]: ${b2.rows.map((x) => `${String(x.our_tool_said)} ${fv(x.people)}`).join(", ")}.`);
  // no review of ours: say that why the others weren't sent is not recorded (2026-12-27), rather than leave it unsaid
  if (b3 && b3.rows.length) out.push(`- OUR reviews of the people not sent (our reasons) [${b3.id}]: ${b3.rows.map((x) => `${String(x.our_reason)} ${fv(x.people)}`).join(", ")}.`);
  else if (b3 && nv(t.applied_not_sent)) out.push(`- Why the others weren't sent is not recorded: none of our reviews for ${c} gives a reason [${b3.id}].`);
  // who we sent from the pool, by name, with what came of it
  const sent = get("sent");
  if (sent && sent.rows.length && sent.rows.length <= 8) out.push(`- From our assessed pool we sent: ${sent.rows.map((x) => `${String(x.name)} (${personOutcome(x)})`).join("; ")} [${sent.id}].`);
  if (!meta.premise && sends.length) out.push(...sends);
  return out.join("\n");
}

function matchesAppliedHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const b1 = blocks[0];
  const t = b1?.rows[0];
  if (!t || b1.error) return null;
  const c = String(meta.c ?? "");
  if (!nv(t.people_matched)) return `Our matching tool found no one for ${c} [${b1.id}].`;
  // a plan made before the posts came (2026-12-27): the old two sentences
  if (t.applications_to_the_company_in_all !== undefined)
    return `Our matching tool found **${fv(t.people_matched)}** people for ${c}: **${fv(t.matched_and_applied)}** of them applied and ${fv(t.matched_not_applied)} did not; we sent ${fv(t.matched_and_sent)} of them [${b1.id}]. ${c} got ${fv(t.applications_to_the_company_in_all)} applications in all, by anyone [${b1.id}].`;
  const each = blocks[1] && !blocks[1].error ? blocks[1] : undefined;
  const posts = blocks[2] && !blocks[2].error ? blocks[2] : undefined;
  const out: string[] = [];
  const roles = String(t.roles_matched_to ?? "").split(" | ").filter(Boolean);
  // one sentence for each count: "4 of them applied and 7 did not; we sent 0" put 4 and 7 next to "sent" (0) (2026-12-27, v-n029)
  // the number of roles is a SQL column, written as a digit ("two open roles" is read as 2 by the number check)
  // the roles in a sentence of their own: "found 11 people for X's 2 open roles" bound 11 to "open" (2) (2026-12-27)
  out.push(`Our matching tool found **${fv(t.people_matched)}** people for ${c} [${b1.id}].${roles.length === 1 ? ` They were matched to its open role "${roles[0]}" [${b1.id}].` : nv(t.open_roles_matched_to) > 1 ? ` They were matched to its ${fv(t.open_roles_matched_to)} open roles [${b1.id}].` : ""}`);
  out.push(nv(t.matched_and_applied) ? `**${fv(t.matched_and_applied)}** of them have applied to ${c} in HubSpot, and ${fv(t.matched_not_applied)} never applied [${b1.id}].` : `None of them has applied to ${c} in HubSpot [${b1.id}].`);
  // the posts they applied to, with the month of the first application, so an older post is plain (2026-12-27, v-n029)
  const theirs = (posts?.rows ?? []).filter((x) => nv(x.matched_people_who_applied));
  if (posts && theirs.length)
    out.push(`The post${theirs.length === 1 ? " they applied to" : "s they applied to"}: ${theirs.map((x) => `"${String(x.job_post ?? "post not named")}" (applications from ${ymLabel(x.first_applied_month)}) ${fv(x.matched_people_who_applied)} of them`).join("; ")} [${posts.id}].`);
  out.push(`We sent ${fv(t.matched_and_sent)} of the matched people to ${c} [${b1.id}].`);
  // the best matches by name, best first (2026-12-27, v-n029)
  const top = (each?.rows ?? []).slice(0, 5);
  if (each && top.length)
    out.push(`Best matches: ${top.map((x) => `${String(x.name)} (${fv(x.match_pct)}%${x.applied === true ? ", applied" : ""}${x.sent === true ? ", sent" : ""})`).join(", ")} [${each.id}].`);
  const p0 = posts?.rows[0];
  if (posts && p0) out.push(`${c} got ${fv(p0.applications_in_all)} applications in all, by anyone, across ${fv(p0.job_posts)} job ${plural(p0.job_posts, "post", "posts")} [${posts.id}].`);
  return out.join(" ");
}

/** "open" → "open", "on_hold" → "on hold"; a role with no state written says so. */
const stateWords = (v: unknown) => (v === "open" ? "open" : v === "on_hold" ? "on hold" : v === "closed" ? "closed" : "state not recorded");

function companyNeedHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  // blocks by role (2026-12-27); a plan made before the roles were listed has the first six in this order
  const get = blockGetter(meta, blocks, ["roles", "matches", "best", "sent", "tool", "keywords"]);
  const b1 = blocks[0];
  if (!b1 || b1.error) return null;
  const [b2, b4, b5, b6] = [get("matches"), get("sent"), get("tool"), get("keywords")];
  const c = String(meta.c ?? "");
  const t = b1.rows[0];
  if (!t) return `${c} has no role in the CRPs master [${b1.id}].`;
  const out: string[] = [];
  // the open roles lead, with the month each came in, so an old closed role never reads as a need today (2026-12-26 review)
  const listed = t.roles_listed !== undefined && nv(t.roles_listed) > nv(t.open_roles) ? ` (${fv(t.roles_listed)} ${plural(t.roles_listed, "role", "roles")} listed in all)` : "";
  // "how many of our people fit" is the second half of the question: the tool's shortlist is the second sentence, before the
  // roles' details (2026-12-27, v-n040: it came fourth); a plan without the shortlist block keeps the old order
  const g = b5?.rows[0];
  const fitFirst = !!get("shortlist") && !!g && nv(g.pool_people_scored) > 0;
  out.push(
    nv(t.open_roles)
      ? `**${c}** has **${fv(t.open_roles)}** open ${plural(t.open_roles, "role", "roles")} in the CRPs master${listed} [${b1.id}]${fitFirst ? "." : ":"}`
      : `**${c}** has no open role in the CRPs master now${listed} [${b1.id}]${fitFirst ? "." : ":"}`,
  );
  if (fitFirst && g && b5) {
    out.push(`Our screening tool shortlisted **${fv(g.shortlisted_by_tool)}** of the **${fv(g.pool_people_scored)}** people from our pool it checked for ${c}: ${fv(g.met_every_must_have)} met every must-have skill, and the best fit score was **${fv(g.best_fit_score)}** [${b5.id}].`);
    out.push(`${b1.rows.length === 1 ? "The role" : "The roles, open first"} [${b1.id}]:`);
  }
  // every row the block holds (8 at most): open roles first, then the newest; a job is one row with every month that lists it
  // (2026-12-27), and a row of one CRP month still prints its month
  const monthsOf = (x: Record<string, unknown>) =>
    x.months_listed ? `listed ${andList(String(x.months_listed).split(/,\s*/).map(ymLabel))}` : [x.crp_month, x.crp_year].filter((v) => v !== null && v !== undefined && v !== "").join(" ");
  for (const x of b1.rows) {
    const when = [stateWords(x.state), monthsOf(x)].filter(Boolean).join(", ");
    const pay = x.ctc_text ? `; ${lpaOf(x)}` : "";
    const seats = nv(x.openings) ? `, ${fv(x.openings)} ${plural(x.openings, "opening", "openings")}` : "";
    const extra = x.optional_tech && String(x.optional_tech).toLowerCase() !== String(x.mandatory_tech ?? "").toLowerCase() ? `; good to have ${String(x.optional_tech)}` : "";
    out.push(`- ${String(x.role ?? "role not named")} (${when}${pay}${seats}): must-haves ${String(x.mandatory_tech ?? "not written")}${extra}`);
  }
  // fit, by our own checks: the screening tool's score first, then the plain keyword search (never called a fit)
  if (g && b5 && !fitFirst) {
    out.push(
      nv(g.pool_people_scored)
        ? `Our screening tool checked **${fv(g.pool_people_scored)}** ${plural(g.pool_people_scored, "person", "people")} from our pool for ${c}: best fit score **${fv(g.best_fit_score)}**; ${fv(g.met_every_must_have)} met every must-have skill, and ${fv(g.shortlisted_by_tool)} ${plural(g.shortlisted_by_tool, "was", "were")} shortlisted by it [${b5.id}].`
        : `Our screening tool has not checked anyone from our pool for ${c} yet [${b5.id}].`,
    );
  }
  // who it shortlisted, best fit first, each name next to its own score (2026-12-27, v-n040)
  const sl = get("shortlist");
  if (sl && sl.rows.length)
    out.push(`Shortlisted by our tool, best fit first: ${sl.rows.slice(0, 10).map((x) => `${String(x.name)} (fit ${fv(x.fit_score)}${x.sent === true ? ", sent" : ""})`).join(", ")}${sl.rows.length > 10 ? ", and others in the table below" : ""} [${sl.id}].`);
  const k = b6 && !b6.error ? b6.rows : [];
  if (k.length) {
    // one role: one line; several: a line each, so a short role name ("QA", "AI": too short to be a label) never sits next to
    // another role's count (2026-12-27 probe: "QA (listed December 2026): **148**; SDE" read 148 as SDE's)
    const one = (x: Record<string, unknown>) => `${String(x.role ?? "role")}: **${fv(x.pool_resumes_mentioning_every_must_have)}** (${monthsOf(x)})`;
    const lead = `Pool résumés that mention every must-have skill of an open role (a keyword hit, not a fit check), of ${fv(k[0].pool_people_with_a_resume)} pool people with a résumé`;
    if (k.length === 1) out.push(`${lead}: ${one(k[0])} [${b6!.id}].`);
    else out.push(`${lead} [${b6!.id}]:`, ...k.map((x) => `- ${one(x)} [${b6!.id}]`));
  }
  const m = b2?.rows[0];
  if (b2 && m && nv(m.people_matched)) out.push(`Our job-matching tool lists ${fv(m.people_matched)} people for ${c}, ${fv(m.matched_70_pct_or_more)} of them at a 70% match or more [${b2.id}].`);
  // what we sent, from the three places it is written (every product in the sheets, the assessed pool, the CRPs master): "we
  // have not sent any profile to CheQ" read the assessed pool only, when the master counts 11 sent (2026-12-27, v-n040)
  const sentAll = get("funnel") || get("statuses") || get("crp") ? sentLines(c, get("funnel"), get("statuses"), get("crp")) : [];
  if (sentAll.length) out.push(sentParagraphs(sentAll));
  const s = b4?.rows[0];
  if (s && nv(s.profiles_sent)) {
    const since = s.open_roles_came_in && s.sent_since_the_open_roles_came_in !== undefined ? s : null;
    out.push(
      since
        ? `We sent ${fv(s.profiles_sent)} Academy assessed profiles to ${c} in all, **${fv(since.sent_since_the_open_roles_came_in)}** of them since ${String(since.open_roles_came_in)}, when its open roles came in: ${fv(since.hired_since_then)} hired, ${fv(since.rejected_since_then)} rejected, ${fv(since.no_result_yet_since_then)} with no result yet [${b4!.id}].`
        : `We sent ${fv(s.profiles_sent)} profiles to ${c}: ${fv(s.hired)} hired, ${fv(s.rejected)} rejected, ${fv(s.no_result_yet)} with no result yet [${b4!.id}].`,
    );
  } else if (s && !sentAll.length) out.push(`We have not sent any profile to ${c} [${b4!.id}].`);
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------------
// 28. "Why are our people rejected at company screening?": the round where most rejections happen, and what differs between
//     the profiles rejected there and the ones that got past it (the companies did not write down why)
// ---------------------------------------------------------------------------------------------------------------------------

export function asksWhyScreening(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  if (!WHY.test(q) || /\bour screening tool\b|\btool\b/.test(q)) return false;
  // "not shortlisted by companies" names the round and the rejection at once; "résumé shortlisting", "at shortlisting" name the
  // round (2026-12-27 probes)
  const notShortlisted = /\bnot (?:get(?:ting)? |being )?shortlisted\b/.test(q);
  const rejected = notShortlisted || /\breject\w*|\bnot (?:get(?:ting)? |being )?(?:selected|cleared)\b|\bfail\w*|\bdropp?\w*/.test(q);
  return rejected && (notShortlisted || /\b(?:company |profile |resume |cv )?screening\b|\bshortlist\w* (?:stage|round|process)\b|\b(?:resume|cv|profile) shortlisting\b|\bat (?:the )?shortlisting\b|\bfirst round\b/.test(q));
}

/** A month the question names that the résumé-screening counts can't be cut by (the rounds by product have no send month), said
 * in the reading rather than left to look like that month's numbers (2026-12-27 probe). */
function monthNotCut(question: string): string {
  const m = monthOf(question);
  return m ? ` (over every month: these counts can't be cut to ${m.label})` : "";
}

/** Résumé screening, the calls the why-screening and send-quality plans share (2026-12-27): the profiles rejected there next to
 * every rejection, each product's pass rate there, and our word match of the must-haves on both sides of the round. */
const screenSide = (p: string) => `case when ${p}status = 'rejected' and ${p}drop_stage = ${lit(SCREEN_ROUND)} then 'rejected at résumé screening' else 'got past résumé screening' end`;
const screenDecided = (p: string) => `${p}status = 'selected' or (${p}status = 'rejected' and ${p}drop_stage is not null)`;
function screenBaseCall(c?: string): PlanCall {
  const atScreen = `status = 'rejected' and drop_stage = ${lit(SCREEN_ROUND)}`;
  return sql(
    `Profiles rejected at ${c ? `${c}'s` : "the companies'"} résumé / profile screening, and every rejection`,
    `select count(*) filter (where ${atScreen}) as rejected_at_resume_screening, count(distinct uid) filter (where ${atScreen}) as people_rejected_there,
      count(distinct company) filter (where ${atScreen}) as companies_that_rejected_there, count(*) filter (where status = 'rejected') as rejected_profiles_all_rounds,
      round(100.0 * count(*) filter (where ${atScreen}) / nullif(count(*) filter (where status = 'rejected'), 0), 1) as resume_share_of_rejections_pct
    from shares where true${c ? ` and company = ${lit(c)}` : ""}`,
  );
}
function screenPassCall(c?: string): PlanCall {
  return sql(
    `Résumé / profile screening pass rate by product (cleared out of cleared + rejected)${c ? ` at ${c}` : ""}`,
    `select product, sum(reached) as reached, sum(cleared) as cleared, sum(rejected) as rejected, sum(cleared) + sum(rejected) as decided,
      round(100.0 * sum(cleared) / nullif(sum(cleared) + sum(rejected), 0), 1) as pass_pct
    from product_rounds where round = ${lit(SCREEN_ROUND)} and product in ('Academy assessed', 'Edge 2.0', 'Edge 1.0', 'Academy non-assessed')${c ? ` and company = ${lit(c)}` : ""}
    group by product having sum(cleared) + sum(rejected) > 0 order by case product when 'Academy assessed' then 1 when 'Edge 2.0' then 2 when 'Edge 1.0' then 3 else 4 end`,
  );
}
function screenSkillsCall(c?: string): PlanCall {
  return sql(
    `Profiles missing a must-have skill of their job in the résumé (our word match), rejected at résumé screening and past it`,
    `select side as profiles, count(*) as profiles_checked, count(*) filter (where missing > 0) as profiles_missing_a_must_have,
      round(100.0 * sum(found) / nullif(sum(checks), 0), 1) as must_haves_found_pct
    from (select ${screenSide("")} as side, uid, company, role, count(*) filter (where resume_on_file and not in_resume) as missing,
        count(*) filter (where in_resume) as found, count(*) filter (where resume_on_file) as checks
      from skill_match where (${screenDecided("")})${c ? ` and company = ${lit(c)}` : ""} group by 1, 2, 3, 4) x
    where checks > 0 group by 1 order by 1 desc`,
  );
}

export function whyScreeningPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">): Plan | null {
  if (!asksWhyScreening(question) || r.people.length || r.ambiguousPeople.length || r.companies.length > 1) return null;
  const c = r.companies[0];
  const atC = c ? ` and company = ${lit(c)}` : "";
  const atS = c ? ` and s.company = ${lit(c)}` : "";
  const where = screenDecided;
  const side = screenSide;
  const atScreen = `status = 'rejected' and drop_stage = ${lit(SCREEN_ROUND)}`;
  // 2026-12-27 (n056, r06): the answer opens with how many profiles the companies rejected at résumé screening, its share of
  // every rejection, and each product's pass rate there; the comparisons run over every decided profile (limiting them to "the
  // same companies" ran past the time limit), and the tool-fit block went (it timed out, and the tool checks only from
  // December 2026)
  const tagged: Array<[string, PlanCall]> = [
    ["base", screenBaseCall(c)],
    ["products", screenPassCall(c)],
  ];
  if (!c)
    tagged.push([
      "where",
      sql(`Where the résumé-screening rejections happen`, `select company, count(*) as rejected_at_resume_screening from shares where ${atScreen} group by company order by rejected_at_resume_screening desc, company limit 6`),
    ]);
  tagged.push(
    ["skills", screenSkillsCall(c)],
    [
      "score",
      sql(
        `Internal score and job eligibility, rejected at résumé screening and past it`,
        `select ${side("s.")} as profiles, count(*) as profile_count, count(distinct s.uid) as people, round(avg(p.internal_score)::numeric, 1) as avg_internal_score, round(100.0 * count(*) filter (where p.job_eligible) / count(*), 1) as job_eligible_pct
          from shares s join people p on p.uid = s.uid where (${where("s.")})${atS} group by 1 order by 1 desc`,
      ),
    ],
    [
      "missing",
      sql(
        `Must-have skills most often missing from the résumés rejected at résumé screening (our word match)`,
        `select skill, count(*) filter (where not in_resume) as rejected_profiles_missing_it, count(*) as rejected_profiles_checked
        from skill_match where ${atScreen}${atC} and resume_on_file group by skill having count(*) filter (where not in_resume) > 0
        order by rejected_profiles_missing_it desc, skill limit 5`,
      ),
    ],
  );
  return {
    intent: "analysis",
    exact: true,
    recipe: "why-screening",
    standalone: `Why our profiles are rejected at ${c ? `${c}'s` : "the companies'"} résumé / profile screening`,
    meta: { c: c ?? "", blocks: tagged.map(([role]) => role) },
    assume: `How I read this: every profile of ours rejected at ${c ? `${c}'s` : "the companies'"} résumé / profile screening${monthNotCut(question)} next to each product's pass rate there and our own checks of the profiles, which are patterns in our data and not ${c ? `${c}'s reasons, as it` : "the companies' reasons, as they"} did not write any down.`,
    notes: [
      `Every number above your text is already written: do not repeat them. Say what they mean in one or two lines: a difference is a pattern in our data, not the company's reason; where the two groups are about the same, say that this check does not explain the rejections.`,
      `End with 2-3 things to do before the next send, each tied to a number above (for example: show the job's must-have skills in a project or work line of the résumé, where the person has them).`,
    ],
    calls: tagged.map(([, call]) => call),
  };
}

function whyScreeningHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const get = blockGetter(meta, blocks, ["base", "products", "where", "skills", "score", "missing"]);
  const b1 = get("base");
  const t = b1?.rows[0];
  if (!b1 || !t || !b1.columns.includes("rejected_at_resume_screening")) return null;
  const c = String(meta.c ?? "");
  const at = c ? `${c}'s` : "the companies'";
  const and = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : (xs[0] ?? ""));
  const k = t.rejected_at_resume_screening;
  if (!nv(k)) return `None of our profiles was rejected at ${at} résumé / profile screening; ${fv(t.rejected_profiles_all_rounds)} ${plural(t.rejected_profiles_all_rounds, "was", "were")} rejected at a later round [${b1.id}].`;
  // 2026-12-27 (n056): the count, its share of every rejection, people and companies first, every number a SQL cell
  const first = [
    `**${fv(k)}** of our profiles ${plural(k, "was", "were")} rejected at ${at} résumé / profile screening: ${String(t.resume_share_of_rejections_pct)}% of all ${fv(t.rejected_profiles_all_rounds)} rejected profiles, ${fv(t.people_rejected_there)} ${plural(t.people_rejected_there, "person", "people")}${c ? "" : ` at ${fv(t.companies_that_rejected_there)} ${plural(t.companies_that_rejected_there, "company", "companies")}`} [${b1.id}]. ${c || "The companies"} did not write down why.`,
  ];
  // each product's pass rate at that round (cleared out of decided), Academy assessed first, on a base big enough to compare
  const pr = get("products");
  const aa = pr?.rows.find((r) => r.product === "Academy assessed");
  const others = (pr?.rows ?? []).filter((r) => r !== aa && nv(r.decided) >= MIN_BASE);
  if (pr && aa && nv(aa.decided) >= MIN_BASE && others.length)
    first.push(`Academy assessed profiles clear that round ${String(aa.pass_pct)}% of the time (${fv(aa.cleared)} of ${fv(aa.decided)} decided), against ${and(others.map((r) => `${String(r.pass_pct)}% for ${String(r.product)} (${fv(r.cleared)} of ${fv(r.decided)})`))} [${pr.id}].`);
  const out = [first.join(" ")];
  const wh = get("where");
  if (!c && wh && wh.rows.length) out.push(`- Most of these rejections: ${wh.rows.map((x) => `${String(x.company)} ${fv(x.rejected_at_resume_screening)}`).join(", ")} [${wh.id}].`);
  // our own checks, each next to the profiles that got past the round; a judgement in words only, never a made-up number
  const pick = (b: HeadBlock | undefined, re: RegExp) => b?.rows.find((x) => re.test(String(x.profiles ?? "")));
  const ours: string[] = [];
  // a judgement only on 5 or more profiles each side (2026-12-27 probe: "about the same share, so missing must-haves explain
  // little" was said of 3 profiles against 3); below that the numbers alone, said as too few to read anything into
  const FEW = ", too few profiles to read anything into";
  const sk = get("skills");
  const [sr, sp] = [pick(sk, /^rejected/), pick(sk, /^got past/)];
  if (sk && sr && nv(sr.profiles_checked)) {
    const share = (r: Record<string, unknown>) => nv(r.profiles_missing_a_must_have) / nv(r.profiles_checked);
    const gap = sp && nv(sp.profiles_checked) ? share(sr) - share(sp) : null;
    const few = nv(sr.profiles_checked) < MIN_BASE || !sp || nv(sp.profiles_checked) < MIN_BASE;
    const vs = sp && gap !== null ? `, against ${fv(sp.profiles_missing_a_must_have)} of the ${fv(sp.profiles_checked)} that got past it${few ? FEW : Math.abs(gap) < 0.05 ? ", about the same share, so missing must-haves explain little of it" : gap > 0 ? ", a higher share" : ", a lower share"}` : few ? FEW : "";
    ours.push(`By our own word match (not ${at} reasons), **${fv(sr.profiles_missing_a_must_have)}** of the ${fv(sr.profiles_checked)} profiles rejected there miss at least one must-have skill of their job in the résumé${vs} [${sk.id}].`);
  }
  const sc = get("score");
  const [cr, cp] = [pick(sc, /^rejected/), pick(sc, /^got past/)];
  if (sc && cr && cp && cr.avg_internal_score !== null && cp.avg_internal_score !== null && cr.avg_internal_score !== undefined && cp.avg_internal_score !== undefined) {
    const few = nv(cr.profile_count) < MIN_BASE || nv(cp.profile_count) < MIN_BASE;
    ours.push(`The profiles rejected there have an average internal score of ${String(cr.avg_internal_score)}, against ${String(cp.avg_internal_score)} for the ones that got past it${few ? FEW : nv(cr.avg_internal_score) >= nv(cp.avg_internal_score) ? ", so a low internal score does not explain these rejections" : ""} [${sc.id}].`);
  }
  const ms = get("missing");
  if (ms && ms.rows.length) ours.push(`Most often missing from those résumés: ${ms.rows.map((r) => `${String(r.skill)} (${fv(r.rejected_profiles_missing_it)} of ${fv(r.rejected_profiles_checked)} checked)`).join(", ")} [${ms.id}].`);
  if (ours.length) out.push(ours.join(" "));
  return out.join("\n\n");
}

/** "Are we sending the right profiles?" (2026-12-27, n060 / r09): the answer from each product's résumé-screening pass rate,
 * then how much of every rejection that round is, then our own checks; every number a SQL cell. */
function sendQualityHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const get = blockGetter(meta, blocks, ["products", "base", "skills", "tool", "reviews"]);
  const pr = get("products");
  const aa = pr?.rows.find((r) => r.product === "Academy assessed");
  if (!pr || !aa || !nv(aa.decided)) return null;
  const edge = pr.rows.filter((r) => /^Edge/.test(String(r.product)) && nv(r.decided) >= MIN_BASE);
  const and = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : (xs[0] ?? ""));
  // the answer in words from the pass rates alone, five points either way counting as "about the same"
  const verdict = !edge.length || nv(aa.decided) < MIN_BASE ? "" : edge.every((e) => nv(e.pass_pct) - nv(aa.pass_pct) >= 5) ? "**Not as well as Edge's**: at" : edge.every((e) => nv(aa.pass_pct) - nv(e.pass_pct) >= 5) ? "**Better than Edge's**: at" : "**About as well as Edge's**: at";
  const others = pr.rows.filter((r) => r !== aa && nv(r.decided) >= MIN_BASE);
  const first = [
    `${verdict || "At"} the companies' résumé / profile screening, Academy assessed profiles clear ${String(aa.pass_pct)}% of the time (${fv(aa.cleared)} of ${fv(aa.decided)} decided)${others.length ? `, against ${and(others.map((r) => `${String(r.pass_pct)}% for ${String(r.product)} (${fv(r.cleared)} of ${fv(r.decided)})`))}` : ""} [${pr.id}].`,
  ];
  const b = get("base")?.rows[0];
  if (b && nv(b.rejected_profiles_all_rounds)) first.push(`That round turns down **${fv(b.rejected_at_resume_screening)}** of all ${fv(b.rejected_profiles_all_rounds)} rejected profiles (${String(b.resume_share_of_rejections_pct)}%), before any interview [${get("base")!.id}]. The companies did not write down why.`);
  const ours: string[] = [];
  const sk = get("skills");
  const sr = sk?.rows.find((x) => /^rejected/.test(String(x.profiles ?? "")));
  const sp = sk?.rows.find((x) => /^got past/.test(String(x.profiles ?? "")));
  if (sk && sr && nv(sr.profiles_checked)) {
    const share = (r: Record<string, unknown>) => nv(r.profiles_missing_a_must_have) / nv(r.profiles_checked);
    const gap = sp && nv(sp.profiles_checked) ? share(sr) - share(sp) : null;
    ours.push(`By our word match, ${fv(sr.profiles_missing_a_must_have)} of the ${fv(sr.profiles_checked)} profiles rejected there miss at least one must-have skill of their job in the résumé${sp && gap !== null ? `, against ${fv(sp.profiles_missing_a_must_have)} of the ${fv(sp.profiles_checked)} that got past it${Math.abs(gap) < 0.05 ? ": about the same share, so the must-have words alone do not explain it" : gap > 0 ? ", a higher share" : ", a lower share"}` : ""} [${sk.id}].`);
  }
  const tl = get("tool")?.rows[0];
  if (tl) {
    const day = /^\d{4}-\d{2}-\d{2}/.test(String(tl.tool_first_run ?? "")) ? new Date(`${String(tl.tool_first_run).slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "";
    ours.push(`Our screening tool${day ? `, running since ${day},` : ""} has scored **${fv(tl.sent_profiles_scored_by_our_tool)}** of the profiles we sent (a person for a company), ${fv(tl.scored_before_sending)} of them before we sent them; ${fv(tl.sent_since_its_first_run)} profiles were sent after its first run [${get("tool")!.id}].`);
  }
  const rv = get("reviews")?.rows[0];
  if (rv && nv(rv.reviews))
    ours.push(`Our own reviews passed ${fv(rv.sent_after_review)} applications and held back **${fv(rv.held_back_by_review)}**${rv.top_reason_held_back ? `; the most common reason: "${String(rv.top_reason_held_back)}" (${fv(rv.top_reason_count)})` : ""} [${get("reviews")!.id}].`);
  return [first.join(" "), ours.join(" ")].filter(Boolean).join("\n\n");
}

/** "What should we do to get more placements?" (2026-12-27, n059): where things stand first (the month's hires or every hire,
 * profiles in company rounds and on hold, open roles, unsent matches), then the round where most rejections happen. */
function improveHead(meta: Record<string, unknown>, blocks: HeadBlock[], said: string): string | null {
  const get = blockGetter(meta, blocks, ["rounds", "skills", "reviews", "matches", "waiting", "products"]);
  const out: string[] = [];
  const whose = String(meta.mentor ?? "") || /^What (.+)'s people should/.exec(said)?.[1] || "";
  const now = get("now");
  const t = now?.rows[0];
  if (now && t) {
    const month = String(meta.month ?? "");
    out.push(
      // "so far" for the month we are in; a month that is over is said as it ended (2026-12-27 probe)
      month && t.hires_in_month !== undefined
        ? `**${month}${meta.current ? " so far" : ""}: ${fv(t.hires_in_month)} ${plural(t.hires_in_month, "hire", "hires")}**${whose ? ` of ${whose}'s people` : ""} [${now.id}].`
        : `So far **${fv(t.hired_profiles)}** of the ${fv(t.profiles_sent)} profiles we sent${whose ? ` for ${whose}'s people` : ""} were hired [${now.id}].`,
      `Right now **${fv(t.in_company_rounds)}** ${plural(t.in_company_rounds, "profile is", "profiles are")} in company rounds (${fv(t.in_process)} in process, ${fv(t.awaiting)} awaiting a result) and ${fv(t.on_hold)} ${plural(t.on_hold, "is", "are")} on hold [${now.id}].`,
    );
  }
  const op = get("open");
  const o = op?.rows[0];
  if (op && o && nv(o.open_roles))
    out.push(`The CRPs master has **${fv(o.open_roles)}** open ${plural(o.open_roles, "role", "roles")}${o.openings_in_open_roles !== null && o.openings_in_open_roles !== undefined ? ` (${fv(o.openings_in_open_roles)} openings)` : ""}, ${fv(o.open_roles_with_no_profile_sent)} of them with no profile sent yet [${op.id}].`);
  const un = get("unsent");
  const u = un?.rows[0];
  if (un && u && nv(u.unsent_matches)) out.push(`Our job matching has **${fv(u.unsent_matches)}** unsent ${plural(u.unsent_matches, "match", "matches")} of pool people to open roles (${fv(u.people)} ${plural(u.people, "person", "people")}) [${un.id}].`);
  const rb = get("rounds");
  const top = (rb?.rows ?? []).slice(0, 2).map((r) => ({ at: r.round_of_rejection ? String(r.round_of_rejection) : "a round not recorded", n: nv(r.rejections), p: nv(r.people) }));
  if (rb && top.length)
    out.push(`Most rejections of ${whose ? `${whose}'s people` : "our people"} happen at ${ROUND_SAID[top[0].at] ?? top[0].at.toLowerCase()} (${fv(top[0].n)} rejections, ${fv(top[0].p)} people)${top[1] ? `, then ${ROUND_SAID[top[1].at] ?? top[1].at.toLowerCase()} (${fv(top[1].n)})` : ""} [${rb.id}].`);
  return out.length ? out.join(" ") : null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// 29. "Which stage do we lose most people at Zaggle?", "where do we lose our candidates?": the rounds where profiles end, for
//     the assessed pool and then for every product in the company sheets (2026-12-27: the AI plan gave the pool's rounds only
//     and never the total, so "15 rejected" and the other products' rounds were missing)
// ---------------------------------------------------------------------------------------------------------------------------

/** Which company round loses the most profiles, overall or at one company; a why question goes to the why plans. */
export function asksStageLoss(question: string): boolean {
  const q = unaccent(question.toLowerCase());
  // Edge, non-assessed and external profiles are not in `shares`; Academy next to Edge is the product comparison. Also not
  // here: HubSpot application stages, "who did X reject" (names, not counts) and what to prepare for (2026-12-27 sweep)
  if (WHY.test(q) || asksProductCompare(q) || /\bedge\b|\bnon[- ]?as+es+\w*|\bexternal\b/.test(q)) return false;
  if (/\bhubspot\b|\bapplications?\b|\bapplicants?\b|\bappl(?:y|ied|ying)\b|\bwho\b|\bwhom\b|\bnames?\b|\bprep\w*|\bimprov\w*|\btrain\w*|\badvice\b/.test(q)) return false;
  const loss = /\b(?:los[et]|losing|drop\w*|reject\w*|fail\w*|eliminat\w*|stuck|screened out|filtered out|weeded out|knocked out|f[ae]ll(?:s|ing)? (?:off|out))\b/;
  const stage = /\b(?:which|what) (?:stage|round|step|phase)s?\b|\b(?:stage|round|step)[- ]?wise\b|\bby (?:stage|round|step)s?\b|\b(?:each|every|per) (?:stage|round|step)\b/;
  // "what happened at Zaggle's résumé stage?", "how did our profiles do at the CV screening round": how profiles ended at the
  // résumé stage is this table too (2026-12-27 leftover: the question got Zaggle's résumé links)
  const atStage = /\b(?:resumes?|cvs?|profile|screening|shortlist\w*)\s*(?:\/\s*profile\s+)?(?:stage|round|screening|level)\b/.test(q) && /\bwhat happened\b|\bhow (?:did|do|does|are|is|were)\b[^?]{0,40}\b(?:do|doing|did|fare|faring|go|going|went)\b/.test(q);
  return /\bdrop[- ]?offs?\b/.test(q) || ((stage.test(q) || /\bwhere\b/.test(q)) && loss.test(q)) || atStage;
}

export function stageLossPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = ""): Plan | null {
  if (!asksStageLoss(question) || r.people.length || r.ambiguousPeople.length || r.companies.length > 1) return null;
  const c = r.companies[0];
  const month = monthOf(question);
  const floor = payFloorOf(question);
  const scope = [c ? `company = ${lit(c)}` : "", month ? `shared_month = '${month.ym}'` : "", floor !== null ? `ctc_min >= ${floor}` : "", mentor ? `uid in (select uid from people where mentor = ${lit(mentor)})` : ""].filter(Boolean);
  // the company sheets keep no send month, pay or mentor for the other products: those blocks only for the plain question
  const products = !month && floor === null && !mentor;
  const extra = [mentor ? `among ${mentor}'s people` : "", floor !== null ? `for roles paying ${floor} LPA or more` : "", month ? `for profiles sent in ${month.label}` : ""].filter(Boolean).join(", ");
  const words = [c ? `at ${c}` : "", extra].filter(Boolean).join(", ");
  const atC = c ? ` and company = ${lit(c)}` : "";
  const calls: PlanCall[] = [
    sql(
      `Where our assessed-pool profiles were rejected${words ? ` ${words}` : ""} (round of rejection)`,
      `select coalesce(drop_stage, 'Round not recorded') as round_of_rejection, count(*) as rejected_profiles, count(distinct uid) as people,
        round(count(*) * 100.0 / sum(count(*)) over (), 1) as pct_of_rejections, sum(count(*)) over () as rejected_in_all,
        (select count(*) from shares${scope.length ? ` where ${scope.join(" and ")}` : ""}) as profiles_sent
      from shares where status = 'rejected'${scope.map((s) => ` and ${s}`).join("")} group by drop_stage order by (drop_stage is null), rejected_profiles desc, drop_stage`,
    ),
  ];
  if (products)
    calls.push(
      sql(
        `Every product in the company sheets${c ? ` at ${c}` : ""}: rejected round by round`,
        `select round, sum(rejected) as rejected, sum(reached) as reached, sum(cleared) as cleared, round(sum(rejected) * 100.0 / nullif(sum(reached), 0), 1) as rejected_pct_of_reached
        from product_rounds where true${atC} group by round having sum(rejected) > 0 order by rejected desc, round limit 8`,
      ),
      sql(
        `Every product in the company sheets${c ? ` at ${c}` : ""}: profiles and how they ended`,
        `select sum(profiles) as profiles_in_company_sheets, sum(rejected) as rejected_in_all_products, sum(hired) as hired, sum(dropped) as candidate_dropped_out, sum(in_process) as no_final_result_yet
        from product_funnel where kind = 'shared'${atC}`,
      ),
    );
  return {
    intent: "analysis",
    exact: true,
    recipe: "stage-loss",
    standalone: `The round where we lose the most profiles${words ? ` ${words}` : ""}`,
    meta: { c: c ?? "", extra, blocks: products ? ["stages", "rounds", "total"] : ["stages"] },
    // no number words here: the check reads "two roles" as 2 and bound it to "sent" (2026-12-27 eval)
    assume: `How I counted: profiles, not people (a person sent for several roles counts each time), by the round where the company rejected them${words ? ` ${words}` : ""}, first for our assessed pool${products ? " and then for every product in the company sheets" : ""}.`,
    notes: [
      `The rounds and their numbers are above your text: do not repeat them. In 1-2 lines say what they mean, then 1-2 things to do before the next send.`,
      `The companies did not write down why they rejected anyone: never give a reason as theirs. If you give an average, put the size of its group next to it.`,
    ],
    calls,
  };
}

function stageLossHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const get = blockGetter(meta, blocks, ["stages", "rounds", "total"]);
  const stages = get("stages");
  if (!stages) return null;
  const c = String(meta.c ?? "");
  const extra = String(meta.extra ?? "");
  // "Resume / profile screening" → "résumé / profile screening", "Online assessment" → "online assessment"; "HR round" keeps HR
  const said = (v: unknown) => String(v).replace(/^Resume\b/, "résumé").replace(/\b([A-Z])([a-z]+)\b/g, (_m, a: string, b: string) => a.toLowerCase() + b);
  const out: string[] = [];
  const named = stages.rows.filter((x) => String(x.round_of_rejection) !== "Round not recorded");
  const unnamed = stages.rows.find((x) => String(x.round_of_rejection) === "Round not recorded");
  if (!stages.rows.length) out.push(`None of the assessed-pool profiles we sent${c ? ` to **${c}**` : ""}${extra ? ` (${extra})` : ""} is recorded as rejected [${stages.id}].`);
  else {
    const top = named[0];
    const first = stages.rows[0];
    // the totals come from SQL window columns, the same in every row (2026-12-27)
    const pct = top?.pct_of_rejections !== null && top?.pct_of_rejections !== undefined ? `, or ${String(top.pct_of_rejections)}%` : "";
    const lead = `${c ? `At **${c}**` : "Across all companies"}${extra ? `, ${extra}` : ""}`;
    // "9 of the 9 rejected, or 100%" read oddly when every rejection was at one round (2026-12-27 probe)
    if (top && nv(top.rejected_profiles) === nv(first.rejected_in_all)) out.push(`${lead}, all **${fv(top.rejected_profiles)}** rejected assessed-pool profiles were rejected at **${said(top.round_of_rejection)}** (**${fv(first.profiles_sent)}** sent) [${stages.id}].`);
    else if (top) out.push(`${lead}, we lose the most assessed-pool profiles at **${said(top.round_of_rejection)}**: **${fv(top.rejected_profiles)}** of the **${fv(first.rejected_in_all)}** rejected${pct} (**${fv(first.profiles_sent)}** sent) [${stages.id}].`);
    const rest = named.slice(1, 4);
    if (rest.length) out.push(`Next: ${rest.map((x) => `${said(x.round_of_rejection)} **${fv(x.rejected_profiles)}**`).join(", ")} [${stages.id}].`);
    if (unnamed) out.push(`**${fv(unnamed.rejected_profiles)}** ${top ? "more were" : "were"} rejected at a round not recorded in the sheet [${stages.id}].`);
  }
  const rounds = get("rounds");
  const totalB = get("total");
  const total = totalB?.rows[0];
  // a company whose sheet isn't connected sums to null, not to "0 rejected"
  if (totalB && total && total.profiles_in_company_sheets !== null && total.profiles_in_company_sheets !== undefined) out.push(`Counting every product in ${c ? `${c}'s` : "the company"} sheets (Academy, Edge and the rest), **${fv(total.rejected_in_all_products)}** profiles were rejected in all [${totalB.id}].`);
  if (rounds?.rows.length) out.push(`For every product, round by round: ${rounds.rows.slice(0, 4).map((x) => `${said(x.round)} **${fv(x.rejected)}**`).join(", ")} [${rounds.id}].`);
  out.push("The companies did not write down why they rejected anyone, so this shows where profiles end, not why.");
  return out.join("\n\n");
}

// ── 30. Company interviews now and one person's record: first lines written by code (2026-12-26, fixes 16 and 20) ──
// The router makes these plans (router.ts interviewPlan, personPlan); the lines below read the tool blocks. Every number is a SQL
// cell, so every wording and every writer starts with the same counts (the review: "14 people in hiring processes" led while 6
// rounds were open; "Yes," opened the answer to "i guess X is not hired" before saying they were hired).

/** The first block with every one of these columns: a tool block that comes back empty is dropped, so positions shift. */
function blockWith(blocks: HeadBlock[], ...cols: string[]): HeadBlock | undefined {
  return blocks.find((b) => !b.error && cols.every((c) => b.columns.includes(c)));
}
const txt = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const dayText = (v: unknown) => {
  const s = txt(v).slice(0, 10);
  return s ? (plainDate(s) ?? s) : "";
};
/** The period as the router read it ("this week (21-27 December 2026)", "in December 2026"), else its dates. */
function periodText(meta: Record<string, unknown>): string {
  if (txt(meta.during)) return txt(meta.during);
  const from = txt(meta.from);
  const to = txt(meta.to);
  if (!from) return "";
  return !to || to === from ? `on ${dayText(from)}` : `from ${dayText(from)} to ${dayText(to)}`;
}
const roundsW = (n: unknown) => plural(n, "round", "rounds");
const peopleW = (n: unknown) => plural(n, "person", "people");
const companiesW = (n: unknown) => plural(n, "company", "companies");
const isAre = (n: unknown) => plural(n, "is", "are");

/** One open round and what to do about it: chase a result, get a date, give the prep. */
function openRoundLine(x: Record<string, unknown>, id: string, result = txt(x.result)): string {
  const who = `**${txt(x.name) || "Someone"}**`;
  const co = txt(x.company) || "the company";
  const round = txt(x.round) || "a round";
  const on = dayText(x.interview_on);
  const prep = txt(x.prep);
  const upd = dayText(x.last_update_on);
  if (result === "result_awaited") return `- ${who}: ${round} at ${co}${on ? ` on ${on}` : ""}, waiting for the result${upd ? ` (sheet last updated ${upd})` : ""}. Do: chase ${co} for the result [${id}].`;
  if (result === "to_be_scheduled") {
    const first = prep === "no_response" ? `reach ${txt(x.name) || "them"} first (they did not pick up our prep call), then ` : "";
    return `- ${who}: ${round} at ${co}, due with no date fixed yet. Do: ${first}ask ${co} for the date [${id}].`;
  }
  const time = txt(x.interview_time);
  const todo = prep === "done" ? "prep done; check they are ready" : prep === "no_response" ? `reach ${txt(x.name) || "them"} (they did not pick up our prep call) and give the prep` : "give the prep before the day";
  return `- ${who}: ${round} at ${co}${on ? ` on ${on}` : ""}${time ? ` at ${time}` : ""}. Do: ${todo} [${id}].`;
}

/**
 * "Which interviews are in progress and what should we do", "who is waiting for company results", "who has an interview due but
 * no date fixed", "upcoming interviews": the open company interview rounds counted first, then each round with what to do. A
 * pipeline question with a period first says that period's dated rounds (held or not); rounds the company paused and the
 * company-sheet rows that only look like live interviews come last, named for what they are.
 */
function interviewPipelineHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const open = blockWith(blocks, "open_interview_rounds");
  const r = open?.rows[0];
  if (!open || !r) return null;
  const E = `[${open.id}]`;
  const ask = txt(meta.ask) || txt(meta.focus);
  const out: string[] = [];
  const dated = blockWith(blocks, "rounds_dated_in_the_period");
  const d = dated?.rows[0];
  if (dated && d) {
    const n = nv(d.rounds_dated_in_the_period);
    const parts = (
      [
        [d.cleared, "cleared"],
        [d.rejected, "rejected"],
        [d.closed_by_the_company, "closed by the company"],
        [d.waiting_for_a_result, "waiting for a result"],
        [d.still_to_come, "still to come"],
        [d.no_show, "missed by the candidate (no-show)"],
      ] as Array<[unknown, string]>
    )
      .filter(([v]) => nv(v) > 0)
      .map(([v, w]) => `**${fv(v)}** ${w}`);
    out.push(`**${fv(n)}** company interview ${roundsW(n)} ${isAre(n)} dated ${periodText(meta)}${n ? `, for **${fv(d.people_with_a_dated_round)}** ${peopleW(d.people_with_a_dated_round)} at **${fv(d.companies_with_a_dated_round)}** ${companiesW(d.companies_with_a_dated_round)}` : ""}${parts.length ? `: ${andList(parts)}` : ""} [${dated.id}].`);
  }
  const all = nv(r.open_interview_rounds);
  const up = nv(r.with_a_date_coming_up);
  const due = nv(r.due_no_date_yet);
  const wait = nv(r.waiting_for_the_result);
  if (ask === "awaiting") {
    out.push(`**${fv(r.people_waiting_for_the_result)}** ${peopleW(r.people_waiting_for_the_result)} ${isAre(r.people_waiting_for_the_result)} waiting for a company's result, on **${fv(wait)}** company interview ${roundsW(wait)} at **${fv(r.companies_waiting_for_the_result)}** ${companiesW(r.companies_waiting_for_the_result)} ${E}.`);
  } else if (ask === "due") {
    out.push(`**${fv(r.people_due_no_date_yet)}** ${peopleW(r.people_due_no_date_yet)} ${plural(r.people_due_no_date_yet, "has", "have")} a company interview round due with no date fixed yet: **${fv(due)}** ${roundsW(due)} at **${fv(r.companies_due_no_date_yet)}** ${companiesW(r.companies_due_no_date_yet)} ${E}.`);
    if (up) out.push(`**${fv(up)}** more ${plural(up, "has", "have")} a date coming up ${E}.`);
  } else if (ask === "upcoming") {
    out.push(`**${fv(up)}** company interview ${roundsW(up)} ${plural(up, "has", "have")} a date coming up${up ? `, for **${fv(r.people_with_a_date_coming_up)}** ${peopleW(r.people_with_a_date_coming_up)}` : ""} ${E}.`);
    if (due) out.push(`**${fv(due)}** more ${isAre(due)} due with no date fixed yet, for **${fv(r.people_due_no_date_yet)}** ${peopleW(r.people_due_no_date_yet)} at **${fv(r.companies_due_no_date_yet)}** ${companiesW(r.companies_due_no_date_yet)} ${E}.`);
  } else {
    out.push(`**${fv(all)}** company interview ${roundsW(all)} ${isAre(all)} in progress now${all ? `, for **${fv(r.people_in_open_rounds)}** ${peopleW(r.people_in_open_rounds)} at **${fv(r.companies_with_open_rounds)}** ${companiesW(r.companies_with_open_rounds)}` : ""}: **${fv(up)}** with a date coming up, **${fv(wait)}** waiting for the company's result and **${fv(due)}** due with no date fixed yet ${E}.`);
  }
  // each round with what to do: the full list of open rounds, else the list the focus has (waiting, due, next)
  const list = blockWith(blocks, "result", "interview_time", "last_update_on", "prep");
  const waiting = blockWith(blocks, "interview_on", "last_update_on", "mentor");
  const dueB = blockWith(blocks, "result", "mentor");
  const rows: Array<[Record<string, unknown>, string, string]> = [];
  if (list && ask !== "awaiting" && ask !== "due" && ask !== "upcoming") for (const x of list.rows) rows.push([x, list.id, txt(x.result)]);
  else if (ask === "awaiting" && waiting) for (const x of waiting.rows) rows.push([x, waiting.id, "result_awaited"]);
  else for (const b of blocks) if (b !== open && !b.error && b.columns.includes("result") && b.columns.includes("name")) for (const x of b.rows) if (["upcoming", "to_be_scheduled"].includes(txt(x.result)) && (ask !== "due" || txt(x.result) === "to_be_scheduled" || b !== dueB)) rows.push([x, b.id, txt(x.result)]);
  const order = (s: string) => (s === "result_awaited" ? 0 : s === "upcoming" ? 1 : 2);
  const seen = new Set<string>();
  const lines = rows
    .filter(([x]) => {
      const k = `${txt(x.uid) || txt(x.name)}|${txt(x.company)}|${txt(x.round)}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => order(a[2]) - order(b[2]))
    .slice(0, 8)
    .map(([x, id, res]) => openRoundLine(x, id, res));
  if (lines.length) out.push(lines.join("\n"));
  if (rows.length > 8) out.push(`The other ${fv(rows.length - 8)} are in the table below.`);
  // paused rounds and the sheet rows that only look like live interviews: named for what they are (pipeline / in progress)
  if (ask === "pipeline" || ask === "active") {
    const hold = blockWith(blocks, "rounds_on_hold", "interview_rounds_on_hold");
    if (hold?.rows.length) {
      const what = (x: Record<string, unknown>) =>
        andList(
          (
            [
              [x.interview_rounds_on_hold, "interview round", "interview rounds"],
              [x.online_tests_on_hold, "online test", "online tests"],
              [x.assignments_on_hold, "assignment", "assignments"],
            ] as Array<[unknown, string, string]>
          )
            .filter(([v]) => nv(v) > 0)
            .map(([v, one, many]) => `${fv(v)} ${plural(v, one, many)}`),
        );
      out.push(`Paused by the company (on hold, not counted above): ${hold.rows.map((x) => `${txt(x.company)} (${what(x)})`).join(", ")} [${hold.id}].`);
    }
    const sheet = blockWith(blocks, "profiles_at_a_round_in_the_sheet");
    const s = sheet?.rows[0];
    if (sheet && s && nv(s.profiles_at_a_round_in_the_sheet) > 0) {
      const old = nv(s.no_update_for_30_days_or_more);
      out.push(`The company sheets still show **${fv(s.profiles_at_a_round_in_the_sheet)}** ${plural(s.profiles_at_a_round_in_the_sheet, "profile", "profiles")} at a round, for **${fv(s.people_at_a_round)}** ${peopleW(s.people_at_a_round)}${old ? `; **${fv(old)}** of them had no update for 30 days or more, so they are old rows, not live interviews` : ""} [${sheet.id}].`);
    }
  }
  return out.join("\n\n");
}

/** "How many interviews are scheduled this week": the rounds dated in the period, who has them, then what is open after it. */
function interviewScheduleHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const c = blockWith(blocks, "rounds_in_the_period");
  const r = c?.rows[0];
  if (!c || !r) return null;
  const E = `[${c.id}]`;
  const n = nv(r.rounds_in_the_period);
  // "how many interviews were held in November": the rounds that took place (the interviews entity's held flag, whatever came
  // of them) lead, then every round dated in the period, so cancelled and not-attended rounds are never counted as held
  // (2026-12-27)
  if (meta.held && r.held_in_the_period !== undefined) {
    const h = nv(r.held_in_the_period);
    const got = (
      [
        [r.cleared_in_the_period, "cleared"],
        [r.rejected_in_the_period, "rejected"],
        [r.waiting_for_a_result_in_the_period, "waiting for a result"],
        [r.held_no_result_recorded_in_the_period, "with no result recorded"],
      ] as Array<[unknown, string]>
    )
      .filter(([v]) => nv(v) > 0)
      .map(([v, w]) => `**${fv(v)}** ${w}`);
    // every dated round held: nothing was cancelled or missed, so no second count; none dated: nothing more to say
    const rest = !n ? "" : n === h ? `A round counts as held when it took place, whatever came of it; none dated in that period was cancelled, missed or still to come ${E}.` : `A round counts as held when it took place, whatever came of it; ${fv(n)} ${roundsW(n)} in all ${isAre(n)} dated in that period, counting those cancelled, not attended or still to come ${E}.`;
    return [
      `**${fv(h)}** company interview ${roundsW(h)} ${h === 1 ? "was" : "were"} held ${periodText(meta)}${h ? `, for **${fv(r.people_held_in_the_period)}** ${peopleW(r.people_held_in_the_period)} at **${fv(r.companies_held_in_the_period)}** ${companiesW(r.companies_held_in_the_period)}` : ""}${got.length ? `: ${andList(got)}` : ""} ${E}.`,
      rest,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const parts = (
    [
      [r.cleared_in_the_period, "cleared"],
      [r.rejected_in_the_period, "rejected"],
      [r.waiting_for_a_result_in_the_period, "waiting for a result"],
      [r.still_to_come_in_the_period, "still to come"],
    ] as Array<[unknown, string]>
  )
    .filter(([v]) => nv(v) > 0)
    .map(([v, w]) => `**${fv(v)}** ${w}`);
  const out = [`**${fv(n)}** company interview ${roundsW(n)} ${isAre(n)} dated ${periodText(meta)}${n ? `, for **${fv(r.people_in_the_period)}** ${peopleW(r.people_in_the_period)} at **${fv(r.companies_in_the_period)}** ${companiesW(r.companies_in_the_period)}` : ""}${parts.length ? `: ${andList(parts)}` : ""} ${E}.`];
  // who and when, while the list is short; the period's own list is the block right after the counts
  const list = blocks[blocks.indexOf(c) + 1];
  const word = (s: string) => ({ cleared: "cleared", rejected: "rejected", result_awaited: "waiting for the result", upcoming: "still to come", to_be_scheduled: "no date yet", closed: "closed by the company", no_show: "no-show" })[s] ?? s.replace(/_/g, " ");
  if (n && list && !list.error && list.columns.includes("interview_on") && list.rows.length && list.rows.length <= 6) {
    out.push(list.rows.map((x) => `- **${txt(x.name)}**: ${txt(x.round) || "a round"} at ${txt(x.company)} on ${dayText(x.interview_on)}${txt(x.interview_time) ? ` at ${txt(x.interview_time)}` : ""}${txt(x.result) ? ` (${word(txt(x.result))})` : ""} [${list.id}].`).join("\n"));
  }
  const after = r.with_a_date_after_the_period;
  if (after !== undefined) out.push(`**${fv(after)}** more ${plural(after, "has", "have")} a date after that, and **${fv(r.due_no_date_yet)}** ${isAre(r.due_no_date_yet)} due with no date fixed yet ${E}.`);
  else if (nv(r.due_no_date_yet)) out.push(`**${fv(r.due_no_date_yet)}** more ${isAre(r.due_no_date_yet)} due with no date fixed yet ${E}.`);
  return out.join("\n\n");
}

/** Where a rejection happened, in plain words ("at résumé screening", "in Technical round 1", "at the assignment"). */
function stageWords(stage: string): string {
  if (!stage) return "at a stage not recorded";
  if (/^resume/i.test(stage)) return "at résumé screening";
  if (/^(managerial|hr|telephonic|culture fit) round$/i.test(stage)) return `in the ${stage}`;
  if (/round/i.test(stage)) return `in ${stage}`;
  return `at the ${stage.toLowerCase()}`;
}

/**
 * One person: hired or not first (a guess in the question confirmed or corrected: "Actually, …", never "Yes" to a wrong guess),
 * then the profiles we sent and where each stands, grouped by outcome and, for rejections, by the stage. "How many interviews did
 * X clear (before getting hired)" leads with the rounds counted, the ones at the company that hired them apart.
 */
function personHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const name = txt(meta.name);
  const rec = blockWith(blocks, "profiles_sent", "on_hold_companies");
  const shares = blockWith(blocks, "hired_month", "drop_stage", "shared_on");
  const roundsB = blockWith(blocks, "interview_rounds_cleared");
  if (!name || (!rec && !roundsB)) return null;
  const out: string[] = [];
  const hires = shares?.rows.filter((x) => txt(x.status) === "selected") ?? [];
  const claim = txt(meta.claim);
  const yesno = meta.yesno === true;
  const askedHire = !!claim || yesno || meta.focus !== "interviews";
  if (shares && askedHire) {
    if (hires.length) {
      const h = hires[0];
      const pay = h.ctc_min !== null && h.ctc_min !== undefined && h.ctc_min !== "" ? ` (${nv(h.ctc_max) > nv(h.ctc_min) ? `${h.ctc_min} to ${h.ctc_max}` : String(h.ctc_min)} LPA)` : "";
      const when = txt(h.outcome_on) ? `, on ${dayText(h.outcome_on)}` : txt(h.hired_month) ? `; the hire is recorded in ${plainDate(txt(h.hired_month)) ?? txt(h.hired_month)} (the month that company's drive ended; the exact day isn't recorded)` : "";
      const open = claim === "not-hired" ? "Actually, " : yesno || claim === "hired" ? "Yes: " : "";
      const more = hires.length > 1 ? ` They were hired by ${fv(hires.length)} companies in all: ${andList(hires.map((x) => txt(x.company)))}.` : "";
      out.push(`${open}**${name}** was hired at **${txt(h.company)}**${txt(h.role) ? ` as ${txt(h.role)}` : ""}${pay}${when} [${shares.id}].${more}`);
      const same = blockWith(blocks, "people_hired_there", "names");
      const s = same?.rows.find((x) => txt(x.company) === txt(h.company));
      if (same && s) {
        const others = txt(s.names).split(/,\s*/).filter((x) => x && x !== name);
        out.push(nv(s.people_hired_there) > 1 ? `They are one of the **${fv(s.people_hired_there)}** people ${txt(h.company)} hired from our profiles${others.length && others.length <= 4 ? ` (with ${andList(others)})` : ""} [${same.id}].` : `They are the only person ${txt(h.company)} hired from our profiles [${same.id}].`);
      }
    } else {
      const open = claim === "hired" ? "Actually, " : yesno ? "No: " : "";
      out.push(`${open}**${name}** has not been hired yet${claim === "not-hired" ? ", as you said" : ""} [${shares.id}].`);
    }
  }
  if (roundsB?.rows[0] && meta.focus === "interviews") {
    const r = roundsB.rows[0];
    const E = `[${roundsB.id}]`;
    const cleared = nv(r.interview_rounds_cleared);
    const atHire = nv(r.cleared_at_the_company_that_hired_them);
    const hireCo = hires.length ? txt(hires[0].company) : "";
    if (meta.before && hireCo) out.push(`Before getting hired at **${hireCo}**, **${name}** cleared **${fv(atHire)}** company interview ${roundsW(atHire)} there; counting every company, they cleared **${fv(cleared)}** ${E}.`);
    else if (hireCo && cleared && atHire === cleared) out.push(`**${name}** cleared **${fv(cleared)}** company interview ${roundsW(cleared)}, all at **${hireCo}**, where they were hired ${E}.`);
    else out.push(`**${name}** cleared **${fv(cleared)}** company interview ${roundsW(cleared)}${cleared ? ` at **${fv(r.companies_with_a_cleared_round)}** ${companiesW(r.companies_with_a_cleared_round)}` : ""}${hireCo && atHire ? `, **${fv(atHire)}** of them at ${hireCo}, where they were hired` : ""} ${E}.`);
    const rej = nv(r.interview_rounds_rejected);
    const openN = nv(r.open_interview_rounds);
    // the tests' rejections too: "1 cleared" alone hid 2 rejected online tests and assignments (2026-12-27 probe)
    const testsRej = nv(r.tests_and_assignments_rejected);
    out.push(`${rej ? `They were rejected in **${fv(rej)}** ${roundsW(rej)}` : "None of their company interview rounds ended in a rejection"}${openN ? `, and **${fv(openN)}** ${isAre(openN)} still open` : ""}; online tests and assignments are counted apart (**${fv(r.tests_and_assignments_cleared)}** cleared${testsRej ? ` and **${fv(testsRej)}** rejected` : ""}) ${E}.`);
    const iv = blockWith(blocks, "round_type", "interview_on", "share_status");
    const word = (s: string) => ({ cleared: "cleared", rejected: "rejected", result_awaited: "waiting for the result", upcoming: "coming up", to_be_scheduled: "due, no date yet", on_hold: "on hold", closed: "closed by the company", no_show: "no-show", not_recorded: "result not recorded" })[s] ?? s.replace(/_/g, " ");
    // in the order they happened; a round with no date (often the last, the HR round) at the end
    const talks = (iv?.rows.filter((x) => txt(x.round_type) === "interview") ?? []).slice().reverse().sort((a, b) => (txt(a.interview_on) ? 0 : 1) - (txt(b.interview_on) ? 0 : 1));
    if (iv && talks.length) out.push(talks.slice(0, 10).map((x) => `- ${txt(x.company)}: ${txt(x.round) || "a round"}${txt(x.interview_on) ? ` on ${dayText(x.interview_on)}` : ""}, ${word(txt(x.result))} [${iv.id}].`).join("\n"));
    // the rounds out of how many profiles sent (2026-12-27, v-r31: the writer said "11 companies" and left out the 13 profiles)
    const sent = rec?.rows[0];
    if (rec && sent && nv(sent.profiles_sent)) out.push(`In all we sent **${fv(sent.profiles_sent)}** ${plural(sent.profiles_sent, "profile", "profiles")} for them to **${fv(sent.companies)}** ${companiesW(sent.companies)} [${rec.id}].`);
    return out.join("\n\n");
  }
  const t = rec?.rows[0];
  if (!rec || !t) return out.length ? out.join("\n\n") : null;
  out.push(`We sent **${fv(t.profiles_sent)}** ${plural(t.profiles_sent, "profile", "profiles")} for them to **${fv(t.companies)}** ${companiesW(t.companies)} [${rec.id}].`);
  const byStatus = blockWith(blocks, "status", "profiles", "companies");
  // "how many companies rejected X": the companies too, when a company rejected more than one of their profiles
  const rejCos = byStatus?.rows.find((x) => txt(x.status) === "rejected")?.companies;
  const parts = (
    [
      [t.hired, "hired"],
      [t.in_company_rounds, "in company rounds now"],
      [t.rejected, `rejected${rejCos !== undefined && nv(rejCos) !== nv(t.rejected) ? ` at **${fv(rejCos)}** ${companiesW(rejCos)}` : ""}`],
      [t.on_hold, `on hold${nv(t.on_hold_companies) && nv(t.on_hold_companies) !== nv(t.on_hold) ? ` at **${fv(t.on_hold_companies)}** ${companiesW(t.on_hold_companies)}` : ""}`],
      [t.closed_before_a_result, "closed by the company before a result"],
      [t.sent_no_reply_yet, "still shared, with no reply yet"],
      [t.no_show, "missed by them (no-show)"],
    ] as Array<[unknown, string]>
  )
    .filter(([v]) => nv(v) > 0)
    .map(([v, w]) => `**${fv(v)}** ${w}`);
  if (parts.length > 1 || (parts.length === 1 && nv(t.profiles_sent) > 1)) out.push(`Where they stand: ${andList(parts)} [${byStatus?.id ?? rec.id}].`);
  // each company by outcome; rejections by the stage they ended at
  const by = blockWith(blocks, "status", "drop_stage", "company", "profiles");
  if (by?.rows.length) {
    const nameOf = (x: Record<string, unknown>) => `${txt(x.company)}${nv(x.profiles) > 1 ? ` (${fv(x.profiles)} profiles)` : ""}`;
    const of = (st: string) => by.rows.filter((x) => txt(x.status) === st);
    const lines: string[] = [];
    const hiredRows = of("selected");
    if (hiredRows.length) lines.push(`- Hired: ${hiredRows.map(nameOf).join(", ")}`);
    const inRounds = by.rows.filter((x) => ["in_process", "awaiting"].includes(txt(x.status)));
    if (inRounds.length) lines.push(`- In company rounds now: ${inRounds.map((x) => `${nameOf(x)}${txt(x.last_sheet_update) ? `, sheet last updated ${dayText(x.last_sheet_update)}` : ""}`).join("; ")}`);
    const rejected = of("rejected");
    if (rejected.length) {
      // in the order of a company's process: résumé screening first, the HR round last, a stage not recorded at the end
      const rank = (s: string) => {
        const i = [/^resume/i, /online|assessment|test/i, /assignment/i, /telephonic/i, /technical round 1/i, /technical round 2/i, /technical round/i, /managerial/i, /culture/i, /hr/i].findIndex((re) => re.test(s));
        return s ? (i < 0 ? 50 : i) : 99;
      };
      const stages = Array.from(new Set(rejected.map((x) => txt(x.drop_stage)))).sort((a, b) => rank(a) - rank(b));
      lines.push(`- Rejected: ${stages.map((st) => `${stageWords(st)}: ${rejected.filter((x) => txt(x.drop_stage) === st).map(nameOf).join(", ")}`).join("; ")}`);
    }
    const hold = of("on_hold");
    if (hold.length) lines.push(`- On hold: ${hold.map(nameOf).join(", ")}`);
    const closed = of("closed");
    if (closed.length) lines.push(`- Closed by the company before a result: ${closed.map(nameOf).join(", ")}`);
    const shared = of("shared");
    if (shared.length) lines.push(`- Shared, no reply yet: ${shared.map((x) => `${nameOf(x)}${txt(x.first_sent_on) ? ` (sent ${dayText(x.first_sent_on)}, no update since)` : ""}`).join(", ")}`);
    const missed = of("no_show");
    if (missed.length) lines.push(`- Missed a round (no-show): ${missed.map(nameOf).join(", ")}`);
    if (lines.length) out.push(lines.map((l) => `${l} [${by.id}].`).join("\n"));
  }
  // their company rounds counted, so the writer makes no count of its own (2026-12-26 eval: "4 interviews happened and all 4
  // ended in rejection", with 2 cleared rounds and 1 on hold in the same list)
  const rc = roundsB?.rows[0];
  if (roundsB && rc) {
    const [cl, rj, op, tc, tr] = [rc.interview_rounds_cleared, rc.interview_rounds_rejected, rc.open_interview_rounds, rc.tests_and_assignments_cleared, rc.tests_and_assignments_rejected].map(nv);
    const said = [cl ? `cleared **${fv(cl)}**` : "", rj ? `were rejected in **${fv(rj)}**` : "", op ? `have **${fv(op)}** still open` : ""].filter(Boolean);
    const talks = said.length ? `In company interview rounds they ${andList(said)}${cl && !rj ? " (none ended in a rejection)" : ""}` : "";
    const tested = [tc ? `**${fv(tc)}** cleared` : "", tr ? `**${fv(tr)}** rejected` : ""].filter(Boolean);
    const tests = tested.length ? `online tests and assignments: ${andList(tested)}` : "";
    if (talks || tests) out.push(`${talks}${talks && tests ? "; " : ""}${talks ? tests : tests.charAt(0).toUpperCase() + tests.slice(1)} [${roundsB.id}].`);
  }
  if (nv(t.rejected)) out.push("The companies did not write down why they rejected them.");
  return out.join("\n\n");
}

// ── 31. Company rounds: which clear least or most, one round's results, one round's clears in a period (2026-12-26, fix 18) ──
// No recipe read rounds: the planner grouped interviews by round and the interview-only filter dropped the assignment (29.1%)
// and the online assessment, so "which rounds clear least" named Technical round 2. Every round with a result counts here.

const MIN_DECIDED = 10;
/**
 * "got thru TR1", "made it past the assignment", "qualified": a round cleared in other words (2026-12-27, v-n085 found no plan).
 * Not "went / going through", which can mean only taking the round.
 */
const GOT_THROUGH = /\b(?:get|gets|getting|got|gotten|made it|make it|making it)\s+(?:through|thru|past)\b|\bqualif(?:y|ied|ies|ying)\b/;
/**
 * A placement track's people named in a rounds question ("our AI/ML track students", "backend candidates"): their rounds only.
 * The track word must sit by "track" or by a word for people, so "backend roles" stays a kind of role (2026-12-27, v-n064
 * counted everyone's rounds for "which round do our AI/ML track students clear the least").
 */
function trackAskedOf(q: string): (typeof TRACK_WORDS)[number] | undefined {
  const t = TRACK_WORDS.find(([re]) => re.test(q));
  return t && new RegExp(String.raw`(?:${t[0].source})\s*-?\s*(?:tracks?\b|(?:students?|candidates?|people|ppl|folks|learners|mentees|ones)\b)`).test(q) ? t : undefined;
}
/** The one company round a question names, as the interview schedule spells it ("Resume / profile screening" is a sheet stage only). */
function roundNamed(q: string): string {
  // "technical round 1s", "TR2s": the plural of a numbered round is that round (2026-12-27 probe: no round was found)
  q = q.replace(/\b((?:technical )?round ?-?\d|tr ?-?\d)s\b/g, "$1");
  const named = roundsAsked(q).filter((x) => x !== "first" && x !== "Resume / profile screening");
  if (/\bmanagerial(?: rounds?)?\b|\bmr\b/.test(q)) named.push("Managerial round");
  return named.length === 1 ? named[0] : "";
}

/** "rank": which rounds clear least / most; "named": one round's results and what to work on; "count": a round's clears or rejections (in a period). */
export function asksRounds(question: string): "rank" | "named" | "count" | "" {
  const q = unaccent(question.toLowerCase());
  if (WHY.test(q) || /\binternal\b|\bmocks?\b|\bour (?:own )?(?:tests?|exams?)\b|\bapplications?\b|\bhubspot\b|\bedge\b|\bproducts?\b|\bscreening tool\b/.test(q)) return "";
  // not here: what to prepare for a round (the prep guides), what a round is, and profiles / shares rejected at a stage (the
  // sheet's round of rejection, a different count from the interview rounds) (2026-12-26 routing check)
  // ("what is the TR1 clear rate" asks for a number, not what the round is: 2026-12-26 probe)
  const define = /\bwhat (?:is|are|does)\b[^?]{0,20}\b(?:tr ?-?\d|technical round|hr round|managerial|assignment|online assessment|mean\w*)\b/.test(q) && !/\b(?:clear|pass|success|selection|rejection) (?:rate|ratio)\b|\bresults?\b/.test(q);
  if (/\bprepar\w*|\bprep (?:for|material|tips|guide)\b|\b(?:shares?|profiles?)\b/.test(q) || define) return "";
  const clearV = new RegExp(String.raw`\b(?:clear\w*|pass\w*|crack\w*|success\w*)\b|${GOT_THROUGH.source}`);
  const rankW = /\b(?:least|most|lowest|highest|hardest|toughest|easiest|worst|best|fewest)\b/;
  // "where do they get rejected most" is the stage-loss recipe's (the round of rejection of every profile sent)
  if (/\b(?:rounds?|stages?|steps?)\b/.test(q) && /\b(?:which|what)\b/.test(q) && rankW.test(q) && (clearV.test(q) || /\b(?:hardest|toughest|easiest)\b/.test(q)) && !/\bwhere\b/.test(q)) return "rank";
  // "round-wise pass rate for the backend track", "pass rate by round": every round's clear rate (2026-12-27 probes: no plan)
  if (/\bround ?-?wise\b|\bby rounds?\b|\bper round\b|\beach round\b|\bevery round\b|\bround by round\b/.test(q) && /\b(?:clear|pass|success|selection|conversion) ?(?:rates?|ratios?|%)|\bclear\w*|\bpass\w*/.test(q)) return "rank";
  const round = roundNamed(q);
  const counted = /\b(?:how many|number of|count)\b/.test(q) && (/\b(?:clear\w*|pass\w*|crack\w*|reject\w*|fail\w*)\b/.test(q) || GOT_THROUGH.test(q));
  // "how many rounds were cleared in december", no round named: every company round's clears and rejections (2026-12-27 probe:
  // no plan); "how many people cleared 5 or more rounds" is the ranking's
  if (!round && counted && /\brounds?\b/.test(q) && !/\d+\s*(?:\+|or more|and above|plus)|\b(?:at ?least|more than|over)\s+\d/.test(q) && !/\bpeople|\bcandidat\w*|\bstudents?\b|\bwho\b/.test(q)) return "count";
  // "how do we improve interview results / clear more rounds", no round named: every round's clear rate, the hardest first
  if (!round) return /\b(?:improve|better|increase|raise|boost)\b/.test(q) && /\b(?:interviews?|rounds?)\b/.test(q) && /\b(?:results?|clear\w*|pass\w*)\b/.test(q) ? "rank" : "";
  if (counted) return "count";
  // "who qualified the assignment round in november", "who cleared TR1": the same count, with the names (2026-12-27 probe)
  if (/\bwho\b/.test(q) && (clearV.test(q) || /\b(?:reject\w*|fail\w*)\b/.test(q))) return "count";
  if (/\b(?:improve\w*|better|focus|work on|results?|perform\w*|clear rate|pass rate|success rate|how (?:do|did|are|is|does) (?:our|we|they|people|candidates|students))\b/.test(q)) return "named";
  return "";
}

export function roundsPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = "", today = istToday()): Plan | null {
  const mode = asksRounds(question);
  if (!mode || r.people.length || r.ambiguousPeople.length || r.companies.length > 1) return null;
  const q = unaccent(question.toLowerCase());
  const c = r.companies[0] ?? "";
  const track = trackAskedOf(q);
  const and = [c ? `company = ${lit(c)}` : "", mentor ? `uid in (select uid from people where mentor = ${lit(mentor)})` : "", track ? `track = ${lit(track[1])}` : ""].filter(Boolean).map((s) => ` and ${s}`).join("");
  const words = [c ? `at ${c}` : "", mentor ? `among ${mentor}'s people` : "", track ? `in the ${track[2]} track` : ""].filter(Boolean).join(", ");
  const dec = `result in ('cleared', 'rejected')`;
  const cols = `count(*) filter (where ${dec}) as decided, count(*) filter (where result = 'cleared') as cleared, count(*) filter (where result = 'rejected') as rejected, round(100.0 * count(*) filter (where result = 'cleared') / nullif(count(*) filter (where ${dec}), 0), 1) as clear_pct`;
  const notes = [
    "The numbers above your text are the answer: do not repeat them. In 1-2 lines say what they mean, then 1-2 things mentors can do before the next round, each tied to a number above.",
    "Each round with a result counts once, so a person can count more than once: never call these counts people. The companies did not write down why they rejected anyone: never give a reason as theirs.",
  ];
  if (mode === "rank") {
    const most = /\b(?:most|highest|easiest|best)\b/.test(q) && !/\b(?:least|lowest|hardest|toughest|worst|fewest|improve|better)\b/.test(q);
    return {
      intent: "analysis",
      exact: true,
      recipe: "rounds",
      standalone: `Which company rounds our candidates clear ${most ? "most" : "least"} often${words ? ` ${words}` : ""}`,
      meta: { mode, most, words, blocks: ["rounds", "few"] },
      assume: `How I counted: every company round with a result (interviews, online tests and assignments), cleared out of cleared plus rejected, for the rounds with ${MIN_DECIDED} or more results${words ? ` ${words}` : ""}.`,
      notes,
      calls: [
        sql(`Company rounds by how often our candidates clear them${words ? ` ${words}` : ""} (rounds with ${MIN_DECIDED} or more results)`, `select round, max(round_type) as kind, ${cols}, count(distinct uid) filter (where ${dec}) as people from interviews where round is not null${and} group by round having count(*) filter (where ${dec}) >= ${MIN_DECIDED} order by clear_pct ${most ? "desc" : "asc"}, decided desc, round`),
        // their rates too, so "TR2: 1 of 4" is said, only kept out of the order (2026-12-27, v-n064)
        sql(`Company rounds with fewer than ${MIN_DECIDED} results (left out of the order)`, `select round, ${cols} from interviews where round is not null${and} group by round having count(*) filter (where ${dec}) between 1 and ${MIN_DECIDED - 1} order by decided desc, round`),
      ],
    };
  }
  const round = roundNamed(q);
  // no round named ("how many rounds were cleared in december"): every company round with a name (2026-12-27)
  const at = round ? `round = ${lit(round)}${and}` : `round is not null${and}`;
  const said = round ? (ROUND_SAID[round] ?? round) : "a company round";
  // one company named: its own rounds, not "at every company at Acme", and no list of companies (2026-12-26 probe)
  const scope = c ? words : `at every company${words ? ` ${words}` : ""}`;
  if (mode === "named") {
    return {
      intent: "analysis",
      exact: true,
      recipe: "rounds",
      standalone: `How our candidates do in ${said}${words ? ` ${words}` : ""}, and what to work on`,
      meta: { mode, round, said, words, company: c, blocks: c ? ["total", "band", "track", "prep"] : ["total", "band", "track", "prep", "companies"] },
      assume: `How I counted: ${said} ${scope}, cleared out of cleared plus rejected, each round once (a person can count more than once), split by our internal score, track${c ? " and our prep" : ", our prep and company"}.`,
      notes,
      calls: [
        sql(`${cap(said)}: results in all${words ? ` ${words}` : ""}`, `select ${cols}, count(distinct uid) filter (where ${dec}) as people, count(distinct company) filter (where ${dec}) as companies from interviews where ${at}`),
        // each band starts with a word: a label that starts with a digit is no label, and its numbers were bound to the next band's
        sql(`${cap(said)}: by our internal score (80 or more, 60 to 79, under 60)`, `select case when internal_score >= 80 then 'score 80 or more' when internal_score >= 60 then 'score 60 to 79' when internal_score is not null then 'score under 60' else 'no internal score' end as internal_score_band, ${cols} from interviews where ${at} group by 1 having count(*) filter (where ${dec}) > 0 order by min(coalesce(internal_score, -1)) desc`),
        sql(`${cap(said)}: by track`, `select coalesce(track, 'track not recorded') as track, ${cols} from interviews where ${at} group by 1 having count(*) filter (where ${dec}) > 0 order by decided desc, 1`),
        sql(`${cap(said)}: with our prep marked done, and the rest`, `select case when prep = 'done' then 'prep marked done' else 'prep not marked done' end as our_prep, ${cols} from interviews where ${at} group by 1 having count(*) filter (where ${dec}) > 0 order by 1`),
        ...(c ? [] : [sql(`${cap(said)}: the companies that rejected most`, `select company, ${cols} from interviews where ${at} group by company having count(*) filter (where result = 'rejected') > 0 order by rejected desc, decided desc, company limit 6`)]),
      ],
    };
  }
  // "how many people cleared TR1 in december": people first, then every round of it dated then, then the ones with no date
  const p = periodAsked(question, today);
  const per = p && p.kind !== "all" ? periodSql(p, "interview_on", "interview_month", today) : "";
  const res = /\b(?:reject\w*|fail\w*)\b/.test(q) && !/\b(?:clear\w*|pass\w*|crack\w*)\b/.test(q) ? "rejected" : "cleared";
  const during = per && p ? p.during : "";
  const who = res === "cleared" ? "people_who_cleared_it" : "people_rejected_in_it";
  const times = res === "cleared" ? "clears" : "rejections";
  const what = round ? cap(said) : "Company rounds";
  const calls: PlanCall[] = [
    sql(`${what}${words ? ` ${words}` : ""}${during ? ` ${during}` : ""}: people who were ${res} in ${round ? "it" : "one"}, and every round${round ? " of it" : ""}${during ? " dated then" : ""}`, `select count(distinct uid) filter (where result = '${res}') as ${who}, count(*) filter (where result = '${res}') as ${times}, count(*) as rounds_of_it${during ? "_dated" : ""}, ${cols}, count(distinct uid) as people_with_it from interviews where ${at}${per ? ` and ${per}` : ""}`),
    sql(`${what}${during ? ` ${during}` : ""}: who was ${res}`, `select name, uid, company, ${round ? "" : "round, "}interview_on, result from interviews where ${at} and result = '${res}'${per ? ` and ${per}` : ""} order by interview_on, name limit 40`),
  ];
  // with no date, a round may be from the period when its sheet row changed after the period began and it was sent before it
  // ended (as tools.ts undatedQuery reads it)
  if (per && p) calls.push(sql(`${what}: ${res} with no date in our schedule (some may also be ${during})`, `select count(*) as ${res}_with_no_date, count(distinct uid) as people from interviews where ${at} and result = '${res}' and interview_on is null and last_update_on >= ${lit(p.from)} and (shared_on is null or shared_on <= ${lit(p.to)})`));
  return {
    intent: "aggregate",
    exact: true,
    recipe: "rounds",
    standalone: `How many people were ${res} in ${said}${during ? ` ${during}` : ""}${words ? ` ${words}` : ""}`,
    // names: "who cleared TR1", "list the people rejected in HR": the names are the answer, so more of them are said (2026-12-27)
    meta: { mode, round, said, res, during, words, names: /\bwho\b|\blist\b|\bnames?\b/.test(q), blocks: per ? ["count", "list", "undated"] : ["count", "list"] },
    // no number words here: the check reads "two companies" as 2 and bound it to "cleared" (2026-12-26)
    assume: round
      ? `How I counted: ${said} ${scope}${during ? `, by the date of the round in our interview schedule` : ""}; a person ${res} in it ${c ? "more than once" : "at more than one company"} counts once among the people.`
      : `How I counted: every company round with a result (interviews, online tests and assignments) ${scope}${during ? `, by the date of the round in our interview schedule` : ""}; a person ${res} in more than one round counts once among the people.`,
    notes,
    calls,
  };
}

function roundsHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const said = (x: unknown) => {
    const s = txt(x);
    return ROUND_SAID[s] ?? (/round not recorded/i.test(s) ? "rounds whose name isn't recorded" : s);
  };
  const of = (x: Record<string, unknown>) => `**${String(x.clear_pct ?? 0)}%** (${fv(x.cleared)} of ${fv(x.decided)})`;
  const end = "The companies did not write down why they rejected anyone, so this shows where results differ, not why.";
  if (meta.mode === "rank") {
    const get = blockGetter(meta, blocks, ["rounds", "few"]);
    const b = get("rounds");
    if (!b?.rows.length) return null;
    const top = b.rows[0];
    // the people behind the top round's results (2026-12-27, v-n064: "12 people with a decided assignment")
    const people = top.people !== undefined && top.people !== null ? `, for ${fv(top.people)} ${peopleW(top.people)}` : "";
    const out = [`${cap(said(top.round))} is the round our candidates clear ${meta.most ? "most" : "least"} often${meta.words ? ` ${String(meta.words)}` : ""}: **${fv(top.cleared)}** of **${fv(top.decided)}** with a result were cleared (**${String(top.clear_pct)}%**)${people} [${b.id}].`];
    if (b.rows.length > 1) out.push(`Then ${andList(b.rows.slice(1).map((x) => `${said(x.round)} ${of(x)}`))} [${b.id}].`);
    const few = get("few");
    if (few?.rows.length) out.push(`Left out, with fewer than ${MIN_DECIDED} results: ${few.rows.map((x) => (x.clear_pct !== undefined ? `${said(x.round)} ${of(x)}` : `${said(x.round)} (${fv(x.decided)})`)).join(", ")} [${few.id}].`);
    out.push(end);
    return out.join("\n\n");
  }
  if (meta.mode === "named") {
    const get = blockGetter(meta, blocks, ["total", "band", "track", "prep", "companies"]);
    const t = get("total")?.rows[0];
    const tb = get("total");
    if (!tb || !t) return null;
    const s = String(meta.said ?? "the round");
    const out = [`In ${s}${meta.words ? ` ${String(meta.words)}` : ""}, our candidates were cleared **${fv(t.cleared)}** times and rejected **${fv(t.rejected)}** times, out of **${fv(t.decided)}** decided rounds (**${String(t.clear_pct ?? 0)}%** cleared), for **${fv(t.people)}** ${peopleW(t.people)}${meta.company ? "" : ` at **${fv(t.companies)}** ${companiesW(t.companies)}`} [${tb.id}].`];
    const band = get("band");
    if (band?.rows.length) out.push(`By our internal score: ${band.rows.map((x) => `${txt(x.internal_score_band)} ${of(x)}`).join(", ")} [${band.id}].`);
    const track = get("track");
    if (track?.rows.length) out.push(`By track: ${track.rows.slice(0, 6).map((x) => `${txt(x.track)} ${of(x)}`).join(", ")} [${track.id}].`);
    const prep = get("prep");
    const done = prep?.rows.find((x) => txt(x.our_prep) === "prep marked done");
    const rest = prep?.rows.find((x) => txt(x.our_prep) !== "prep marked done");
    if (prep && done) out.push(`With our prep marked done: ${of(done)}${rest ? `; without it: ${of(rest)}` : ""} [${prep.id}].`);
    const cos = get("companies");
    if (cos?.rows.length) out.push(`The most rejections: ${cos.rows.map((x) => `${txt(x.company)} (${fv(x.rejected)} of ${fv(x.decided)})`).join(", ")} [${cos.id}].`);
    out.push(end);
    return out.join("\n\n");
  }
  const get = blockGetter(meta, blocks, ["count", "list", "undated"]);
  const b = get("count");
  const t = b?.rows[0];
  if (!b || !t) return null;
  const s = String(meta.said ?? "the round");
  const res = String(meta.res ?? "cleared");
  const during = String(meta.during ?? "");
  const who = res === "cleared" ? t.people_who_cleared_it : t.people_rejected_in_it;
  const times = res === "cleared" ? t.clears : t.rejections;
  const out = [`**${fv(who)}** ${peopleW(who)} ${res === "cleared" ? `cleared ${s}` : `${plural(who, "was", "were")} rejected in ${s}`}${meta.words ? ` ${String(meta.words)}` : ""}${during ? ` ${during}` : ""} (**${fv(times)}** ${res === "cleared" ? plural(times, "clear", "clears") : plural(times, "rejection", "rejections")}) [${b.id}].`];
  const all = during ? t.rounds_of_it_dated : t.rounds_of_it;
  const parts = ([[t.cleared, "cleared"], [t.rejected, "rejected"]] as Array<[unknown, string]>).filter(([v]) => nv(v) > 0).map(([v, w]) => `**${fv(v)}** ${w}`);
  const others = nv(all) - nv(t.cleared) - nv(t.rejected);
  // 2026-12-27: the track asked is said here too ("33 rounds of TR1 in all" was the AI/ML track's 33); no round named: "company rounds"
  const which = meta.round ? `${plural(all, "round", "rounds")} of ${s}` : `company ${plural(all, "round", "rounds")}`;
  const scope = meta.words ? ` ${String(meta.words)}` : "";
  out.push(`**${fv(all)}** ${which}${scope}${during ? ` ${plural(all, "is", "are")} dated ${during}` : scope ? "" : " in all"}${parts.length ? `: ${andList(parts)}` : ""}${others > 0 ? `; the rest have no result yet or ended another way` : ""} [${b.id}].`);
  const u = get("undated")?.rows[0];
  const ub = get("undated");
  const undated = u ? nv(u[`${res}_with_no_date`]) : 0;
  if (ub && u && undated) out.push(`**${fv(undated)}** more ${res === "cleared" ? plural(undated, "clear", "clears") : plural(undated, "rejection", "rejections")} of ${meta.round ? s : "company rounds"} ${plural(undated, "has", "have")} no date in our schedule, so some may also be ${during} [${ub.id}].`);
  const list = get("list");
  const room = meta.names ? 15 : 8;
  if (list?.rows.length && (list.rows.length <= room || meta.names))
    out.push(
      [
        ...list.rows.slice(0, room).map((x) => `- **${txt(x.name)}**: ${txt(x.company)}${meta.round || !txt(x.round) ? "" : `, ${said(x.round)}`}${txt(x.interview_on) ? ` on ${dayText(x.interview_on)}` : ""} [${list.id}].`),
        list.rows.length > room ? "The rest are in the table below." : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  return out.join("\n\n");
}

// ── 32. "Why was X rejected at <company>": that one profile, from the sheet, our checks and our docs (2026-12-26, fix 34) ──
// whyOutcomePlan needs no person resolved, so the planner improvised ("rejected at résumé screening" for a profile that ended
// at the assignment). The company's own reason is never recorded: the head says so first, then what we do know.

export function personWhyPlan(question: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, mentor = ""): Plan | null {
  const q = unaccent(question.toLowerCase());
  if (!WHY.test(q) || mentor || r.people.length !== 1 || r.ambiguousPeople.length || r.companies.length > 1) return null;
  // "why are Orrin's students rejected": a group, not the one person a name matched (2026-12-26 routing check)
  if (/\b(?:students|people|mentees|candidates|learners|team|batch)\b/.test(q)) return null;
  // "why didn't X clear Y's TR1": the name may sit between the "didn't" and the verb (2026-12-26 probe)
  if (!/\b(?:reject\w*|not (?:selected|shortlisted|hired|picked|cleared?|placed)|turned down|dropped|fail\w*)\b|\b(?:did|could|was|were) ?n.?t\b[^?]{0,40}\b(?:clear\w*|crack\w*|pass\w*|selected|shortlisted|hired|placed|make it)\b/.test(q)) return null;
  const p = r.people[0];
  const c = r.companies[0] ?? "";
  const uid = lit(p.uid);
  const atC = c ? ` and company = ${lit(c)}` : "";
  const calls: PlanCall[] = [
    sql(`${p.name}: ${c ? `the profile we sent to ${c}` : "the profiles companies rejected"}, and where it ended`, `select company, role, status, drop_stage, shared_on, last_update_on, ctc_min, ctc_max, count(*) over () as profiles_there from shares where uid = ${uid}${c ? atC : " and status = 'rejected'"} order by last_update_on desc nulls last, company limit 20`),
    sql(`${p.name}: company rounds${c ? ` at ${c}` : ""}`, `select company, round, round_type, result, interview_on from interviews where uid = ${uid}${atC} order by interview_on nulls last, company limit 20`),
    sql(`${p.name}: must-have skills of the job${c ? ` at ${c}` : ""} found in their résumé (word match)`, `select company, role, count(*) as must_haves_checked, count(*) filter (where in_resume) as found_in_resume, string_agg(skill, ', ' order by skill) filter (where not in_resume) as not_found from skill_match where uid = ${uid}${atC} group by company, role order by company limit 10`),
    sql(`${p.name}: our screening tool's score${c ? ` for ${c}` : ""}`, `select company, role, screened_on, fit_score, meets_must_haves, must_haves_missing, shortlisted_by_tool from screening where uid = ${uid}${atC} order by screened_on desc limit 5`),
    sql(`${p.name}: internal standing`, `select name, track, internal_score, pool_standing from people where uid = ${uid}`),
    sql(`${p.name}: all their profiles, and where the rejected ones ended`, `select count(*) as profiles_sent, count(*) filter (where status = 'rejected') as rejected, count(*) filter (where status = 'rejected' and drop_stage = 'Assignment') as rejected_at_assignments, count(*) filter (where status = 'rejected' and drop_stage = 'Resume / profile screening') as rejected_at_resume_screening, count(*) filter (where status = 'rejected' and drop_stage = 'Online assessment') as rejected_at_online_assessments, count(*) filter (where status = 'rejected' and drop_stage like 'Technical round%') as rejected_in_technical_rounds, count(*) filter (where status = 'selected') as hired from shares where uid = ${uid}`),
    sql(`${p.name}: our candidate feedback doc`, `select company, role, result, reason, period_to from feedback where uid = ${uid}${atC} order by period_to desc nulls last limit 5`),
  ];
  // each job once (2026-12-27): a role listed in two CRP months filled two of the three rows
  if (c) calls.push(sql(`What ${c} asked for (its roles in the CRPs master)`, `select role, mandatory_tech, optional_tech, ctc_text, state from (${jobsOnce(`company = ${lit(c)}`)}) r order by role limit 3`));
  return {
    intent: "analysis",
    exact: true,
    recipe: "person-why",
    standalone: `Why ${p.name} was rejected${c ? ` at ${c}` : ""}`,
    meta: { name: p.name, c, blocks: ["share", "rounds", "skills", "screening", "person", "record", "feedback", "brief"] },
    assume: `How I counted: the company sheet's round where the profile ended, our word match of the job's must-have skills against their résumé, our screening tool and our own docs; the company's own reason is not in our data.`,
    notes: [
      "The facts above your text are the answer: do not repeat them. In 1-2 lines say what they suggest, as OUR reading (never the company's reason), then one thing a mentor can do before their next round of that kind.",
    ],
    calls,
  };
}

function personWhyHead(meta: Record<string, unknown>, blocks: HeadBlock[]): string | null {
  const get = blockGetter(meta, blocks, ["share", "rounds", "skills", "screening", "person", "record", "feedback", "brief"]);
  const name = String(meta.name ?? "");
  const c = String(meta.c ?? "");
  const sb = get("share");
  if (!sb) return null;
  const share = sb.rows.find((x) => txt(x.status) === "rejected") ?? sb.rows[0];
  if (!share) return c ? `We have no record of sending **${name}** to ${c}, so there is no rejection there to explain [${sb.id}].` : `None of **${name}**'s profiles is recorded as rejected [${sb.id}].`;
  const co = c || txt(share.company);
  const out: string[] = [];
  const stage = txt(share.drop_stage);
  const status = txt(share.status);
  const pb = get("person");
  const pr = pb?.rows[0];
  const rb = get("record");
  const rec = rb?.rows[0];
  if (!c) {
    // no company named: every rejected profile by the stage it ended at; the per-job checks belong to one company, so they wait
    // for "why at <company>"
    const rank = (s: string) => [/^resume/i, /online|assessment|test/i, /assignment/i, /telephonic/i, /technical round 1/i, /technical round 2/i, /technical round/i, /managerial/i, /culture/i, /hr/i].findIndex((re) => re.test(s));
    const stages = Array.from(new Set(sb.rows.map((x) => txt(x.drop_stage)))).sort((a, b) => (a ? (rank(a) < 0 ? 50 : rank(a)) : 99) - (b ? (rank(b) < 0 ? 50 : rank(b)) : 99));
    // a company that rejected two of their profiles is named once: "Stan (2 profiles)"
    const named = (st: string) => {
      const n = new Map<string, number>();
      for (const x of sb.rows) if (txt(x.drop_stage) === st) n.set(txt(x.company), (n.get(txt(x.company)) ?? 0) + 1);
      return Array.from(n, ([co2, k]) => (k > 1 ? `${co2} (${k} profiles)` : co2)).join(", ");
    };
    out.push(`The companies did not write down why, so their reasons are not recorded. **${fv(share.profiles_there)}** of ${name ? `**${name}**'s` : "their"} profiles were rejected: ${stages.map((st) => `${stageWords(st)}: ${named(st)}`).join("; ")} [${sb.id}].`);
    if (pb && pr && pr.internal_score !== null && pr.internal_score !== undefined) out.push(`Their internal Academy score is **${String(pr.internal_score)}**${txt(pr.track) ? ` (${txt(pr.track)} track)` : ""} [${pb.id}].`);
    if (rb && rec) out.push(`We sent **${fv(rec.profiles_sent)}** of their profiles in all${nv(rec.hired) ? `; **${fv(rec.hired)}** hired` : ""} [${rb.id}].`);
    return out.join("\n\n");
  }
  const sent = `We sent **${fv(share.profiles_there)}** ${plural(share.profiles_there, "profile", "profiles")} of theirs to ${co}${txt(share.role) ? ` (${txt(share.role)})` : ""}${txt(share.shared_on) ? `, on ${dayText(share.shared_on)}` : ""}`;
  const now: Record<string, string> = { selected: "hired", in_process: "in the company's rounds", awaiting: "waiting for the company's decision", shared: "shared, with no reply yet", on_hold: "on hold", closed: "closed by the company before a result", no_show: "a no-show" };
  if (status === "rejected") out.push(`${co} did not write down why, so the company's reason is not recorded. ${sent}, and it was rejected ${stageWords(stage)} [${sb.id}].`);
  else out.push(`${sent}; the sheet does not show it as rejected: it is ${now[status] ?? status.replace(/_/g, " ")} [${sb.id}].`);
  const sk = get("skills")?.rows.find((x) => txt(x.company) === co);
  const skb = get("skills");
  // "found" right next to its number: "3 of the 4 must-have skills" was bound to the 4 of "must" (2026-12-26 probe)
  if (skb && sk && nv(sk.must_haves_checked)) out.push(`Found in their résumé (word match): **${fv(sk.found_in_resume)}** of the **${fv(sk.must_haves_checked)}** must-have skills we can check for that job${txt(sk.not_found) ? `; not found: ${txt(sk.not_found)}` : ""} [${skb.id}].`);
  const scb = get("screening");
  const sc = scb?.rows.find((x) => txt(x.company) === co);
  if (scb) out.push(sc ? `Our screening tool scored them **${String(sc.fit_score ?? "")}** for ${co}${sc.meets_must_haves === true ? ", must-haves met" : sc.meets_must_haves === false ? `, must-haves missing${txt(sc.must_haves_missing) ? `: ${txt(sc.must_haves_missing)}` : ""}` : ""} [${scb.id}].` : `Our screening tool did not score them for ${co}, so there is no tool fit score for this role [${scb.id}].`);
  if (pb && pr && pr.internal_score !== null && pr.internal_score !== undefined) out.push(`Their internal Academy score is **${String(pr.internal_score)}**${txt(pr.track) ? ` (${txt(pr.track)} track)` : ""} [${pb.id}].`);
  if (rb && rec && nv(rec.profiles_sent) > 1) {
    const where = (
      [
        [rec.rejected_at_assignments, "at take-home assignments"],
        [rec.rejected_in_technical_rounds, "in technical rounds"],
        [rec.rejected_at_resume_screening, "at résumé screening"],
        [rec.rejected_at_online_assessments, "at online assessments"],
      ] as Array<[unknown, string]>
    )
      .filter(([v]) => nv(v) > 0)
      .map(([v, w]) => `**${fv(v)}** ${w}`);
    out.push(`Across all their profiles: **${fv(rec.profiles_sent)}** sent, **${fv(rec.rejected)}** rejected${where.length ? ` (${andList(where)})` : ""}${nv(rec.hired) ? `, **${fv(rec.hired)}** hired` : ""} [${rb.id}].`);
  }
  const fb = get("feedback");
  const f = fb?.rows.find((x) => txt(x.company) === co);
  if (fb && f) {
    const stale = /await|pending|wait/i.test(txt(f.result)) && ["rejected", "selected"].includes(status);
    out.push(`Our candidate feedback doc for them shows ${co} as "${txt(f.result) || "no result"}"${stale ? ", written before the result, so it is out of date there" : ""}${txt(f.reason) && !stale ? `; our note: ${txt(f.reason)}` : ""} [${fb.id}].`);
  }
  return out.join("\n\n");
}

/** Every recipe, in order. The first that fits makes the plan. */
export function recipePlan(
  question: string,
  r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">,
  hasHistory: boolean,
  state?: ChatState,
  before = "",
  mentors: string[] = [],
  resolveAlso?: (q: string) => Pick<Resolution, "people" | "companies" | "ambiguousPeople">,
): Plan | null {
  // "happend", "ppl", "why r there", "any cos": the triggers read the words they know (2026-12-27; the names were resolved
  // from the words as typed)
  question = informalWords(question);
  before = informalWords(before);
  // "go with only december data", "least first", "all of them": the question before, with that change (2026-12-26)
  const merged = mergedFollowUp(question, before);
  if (merged) {
    const p = recipeOnly(merged, resolveAlso ? resolveAlso(merged) : r, false, state, "", mentors);
    if (p) return p;
  }
  // "how many we sent", "were the remaining people bad", "what about all of them": the company of the question before
  if (resolveAlso && before && !r.people.length && !r.ambiguousPeople.length && !r.companies.length && FOLLOW_SUBJECT.test(question) && question.length < 140) {
    const rb = resolveAlso(before);
    if (rb.companies.length === 1 && !rb.people.length) {
      const p = recipeOnly(question, { ...r, companies: rb.companies }, hasHistory, state, before, mentors);
      if (p) return p;
    }
  }
  // "they shud stay top 10 whichever metric we use" after "top 10 of varek's students": that mentor's people still (2026-12-27,
  // v-r02 ranked the whole pool)
  if (before && !r.people.length && FOLLOW_SUBJECT.test(question) && !mentorIn(question, mentors) && question.length < 140) {
    const m = mentorIn(before, mentors);
    if (m) {
      const p = recipeOnly(question, r, hasHistory, state, before, mentors, m);
      if (p) return p;
    }
  }
  return recipeOnly(question, r, hasHistory, state, before, mentors);
}
// "everyone who applied there, not just the suggested ones": the company of the question before (2026-12-27, v-n099)
const FOLLOW_SUBJECT = /\b(?:them|those|these|they|their|it|its|that company|the rest|rest of (?:them|the)|remaining|we (?:sent|send|shared|share)|all of them|only (?:\d+|one) (?:profiles?|people|candidates?)|the matches|(?:applied|apply|applying|sent|send|shared|hired|placed) there|not just the (?:suggested|matched|matches)\w*)\b/i;

/**
 * A resolved company's own name out of the words the triggers test (2026-12-27): "Coherent Market Insights" tripped WHY
 * (\binsights?\b), so every recipe that steps aside for a why refused it and the AI planner answered (v-n033); "Deccan AI" and
 * "Run AI Intelligence" hold words the month and track triggers read. The name becomes one neutral word, so "sent to X" keeps
 * its shape. A name the resolver matched from an alias or a typo is not in the text and nothing changes. The plans take the
 * company from the resolver, never from these words.
 */
export function maskCompanies(question: string, companies: string[]): string {
  let q = question;
  for (const c of companies) {
    const runs = unaccent(String(c)).match(/[a-z0-9]+/gi);
    if (!runs?.length) continue;
    q = q.replace(new RegExp(String.raw`\b${runs.join(String.raw`[\s.&'’-]*`)}\b`, "gi"), "zqco");
  }
  return q;
}

function recipeOnly(question0: string, r: Pick<Resolution, "people" | "companies" | "ambiguousPeople">, hasHistory: boolean, state?: ChatState, before = "", mentors: string[] = [], mentorAlso = ""): Plan | null {
  const mentor = mentorIn(question0, mentors) || mentorAlso;
  const question = maskCompanies(question0, r.companies);
  return (
    transcriptPlan(question) ??
    genderPlan(question) ??
    visualPlan(question, hasHistory, state, before) ??
    monthTracePlan(question, r) ??
    drillCompanyPlan(question, r, hasHistory, state) ??
    mentorOutcomePlan(question, r, mentor) ??
    mentorSplitPlan(question, r) ??
    hiredResumePlan(question, r) ??
    whoIsPlan(question, r) ??
    productComparePlan(question, r) ??
    otherProductHiresPlan(question, r) ??
    // one company's funnel and what we sent there, before the month lists and the applications recipe (2026-12-27)
    companyFunnelPlan(question, r) ??
    sentToCompanyPlan(question, r) ??
    sentByCompanyMonthPlan(question, r) ??
    monthFunnelPlan(question, r) ??
    onboardedPlan(question, r) ??
    notSentPlan(question, r, before) ??
    matchesAppliedPlan(question, r, before) ??
    companyNeedPlan(question, r) ??
    applicationsPlan(question, r, before) ??
    screeningByCompanyPlan(question, r) ??
    skillsDemandPlan(question, r) ??
    whySentPlan(question, r) ??
    // "why was X rejected at SalesDuo": that one profile, after "why was X sent" (2026-12-26)
    personWhyPlan(question, r, mentor) ??
    // "are we sending the right profiles": our sends, before the tool's own picks (2026-12-27)
    sendQualityPlan(question, r) ??
    toolOutcomePlan(question, r) ??
    prepEffectPlan(question, r, mentor) ??
    driverPlan(question, r, mentor) ??
    missingSkillsPlan(question, r, mentor) ??
    rankingPlan(question, r, before, mentor) ??
    placementsPlan(question, r, mentor) ??
    whySelectedPlan(question, r) ??
    // "which rounds clear least", "improve TR1 results", "how many cleared TR1 in december": before the improve pack (2026-12-26)
    roundsPlan(question, r, mentor) ??
    improvePlan(question, r, mentor) ??
    rejectedAllPlan(question, r) ??
    rejectedMostPlan(question, r) ??
    whyScreeningPlan(question, r) ??
    // "which stage do we lose most people at Zaggle": the rounds, not a why (2026-12-27)
    stageLossPlan(question, r, mentor) ??
    whyOutcomePlan(question, r, mentor)
  );
}

/** The one mentor a question names ("Orrin's students"), spelled as in the data; "" when none or several. */
export function mentorIn(question: string, mentors: string[]): string {
  const hit = mentors.filter((m) => m && new RegExp(`\\b${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:['’]s|s['’])?\\b`, "i").test(question));
  return hit.length === 1 ? hit[0] : "";
}
