/**
 * "Ask the pool" — the deterministic tools: the facts about ONE person, ONE company, or the placement work to do now,
 * as fixed DSL queries (no model writes this SQL). They run in the same single round trip as the other queries.
 *
 * Each tool takes a FOCUS, so an answer carries only what the question is about: "how many marks did Asha get" doesn't
 * bring her applications, and "what does Acme want" doesn't bring Acme's rejections.
 */
import { compileQuery, DslError, type Compiled, type Filter, type QuerySpec } from "./dsl";
import { istDay } from "@/lib/llm/usage";
import { jobsOnce } from "./recipes";
import { guardSql } from "./sql-guard";
import { plainDate } from "./words";

export interface ToolQuery {
  title: string;
  /** Supporting numbers: read by the writer, not drawn. */
  noChart?: boolean;
  /** Left out of the evidence when it finds nothing. */
  optional?: boolean;
  spec: QuerySpec;
}
/**
 * A tool query the DSL has no words for, as read-only SQL over the entities; it passes the same guard as the planner's own SQL.
 * 2026-12-27: the CRPs master's roles must be counted each job once across months (a group by the job and its latest month's
 * state), so "Open roles now" said 64 for 62 jobs and listed a job twice when two months listed it.
 */
export interface SqlToolQuery {
  title: string;
  noChart?: boolean;
  optional?: boolean;
  sql: string;
  /** One plain line for "How I got this". */
  describe: string;
}
export type AnyToolQuery = ToolQuery | SqlToolQuery;

/** A tool query compiled: the DSL's own SQL, or the guarded SQL with the entities it reads (a refusal is a DslError). */
export function compileAny(q: AnyToolQuery): Compiled {
  if (!("sql" in q)) return compileQuery(q.spec);
  const g = guardSql(q.sql);
  if (!g.ok) throw new DslError(`${q.title}: ${g.error ?? "SQL refused"}`);
  return { sql: g.sql, entities: g.entities, columns: [], describe: q.describe, additive: [] };
}

/** Title start of the block that says how many interviews a period may be missing (the writer gets a reminder for it). */
export const UNDATED = "Company interviews with a result but no date";
/**
 * About 4 in 10 interviews come from a company sheet only: their result is known, their day is not. Counting a month by date alone
 * said "11 in November" when up to 27 more could belong to it (2026-12-13). These are the ones that can: sent before the period
 * ended, last changed after it began.
 */
export function undatedQuery(from: string, to: string | undefined, who: Filter[], results: string[] = UNDATED_RESULTS): ToolQuery {
  // only the result the question asked for: "how many cleared TR1 in December" counted rejections and waits as maybe-December
  // too ("8 more", 3 of them TR1 clears; 2026-12-26 review)
  const asked = results.filter((r) => UNDATED_RESULTS.includes(r));
  const which = asked.length && asked.length < UNDATED_RESULTS.length ? ` (${asked.map((r) => r.replace(/_/g, " ").replace("result awaited", "waiting for the result")).join(" or ")} only)` : "";
  return {
    title: `${UNDATED}${which} in our schedule: some may also be ${from === to ? `from ${plainDate(from)}` : `from ${plainDate(from)}${to ? ` to ${plainDate(to)}` : " on"}`}`,
    noChart: true,
    optional: true,
    spec: {
      entity: "interviews",
      measures: [{ fn: "count", as: "interviews_without_a_date" }],
      group_by: ["company"],
      filters: [...who, { field: "round_type", op: "eq", value: "interview" }, { field: "interview_on", op: "is_null" }, { field: "result", op: "in", values: asked.length ? asked : UNDATED_RESULTS }, { field: "last_update_on", op: "gte", value: from }, ...(to ? [{ field: "shared_on", op: "lte" as const, value: to }] : [])],
    },
  };
}
/** The results a round can have with no day in our schedule (a result read from the company sheet). */
export const UNDATED_RESULTS = ["cleared", "rejected", "result_awaited"];
/** A company round still open: lined up with a date, due with no date yet, or held and waiting for the company's answer. */
export const OPEN_RESULTS = ["upcoming", "to_be_scheduled", "result_awaited"];

const ACTIVE = ["shared", "in_process", "awaiting"];

// record = where their profiles stand (status, sent to, hired, rejected): picked by the router only, not offered to the planner
export type PersonFocus = "overview" | "record" | "interviews" | "marks" | "applications";
export const PERSON_FOCUS: PersonFocus[] = ["overview", "record", "interviews", "marks", "applications"];

export function personQueries(uid: string, focus: PersonFocus = "overview"): ToolQuery[] {
  const byUid = [{ field: "uid", op: "eq" as const, value: uid }];
  const profile: ToolQuery = { title: "Profile", spec: { entity: "people", select: ["name", "uid", "yog", "college", "specialization", "location", "track", "mentor", "priority", "tech_stack", "job_eligibility", "pool_standing", "internal_score"], filters: byUid, limit: 1 } };
  // latest change first: "X update" starts with what changed last (2026-12-25: a rejection 3 days earlier was left out)
  const shares: ToolQuery = { title: "Companies we sent the profile to, and where it stands now (latest change first)", spec: { entity: "shares", select: ["company", "role", "status", "drop_stage", "shared_on", "last_update_on", "outcome_on", "hired_month", "ctc_min", "ctc_max"], filters: byUid, order_by: [{ by: "last_update_on", dir: "desc" }, { by: "shared_on", dir: "desc" }], limit: 50 } };
  const interviews: ToolQuery = { title: "Company interviews, round by round", spec: { entity: "interviews", select: ["company", "round", "round_type", "result", "interview_on", "interview_time", "prep", "share_status"], filters: byUid, order_by: [{ by: "interview_on", dir: "desc" }], limit: 40 } };
  // 2026-12-26 (n086, n088, n089): the person's whole record in one row and by company, so the code-written first line says
  // "23 profiles to 18 companies: 11 rejected, 7 on hold at 6 companies" from SQL (the writer said "7 companies on hold")
  const st = (value: string): Filter => ({ field: "status", op: "eq", value });
  const record: ToolQuery = {
    title: "Their profiles in all (company sheets)",
    noChart: true,
    spec: {
      entity: "shares",
      measures: [
        { fn: "count", as: "profiles_sent" },
        { fn: "count_distinct", field: "company", as: "companies" },
        { fn: "count", as: "hired", where: [st("selected")] },
        { fn: "count_distinct", field: "company", as: "companies_that_hired_them", where: [st("selected")] },
        { fn: "count", as: "rejected", where: [st("rejected")] },
        { fn: "count", as: "in_company_rounds", where: [{ field: "status", op: "in", values: ["in_process", "awaiting"] }] },
        { fn: "count", as: "sent_no_reply_yet", where: [st("shared")] },
        { fn: "count", as: "on_hold", where: [st("on_hold")] },
        { fn: "count_distinct", field: "company", as: "on_hold_companies", where: [st("on_hold")] },
        { fn: "count", as: "closed_before_a_result", where: [st("closed")] },
        { fn: "count", as: "no_show", where: [st("no_show")] },
      ],
      filters: byUid,
    },
  };
  // one row per outcome: the label "rejected" then holds 11 (the by-company rows hold 1 or 2 each, and the salary cells of the
  // shares list are numbers too), so "11 rejected" in the first line is not flagged as a wrong count (2026-12-26)
  const byStatus: ToolQuery = {
    title: "Their profiles by outcome",
    noChart: true,
    spec: { entity: "shares", measures: [{ fn: "count", as: "profiles" }, { fn: "count_distinct", field: "company", as: "companies" }], group_by: ["status"], filters: byUid, order_by: [{ by: "profiles", dir: "desc" }] },
  };
  const byCompany: ToolQuery = {
    title: "Their profiles by company, and where each stands",
    noChart: true,
    spec: { entity: "shares", measures: [{ fn: "count", as: "profiles" }, { fn: "min", field: "shared_on", as: "first_sent_on" }, { fn: "max", field: "last_update_on", as: "last_sheet_update" }], group_by: ["status", "drop_stage", "company"], filters: byUid, order_by: [{ by: "last_sheet_update", dir: "desc" }], limit: 40 },
  };
  // "how many interviews did X clear (before getting hired)": counted, with the rounds at the company that hired them apart
  const isTalk: Filter = { field: "round_type", op: "eq", value: "interview" };
  const res = (value: string): Filter => ({ field: "result", op: "eq", value });
  const roundsCount: ToolQuery = {
    title: "Their company interview rounds, counted (online tests and assignments apart)",
    noChart: true,
    spec: {
      entity: "interviews",
      measures: [
        { fn: "count", as: "interview_rounds_cleared", where: [isTalk, res("cleared")] },
        { fn: "count", as: "interview_rounds_rejected", where: [isTalk, res("rejected")] },
        { fn: "count_distinct", field: "company", as: "companies_with_a_cleared_round", where: [isTalk, res("cleared")] },
        { fn: "count", as: "cleared_at_the_company_that_hired_them", where: [isTalk, res("cleared"), { field: "share_status", op: "eq", value: "selected" }] },
        { fn: "count", as: "open_interview_rounds", where: [isTalk, { field: "result", op: "in", values: OPEN_RESULTS }] },
        { fn: "count", as: "tests_and_assignments_cleared", where: [{ field: "round_type", op: "in", values: ["test", "assignment"] }, res("cleared")] },
        { fn: "count", as: "tests_and_assignments_rejected", where: [{ field: "round_type", op: "in", values: ["test", "assignment"] }, res("rejected")] },
      ],
      filters: byUid,
    },
  };
  const marks: ToolQuery = { title: "INTERNAL assessment marks (our own exams, not company interviews)", spec: { entity: "scores", select: ["assessment", "score", "max_score", "pct", "result", "taken_on"], filters: byUid, order_by: [{ by: "taken_on", dir: "desc" }], limit: 30 } };
  const mock: ToolQuery = { title: "INTERNAL mock rounds (our own, not company interviews)", spec: { entity: "internal_rounds", select: ["bucket", "round", "score", "status", "cleared"], filters: byUid, limit: 10 } };
  const appsByStage: ToolQuery = { title: "Applications by stage", spec: { entity: "applications", measures: [{ fn: "count", as: "applications" }], group_by: ["stage_group"], filters: byUid } };
  const apps: ToolQuery = { title: "Recent applications", spec: { entity: "applications", select: ["company", "role", "stage", "applied_on", "stage_read_on", "ctc_min"], filters: byUid, order_by: [{ by: "applied_on", dir: "desc" }], limit: 12 } };
  // empty ones are left out of "tell me about X" (2026-12-26: 12 blocks there now, with the record three added)
  const reasons: ToolQuery = { title: "Why we did not send this profile (our reviews)", optional: true, spec: { entity: "reviews", measures: [{ fn: "count", as: "reviews" }], group_by: ["primary_reason"], filters: [...byUid, { field: "sent", op: "eq", value: "false" }], limit: 8 } };
  const matches: ToolQuery = { title: "Open roles this person fits and was not sent for", optional: true, spec: { entity: "job_matches", select: ["company", "role", "match_pct", "missing_skills"], filters: byUid, order_by: [{ by: "match_pct", dir: "desc" }], limit: 5 } };
  const activity: ToolQuery = { title: "Latest mentor activity", optional: true, spec: { entity: "events", select: ["action", "value", "actor", "on_date"], filters: byUid, order_by: [{ by: "on_date", dir: "desc" }], limit: 6 } };
  switch (focus) {
    case "record":
      // "is X hired", "X's status", "where was X sent": the record alone, not the marks, mock rounds, applications and mentor
      // notes (2026-12-26 eval: 12 to 13 blocks for "is X hired?", where 7 answer it); their rounds counted, so the writer
      // makes no count of its own ("4 interviews, all rejected" with 2 cleared rounds in the same list)
      return [record, byStatus, byCompany, shares, interviews, roundsCount, profile];
    case "interviews":
      return [roundsCount, interviews, record, shares];
    case "marks":
      return [marks, mock, { title: "Profile", spec: { entity: "people", select: ["name", "uid", "track", "internal_score", "job_eligibility", "pool_standing"], filters: byUid, limit: 1 } }];
    case "applications":
      return [appsByStage, apps, reasons];
    default:
      return [record, byStatus, byCompany, profile, shares, interviews, marks, mock, appsByStage, reasons, matches, activity];
  }
}

export type CompanyFocus = "overview" | "why" | "requirement" | "interviews" | "people" | "funnel" | "skills";
export const COMPANY_FOCUS: CompanyFocus[] = ["overview", "why", "requirement", "interviews", "people", "funnel", "skills"];

/**
 * One company. overview = how it is going; why = explain its rejections (what they asked for, the funnel, rejected vs
 * moved-ahead profiles, skills, every written reason); requirement = what they want; interviews = rounds and dates;
 * people = who we sent; funnel = just the numbers (added to a plain count); skills = must-have skills against resumes.
 */
export function companyQueries(company: string, focus: CompanyFocus = "overview"): ToolQuery[] {
  const byCo: Filter[] = [{ field: "company", op: "eq", value: company }];
  const want: ToolQuery = {
    title: `${company}: what they asked for`,
    spec: { entity: "requirements", select: ["role", "state", "job_type", "crp_month", "openings", "ctc_text", "mandatory_tech", "optional_tech", "tech_stack", "company_brief", "interview_process"], filters: byCo, order_by: [{ by: "listed_on", dir: "desc" }], limit: 8 },
  };
  const overall: ToolQuery = {
    // shares holds the Academy assessed profiles only: the title says so, so "we sent 1" is not read as every product (2026-12-27)
    title: `${company}: Academy assessed profiles we sent (company sheets)`,
    spec: {
      entity: "shares",
      measures: [
        { fn: "count", as: "profiles_sent" },
        { fn: "count_distinct", field: "uid", as: "people" },
        { fn: "count", as: "selected", where: [{ field: "status", op: "eq", value: "selected" }] },
        { fn: "count", as: "rejected", where: [{ field: "status", op: "eq", value: "rejected" }] },
        { fn: "count", as: "still_active", where: [{ field: "status", op: "in", values: ACTIVE }] },
        // the still active ones split (2026-12-27): "7 still active" hid that 4 of them had no reply from the company at all
        { fn: "count", as: "in_company_rounds", where: [{ field: "status", op: "in", values: ["in_process", "awaiting"] }] },
        { fn: "count", as: "sent_no_reply_yet", where: [{ field: "status", op: "eq", value: "shared" }] },
        { fn: "count", as: "on_hold", where: [{ field: "status", op: "eq", value: "on_hold" }] },
        { fn: "count", as: "role_closed_without_result", where: [{ field: "status", op: "eq", value: "closed" }] },
        { fn: "count", as: "no_show", where: [{ field: "status", op: "eq", value: "no_show" }] },
      ],
      filters: byCo,
    },
  };
  const drops: ToolQuery = { title: `${company}: round where people were rejected`, spec: { entity: "shares", measures: [{ fn: "count", as: "rejections" }], group_by: ["drop_stage"], filters: [...byCo, { field: "status", op: "eq", value: "rejected" }] } };
  const people: ToolQuery = {
    title: `${company}: people we sent`,
    spec: { entity: "shares", select: ["name", "uid", "role", "status", "drop_stage", "track", "internal_score", "yog", "person_tech_stack", "shared_on", "last_update_on"], filters: byCo, order_by: [{ by: "shared_on", dir: "desc" }], limit: 60 },
  };
  const rounds: ToolQuery = { title: `${company}: interview rounds and results`, spec: { entity: "interviews", measures: [{ fn: "count", as: "people" }], group_by: ["round", "result"], filters: byCo, limit: 30 } };
  const next: ToolQuery = {
    title: `${company}: interviews coming up or waiting for a result`,
    spec: { entity: "interviews", select: ["name", "uid", "round", "result", "interview_on", "interview_time", "prep"], filters: [...byCo, { field: "result", op: "in", values: ["upcoming", "to_be_scheduled", "result_awaited"] }], order_by: [{ by: "interview_on", dir: "desc" }], limit: 30 },
  };
  const compare: ToolQuery = {
    title: `${company}: rejected vs moved ahead (profile averages)`,
    spec: { entity: "shares", measures: [{ fn: "count", as: "profiles" }, { fn: "avg", field: "internal_score", as: "avg_internal_score" }], group_by: ["status", "drop_stage"], filters: byCo },
  };
  const skills: ToolQuery = {
    title: `${company}: must-have skills found in the resumes of people we sent`,
    spec: {
      entity: "skill_match",
      measures: [
        { fn: "count_distinct", field: "uid", as: "people_with_resume" },
        { fn: "count_distinct", field: "uid", as: "skill_in_resume", where: [{ field: "in_resume", op: "eq", value: "true" }] },
        { fn: "count_distinct", field: "uid", as: "rejected_with_resume", where: [{ field: "status", op: "eq", value: "rejected" }] },
        { fn: "count_distinct", field: "uid", as: "rejected_with_skill_in_resume", where: [{ field: "status", op: "eq", value: "rejected" }, { field: "in_resume", op: "eq", value: "true" }] },
      ],
      group_by: ["skill"],
      filters: [...byCo, { field: "resume_on_file", op: "eq", value: "true" }],
      order_by: [{ by: "skill_in_resume", dir: "asc" }],
      limit: 15,
    },
  };
  const skillPerPerson: ToolQuery = { title: `${company}: must-have skills per person (from their resume)`, spec: { entity: "skill_match", select: ["name", "status", "drop_stage", "skill", "in_resume"], filters: [...byCo, { field: "resume_on_file", op: "eq", value: "true" }], limit: 80 } };
  const written: ToolQuery = { title: `${company}: reasons WE wrote in candidates' feedback docs`, spec: { entity: "feedback", select: ["name", "role", "result", "reason"], filters: [...byCo, { field: "reason", op: "not_null" }], limit: 20 } };
  const held: ToolQuery = { title: `${company}: why WE did not send profiles (our reviews)`, spec: { entity: "reviews", measures: [{ fn: "count", as: "reviews" }], group_by: ["primary_reason"], filters: [...byCo, { field: "sent", op: "eq", value: "false" }], limit: 10 } };
  switch (focus) {
    case "funnel":
      return [overall, drops];
    case "requirement":
      return [want];
    case "interviews":
      return [next, rounds, overall];
    case "people":
      return [people, overall];
    case "skills":
      return [want, skills, skillPerPerson, overall];
    case "why":
      return [want, overall, drops, people, compare, skills, written, held];
    default:
      return [want, overall, drops, next, people];
  }
}

/**
 * "How do we increase placements", "what should I do today": the work that moves people closer to an offer now, most
 * urgent first. Optionally for one mentor's people.
 */
export function placementQueries(mentor?: string): AnyToolQuery[] {
  const mine: Filter[] = mentor ? [{ field: "mentor", op: "eq", value: mentor }] : [];
  const strong: Filter = { field: "match_pct", op: "gte", value: 90 };
  const since = new Date(Date.now() + 330 * 60_000 - 90 * 86_400_000).toISOString().slice(0, 10);
  return [
    { title: "Company interviews coming up (check the prep)", spec: { entity: "interviews", select: ["name", "uid", "company", "round", "interview_on", "interview_time", "prep", "mentor"], filters: [...mine, { field: "result", op: "in", values: ["upcoming", "to_be_scheduled"] }], order_by: [{ by: "interview_on", dir: "asc" }], limit: 20 } },
    { title: "Interviews held, result still awaited (follow up with the company)", spec: { entity: "interviews", select: ["name", "uid", "company", "round", "interview_on", "last_update_on", "mentor"], filters: [...mine, { field: "round_type", op: "eq", value: "interview" }, { field: "result", op: "eq", value: "result_awaited" }, { field: "share_status", op: "in", values: ["in_process", "awaiting"] }], order_by: [{ by: "interview_on", dir: "asc" }], limit: 20 } },
    { title: "Strong matches (90% or more) for open roles, not sent yet", spec: { entity: "job_matches", select: ["name", "uid", "company", "role", "match_pct", "internal_score", "missing_skills", "mentor"], filters: [...mine, strong], order_by: [{ by: "match_pct", dir: "desc" }, { by: "internal_score", dir: "desc" }], limit: 12 } },
    { title: "Open roles with the most strong matches (90% or more)", noChart: true, spec: { entity: "job_matches", measures: [{ fn: "count_distinct", field: "uid", as: "people_who_match" }], group_by: ["company", "role"], filters: [...mine, strong], order_by: [{ by: "people_who_match", dir: "desc" }], limit: 6 } },
    // each job once, in the state of its latest month, with no profile on any of its lines; the count of them all is a column,
    // as the list stops at 12 (2026-12-27: a job listed in two months was two rows and two roles)
    {
      title: "Open roles with no Academy profile sent yet (each job once)",
      describe: "the CRPs master's open roles, each job once however many months list it, with no Academy profile counted in the master nor found in the company sheet",
      sql: `select company, role, openings, ctc_text, mandatory_tech, months_listed, count(*) over () as open_roles_with_no_profile_sent
        from (${jobsOnce("true")}) j where state = 'open' and academy_sent = 0 and profiles_in_sheet = 0 order by openings desc nulls last, company, role limit 12`,
    },
    { title: "Strong, job-eligible people (internal score 80 or more) with no active company (its own list: not the people of the role matches above)", spec: { entity: "people", select: ["name", "uid", "track", "internal_score", "mentor"], filters: [...mine, { field: "job_eligible", op: "eq", value: "true" }, { field: "internal_score", op: "gte", value: 80 }, { field: "uid", op: "not_in_entity", sub_entity: "shares", sub_filters: [{ field: "status", op: "in", values: [...ACTIVE, "selected"] }] }], order_by: [{ by: "internal_score", dir: "desc" }], limit: 10 } },
    { title: "Where companies rejected our profiles (sent in the last 90 days)", spec: { entity: "shares", measures: [{ fn: "count", as: "rejections" }], group_by: ["drop_stage"], filters: [...mine, { field: "status", op: "eq", value: "rejected" }, { field: "shared_on", op: "gte", value: since }] } },
    { title: "Why WE did not send profiles (our reviews)", noChart: true, spec: { entity: "reviews", measures: [{ fn: "count", as: "reviews" }], group_by: ["primary_reason"], filters: [{ field: "sent", op: "eq", value: "false" }], limit: 6 } },
  ];
}

export type InterviewFocus = "schedule" | "upcoming" | "awaiting" | "active" | "results" | "why" | "pipeline";
export const INTERVIEW_FOCUS: InterviewFocus[] = ["schedule", "upcoming", "awaiting", "active", "results", "why", "pipeline"];

export interface InterviewScope {
  /** YYYY-MM-DD (IST), both included. */
  from?: string;
  to?: string;
  mentor?: string;
  company?: string;
  /** Only roles paying at least this much (LPA). */
  ctcMin?: number;
}

/** COMPANY interviews: who has one when (schedule / upcoming), who waits (awaiting), who is in rounds now (active), how it goes (results), where it fails (why). */
export function interviewQueries(focus: InterviewFocus, scope: InterviewScope = {}): ToolQuery[] {
  const who: Filter[] = [...(scope.mentor ? [{ field: "mentor", op: "eq" as const, value: scope.mentor }] : []), ...(scope.company ? [{ field: "company", op: "eq" as const, value: scope.company }] : []), ...(scope.ctcMin ? [{ field: "ctc_min", op: "gte" as const, value: scope.ctcMin }] : [])];
  const pay = scope.ctcMin ? `, roles of ${scope.ctcMin} LPA or more` : "";
  const period: Filter[] = [...(scope.from ? [{ field: "interview_on", op: "gte" as const, value: scope.from }] : []), ...(scope.to ? [{ field: "interview_on", op: "lte" as const, value: scope.to }] : [])];
  const talk: Filter = { field: "round_type", op: "eq", value: "interview" };
  const label = (!scope.from ? "" : scope.from === scope.to ? ` on ${plainDate(scope.from)}` : ` from ${plainDate(scope.from)}${scope.to ? ` to ${plainDate(scope.to)}` : ""}`) + pay;
  const list = ["name", "uid", "company", "round", "interview_on", "interview_time", "result", "prep", "mentor"];
  const next: ToolQuery = { title: "Next interviews coming up", spec: { entity: "interviews", select: list, filters: [...who, { field: "result", op: "eq", value: "upcoming" }, ...(scope.to ? [{ field: "interview_on", op: "gt" as const, value: scope.to }] : [])], order_by: [{ by: "interview_on", dir: "asc" }], limit: 8 } };
  const held: Filter[] = [...who, ...period, talk, { field: "result", op: "not_in", values: ["upcoming", "to_be_scheduled", "cancelled"] }];
  const took: Filter = { field: "held", op: "eq", value: "true" };
  const decided: Filter[] = [...who, ...period, talk, { field: "result", op: "in", values: ["cleared", "rejected"] }];
  const byRound: ToolQuery = {
    title: `Interview results by round${label} (only interviews with a result)`,
    spec: {
      entity: "interviews",
      measures: [
        { fn: "count", as: "interviews_with_a_result" },
        { fn: "count", as: "interviews_cleared", where: [{ field: "result", op: "eq", value: "cleared" }] },
        { fn: "pct", as: "cleared_pct", where: [{ field: "result", op: "eq", value: "cleared" }] },
        { fn: "count", as: "interviews_rejected", where: [{ field: "result", op: "eq", value: "rejected" }] },
        { fn: "count_distinct", field: "uid", as: "different_people_with_a_result" },
        { fn: "count_distinct", field: "uid", as: "different_people_rejected", where: [{ field: "result", op: "eq", value: "rejected" }] },
        { fn: "count_distinct", field: "uid", as: "different_people_who_cleared", where: [{ field: "result", op: "eq", value: "cleared" }] },
      ],
      group_by: ["round"],
      filters: decided,
    },
  };
  const totals: ToolQuery = {
    title: `All company interviews held${label}`,
    spec: {
      entity: "interviews",
      measures: [
        { fn: "count", as: "interviews_held", where: [took] },
        { fn: "count", as: "interviews_cleared", where: [{ field: "result", op: "eq", value: "cleared" }] },
        { fn: "count", as: "interviews_rejected", where: [{ field: "result", op: "eq", value: "rejected" }] },
        { fn: "count_distinct", field: "uid", as: "different_people_interviewed", where: [took] },
        { fn: "count_distinct", field: "uid", as: "people_who_cleared_at_least_one_round", where: [{ field: "result", op: "eq", value: "cleared" }] },
        { fn: "count_distinct", field: "uid", as: "people_rejected_at_least_once", where: [{ field: "result", op: "eq", value: "rejected" }] },
        { fn: "count", as: "waiting_for_the_result", where: [{ field: "result", op: "eq", value: "result_awaited" }] },
        { fn: "count", as: "result_never_recorded", where: [{ field: "result", op: "eq", value: "not_recorded" }] },
        { fn: "count", as: "did_not_attend", where: [{ field: "result", op: "eq", value: "no_show" }] },
      ],
      filters: held,
    },
  };
  // an interview the company still has to put a date on: "any interviews next week?" must not say "none" without it (2026-12-14)
  const due: ToolQuery = { title: "Interviews due, date not fixed yet", spec: { entity: "interviews", select: ["name", "uid", "company", "round", "result", "mentor"], filters: [...who, talk, { field: "result", op: "eq", value: "to_be_scheduled" }], limit: 20 } };
  const waiting: ToolQuery = { title: "Interviews held, waiting for the company's result", spec: { entity: "interviews", select: ["name", "uid", "company", "round", "interview_on", "last_update_on", "mentor"], filters: [...who, talk, { field: "result", op: "eq", value: "result_awaited" }], order_by: [{ by: "interview_on", dir: "asc" }], limit: 40 } };
  // 2026-12-26 (r32, n081): "in progress" is the company interview rounds still open, counted first. The company sheet rows that
  // still show a round (mostly old résumé-screening rows) were read as live interviews ("14 people in rounds", while 6 rounds
  // for 6 people are open): they are titled for what they are, with how long they have gone without an update
  const is = (value: string): Filter => ({ field: "result", op: "eq", value });
  const open: Filter = { field: "result", op: "in", values: OPEN_RESULTS };
  const openCount: ToolQuery = {
    title: `Company interview rounds open now (lined up, due or waiting for a result)${pay}`,
    noChart: true,
    spec: {
      entity: "interviews",
      measures: [
        { fn: "count", as: "open_interview_rounds", where: [open] },
        { fn: "count_distinct", field: "uid", as: "people_in_open_rounds", where: [open] },
        { fn: "count_distinct", field: "company", as: "companies_with_open_rounds", where: [open] },
        { fn: "count", as: "with_a_date_coming_up", where: [is("upcoming")] },
        { fn: "count_distinct", field: "uid", as: "people_with_a_date_coming_up", where: [is("upcoming")] },
        { fn: "count_distinct", field: "company", as: "companies_with_a_date_coming_up", where: [is("upcoming")] },
        { fn: "count", as: "due_no_date_yet", where: [is("to_be_scheduled")] },
        { fn: "count_distinct", field: "uid", as: "people_due_no_date_yet", where: [is("to_be_scheduled")] },
        { fn: "count_distinct", field: "company", as: "companies_due_no_date_yet", where: [is("to_be_scheduled")] },
        { fn: "count", as: "waiting_for_the_result", where: [is("result_awaited")] },
        { fn: "count_distinct", field: "uid", as: "people_waiting_for_the_result", where: [is("result_awaited")] },
        { fn: "count_distinct", field: "company", as: "companies_waiting_for_the_result", where: [is("result_awaited")] },
        { fn: "count", as: "paused_by_the_company", where: [is("on_hold")] },
      ],
      filters: [...who, talk],
    },
  };
  const openList: ToolQuery = {
    title: "Company interview rounds open now, one by one (with the prep and the sheet's last update)",
    spec: { entity: "interviews", select: ["name", "uid", "company", "role", "round", "result", "interview_on", "interview_time", "last_update_on", "prep", "mentor"], filters: [...who, talk, open], order_by: [{ by: "interview_on", dir: "asc" }], limit: 30 },
  };
  // by company only, the kinds as columns: grouped by round type, the words "interview" and "test" became row labels that held
  // the on-hold counts, so "6 company interview rounds are open" was flagged as a wrong number (2026-12-26)
  const kind = (value: string): Filter => ({ field: "round_type", op: "eq", value });
  const onHold: ToolQuery = {
    title: "Rounds the company has put on hold (paused), by company",
    noChart: true,
    optional: true,
    spec: {
      entity: "interviews",
      measures: [
        { fn: "count", as: "rounds_on_hold" },
        { fn: "count", as: "interview_rounds_on_hold", where: [kind("interview")] },
        { fn: "count", as: "online_tests_on_hold", where: [kind("test")] },
        { fn: "count", as: "assignments_on_hold", where: [kind("assignment")] },
        { fn: "count_distinct", field: "uid", as: "people" },
      ],
      group_by: ["company"],
      filters: [...who, is("on_hold")],
      order_by: [{ by: "rounds_on_hold", dir: "desc" }],
      limit: 12,
    },
  };
  const atARound: Filter = { field: "status", op: "in", values: ["in_process", "awaiting"] };
  const stale = new Date(Date.parse(`${istDay()}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
  const sheetTotal: ToolQuery = {
    title: "Profiles the company sheet still shows at a round (not all are live interviews), in all, with how many had no update for 30 days or more",
    noChart: true,
    spec: { entity: "shares", measures: [{ fn: "count", as: "profiles_at_a_round_in_the_sheet" }, { fn: "count_distinct", field: "uid", as: "people_at_a_round" }, { fn: "count", as: "no_update_for_30_days_or_more", where: [{ field: "last_update_on", op: "lt", value: stale }] }], filters: [...who, atARound] },
  };
  const inRounds: ToolQuery = { title: "Profiles the company sheet still shows at a round (not all are live interviews), one by one", spec: { entity: "shares", select: ["name", "uid", "company", "role", "status", "last_round", "last_update_on", "mentor"], filters: [...who, atARound], order_by: [{ by: "company", dir: "asc" }], limit: 60 } };
  const inRoundsByCompany: ToolQuery = { title: "Profiles the company sheet still shows at a round (not all are live interviews), by company", spec: { entity: "shares", measures: [{ fn: "count", as: "profiles" }, { fn: "count_distinct", field: "uid", as: "people" }, { fn: "min", field: "last_update_on", as: "oldest_sheet_update" }], group_by: ["company"], filters: [...who, atARound], order_by: [{ by: "profiles", dir: "desc" }], limit: 25 } };
  // what a period holds: every company round dated in it, finished or not (r32: these were read as "in progress")
  const dated: ToolQuery | null = scope.from
    ? {
        title: `Company interview rounds dated${label} (held or still to come; not all of them are in progress)`,
        noChart: true,
        spec: {
          entity: "interviews",
          measures: [
            { fn: "count", as: "rounds_dated_in_the_period" },
            // "people" and "companies" alone are no labels the number check can bind "for 15 people" to (2026-12-26)
            { fn: "count_distinct", field: "uid", as: "people_with_a_dated_round" },
            { fn: "count_distinct", field: "company", as: "companies_with_a_dated_round" },
            { fn: "count", as: "cleared", where: [is("cleared")] },
            { fn: "count", as: "rejected", where: [is("rejected")] },
            { fn: "count", as: "closed_by_the_company", where: [is("closed")] },
            { fn: "count", as: "waiting_for_a_result", where: [is("result_awaited")] },
            { fn: "count", as: "still_to_come", where: [is("upcoming")] },
            { fn: "count", as: "no_show", where: [is("no_show")] },
          ],
          filters: [...who, ...period, talk],
        },
      }
    : null;
  // "how many interviews this week": the rounds dated in the period, then what is open after it, all counted in one row
  const scheduleCount: ToolQuery | null = scope.from
    ? {
        title: `Company interview rounds dated${label}, and the open rounds after it`,
        noChart: true,
        spec: {
          entity: "interviews",
          measures: [
            { fn: "count", as: "rounds_in_the_period", where: period },
            { fn: "count_distinct", field: "uid", as: "people_in_the_period", where: period },
            { fn: "count_distinct", field: "company", as: "companies_in_the_period", where: period },
            { fn: "count", as: "cleared_in_the_period", where: [...period, is("cleared")] },
            { fn: "count", as: "rejected_in_the_period", where: [...period, is("rejected")] },
            { fn: "count", as: "waiting_for_a_result_in_the_period", where: [...period, is("result_awaited")] },
            { fn: "count", as: "still_to_come_in_the_period", where: [...period, is("upcoming")] },
            // "how many interviews were held in November": the rounds of the period that took place, by the entity's own
            // held flag, the planner's filter for the same question (no-shows, cancelled and future rounds are not held) (2026-12-27)
            { fn: "count", as: "held_in_the_period", where: [...period, took] },
            { fn: "count_distinct", field: "uid", as: "people_held_in_the_period", where: [...period, took] },
            { fn: "count_distinct", field: "company", as: "companies_held_in_the_period", where: [...period, took] },
            // held with no result written (not_recorded, or closed / on hold after the date), so cleared + rejected + waiting +
            // this is the held count and the head never leaves a gap a reader has to explain
            { fn: "count", as: "held_no_result_recorded_in_the_period", where: [...period, took, { field: "result", op: "not_in", values: ["cleared", "rejected", "result_awaited"] }] },
            ...(scope.to ? [{ fn: "count" as const, as: "with_a_date_after_the_period", where: [is("upcoming"), { field: "interview_on", op: "gt" as const, value: scope.to }] }] : []),
            { fn: "count", as: "due_no_date_yet", where: [is("to_be_scheduled")] },
          ],
          filters: [...who, talk],
        },
      }
    : null;
  const ahead = !scope.to || scope.to >= istDay();
  // "what happened after that" at one company ends with the hire, which is no interview round (2026-12-14)
  const hiredThere: ToolQuery[] = scope.company ? [{ title: `Hired by ${scope.company}`, optional: true, spec: { entity: "shares", select: ["name", "uid", "company", "role", "status"], filters: [...who, { field: "status", op: "eq", value: "selected" }], limit: 20 } }] : [];
  // a day or a week still running is in the schedule; a past week or month is where results without a date hide
  const undated = scope.from && scope.from !== scope.to && scope.from <= istDay() ? [undatedQuery(scope.from, scope.to, who)] : [];
  const periodList: ToolQuery = { title: `Company interviews${label}`, spec: { entity: "interviews", select: list, filters: [...who, ...period, { field: "interview_on", op: "not_null" }, talk], order_by: [{ by: "interview_on", dir: "asc" }], limit: 60 } };
  // the count block comes first in each list below: the code-written first line reads it (recipes.ts interview heads)
  switch (focus) {
    case "schedule":
      return [...(scheduleCount ? [scheduleCount] : []), periodList, next, ...(ahead ? [due] : []), ...undated];
    case "upcoming":
      return [openCount, next, due];
    case "awaiting":
      return [openCount, waiting];
    case "active":
      return [openCount, openList, sheetTotal, inRoundsByCompany, inRounds];
    case "pipeline":
      // "expected or in-progress interviews that might happen next week": everything that can turn into an interview soon. A
      // period first shows its own dated rounds (finished ones too), then what is open now, whatever its date
      return [...(dated ? [dated] : []), openCount, openList, onHold, sheetTotal, inRoundsByCompany];
    case "why":
      return [
        totals,
        byRound,
        { title: `A clue: average INTERNAL score of people who cleared TR1 and people rejected in TR1${label}`, spec: { entity: "interviews", measures: [{ fn: "count", as: "interviews" }, { fn: "avg", field: "internal_score", as: "avg_internal_score" }], group_by: ["result"], filters: [...decided, { field: "round", op: "eq", value: "Technical round 1" }, { field: "internal_score", op: "not_null" }] } },
        { title: `Companies that rejected most in interviews${label}`, spec: { entity: "interviews", measures: [{ fn: "count", as: "interviews_with_a_result" }, { fn: "count", as: "interviews_rejected", where: [{ field: "result", op: "eq", value: "rejected" }] }, { fn: "count_distinct", field: "uid", as: "different_people_rejected", where: [{ field: "result", op: "eq", value: "rejected" }] }, { fn: "count_distinct", field: "uid", as: "different_people_with_a_result" }], group_by: ["company"], filters: decided, order_by: [{ by: "interviews_rejected", dir: "desc" }], limit: 8 } },
      ];
    default:
      return [totals, byRound, ...undated, ...hiredThere];
  }
}

/** "What happened this week": interviews held, profiles sent, results that came in, and what is next. */
export function summaryQueries(from: string, to: string, mentor?: string): ToolQuery[] {
  const mine: Filter[] = mentor ? [{ field: "mentor", op: "eq", value: mentor }] : [];
  // a week that is still running: its interviews go up to Sunday, what came in goes up to today
  const until = to > istDay() && from <= istDay() ? istDay() : to;
  const span = from === until ? `on ${plainDate(from)}${until < to ? " (the period has only just started)" : ""}` : `${plainDate(from)} to ${plainDate(until)}${until < to ? " (so far)" : ""}`;
  const within = (field: string): Filter[] => [{ field, op: "gte", value: from }, { field, op: "lte", value: to }];
  return [
    // the schedule's own count row is for the interview answer; the summary counts its four numbers itself (key-facts periodCounts)
    ...interviewQueries("schedule", { from, to, mentor }).filter((q) => !q.title.startsWith("Company interview rounds dated")),
    { title: `Results that came in ${span}`, spec: { entity: "shares", measures: [{ fn: "count", as: "profiles" }], group_by: ["status"], filters: [...mine, ...within("outcome_on"), { field: "status", op: "in", values: ["selected", "rejected", "no_show"] }] } },
    { title: `People hired ${span}`, spec: { entity: "shares", select: ["name", "uid", "company", "role", "ctc_min", "ctc_max"], filters: [...mine, ...within("outcome_on"), { field: "status", op: "eq", value: "selected" }] } },
    { title: `Profiles we sent ${span}, by company`, spec: { entity: "shares", measures: [{ fn: "count", as: "profiles_sent" }], group_by: ["company"], filters: [...mine, ...within("shared_on")], order_by: [{ by: "profiles_sent", dir: "desc" }], limit: 15 } },
  ];
}

/**
 * "What's going on in the Academy?" — a manager's view, counted in DIFFERENT PEOPLE (one person can be at several companies,
 * so profiles come only in brackets): the pool, where our people stand with companies, interviews, the last six months,
 * each mentor's people and the open roles.
 */
export function overviewQueries(today = istDay()): AnyToolQuery[] {
  const [y, m] = today.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1 - 5, 1)).toISOString().slice(0, 7);
  const is = (field: string, value: string): Filter => ({ field, op: "eq", value });
  const active: Filter = { field: "status", op: "in", values: ["in_process", "awaiting"] };
  return [
    { title: "The Academy pool (different people)", noChart: true, spec: { entity: "people", measures: [
      { fn: "count", as: "people_in_pool" },
      { fn: "count", as: "job_eligible_people", where: [is("job_eligible", "true")] },
      { fn: "count", as: "people_never_sent_to_a_company", where: [{ field: "uid", op: "not_in_entity", sub_entity: "shares" }] },
      { fn: "count", as: "people_hired", where: [{ field: "uid", op: "in_entity", sub_entity: "shares", sub_filters: [is("status", "selected")] }] },
    ] } },
    { title: "Where our people stand with companies (different people; one person can be at several companies)", noChart: true, spec: { entity: "shares", measures: [
      { fn: "count_distinct", field: "uid", as: "people_sent" },
      { fn: "count", as: "profiles_sent" },
      { fn: "count_distinct", field: "company", as: "companies" },
      { fn: "count_distinct", field: "uid", as: "people_in_company_rounds_now", where: [active] },
      { fn: "count_distinct", field: "uid", as: "people_with_no_reply_yet", where: [is("status", "shared")] },
      { fn: "count_distinct", field: "uid", as: "people_hired", where: [is("status", "selected")] },
      { fn: "count_distinct", field: "uid", as: "people_rejected_at_least_once", where: [is("status", "rejected")] },
    ] } },
    { title: "Company interviews (different people)", noChart: true, spec: { entity: "interviews", measures: [
      { fn: "count_distinct", field: "uid", as: "people_interviewed", where: [is("held", "true")] },
      { fn: "count", as: "interviews_held", where: [is("held", "true")] },
      { fn: "count_distinct", field: "uid", as: "people_who_cleared_a_round", where: [is("result", "cleared")] },
    ], filters: [is("round_type", "interview")] } },
    { title: "People sent to companies, month by month", spec: { entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people_sent" }, { fn: "count", as: "profiles_sent" }], group_by: ["shared_month"], filters: [{ field: "shared_month", op: "gte", value: start }], order_by: [{ by: "shared_month", dir: "asc" }], limit: 12 } },
    { title: "Each mentor's people (different people)", noChart: true, spec: { entity: "shares", measures: [
      { fn: "count_distinct", field: "uid", as: "people_sent" },
      { fn: "count_distinct", field: "uid", as: "people_in_company_rounds_now", where: [active] },
      { fn: "count_distinct", field: "uid", as: "people_hired", where: [is("status", "selected")] },
    ], group_by: ["mentor"], order_by: [{ by: "people_sent", dir: "desc" }], limit: 12 } },
    // each job once, its openings once (2026-12-27: 64 lines for 62 open roles, and a job's openings added up per month)
    {
      title: "Open roles now (each job once)",
      noChart: true,
      describe: "the CRPs master's open roles, each job once however many months list it",
      sql: `select count(*) filter (where state = 'open') as open_roles, coalesce(sum(openings) filter (where state = 'open'), 0) as openings_in_open_roles,
        count(distinct company) filter (where state = 'open') as companies_hiring_now from (${jobsOnce("true")}) j`,
    },
  ];
}

/** Compiles tool queries (throws DslError on a model-definition bug; covered by the selftest). */
export function compileTool(queries: AnyToolQuery[]) {
  return queries.map((q) => ({ title: q.title, compiled: compileAny(q) }));
}
