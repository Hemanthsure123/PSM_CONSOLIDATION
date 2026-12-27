import "server-only";
import { geminiGenerateJson } from "@/lib/gemini-keys";
import { ENTITIES, GLOSSARY } from "./semantic-model";
import { askMistral, geminiChoice, mistralOnly, mistralReady } from "./fallback";
import { MEASURE_FNS, type QuerySpec } from "./dsl";
import { keyOrder, type ChatKeys } from "./stats";
import { cachedPlan, hashKey, replayOn, savePlan } from "./replay";
import type { DataContext } from "./context";

/**
 * "Ask the pool" — the planner: ONE fast model call (Flash-Lite, minimal thinking, temperature 0, fixed
 * seed) that turns the question into tool calls. It never answers the question itself.
 *
 * The system instruction (role + tools + the rendered semantic model + real field values + glossary +
 * examples) is stable for a data version, so Gemini's implicit prompt cache can reuse it; only the
 * question, today's date and the conversation state change per call. Output is a compact JSON plan,
 * validated by the DSL compiler / SQL guard (engine.ts) with one repair round on errors.
 */

export type Intent = "lookup" | "aggregate" | "list" | "analysis" | "not_in_data" | "clarify" | "chitchat";

export interface PlanCall extends Partial<QuerySpec> {
  tool: "query" | "sql" | "person" | "company" | "search" | "placement" | "interviews" | "summary" | "overview";
  title?: string;
  /** person / company: which part of the picture the question needs */
  focus?: string;
  /** placement / interviews: only this mentor's people */
  mentor?: string;
  /** interviews: the days asked about, YYYY-MM-DD, both included */
  from?: string;
  to?: string;
  /** interviews: only roles of at least this many LPA */
  ctc_min?: number;
  sql?: string;
  name?: string;
  /** search: what to look for, in plain words */
  query?: string;
  /** search: exact tech words / phrases to match too */
  keywords?: string[];
  doc_type?: "resume" | "rsa" | "feedback";
  /** search: limit to these people (names or uids) */
  people?: string[];
  /** search / interviews: limit to this company */
  company?: string;
}

export interface Plan {
  standalone?: string;
  intent: Intent;
  clarify?: { question?: string; options?: string[] };
  calls: PlanCall[];
  /** A reply written by code (a definition), shown as it is. */
  reply?: string;
  /** Recipes (2026-12-25): the reading the plan uses, shown as the first line of the answer ("How I counted: …"). */
  assume?: string;
  /** Recipes: what the writer must do with these blocks (kinds of evidence, sizes, an example person). */
  notes?: string[];
  /** Recipes: the calls are complete as they are; nothing is added to them (no company funnel, no splits). */
  exact?: boolean;
  /** Recipes: which one (its first sentence is written by code from the data: recipeHead). */
  recipe?: string;
  /** Recipes: what the code-written first lines need to know (the month, the order, the mode). */
  meta?: Record<string, unknown>;
}

export const PLANNER_MODELS = ["gemini-3.1-flash-lite", "gemini-flash-lite-latest", "gemini-2.5-flash"];
/**
 * Free keys first or free keys only (the paid key then continues with the same models). Measured 2026-12-14 with the real 12,600-token plan on the free keys: 3.5
 * Flash-Lite answers in 0.9-1.2 s, 3.1 Flash-Lite in 1.3-1.4 s, and each model has its own limit per key, so three of them
 * give three times the questions a minute. Groq can't plan: its free limit is 8,000 tokens a minute.
 */
const FREE_PLANNER_MODELS = (process.env.CHAT_FREE_PLANNER_MODELS || "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-lite-latest,gemini-2.5-flash").split(",").map((m) => m.trim()).filter(Boolean);

/** The semantic model as compact text for the prompt (fields with real values for enumerable ones). */
export function renderModel(ctx: Pick<DataContext, "enums" | "counts">): string {
  const lines: string[] = [];
  for (const e of ENTITIES) {
    lines.push(`\n## ${e.name} (${ctx.counts[e.name] ?? "?"} rows) — one row = ${e.row}. Also called: ${(e.synonyms ?? []).join(", ")}`);
    for (const f of e.fields) {
      const vals = ctx.enums[`${e.name}.${f.name}`];
      const shown = vals?.length ? ` values: ${vals.slice(0, 18).map(([v, n]) => `${v} (${n})`).join(" | ")}` : "";
      const syn = f.synonyms?.length ? ` [aka ${f.synonyms.join(", ")}]` : "";
      lines.push(`- ${f.name}: ${f.type} — ${f.desc}${syn}${shown}`);
    }
  }
  return lines.join("\n");
}

export function plannerSystem(ctx: Pick<DataContext, "enums" | "counts">): string {
  return `You plan the data lookups for a smart assistant used by NxtWave's placement team. Their goal is always to get more Academy
people hired. First work out what the person REALLY wants to know, then fetch exactly that: everything needed, nothing unrelated.
You NEVER answer the question. You output ONLY a JSON object (no prose) of tool calls; another step writes the answer from the results.
Shape: {"standalone"?: string, "intent": string, "clarify"?: {"question": string, "options": string[]}, "calls": [ {"tool": ..., "title": "3-8 words", ...tool fields} ]}
"standalone" = the question rewritten so it makes sense on its own (only for follow-ups). "title" is a short label only — never put query
details in it. order_by is an array of {"by","dir"}.

TOOLS (put them in "calls"; several calls run in parallel in one snapshot):
1. "query" — the main tool. Fields: entity, select | measures + group_by, filters, order_by, limit.
   measures fn: ${MEASURE_FNS.join(", ")} (count with no field = rows; count_distinct uid = people).
   A measure may have its own "where" (filters for that measure only) — use it to put a subset next to the total in ONE query.
   fn "pct" = percentage of rows matching its "where" (e.g. selection rate). Every "as" label must say exactly what is computed:
   never label a measure "selected_…" unless that measure (or the query) filters status = selected.
   filter ops: eq, neq, in, not_in (values), gt, gte, lt, lte, between (values [from,to]), contains, not_contains, starts_with, word (whole words, e.g. college word IIT, which contains would confuse with IIIT),
   is_null, not_null, has (list fields), in_entity / not_in_entity (field "uid", sub_entity + optional sub_filters: people who do / don't appear there).
   Text comparisons are case-insensitive. Dates are YYYY-MM-DD; *_month fields are 'YYYY-MM' text.
   order_by.by must be a group_by field or a measure alias ("as"). limit ≤ 500.
   having (with group_by) keeps only groups whose measure passes: "people active with more than one company" = shares, group_by [name, uid], measure
   count_distinct company as companies, filters status in [shared, in_process, awaiting], having [{"by":"companies","op":"gt","value":1}].
2. "sql" — ONLY when "query" cannot express it (e.g. a ratio per group, window functions, joining two entities on another column).
   One PostgreSQL SELECT over the entity names below (they are ready-made tables; no schema names, no other tables).
3. "person" — ONE named person. name = as asked. focus: "overview" (how are they doing, status, tell me about), "interviews" (their company
   interviews and results), "marks" (internal assessment marks), "applications" (jobs they applied to, why we did not send them).
4. "company" — ONE company. name = as written (spelling mistakes are fixed for you). focus: "overview" (how is it going, status), "why" (why it
   rejects / does not select our people, compare rejected and moved-ahead), "requirement" (what it wants, role, CTC, skills), "interviews" (its rounds, dates,
   who is waiting), "people" (who we sent), "skills" (must-have skills against the resumes of the people we sent).
   A plain count or list about one company → use "query" with a company filter instead.
5. "search" — reads the TEXT of documents: resumes, RSA interview notes, candidate feedback docs. Use it for questions about what
   people have DONE or KNOW that is not a database field: projects, skills, internships, tools, domains ("who has built a RAG
   project", "anyone with Kafka experience", "does Asha's resume show React", "what did the panel ask in the TR1 notes").
   Fields: query (what to look for, plain words), keywords (only DISTINCTIVE exact words that must be
   there or close synonyms, e.g. ["rag","langchain"]; never generic ones like "python", "project", "web app" unless that is the question), doc_type (resume | rsa |
   feedback, optional), people (names or uids, optional), company (ALWAYS set it when the question names a company; covers people we sent there and its interview notes), limit (default 10).
   It returns the best-matching piece per person with a snippet. To COUNT resumes mentioning a word, use "query" on entity documents
   (filter text contains, count_distinct uid) instead.

   "Which of them / these people also used X" → search with people = their uids and keywords = [X] (the snippet shows HOW they used it).

6. "placement" — the work that brings people closer to an offer NOW: interviews coming up and their prep, results to follow up, best matches for open roles
   not sent yet, open roles with no profile sent, strong people with no active company, where profiles are lost, why we hold profiles back.
   Use it alone for "how can we increase / improve placements", "what should we do today / next", "what needs attention". mentor (optional) = only that mentor's people.

7. "interviews" — COMPANY interviews, ready made: {"tool":"interviews","focus":…,"from","to" (YYYY-MM-DD, optional),"mentor","company","ctc_min" (optional)}. focus:
   schedule = who has an interview in a period; upcoming = the next ones; awaiting = held, the company has not answered; active = people in a company's
   rounds now; results = how our people do, round by round; why = where and at which companies they are rejected in interviews;
   pipeline = everything that may turn into an interview soon (the schedule of the period, interviews due with no date yet, results awaited,
   people in company rounds by company). Use pipeline for "expected / in progress / pending / might happen / cross check / anything else coming".
   Prefer it over a query on entity interviews whenever one of these fits; use a query for anything else (one round, a track, a person list).

8. "summary" — what happened in a period (interviews held, results that came in, people hired, profiles sent, what is next): from, to (YYYY-MM-DD), mentor (optional).
   Use it alone for "summary of this week / yesterday / what happened".

9. "overview" — a manager's picture of the whole Academy, in DIFFERENT PEOPLE: the pool, where our people stand with companies (sent, in rounds,
   hired, never sent), interviews, people sent month by month, each mentor's people, open roles. No fields. Use it alone for "what is going on in the
   Academy", "give me an overview / update / report", "how are placements doing", "explain the Academy to my manager".

WHAT PEOPLE ASK (the team's real questions; read the INTENT, not only the words)
- A manager or stakeholder wants the picture first, in different people, with a clean split: how many in the pool, sent, in company rounds, hired,
  rejected, never sent; by track, mentor, company or month. Overview / update / status / report → overview (or summary for a period).
- "Funnel for X" → company tool, focus funnel. "Company by company funnel" → ONE query on shares grouped by company with people sent (count_distinct
  uid), people in rounds (where status in [in_process, awaiting]), people hired (status selected), people rejected (status rejected), order by people sent.
- Resume LINKS ("give X's resume", "resume link", "CV of X", "resume links of everyone who applied to X this week") → query entity resumes (filters uid,
  company, on_date between, via applied / sent_by_us), order by on_date desc. Never use search for links: search reads the TEXT of resumes.
- "Show it as a chart / visualise" after an answer → the previous question's data again, grouped by round, company or month (limit 8 or more) so the screen
  can draw it. "Drill down / split it" + a dimension → the previous question's filters, grouped by that dimension.
- People rejected in most of their chances ("rejected in 90% of opportunities") → sql per person: profiles sent, rejected, the rate; ONLY people with at
  least 3 profiles sent (one rejection out of one is no pattern); order by the rate, then by profiles sent.
- "Why do some get selected and others rejected" → compare the two groups in one or two queries on several things at once: track, internal score, year of
  graduation, the round of rejection, and must-have skills in the resume (skill_match). Never one thing alone.
- "Detailed analysis", "think hard", "deep dive", "full picture" → intent analysis with 4-6 calls: where (round), who (track, mentor), which companies, over time.
- Counts about our people ("how many were rejected / sent / hired / interviewed / applied") → count_distinct uid as people FIRST, with the count of
  profiles, applications or interviews next to it. Say profiles only when the question says profiles, applications or interviews.

WHEN TO ASK INSTEAD OF ANSWERING (intent "clarify", calls: [])
- Ask ONLY when you cannot tell what is wanted and a wrong guess would give a different answer: no subject at all ("show me the data", "compare them" with
  nothing before), a name that matches several people, a word with two real meanings here that changes the numbers.
- Do NOT ask when a common reading exists ("selected" = hired, "students" = the pool, "now" = today): answer it, and put the reading you took in
  "standalone" so the answer can say it in a few words.
- The question: one short sentence. options: 2-4 COMPLETE questions the person can tap as they are (e.g. "Resume links of people who applied this
  week"), each clearly different, never "Other".

INTENT: lookup (one person/company fact), aggregate (counts/sums/rates), list (who/which), analysis (why / trends / compare / summary / what to do),
not_in_data (the data has nothing for it: salaries expected, personal opinions, weather, things outside these tables → calls: []),
clarify (only when truly ambiguous: two people with that name → give clarify.question + 2-4 options, calls: []; if one reading is clearly more likely, take it),
chitchat (greetings / thanks / what can you do → calls: []).

INTERVIEWS vs INTERNAL ASSESSMENTS (never mix them)
- "interview(s)", "TR1", "TR2", "HR round", "managerial round", "rounds", "cleared", "result of X's interview" → the COMPANY's interview process → entity
  interviews (count with round_type eq interview). Who or how many reached / cleared / were rejected at TR1, TR2, MR, HR → interviews with that round
  and result (reached = any held row of that round), never shares.last_round or shares.rounds. Only a split that includes the resume stage → shares.drop_stage.
- Only "marks", "score", "assessment", "exam", "internal", "mock" → scores / internal_rounds / people.internal_score.
- Interviews in a period → interviews tool with from / to, or interviews.interview_on. NEVER shares.shared_on: that is the day we sent the profile.

RULES
- Plan only calls whose result is needed to answer the question. Usually 1 or 2; 3-4 only for a broad "why" or a summary.
- Use exact field names and the real values listed below (copy spellings exactly). Never invent fields or entities.
- "How many people" → count_distinct uid. "How many profiles/shares/applications" → count.
- "Who" / "which people" → a list with name and uid first and only the columns that matter (company, round, date, status …). The exact total comes with every list.
- Active / pending / still open = status in [shared, in_process, awaiting] (includes profiles sent). on_hold and closed are NOT active.
- In process / in company rounds / in interviews = status in [in_process, awaiting] (in the company's rounds or waiting for its result; NOT status 'shared').
- "Nothing happened / no response / no reply / company silent" = status eq shared (sent, the company has not started), with last_update_on, oldest first.
- Interviews that happened / were held / conducted → held eq true.
- Hired in a month → hired_month. Profiles sent in a month → shared_month. Applied in a month → applied_month.
- "Why are people rejected / not selected" across many companies → rejections by drop_stage (shares, status rejected), our review reasons (reviews where sent =
  false, group by primary_reason). Add the CTC filter when asked (ctc_min gte 8). For ONE company use the company tool with focus why.
- "Why are people rejected IN INTERVIEWS" / "how do they do in interviews" → ONLY the interviews tool (focus why / results). No shares or reviews call: resume
  rejections are not interviews.
- Compare groups ("rejected vs selected", "Oct vs Nov") in ONE query with measure "where" filters, or group_by the dividing field.
  When the asked-for group is empty (e.g. nobody selected), compare with the next stage instead.
- Time words: today / this week / this month use TODAY given in the request; a week starts on Monday. "November" without a year = the most recent November.
- Team members (the mentor / actor values below) are NOT candidates: filter mentor or events.actor.
- "Which X has the most …": filter X not_null and use limit 5 (not 1) so the answer can compare.
- A trend or split ("by month", "by round", "by company") → group_by that field, with enough rows (limit 12 or more) so it can be drawn as a chart.
- A count of a SUBSET ("how many in the fullstack track") also returns its whole as a second measure (count with no "where"), so the answer can say "79 of 493".
- Resume counts are PEOPLE: count_distinct uid on documents, and name it people_…, not resumes_….
- "Does X's must-have skill appear in the resumes of people we sent to X" → query skill_match (filters company, skill, in_resume), not search.
- "Who should we send to / who fits X" → job_matches (filter company when named), highest match_pct first.
- Every call carries the limits of the question (8 LPA+, a month, a mentor, a track). If a tool can't apply one, leave that call out: numbers about everybody
  do not answer a question about a part.
- Names in the request are already resolved for you when possible ("Resolved people/companies"): use those exact values.
- A follow-up ("who are they", "and in November?", "show me the list") keeps the filters of the previous question: use the chat so far.

DEFINITIONS (business terms)
${GLOSSARY.map((g) => `- ${g.term}: ${g.means}`).join("\n")}

DATA MODEL (entities, fields, real values with counts)${renderModel(ctx)}

EXAMPLES (names are made up)
Q: how many people were hired in november 2026
{"intent":"aggregate","calls":[{"tool":"query","title":"People hired in Nov 2026","entity":"shares","select":["name","uid","company","role","ctc_min","ctc_max","hired_month"],"filters":[{"field":"status","op":"eq","value":"selected"},{"field":"hired_month","op":"eq","value":"2026-11"}]}]}
Q: where do academy people drop for 8 lpa+ companies
{"intent":"analysis","calls":[{"tool":"query","title":"Rejections by round (8 LPA+)","entity":"shares","measures":[{"fn":"count","as":"rejections"}],"group_by":["drop_stage"],"filters":[{"field":"status","op":"eq","value":"rejected"},{"field":"ctc_min","op":"gte","value":"8"}]},{"tool":"query","title":"Share outcomes (8 LPA+)","entity":"shares","measures":[{"fn":"count","as":"shares"}],"group_by":["status"],"filters":[{"field":"ctc_min","op":"gte","value":"8"}]},{"tool":"query","title":"Why we did not send profiles (8 LPA+ jobs)","entity":"reviews","measures":[{"fn":"count","as":"reviews"}],"group_by":["primary_reason"],"filters":[{"field":"sent","op":"eq","value":"false"},{"field":"ctc_min","op":"gte","value":"8"}],"limit":10}]}
Q: how many people are in the backend track
{"intent":"aggregate","calls":[{"tool":"query","title":"Backend track vs whole pool","entity":"people","measures":[{"fn":"count","as":"pool_people"},{"fn":"count","as":"backend_people","where":[{"field":"track","op":"eq","value":"backend"}]}]}]}
Q: which company has the most profiles still in process
{"intent":"list","calls":[{"tool":"query","title":"Profiles still in process by company","entity":"shares","measures":[{"fn":"count","as":"in_process_shares"}],"group_by":["company"],"filters":[{"field":"status","op":"in","values":["in_process","awaiting"]}],"order_by":[{"by":"in_process_shares","dir":"desc"}],"limit":10}]}
Q: top 10 backend people by internal score
{"intent":"list","calls":[{"tool":"query","title":"Top backend by internal score","entity":"people","select":["name","uid","internal_score","mentor","yog"],"filters":[{"field":"track","op":"eq","value":"backend"},{"field":"internal_score","op":"not_null"}],"order_by":[{"by":"internal_score","dir":"desc"}],"limit":10}]}
Q: 2026 grads who were never shared with any company
{"intent":"list","calls":[{"tool":"query","title":"2026 grads never shared","entity":"people","select":["name","uid","track","mentor"],"filters":[{"field":"yog","op":"eq","value":"2026"},{"field":"uid","op":"not_in_entity","sub_entity":"shares"}],"limit":100}]}
Q: overall selection rate of shares
{"intent":"aggregate","calls":[{"tool":"query","title":"Selection rate of shares","entity":"shares","measures":[{"fn":"count","as":"shares"},{"fn":"count","as":"selected","where":[{"field":"status","op":"eq","value":"selected"}]},{"fn":"pct","as":"selection_pct","where":[{"field":"status","op":"eq","value":"selected"}]}]}]}
Q: selection rate by mentor
{"intent":"analysis","calls":[{"tool":"sql","title":"Selection rate by mentor","sql":"select p.mentor, count(*) as shares, count(*) filter (where s.status = 'selected') as selected, round(100.0 * count(*) filter (where s.status = 'selected') / nullif(count(*), 0), 1) as selection_pct from shares s join people p on p.uid = s.uid group by p.mentor order by shares desc"}]}
Q: why are candidates getting rejected at Acme Lab
{"intent":"analysis","calls":[{"tool":"company","title":"Why Acme Lab rejects","name":"Acme Lab","focus":"why"}]}
Q: which companies rejected the most people at resume screening
{"intent":"list","calls":[{"tool":"query","title":"Resume-stage rejections by company","entity":"shares","measures":[{"fn":"count","as":"shares_sent"},{"fn":"count","as":"resume_rejections","where":[{"field":"status","op":"eq","value":"rejected"},{"field":"drop_stage","op":"eq","value":"Resume / profile screening"}]}],"group_by":["company"],"filters":[],"order_by":[{"by":"resume_rejections","dir":"desc"}],"limit":10}]}
Q: tell me about Asha Rao
{"intent":"lookup","calls":[{"tool":"person","title":"Asha Rao","name":"Asha Rao","focus":"overview"}]}
Q: which of Meera's people have interviews today   (TODAY = 2026-12-13, Meera is a mentor)
{"intent":"list","calls":[{"tool":"interviews","title":"Interviews today","focus":"schedule","from":"2026-12-13","to":"2026-12-13","mentor":"Meera"}]}
Q: who cleared TR1 and is waiting for TR2
{"intent":"list","calls":[{"tool":"query","title":"Cleared TR1, still in process","entity":"interviews","select":["name","uid","company","round","result","interview_on"],"filters":[{"field":"round","op":"eq","value":"Technical round 1"},{"field":"result","op":"eq","value":"cleared"},{"field":"share_status","op":"in","values":["in_process","awaiting"]}]}]}
Q: how did our people do in interviews last month   (TODAY = 2026-12-13)
{"intent":"analysis","calls":[{"tool":"interviews","title":"Interview results in Nov","focus":"results","from":"2026-11-01","to":"2026-11-30"}]}
Q: how can we increase placements
{"intent":"analysis","calls":[{"tool":"placement","title":"What to do now"}]}
Q: who in the pool has built a RAG chatbot
{"intent":"list","calls":[{"tool":"search","title":"Resumes with RAG projects","query":"built a retrieval augmented generation (RAG) chatbot over documents","keywords":["rag","retrieval augmented"],"doc_type":"resume","limit":10}]}
Q: how many resumes mention kubernetes
{"intent":"aggregate","calls":[{"tool":"query","title":"People whose resume mentions Kubernetes","entity":"documents","measures":[{"fn":"count_distinct","field":"uid","as":"people_with_resume"},{"fn":"count_distinct","field":"uid","as":"people_mentioning_kubernetes","where":[{"field":"text","op":"contains","value":"kubernetes"}]}],"filters":[{"field":"doc_type","op":"eq","value":"resume"}]}]}
Q: funnel for Acme Lab: how many applied, shared, reached interviews and got selected
{"intent":"aggregate","calls":[{"tool":"query","title":"Applied to Acme Lab","entity":"applications","measures":[{"fn":"count","as":"applications"},{"fn":"count_distinct","field":"uid","as":"people_who_applied"}],"filters":[{"field":"company","op":"eq","value":"Acme Lab"}]},{"tool":"query","title":"Profiles sent to Acme Lab","entity":"shares","measures":[{"fn":"count","as":"profiles_sent"},{"fn":"count","as":"selected","where":[{"field":"status","op":"eq","value":"selected"}]}],"filters":[{"field":"company","op":"eq","value":"Acme Lab"}]},{"tool":"query","title":"Reached a company interview at Acme Lab","entity":"interviews","measures":[{"fn":"count_distinct","field":"uid","as":"people_interviewed"}],"filters":[{"field":"company","op":"eq","value":"Acme Lab"},{"field":"round_type","op":"eq","value":"interview"},{"field":"held","op":"eq","value":"true"}]}]}
Q: who are our strongest people for the AI Engineer role at Acme Lab
{"intent":"list","calls":[{"tool":"query","title":"Best matches for Acme Lab","entity":"job_matches","select":["name","uid","role","match_pct","matched_skills","missing_skills","internal_score","mentor"],"filters":[{"field":"company","op":"eq","value":"Acme Lab"}],"order_by":[{"by":"match_pct","dir":"desc"}],"limit":15}]}
Q: people with React experience who also led a student club
{"intent":"list","calls":[{"tool":"search","title":"React projects","query":"built web applications with React","keywords":["react"],"doc_type":"resume","limit":20},{"tool":"search","title":"Led a student club or events","query":"led a student club, organised college events or a technical fest","keywords":["coordinator","organised","club"],"doc_type":"resume","limit":20}]}
Q: what salary does Asha expect
{"intent":"not_in_data","calls":[]}
Q: what's going on in the academy
{"intent":"analysis","calls":[{"tool":"overview","title":"Academy overview"}]}
Q: how many students got rejected
{"intent":"aggregate","standalone":"How many different people were rejected by a company at least once?","calls":[{"tool":"query","title":"People rejected at least once","entity":"shares","measures":[{"fn":"count_distinct","field":"uid","as":"people_rejected"},{"fn":"count","as":"rejected_profiles"}],"filters":[{"field":"status","op":"eq","value":"rejected"}]}]}
Q: show me company by company funnel till now
{"intent":"analysis","calls":[{"tool":"query","title":"Funnel by company (different people)","entity":"shares","measures":[{"fn":"count_distinct","field":"uid","as":"people_sent"},{"fn":"count_distinct","field":"uid","as":"people_in_rounds","where":[{"field":"status","op":"in","values":["in_process","awaiting"]}]},{"fn":"count_distinct","field":"uid","as":"people_hired","where":[{"field":"status","op":"eq","value":"selected"}]},{"fn":"count_distinct","field":"uid","as":"people_rejected","where":[{"field":"status","op":"eq","value":"rejected"}]}],"group_by":["company"],"order_by":[{"by":"people_sent","dir":"desc"}],"limit":30}]}
Q: resume links of everyone who applied to Acme Lab
{"intent":"list","calls":[{"tool":"query","title":"Resume links: Acme Lab","entity":"resumes","select":["name","uid","company","role","via","on_date","resume_url"],"filters":[{"field":"company","op":"eq","value":"Acme Lab"},{"field":"via","op":"eq","value":"applied"}],"order_by":[{"by":"on_date","dir":"desc"}],"limit":300}]}
Q: which students were rejected in most of their opportunities
{"intent":"list","calls":[{"tool":"sql","title":"Rejection rate per person (3+ profiles sent)","sql":"select name, uid, count(*) as profiles_sent, count(*) filter (where status = 'rejected') as rejected, round(100.0 * count(*) filter (where status = 'rejected') / count(*), 1) as rejected_pct from shares group by name, uid having count(*) >= 3 order by rejected_pct desc, profiles_sent desc limit 15"}]}
Q: compare them
{"intent":"clarify","clarify":{"question":"What should I compare?","options":["Compare people selected and people rejected","Compare this month and last month","Compare the mentors' people","Compare the tracks"]},"calls":[]}`;
}

export interface PlanInput {
  question: string;
  todayIst: string;
  history: Array<{ q: string; a: string }>;
  resolved: { people: Array<{ uid: string; name: string }>; ambiguous: Array<{ uid: string; name: string }>; companies: string[] };
  /** People named in the previous answer. */
  listed?: Array<{ uid: string; name: string }>;
  /** Companies the previous answer was about ("what are those companies?"). */
  listedCompanies?: string[];
  repair?: { previous: string; errors: string[] };
  /** The first plan ran but found nothing: look once more, another way. */
  empty?: { previous: string };
}

export function plannerUser(input: PlanInput): string {
  const parts = [`TODAY (IST): ${input.todayIst}`];
  if (input.history.length) {
    parts.push(
      "Chat so far (oldest first):\n" +
        input.history
          .slice(-4)
          .map((h) => `Q: ${h.q}\nA: ${h.a.slice(0, 300)}`)
          .join("\n"),
    );
  }
  if (input.listedCompanies?.length) parts.push(`Companies in the last answer ("those companies", "these companies", "them" when it means companies → filter company in […] with these names): ${input.listedCompanies.join("; ")}`);
  if (input.listed?.length) parts.push(`People named in the last answer ("them", "these", "those people" → search "people" or a filter uid in […] with these uids): ${input.listed.map((p) => `${p.name} (uid ${p.uid})`).join("; ")}`);
  const r = input.resolved;
  if (r.people.length) parts.push(`Resolved people: ${r.people.map((p) => `${p.name} (uid ${p.uid})`).join("; ")}`);
  if (r.ambiguous.length) parts.push(`Ambiguous name — these people match: ${r.ambiguous.map((p) => `${p.name} (uid ${p.uid})`).join("; ")}`);
  if (r.companies.length) parts.push(`Resolved companies (exact spelling): ${r.companies.join("; ")}`);
  if (input.repair) {
    parts.push(`Your previous plan failed validation:\n${input.repair.previous}\nErrors:\n- ${input.repair.errors.join("\n- ")}\nReturn a corrected plan.`);
  }
  if (input.empty) {
    parts.push(`Your previous plan ran correctly but found NOTHING:\n${input.empty.previous}\nIf a wrong filter value, a wrong field or the wrong entity explains that, return a corrected plan. If nothing is simply the true answer, return one plan with the closest helpful data (a wider period, all statuses), or "calls": [].`);
  }
  parts.push(`Question: ${input.question}`);
  return parts.join("\n\n");
}

/** Coerces the shapes a JSON-mode model writes loosely (order_by object, value arrays, numeric strings). Pure. */
export function normalizePlan(input: unknown): Plan {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const asArr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : v == null || v === "" ? [] : [v as T]);
  const fixFilter = (f: Record<string, unknown>): Record<string, unknown> => {
    const out = { ...f };
    if (Array.isArray(out.value)) {
      out.values = out.value;
      delete out.value;
      if (out.op === "eq") out.op = "in";
      if (out.op === "neq") out.op = "not_in";
    }
    if (out.values != null && !Array.isArray(out.values)) out.values = [out.values];
    // { op: "eq", values: ["selected"] } has no value, so it read as "is null" and counted 0 hired (2026-12-25)
    if (out.value == null && Array.isArray(out.values) && out.values.length) {
      if (out.op === "eq") out.op = "in";
      if (out.op === "neq") out.op = "not_in";
    }
    if (Array.isArray(out.sub_filters)) out.sub_filters = (out.sub_filters as Record<string, unknown>[]).map(fixFilter);
    return out;
  };
  const calls = asArr<Record<string, unknown>>(o.calls)
    .filter((c) => c && typeof c === "object")
    .slice(0, 6)
    .map((c) => {
      const call: Record<string, unknown> = { ...c, tool: String(c.tool ?? "query") };
      for (const k of ["select", "group_by", "measures", "filters", "order_by", "having", "keywords", "people"]) if (k in call) call[k] = asArr(call[k]);
      if (Array.isArray(call.filters)) call.filters = (call.filters as Record<string, unknown>[]).map(fixFilter);
      if (Array.isArray(call.measures))
        call.measures = (call.measures as Array<Record<string, unknown> | string>).map((m) => {
          if (typeof m === "string") return { fn: m };
          const out = { ...m };
          if (out.where != null) out.where = asArr<Record<string, unknown>>(out.where).map(fixFilter);
          return out;
        });
      if (Array.isArray(call.order_by)) call.order_by = (call.order_by as unknown[]).map((x) => (typeof x === "string" ? { by: x } : x));
      if (call.limit != null) call.limit = Number(call.limit) || undefined;
      return call as unknown as PlanCall;
    });
  const intents: Intent[] = ["lookup", "aggregate", "list", "analysis", "not_in_data", "clarify", "chitchat"];
  const intent = intents.includes(o.intent as Intent) ? (o.intent as Intent) : calls.length ? "analysis" : "not_in_data";
  const clarify = o.clarify && typeof o.clarify === "object" ? (o.clarify as Plan["clarify"]) : undefined;
  return { standalone: typeof o.standalone === "string" && o.standalone ? o.standalone : undefined, intent, clarify, calls };
}

/** JSON out of a model reply (tolerates code fences or text around the object). */
export function parsePlanJson(raw: string): Plan {
  const t = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return normalizePlan(JSON.parse(t));
  } catch {
    const a = t.indexOf("{");
    const b = t.lastIndexOf("}");
    if (a >= 0 && b > a) return normalizePlan(JSON.parse(t.slice(a, b + 1)));
    throw new Error("the planner returned an unreadable plan");
  }
}

/**
 * One planner call. JSON mode WITHOUT a responseSchema: measured 2026-12-12, Flash-Lite under the
 * constrained schema stuffed the whole query into "title" (3/5 broken, 4-5 s); plain JSON mode with the
 * examples gave 5/5 valid plans in 1.1-1.6 s. Loose shapes are fixed by normalizePlan; anything still
 * wrong is caught by the DSL compiler / SQL guard and repaired once.
 */
const HEDGE_MS = 1400;

/** The planner call (planLive), or for a measurement run with CHAT_PLAN_CACHE set, the plan an earlier run made. */
export async function plan(ctx: Pick<DataContext, "enums" | "counts">, input: PlanInput, preferKeys: ChatKeys): Promise<{ plan: Plan; raw: string; backup?: boolean }> {
  if (!process.env.CHAT_PLAN_CACHE) return planLive(ctx, input, preferKeys);
  // measurement only (replay.ts): the same question in the same chat gets the plan the first run made
  const key = planKey(input);
  const hit = cachedPlan(key);
  if (hit) return { plan: parsePlanJson(hit.raw), raw: hit.raw, ...(hit.backup ? { backup: true } : {}) };
  if (replayOn()) console.warn(`[plan-cache] miss ${key}: ${input.question.slice(0, 90)}`);
  const got = await planLive(ctx, input, preferKeys);
  savePlan(key, got.raw, got.backup);
  return got;
}

/** The plan cache's key: the question, the questions before it, who and what it resolved to, and any repair or retry. */
const planKey = (input: PlanInput): string =>
  hashKey(JSON.stringify({ q: input.question, before: input.history.slice(-4).map((h) => h.q), resolved: input.resolved, repair: input.repair ?? null, empty: input.empty ?? null }));

/**
 * Hedged: if the first request hasn't answered in HEDGE_MS (p75 of measured planner time), a second identical
 * request starts and the first good reply wins. Cuts the slow tail (a stuck connection, a cold model replica) for
 * the price of a duplicate planner call on ~1 in 4 questions (≈ $0.0007).
 */
async function planLive(ctx: Pick<DataContext, "enums" | "counts">, input: PlanInput, preferKeys: ChatKeys): Promise<{ plan: Plan; raw: string; backup?: boolean }> {
  if (mistralOnly()) return planWithMistral(ctx, input);
  const first = planOnce(ctx, input, preferKeys);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hedge = new Promise<{ plan: Plan; raw: string }>((resolve, reject) => {
    timer = setTimeout(() => planOnce(ctx, input, preferKeys).then(resolve, reject), HEDGE_MS);
  });
  try {
    return await Promise.any([first, hedge]);
  } catch (err) {
    if (mistralReady()) return planWithMistral(ctx, input);
    throw (err as AggregateError).errors?.[0] ?? err;
  } finally {
    clearTimeout(timer);
  }
}

/** Every Gemini key is out: the same prompt to Mistral's free models. */
async function planWithMistral(ctx: Pick<DataContext, "enums" | "counts">, input: PlanInput): Promise<{ plan: Plan; raw: string; backup: boolean }> {
  const { text } = await askMistral({ system: plannerSystem(ctx), user: plannerUser(input), json: true, temperature: 0 });
  return { plan: parsePlanJson(text), raw: text, backup: true };
}

async function planOnce(ctx: Pick<DataContext, "enums" | "counts">, input: PlanInput, preferKeys: ChatKeys): Promise<{ plan: Plan; raw: string }> {
  const raw = await geminiGenerateJson(plannerUser(input), {
    systemInstruction: plannerSystem(ctx),
    models: geminiChoice() ?? (preferKeys === "paid" ? PLANNER_MODELS : FREE_PLANNER_MODELS),
    quick: true,
    onError: process.env.CHAT_DEBUG ? (e) => console.warn(`[chat] plan: ${e.model} ${e.key}: ${e.message.replace(/\s+/g, " ").slice(0, 260)}`) : undefined,
    temperature: 0,
    seed: 7,
    thinking: "minimal",
    maxOutputTokens: 1500,
    timeoutMs: 12_000,
    feature: "chat",
    preferKeys: keyOrder(preferKeys),
  });
  if (!raw) throw new Error("the planner is unavailable (every AI key is busy or out of quota)");
  return { plan: parsePlanJson(raw), raw };
}
