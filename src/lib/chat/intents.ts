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
/** "résumé" → "resume": the link rules below are written without accents (2026-12-26: "Share the résumé of …" missed them). */
export const unaccent = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
/** A text value written into guarded SQL: quotes doubled. */
const sqlText = (s: string) => `'${String(s).replace(/'/g, "''")}'`;

/** "Give me X's resume", "resume links of people who applied to Zaggle", "link I meant" right after a resume question. */
export function asksResumeLinks(question: string, earlier = ""): boolean {
  const q = unaccent(question.trim());
  if (!RESUME.test(q)) return RESUME.test(earlier) && /^\W*(?:(?:the|its|their|his|her|a|that)\s+)?(?:links?|urls?|pdfs?|files?|downloads?)\b|\blinks?\s+i\s+meant\b|\bi\s+meant\s+(?:the\s+)?links?\b/i.test(q);
  // what a resume SAYS is a document search, not a link ("skills missing from the résumés of people rejected …" too)
  if (/\bwhose\s+(?:resumes?|cvs?)\b|\b(?:resumes?|cvs?)\s+(?:that\s+|which\s+)?(?:mention|mentions|shows?|says?|contains?|has|have|with)\b|\b(?:in|on)\s+(?:their|the|his|her)\s+(?:resumes?|cvs?)\b|\bhow many\s+(?:resumes?|cvs?)\b|\bskills?\b|\bmust[- ]haves?\b|\bmissing\b/i.test(q)) return false;
  // the résumé STAGE is a round of the company's process, not a file: "what happened at Zaggle's résumé stage?" got Zaggle's
  // résumé links (2026-12-27 leftover)
  if (/\b(?:resumes?|cvs?)\s*(?:\/\s*profile\s+)?(?:stage|screening|screen|round|shortlist\w*|filter\w*|level|rejections?|rejected|reject)\b/i.test(q)) return false;
  // "what do résumés of selected students have in common", "résumés of placed vs rejected": what they say (2026-12-26 review)
  if (/\bin common\b|\bcommon\b|\bdifferen\w*|\bvs\.?\b|\bversus\b|\bcompar\w*|\bwhat (?:do|did|does)\b[^?]*\bshow\b|\bpatterns?\b|\bstand out\b/i.test(q)) return false;
  return /\b(?:links?|urls?|pdfs?|files?|download|open)\b/i.test(q) || /\b(?:hires?|hired|placed|selected)\s+(?:resumes?|cvs?)\b/i.test(q) || /\b(?:give|send|share|get|show|fetch|need|want|find|provide)\b[^.?]{0,50}\b(?:resumes?|cvs?)\b/i.test(q) || /\b(?:resumes?|cvs?)\s+(?:of|for)\b/i.test(q) || /['’]s\s+(?:resumes?|cvs?)\b/i.test(q);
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
const RESUME_SCOPE_REPLY = "I can share résumé links only for people in our Academy assessed pool: the résumés they applied with, and the ones we sent to companies. Edge and Academy non-assessed résumés aren't available in this chat.";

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
  // résumé links are kept for the Academy assessed pool only (2026-12-26 review: "résumés of Edge candidates" asked for a person called Edge)
  if (!people.length && /\bedge\b|\bnon[- ]?as+es+\w*|\bnot as+es+ed\b/i.test(question)) return { intent: "not_in_data", calls: [], reply: RESUME_SCOPE_REPLY, clarify: { options: ["Résumé links of our latest hires", "Résumé links of people we sent to companies this month"] } };
  if (!people.length && ambiguous.length > 1) return CLARIFY("More than one person has that name. Whose resume do you need?", ambiguous.slice(0, 4).map((p) => `Resume links of ${p.name}`));
  if (!people.length && !companies.length && !period && !any) {
    const typed = namedAfter(unaccent(text));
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
      // one person: how many DIFFERENT files (one file is often used for several applications: 34 rows were 31 files), and the
      // companies that hired them, so the file the hiring company saw is shown first (2026-12-27)
      ...(people.length === 1 ? [{ tool: "sql", title: `Resume files on record: ${people[0].name}, any date`, sql: `select count(distinct resume_url) as resume_files, count(*) as uses, count(distinct resume_url) filter (where via = 'sent_by_us') as files_sent_by_us, max(on_date) as latest_on, (select string_agg(distinct s.company, ', ') from shares s where s.uid = ${sqlText(people[0].uid)} and s.status = 'selected') as hired_at from resumes where uid = ${sqlText(people[0].uid)}` } as PlanCall] : []),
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

/** The four products, as the data counts them (src/lib/mobile/pool/funnel.ts classifySource). */
export const PRODUCTS_REPLY =
  "We count four products: **Academy assessed** = people in the Academy assessed pool (the \"Academy > 8 LPA Assessed Pool\" sheet), who have taken our assessments. **Academy non-assessed** = Academy learners outside the assessed pool; in our data these are the ones with Academy marks (learners with no marks at all are not in the data). **Edge 2.0** and **Edge 1.0** = people from the Edge products, with their own internal assessment and interview stages. One person is counted under one product, in that order. Ask \"how many people does each product have\" or \"compare Academy and Edge\" for the numbers.";

/** How a company-sheet row gets its product (src/lib/mobile/pool/funnel.ts classifySource, first rule that fits; 2026-12-26 sweep). */
export const PRODUCT_RULES_REPLY = `${PRODUCTS_REPLY}\n\n**How a row in a company sheet gets its product** (the first rule that fits):\n1. The person is in the Academy assessed pool (matched by user ID, phone or email): Academy assessed.\n2. The sheet's product cell says Academy: "Assessed Academy" = Academy assessed; "Non Assessed Academy" or just "Academy" = Academy non-assessed. "ACADEMY EDGE" is an Academy plan, not Edge.\n3. The person has Academy marks in our data: Academy non-assessed.\n4. The cell says External or NIAT: External (not one of the four products).\n5. The person has an Edge 2.0 record: Edge 2.0; otherwise an Edge 1.0 record: Edge 1.0.\n6. The cell only says Edge: Edge 2.0 or 1.0 by the version written, else Edge with the version unknown.\n7. Nothing fits: the product is not known (about a third of the profiles in the company sheets).`;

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
  [/^id$|^ids$|^id done$|^id month$|^interview drive$/, "ID means the company's interview drive: the rounds a company runs for one opening. \"ID done\" means that drive has finished (the company sheet's ID status says \"ID Done\"), and the ID month is the month it finished."],
  [/^no[- ]?shows?$|^did not attend$/,"A no-show means the person did not turn up for a company interview or test that was set up for them. It counts against them with the company, so we confirm attendance before each round."],
  [/^(in process|awaiting|on hold|closed|shared)( status)?$/, "These are where a profile stands with a company: shared = we sent it and the company hasn't started rounds; in process = in the company's rounds; awaiting = a round is done and we're waiting for the result; on hold = the company paused the role; closed = the company closed the role before a result."],
  [/^(an? )?(academy )?(non-?assessed|not assessed|unassessed)( academy)?( candidates?| students?| people| profiles?)?$/, PRODUCTS_REPLY],
  [/^(an? )?(academy )?assessed( academy)?( candidates?| students?| people| profiles?)?$/, PRODUCTS_REPLY],
  [/^(an? )?edge( [12]\.0)?( candidates?| students?| people| profiles?)?$/, PRODUCTS_REPLY],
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

/** Words that make "Academy vs Edge: what's the difference in …" a data question, not a definition (2026-12-26 review). */
const DATA_WORDS = /\bhow many\b|\brates?\b|\bhir\w*|\bplac\w*|\bselect\w*|\breject\w*|\bconver\w*|\bclear\w*|\bperform\w*|\boffers?\b|\brounds?\b|\btr ?-?\d|%|\bpercent\w*|\bnumbers?\b|\bcounts?\b|\bscores?\b|\boutcomes?\b|\bresults?\b|\bsuccess\w*|\binterviews?\b|\bshortlist\w*|\bsent\b|\bshar(?:e|ed|ing)\b|\bapplic\w*|\bapplied\b/i;

/** "What does TR1 mean?", "define CTC": a plain definition, answered without the data. */
export function termPlan(question: string): Plan | null {
  // "what is the difference between an Academy assessed and a non-assessed candidate", "edge vs academy: what's the difference"
  if (/\bdifferen\w*\b|\bmeans?\b|\bwhat (?:is|are)\b/i.test(question) && /\bdifference between\b|\bdifferen\w* (?:of|in)\b|\bvs\.?\b|\bversus\b/i.test(question) && /\b(?:non-?assessed|not assessed|unassessed|assessed|edge)\b/i.test(question) && !DATA_WORDS.test(question))
    return { intent: "chitchat", calls: [], reply: /\bsheets?\b|\bhow (?:do|can|would|will) (?:i|we|you) (?:tell|know|find|identify|check)\b|\bidentify\b|\bclassif\w*/i.test(question) ? PRODUCT_RULES_REPLY : PRODUCTS_REPLY };
  // a few words after "mean" ("what does 'on hold' mean for a profile?") ask the same thing
  const m = /^\s*(?:what(?:'s| is| are| does| do)\s+|meaning of\s+|define\s+|explain(?: the term)?\s+)(?:an?\s+|the\s+)?["'“]?([a-z0-9 +/.-]{2,40}?)["'”]?\s*(?:mean|means|stand for|stands for)?(?:\s+(?:for|in|on|here|to)(?:\s+(?:an?|the|our|this|my))?(?:\s+(?:profiles?|candidates?|students?|company|companies|sheets?|shares?|status|data|chat|app|us))?)?\s*\??\s*$/i.exec(question);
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
 * "this is vague", "completely wrong data", "I didn't get it", "I don't like this chatbot": a complaint about the last answer
 * and nothing else (no new ask in it). The app used to answer these with its "Hi! I can help you…" greeting (2026-12-25).
 * Returns what the complaint is about, or null when the message asks for something.
 */
const COMPLAINT = /\b(?:vague|irrelevant|irrelavent|irrelevent|unrelated|off[- ]topic|not (?:readable|readble|understandable|understandble|clear|useful|helpful|relevant|correct|right|proper|accurate)|unreadable|confusing|useless|nonsense|rubbish|garbage|in ?consistent|incorrect|stale|wrong|bad (?:answers?|way|data|info\w*|articulation)|poor (?:answers?|quality)|(?:don'?t|do not|didn'?t|did not) (?:like|get(?!\s+(?:selected|hired|placed|shortlisted|rejected|cleared|through|past|into|in\b|an?\s+(?:offer|job|call|interview)|the\s+(?:offer|job|role|call)|offers?|jobs?|calls?|interviews?))|understand|follow)|doesn'?t make sense|makes no sense|no clarity|not what i asked|cross[- ]?check|check (?:it |this |that )?(?:again|once again)|try again|exact numbers?|be (?:more )?(?:specific|clear|precise)|proper insights?|simple words|in simple)\b/i;
const ASKS_SOMETHING = /\b(?:how many|how much|which|who|whose|whom|why|when|where|list|sort|compare|top|least|fewest|most|only|december|november|october|september|january|month|week|today|yesterday|compan\w*|candidat\w*|students?|people|persons?|placements?|placed|hire\w*|hiring|applic\w*|applied|interviews?|rounds?|tracks?|mentors?|resumes?|résumés?|profiles?|skills?|funnel|rates?|percent\w*|lpa|ctc|edge|assessed|non[- ]?assessed|pool|sent|shared|rejected|selected|offers?|tr\d|hr)\b/i;
export function complaintOf(question: string): { doubt: boolean } | null {
  const q = unaccent(question.trim());
  if (!q || q.length > 320 || !COMPLAINT.test(q)) return null;
  // "wrong data, go with only december data, and also …" asks for something new: that is a question, not a complaint
  const rest = q.replace(new RegExp(COMPLAINT.source, "gi"), " ");
  if (ASKS_SOMETHING.test(rest)) return null;
  return { doubt: /\b(?:wrong|incorrect|in ?consistent|stale|cross[- ]?check|check (?:it |this |that )?(?:again|once again)|not (?:correct|right|accurate)|confidence)\b/i.test(q) };
}

/**
 * The complaint words that say the last answer was wrong or unclear (not "cross check" or "exact numbers", which ask).
 * "didn't get selected / placed / the offer" says what happened to someone, not that the answer was unclear: "<name> didnt get
 * selected i think..?" was cut to "selected i think..?" and lost the person (2026-12-27, v-r30).
 */
const NEGATIVE = /\b(?:vague|irrelevant|irrelavent|irrelevent|unrelated|off[- ]topic|not (?:readable|readble|understandable|understandble|clear|useful|helpful|relevant|correct|right|proper|accurate)|unreadable|confusing|useless|nonsense|rubbish|garbage|in ?consistent|incorrect|stale|wrong(?: data| info\w*| numbers?)?|bad (?:answers?|way|data|info\w*|articulation)|poor (?:answers?|quality)|(?:don'?t|do not|didn'?t|did not) (?:like|get(?!\s+(?:selected|hired|placed|shortlisted|rejected|cleared|through|past|into|in\b|an?\s+(?:offer|job|call|interview)|the\s+(?:offer|job|role|call)|offers?|jobs?|calls?|interviews?))|understand|follow)(?: (?:it|this|that|your point))?|doesn'?t make sense|makes no sense|not what i asked)\b/gi;
/**
 * "again it is showing wrong data, i guess, blend 360, mo engage are wrong data, go with only december data, and also let me
 * know interviews in progress": what is asked AFTER the complaint (2026-12-26: the companies named in the complaint were read
 * as the subject). Null when nothing is asked after it, or when the message asks something before it.
 */
export function afterComplaint(question: string): string | null {
  return complaintPart(question)?.rest ?? null;
}

/**
 * The complaint and the ask after it: "blend 360, mo engage are wrong data" and "go with only december data, …". The companies
 * named in the complaint are what it doubts, so they get a check of their own (2026-12-26). Null as for afterComplaint.
 */
export function complaintPart(question: string): { complaint: string; rest: string } | null {
  const q = unaccent(String(question ?? "")).replace(/\s+/g, " ").trim();
  let start = -1;
  let end = -1;
  for (const m of q.matchAll(NEGATIVE)) {
    if (start < 0) start = m.index ?? 0;
    end = (m.index ?? 0) + m[0].length;
  }
  if (end < 0 || ASKS_SOMETHING.test(q.slice(0, start))) return null;
  let rest = q.slice(end);
  // the end of the complaint's own clause ("… are wrong data, go with …")
  const clause = /^([^,.;!?]*)[,.;!?]+/.exec(rest);
  if (clause && clause[1].trim().split(/\s+/).filter(Boolean).length <= 2) rest = rest.slice(clause[0].length);
  rest = rest.replace(/^[\s,.;:!?-]*(?:(?:and|also|so|then|now|but|please|pls|i guess|i think|ok|okay|just)\b[\s,.;:-]*)*/i, "").trim();
  return rest.split(/\s+/).length >= 3 && ASKS_SOMETHING.test(rest) ? { complaint: q.slice(0, q.length - rest.length).trim(), rest } : null;
}

/** The last question in the conversation that was a real question (not itself a complaint), or -1. */
export function lastRealQuestion(history: Array<{ q: string }>): number {
  for (let i = history.length - 1; i >= 0; i--) if (history[i].q.trim() && !complaintOf(history[i].q)) return i;
  return -1;
}

export const COMPLAINT_REPLY =
  "Sorry, that wasn't good enough. Ask your question again, or tap one below, and I'll answer it straight: the exact numbers first, then what they mean and what to do.";
export const COMPLAINT_OPTIONS = [
  "How many placements so far, and how many in December?",
  "Which December companies got the most applications, and how many did we send?",
  "Where do our profiles get rejected most, and what can we do about it?",
  "Who are our strongest candidates across company results, not just internal scores?",
];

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
