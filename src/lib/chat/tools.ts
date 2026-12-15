/**
 * "Ask the pool" — the deterministic tools: the facts about ONE person, ONE company, or the placement work to do now,
 * as fixed DSL queries (no model writes this SQL). They run in the same single round trip as the other queries.
 *
 * Each tool takes a FOCUS, so an answer carries only what the question is about: "how many marks did Asha get" doesn't
 * bring her applications, and "what does Acme want" doesn't bring Acme's rejections.
 */
import { compileQuery, type Filter, type QuerySpec } from "./dsl";
import { istDay } from "@/lib/llm/usage";
import { plainDate } from "./words";

export interface ToolQuery {
  title: string;
  /** Supporting numbers: read by the writer, not drawn. */
  noChart?: boolean;
  /** Left out of the evidence when it finds nothing. */
  optional?: boolean;
  spec: QuerySpec;
}

/** Title start of the block that says how many interviews a period may be missing (the writer gets a reminder for it). */
export const UNDATED = "Company interviews with a result but no date";
/**
 * About 4 in 10 interviews come from a company sheet only: their result is known, their day is not. Counting a month by date alone
 * said "11 in November" when up to 27 more could belong to it (2026-12-13). These are the ones that can: sent before the period
 * ended, last changed after it began.
 */
export function undatedQuery(from: string, to: string | undefined, who: Filter[]): ToolQuery {
  return {
    title: `${UNDATED} in our schedule: some may also be ${from === to ? `from ${plainDate(from)}` : `from ${plainDate(from)}${to ? ` to ${plainDate(to)}` : " on"}`}`,
    noChart: true,
    optional: true,
    spec: {
      entity: "interviews",
      measures: [{ fn: "count", as: "interviews_without_a_date" }],
      group_by: ["company"],
      filters: [...who, { field: "round_type", op: "eq", value: "interview" }, { field: "interview_on", op: "is_null" }, { field: "result", op: "in", values: ["cleared", "rejected", "result_awaited"] }, { field: "last_update_on", op: "gte", value: from }, ...(to ? [{ field: "shared_on", op: "lte" as const, value: to }] : [])],
    },
  };
}

const ACTIVE = ["shared", "in_process", "awaiting"];

export type PersonFocus = "overview" | "interviews" | "marks" | "applications";
export const PERSON_FOCUS: PersonFocus[] = ["overview", "interviews", "marks", "applications"];

export function personQueries(uid: string, focus: PersonFocus = "overview"): ToolQuery[] {
  const byUid = [{ field: "uid", op: "eq" as const, value: uid }];
  const profile: ToolQuery = { title: "Profile", spec: { entity: "people", select: ["name", "uid", "yog", "college", "specialization", "location", "track", "mentor", "priority", "tech_stack", "job_eligibility", "pool_standing", "internal_score"], filters: byUid, limit: 1 } };
  const shares: ToolQuery = { title: "Companies we sent the profile to, and where it stands now", spec: { entity: "shares", select: ["company", "role", "status", "drop_stage", "shared_on", "last_update_on", "ctc_min", "ctc_max"], filters: byUid, order_by: [{ by: "shared_on", dir: "desc" }], limit: 50 } };
  const interviews: ToolQuery = { title: "Company interviews, round by round", spec: { entity: "interviews", select: ["company", "round", "round_type", "result", "interview_on", "interview_time", "prep"], filters: byUid, order_by: [{ by: "interview_on", dir: "desc" }], limit: 40 } };
  const marks: ToolQuery = { title: "INTERNAL assessment marks (our own exams, not company interviews)", spec: { entity: "scores", select: ["assessment", "score", "max_score", "pct", "result", "taken_on"], filters: byUid, order_by: [{ by: "taken_on", dir: "desc" }], limit: 30 } };
  const mock: ToolQuery = { title: "INTERNAL mock rounds (our own, not company interviews)", spec: { entity: "internal_rounds", select: ["bucket", "round", "score", "status", "cleared"], filters: byUid, limit: 10 } };
  const appsByStage: ToolQuery = { title: "Applications by stage", spec: { entity: "applications", measures: [{ fn: "count", as: "applications" }], group_by: ["stage_group"], filters: byUid } };
  const apps: ToolQuery = { title: "Recent applications", spec: { entity: "applications", select: ["company", "role", "stage", "applied_on", "stage_read_on", "ctc_min"], filters: byUid, order_by: [{ by: "applied_on", dir: "desc" }], limit: 12 } };
  const reasons: ToolQuery = { title: "Why we did not send this profile (our reviews)", spec: { entity: "reviews", measures: [{ fn: "count", as: "reviews" }], group_by: ["primary_reason"], filters: [...byUid, { field: "sent", op: "eq", value: "false" }], limit: 8 } };
  const matches: ToolQuery = { title: "Open roles this person fits and was not sent for", spec: { entity: "job_matches", select: ["company", "role", "match_pct", "missing_skills"], filters: byUid, order_by: [{ by: "match_pct", dir: "desc" }], limit: 5 } };
  const activity: ToolQuery = { title: "Latest mentor activity", spec: { entity: "events", select: ["action", "value", "actor", "on_date"], filters: byUid, order_by: [{ by: "on_date", dir: "desc" }], limit: 6 } };
  switch (focus) {
    case "interviews":
      return [interviews, shares];
    case "marks":
      return [marks, mock, { title: "Profile", spec: { entity: "people", select: ["name", "uid", "track", "internal_score", "job_eligibility", "pool_standing"], filters: byUid, limit: 1 } }];
    case "applications":
      return [appsByStage, apps, reasons];
    default:
      return [profile, shares, interviews, marks, mock, appsByStage, reasons, matches, activity];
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
    title: `${company}: overall (all profiles we sent)`,
    spec: {
      entity: "shares",
      measures: [
        { fn: "count", as: "profiles_sent" },
        { fn: "count_distinct", field: "uid", as: "people" },
        { fn: "count", as: "selected", where: [{ field: "status", op: "eq", value: "selected" }] },
        { fn: "count", as: "rejected", where: [{ field: "status", op: "eq", value: "rejected" }] },
        { fn: "count", as: "still_active", where: [{ field: "status", op: "in", values: ACTIVE }] },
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
export function placementQueries(mentor?: string): ToolQuery[] {
  const mine: Filter[] = mentor ? [{ field: "mentor", op: "eq", value: mentor }] : [];
  const strong: Filter = { field: "match_pct", op: "gte", value: 90 };
  const since = new Date(Date.now() + 330 * 60_000 - 90 * 86_400_000).toISOString().slice(0, 10);
  return [
    { title: "Company interviews coming up (check the prep)", spec: { entity: "interviews", select: ["name", "uid", "company", "round", "interview_on", "interview_time", "prep", "mentor"], filters: [...mine, { field: "result", op: "in", values: ["upcoming", "to_be_scheduled"] }], order_by: [{ by: "interview_on", dir: "asc" }], limit: 20 } },
    { title: "Interviews held, result still awaited (follow up with the company)", spec: { entity: "interviews", select: ["name", "uid", "company", "round", "interview_on", "last_update_on", "mentor"], filters: [...mine, { field: "round_type", op: "eq", value: "interview" }, { field: "result", op: "eq", value: "result_awaited" }, { field: "share_status", op: "in", values: ["in_process", "awaiting"] }], order_by: [{ by: "interview_on", dir: "asc" }], limit: 20 } },
    { title: "Strong matches (90% or more) for open roles, not sent yet", spec: { entity: "job_matches", select: ["name", "uid", "company", "role", "match_pct", "internal_score", "missing_skills", "mentor"], filters: [...mine, strong], order_by: [{ by: "match_pct", dir: "desc" }, { by: "internal_score", dir: "desc" }], limit: 12 } },
    { title: "Open roles with the most strong matches (90% or more)", noChart: true, spec: { entity: "job_matches", measures: [{ fn: "count_distinct", field: "uid", as: "people_who_match" }], group_by: ["company", "role"], filters: [...mine, strong], order_by: [{ by: "people_who_match", dir: "desc" }], limit: 6 } },
    { title: "Open roles with no Academy profile sent yet", spec: { entity: "requirements", select: ["company", "role", "openings", "ctc_text", "tech_stack", "crp_month"], filters: [{ field: "state", op: "eq", value: "open" }, { field: "academy_sent", op: "eq", value: 0 }, { field: "profiles_in_sheet", op: "eq", value: 0 }], order_by: [{ by: "openings", dir: "desc" }], limit: 12 } },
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
  const inRounds: ToolQuery = { title: "People in a company's rounds now", spec: { entity: "shares", select: ["name", "uid", "company", "role", "status", "last_round", "last_update_on", "mentor"], filters: [...who, { field: "status", op: "in", values: ["in_process", "awaiting"] }], order_by: [{ by: "company", dir: "asc" }], limit: 60 } };
  const inRoundsByCompany: ToolQuery = { title: "People in a company's rounds now, by company", spec: { entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people" }], group_by: ["company"], filters: [...who, { field: "status", op: "in", values: ["in_process", "awaiting"] }], order_by: [{ by: "people", dir: "desc" }], limit: 25 } };
  const ahead = !scope.to || scope.to >= istDay();
  // "what happened after that" at one company ends with the hire, which is no interview round (2026-12-14)
  const hiredThere: ToolQuery[] = scope.company ? [{ title: `Hired by ${scope.company}`, optional: true, spec: { entity: "shares", select: ["name", "uid", "company", "role", "status"], filters: [...who, { field: "status", op: "eq", value: "selected" }], limit: 20 } }] : [];
  // a day or a week still running is in the schedule; a past week or month is where results without a date hide
  const undated = scope.from && scope.from !== scope.to && scope.from <= istDay() ? [undatedQuery(scope.from, scope.to, who)] : [];
  switch (focus) {
    case "schedule":
      return [{ title: `Company interviews${label}`, spec: { entity: "interviews", select: list, filters: [...who, ...period, { field: "interview_on", op: "not_null" }, talk], order_by: [{ by: "interview_on", dir: "asc" }], limit: 60 } }, next, ...(ahead ? [due] : []), ...undated];
    case "upcoming":
      return [next, due];
    case "awaiting":
      return [waiting];
    case "active":
      return [inRounds, next];
    case "pipeline":
      // "expected or in-progress interviews that might happen next week": everything that can turn into an interview soon
      return [
        ...(scope.from ? [{ title: `Company interviews${label}`, spec: { entity: "interviews", select: list, filters: [...who, ...period, { field: "interview_on", op: "not_null" }, talk], order_by: [{ by: "interview_on", dir: "asc" }], limit: 60 } } as ToolQuery] : [next]),
        due,
        waiting,
        inRoundsByCompany,
        inRounds,
      ];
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
    ...interviewQueries("schedule", { from, to, mentor }),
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
export function overviewQueries(today = istDay()): ToolQuery[] {
  const [y, m] = today.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1 - 5, 1)).toISOString().slice(0, 7);
  const is = (field: string, value: string): Filter => ({ field, op: "eq", value });
  const active: Filter = { field: "status", op: "in", values: ["in_process", "awaiting"] };
  const open = is("state", "open");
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
    { title: "Open roles now", noChart: true, spec: { entity: "requirements", measures: [
      { fn: "count", as: "open_roles", where: [open] },
      { fn: "sum", field: "openings", as: "openings_in_open_roles", where: [open] },
      { fn: "count_distinct", field: "company", as: "companies_hiring_now", where: [open] },
    ] } },
  ];
}

/** Compiles tool queries (throws DslError on a model-definition bug; covered by the selftest). */
export function compileTool(queries: ToolQuery[]) {
  return queries.map((q) => ({ title: q.title, compiled: compileQuery(q.spec) }));
}
