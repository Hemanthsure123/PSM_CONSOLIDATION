/**
 * Self-test for the shared period reader and the recipe wordings of 2026-12-26 (pure parts only: no network, no database, no
 * AI key):
 *   npx tsx scripts/chat-periods-selftest.ts
 * One reader (src/lib/chat/periods.ts) for every period a question can name: a month with a typo, a quarter, "1-15 Dec",
 * "since 15 Nov", "till 15 Dec", "oct vs dec", "so far". Each kind of column gets the same SQL for it, every head names the
 * period it counted (and says so once when only months, or estimated days, can answer), and each recipe catches the wordings
 * people use for it ("no. of students selected", "JDs received", "where did we push the most CVs").
 * Every person and company here is made up. Questions that need a date carry their year, so the test does not age.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { OPEN_START, crpMonthsWords, crpSql, periodAsked, periodSql, undatedSql } from "../src/lib/chat/periods";
import {
  applicationsPlan,
  asksApplications,
  asksMonthFunnel,
  asksOnboarded,
  asksPlacements,
  asksRejectedAll,
  asksRejectedMost,
  asksSentByCompanyMonth,
  mergedFollowUp,
  monthFunnelPlan,
  onboardedPlan,
  placementsPlan,
  rankingMode,
  recipeHead,
  recipePlan,
  sentByCompanyMonthPlan,
  spanOf,
} from "../src/lib/chat/recipes";
import { interviewAsk, periodOf } from "../src/lib/chat/router";
import { analyzeAsks, askKind, type AskPart } from "../src/lib/chat/split";
import { withMonth } from "../src/lib/chat/engine";
import { verifyAnswer } from "../src/lib/chat/verify";
import { guardSql } from "../src/lib/chat/sql-guard";
import type { EvidenceBlock } from "../src/lib/chat/evidence";
import type { Plan } from "../src/lib/chat/planner";

let n = 0;
const ok = (name: string, fn: () => void) => {
  fn();
  n++;
  if (process.env.VERBOSE) console.log(`ok ${name}`);
};
const TODAY = "2026-12-26";
const P = (q: string) => periodAsked(q, TODAY);
const none = { people: [], companies: [], ambiguousPeople: [] };
const block = (id: string, columns: string[], rows: Array<Record<string, unknown>>): EvidenceBlock => ({ id, title: id, describe: "", sql: "", tool: "sql", columns, rows, total: rows.length, truncated: false });
const sqlOf = (p: Plan | null | undefined, i: number) => String((p?.calls[i] as { sql?: string } | undefined)?.sql ?? "");
/** every SQL call of a plan passes the read-only guard */
const guarded = (p: Plan | null) => {
  assert.ok(p, "a plan");
  for (const c of p.calls) if (c.tool === "sql") assert.ok(guardSql(String((c as { sql?: string }).sql)).ok, String((c as { title?: string }).title));
  return p;
};
/** the plan's blocks by their role, as the placements head reads them */
const byRole = (p: Plan, given: Record<string, Array<Record<string, unknown>>>) => ((p.meta?.blocks as string[] | undefined) ?? []).map((role, i) => block(`E${i + 1}`, Object.keys(given[role]?.[0] ?? {}), given[role] ?? []));
const routeOf = (q: string) => recipePlan(q, none, false)?.recipe ?? "none";

// ── the reader ──
ok("reader: day ranges, halves of a month, since / after / till / before, one day", () => {
  const d = P("how many profiles did we send between 1 and 15 dec 2026")!;
  assert.deepEqual([d.kind, d.from, d.to, d.label, d.during, d.exact, d.said], ["days", "2026-12-01", "2026-12-15", "1-15 December 2026", "from 1 to 15 December 2026", true, "between 1 and 15 dec 2026"]);
  assert.deepEqual([P("first half of december 2026")!.from, P("first half of december 2026")!.to], ["2026-12-01", "2026-12-15"]);
  assert.deepEqual([P("second half of nov 2026")!.from, P("second half of nov 2026")!.to, P("second half of nov 2026")!.label], ["2026-11-16", "2026-11-30", "16-30 November 2026"]);
  const since = P("hires since 15 nov 2026")!;
  assert.deepEqual([since.kind, since.from, since.to, since.label, since.exact], ["since", "2026-11-15", TODAY, "since 15 November 2026", true]);
  assert.deepEqual(since.months.map((m) => m.ym), ["2026-11", "2026-12"]);
  assert.equal(P("after 10 december 2026")!.from, "2026-12-11", "after a day starts the day after");
  const till = P("till 15 dec 2026")!;
  assert.deepEqual([till.kind, till.from, till.to, till.label, till.exact], ["until", OPEN_START, "2026-12-15", "up to 15 December 2026", true]);
  const before = P("before december 2026")!;
  assert.deepEqual([before.kind, before.to, before.label, before.exact], ["until", "2026-11-30", "before December 2026", false]);
  const day = P("interviews on 9 dec 2026")!;
  assert.deepEqual([day.kind, day.from, day.to, day.during], ["day", "2026-12-09", "2026-12-09", "on 9 December 2026"]);
});
ok("reader: months with typos, this / last month, quarters, month ranges, two months, all time", () => {
  const typo = P("placements in decemebr 2026")!;
  assert.deepEqual([typo.kind, typo.label, typo.said, typo.exact], ["month", "December 2026", "in decemebr 2026", false]);
  assert.equal(P("hw many got placd in oct")!.label, "October 2026", "a month after today's is last year's; October is this year's");
  assert.equal(periodAsked("in march", "2026-01-10")!.label, "March 2025");
  assert.equal(P("this month")!.label, "December 2026");
  assert.equal(P("last month")!.label, "November 2026");
  const q4 = P("hires in Q4 2026")!;
  assert.deepEqual([q4.kind, q4.label, q4.during, q4.exact], ["months", "Q4 2026 (October to December)", "in Q4 2026 (October to December)", false]);
  assert.deepEqual(q4.months.map((m) => m.ym), ["2026-10", "2026-11", "2026-12"]);
  assert.equal(P("last quarter")!.label, "Q3 2026 (July to September)");
  // halves of a year, and since a weekday (2026-12-27); TODAY is a Saturday
  const h1 = P("placements in h1 2026")!;
  assert.deepEqual([h1.kind, h1.from, h1.to, h1.label, h1.said], ["months", "2026-01-01", "2026-06-30", "H1 2026 (January to June)", "h1 2026"]);
  assert.equal(P("how many applications in the second half of this year")!.label, "H2 2026 (July to December)");
  assert.equal(P("first half of 2026")!.label, "H1 2026 (January to June)");
  assert.equal(P("first half of december 2026")!.label, "1-15 December 2026", "a half of a month stays a half of a month");
  assert.equal(P("h1b visa holders"), null);
  const mon = P("applications since monday")!;
  assert.deepEqual([mon.kind, mon.from, mon.to, mon.label], ["since", "2026-12-21", "2026-12-26", "since 21 December 2026"]);
  assert.equal(P("since sat")!.from, "2026-12-19", "said on that day: the one a week before");
  assert.equal(P("since this sat")!.from, "2026-12-26", "'this' on that day is today");
  assert.equal(P("since last friday")!.from, "2026-12-25");
  assert.deepEqual([P("first half of last year")!.label, P("h2 of last year")!.label], ["H1 2025 (January to June)", "H2 2025 (July to December)"]);
  assert.equal(P("interviews from monday"), null, "'from monday' can mean the days ahead");
  assert.deepEqual([P("from oct to dec 2026")!.label, P("from oct to dec 2026")!.during], ["October to December 2026", "from October to December 2026"]);
  assert.equal(P("last 3 months")!.label, "the last 3 months (October to December 2026)");
  const two = P("oct vs dec 2026")!;
  assert.deepEqual([two.kind, two.label, two.months.map((m) => m.ym).join(",")], ["list", "October and December 2026", "2026-10,2026-12"]);
  for (const q of ["placements so far", "applications till date", "overall placements"]) assert.equal(P(q)?.kind, "all", q);
  assert.equal(spanOf("placements so far"), null, "the whole record is no filter");
  assert.equal(P("may i know the count"), null, "'may' alone is not a month");
  assert.equal(P("in may 2026")!.label, "May 2026");
  const year = P("how many placements in 2026")!;
  assert.deepEqual([year.kind, year.label, year.during, year.months.length], ["months", "2026", "in 2026", 12]);
  for (const q of ["how many students in 2026 batch got placed", "placements of students graduating in 2027", "hires in the 2026 batch", "class of 2026 placements"]) assert.equal(P(q), null, `a batch year is not a period: ${q}`);
  assert.equal(P("placements for 2026-27"), null, "an academic year is not the calendar year");
});

// ── SQL for a period ──
ok("period SQL: whole months on the month column, cut months on the day column, undated rows apart, CRP months whole", () => {
  const d = P("between 1 and 15 dec 2026")!;
  assert.equal(periodSql(d, "shared_on", "shared_month", TODAY), "shared_on between '2026-12-01' and '2026-12-15'");
  assert.equal(undatedSql(d, "shared_on", "shared_month", TODAY), "shared_on is null and shared_month in ('2026-12')");
  const since = P("since 15 nov 2026")!;
  assert.equal(periodSql(since, "outcome_on", "hired_month", TODAY), "(hired_month = '2026-12' or outcome_on between '2026-11-15' and '2026-12-26')");
  assert.equal(undatedSql(since, "outcome_on", "hired_month", TODAY), "outcome_on is null and hired_month in ('2026-11')", "a November hire with only its month can't be placed before or after the 15th");
  assert.equal(periodSql(P("Q4 2026")!, "applied_on", "applied_month", TODAY), "applied_month between '2026-10' and '2026-12'");
  assert.equal(undatedSql(P("Q4 2026")!, "applied_on", "applied_month", TODAY), "", "whole months leave nothing undated");
  assert.equal(periodSql(P("oct vs dec 2026")!, "shared_on", "shared_month", TODAY), "shared_month in ('2026-10', '2026-12')");
  assert.equal(periodSql(P("so far")!, "shared_on", "shared_month", TODAY), "true");
  assert.equal(periodSql(P("before december 2026")!, "shared_on", "shared_month", TODAY), "shared_month between '2000-01' and '2026-11'");
  assert.equal(crpSql(P("in december 2026")!, "s"), "crp_month = 'Dec' and crp_year = 2026");
  assert.equal(crpSql(P("oct vs dec 2026")!, "s"), "((crp_month = 'Oct' and crp_year = 2026) or (crp_month = 'Dec' and crp_year = 2026))");
  assert.equal(crpSql(d, "s"), "s between '2026-12-01' and '2026-12-01'", "the CRPs master has no day: the whole month");
  assert.equal(crpMonthsWords(since), "November and December 2026");
});

// ── the router's schedule window and the fast path ──
ok("router: a bare month or two months are no schedule window; interviews 'held' are counts, not the schedule", () => {
  assert.deepEqual(periodOf("interviews in december 2026", TODAY), { from: "2026-12-01", to: "2026-12-31", said: "in december 2026" });
  assert.equal(periodOf("december 2026 interviews", TODAY), null);
  assert.equal(periodOf("interviews in oct vs dec 2026", TODAY), null);
  assert.equal(periodOf("interviews so far", TODAY), null);
  assert.deepEqual(interviewAsk("interviews between 5 and 20 nov 2026", TODAY), { focus: "schedule", from: "2026-11-05", to: "2026-11-20", count: false });
  assert.deepEqual(interviewAsk("list the interviews from 1 to 10 dec 2026", TODAY), { focus: "schedule", from: "2026-12-01", to: "2026-12-10", count: false });
  assert.deepEqual(interviewAsk("how many interviews tomorrow", TODAY), { focus: "schedule", from: "2026-12-27", to: "2026-12-27", count: true });
  assert.deepEqual(interviewAsk("show me the interviews scheduled till 31st dec 2026", TODAY), { focus: "schedule", from: TODAY, to: "2026-12-31", count: false }, "what is lined up from today");
  assert.equal(periodOf("interviews till 15 dec 2026", TODAY), null, "no window that starts in the year 2000");
  assert.equal(interviewAsk("interviews till 15 dec 2026", TODAY), null);
  // held counts with a period are the schedule's count block with its held column (2026-12-27); with no period, the planner's
  assert.deepEqual(interviewAsk("How many company interviews were held in November 2026?", TODAY), { focus: "schedule", from: "2026-11-01", to: "2026-11-30", count: true, held: true });
  assert.deepEqual(interviewAsk("how many interviews were conducted in the first half of december 2026", TODAY), { focus: "schedule", from: "2026-12-01", to: "2026-12-15", count: true, held: true });
  assert.equal(interviewAsk("how many interviews happened last week", TODAY)?.held, true);
  assert.equal(interviewAsk("how many interviews were held", TODAY), null);
  // "interview rounds" are the same company interviews; a round word with no interview word stays out of this path
  assert.equal(interviewAsk("how many interview rounds were conducted in December", TODAY)?.held, true);
  assert.equal(interviewAsk("which interview rounds are scheduled next week", TODAY)?.focus, "schedule");
  assert.equal(interviewAsk("how many rounds were held in November", TODAY), null);
  assert.equal(interviewAsk("how many technical interview rounds were held in November", TODAY), null, "a round kind is the planner's");
  assert.equal(interviewAsk("how many interviews tomorrow", TODAY)?.held, undefined, "a count with no held word is the schedule");
});

// ── follow-ups and several asks in one message ──
ok("follow-ups: any period changes the period, and only the period", () => {
  for (const q of ["go with only december data", "use q4 numbers", "consider last month only", "keep only 1-15 dec"]) assert.equal(askKind(q), "modify", q);
  assert.notEqual(askKind("go with so far"), "modify");
  const before = "how many profiles did we send to Quillon in november 2026";
  assert.equal(mergedFollowUp("what about 1-15 dec 2026", before), "how many profiles did we send to Quillon from 1 to 15 December 2026");
  assert.equal(mergedFollowUp("and in Q3 2026?", before), "how many profiles did we send to Quillon in Q3 2026 (July to September)");
  assert.equal(mergedFollowUp("and since 10 dec 2026?", before), "how many profiles did we send to Quillon since 10 December 2026");
  assert.equal(mergedFollowUp("what about Q3 2026", "how many profiles did we send in Q4 2026"), "how many profiles did we send in Q3 2026 (July to September)", "no 'in in'");
  assert.equal(mergedFollowUp("what about december 2026", "how many decisions did Brellis make in november 2026"), "how many decisions did Brellis make in December 2026", "'decisions' is not a month");
  assert.equal(mergedFollowUp("show marks for december", before), null, "a new question, not a period change");
});
ok("one period said once goes to every ask, with the word that leads into it", () => {
  assert.deepEqual(
    analyzeAsks("how many applications and how many placements in Q4 2026").parts.map((p) => p.text),
    ["How many applications in Q4 2026?", "How many placements in Q4 2026?"],
  );
  assert.deepEqual(
    analyzeAsks("how many profiles sent, and how many hires, in the first half of december 2026").parts.map((p) => p.text),
    ["How many profiles sent in the first half of december 2026?", "How many hires, in the first half of december 2026?"],
  );
  const parts: AskPart[] = [
    { text: "how many were placed", dependsOnPrevious: false },
    { text: "how many applied so far", dependsOnPrevious: false },
  ];
  assert.deepEqual(
    withMonth("in the first half of december 2026, how many were placed and how many applied so far", parts).map((p) => p.text),
    ["how many were placed from 1 to 15 December 2026", "how many applied so far"],
  );
  assert.deepEqual(withMonth("in oct vs dec 2026, how many were placed and how many applied", parts), parts, "two months named apart stay where they are");
});

// ── placements ──
ok("placements: a day range counts hire days; hires with only a month are counted apart and said once", () => {
  const d = guarded(placementsPlan("how many placements between 1 and 15 dec 2026", none));
  assert.equal(d.recipe, "placements");
  assert.equal(d.standalone, "How many placements from 1 to 15 December 2026");
  assert.match(sqlOf(d, 0), /count\(\*\) filter \(where outcome_on between '2026-12-01' and '2026-12-15'\) as placements/);
  assert.match(sqlOf(d, 0), /count\(\*\) filter \(where outcome_on is null and hired_month in \('2026-12'\)\) as hires_with_only_a_month/);
  const a = guarded(placementsPlan("how many hires after 15 nov 2026", none));
  assert.match(sqlOf(a, 0), /\(hired_month (?:= '2026-12'|between '2026-12' and '\d{4}-\d{2}') or outcome_on between '2026-11-16' and '\d{4}-\d{2}-\d{2}'\)/);
  const blocks = byRole(a, {
    totals: [{ placements: 3, people_hired: 3, companies: 3, hires_with_only_a_month: 2, data_up_to: "2026-12-24" }],
    group: [
      { company: "Quillon", placements: 1, people: 1 },
      { company: "Zentro", placements: 1, people: 1 },
      { company: "Brellis", placements: 1, people: 1 },
    ],
  });
  const h = String(recipeHead(a, blocks));
  assert.match(h, /^\*\*3\*\* placements after 15 November 2026: 3 people hired by 3 companies \[E1\]\./);
  assert.match(h, /\*\*2\*\* hires in November 2026 have only the month recorded, not the day/);
  assert.ok(verifyAnswer(h, blocks, "how many hires after 15 nov 2026").ok, h);
  const q4 = guarded(placementsPlan("placements from oct to dec 2026", none));
  assert.match(sqlOf(q4, 0), /hired_month between '2026-10' and '2026-12'/, "whole months count hires with only a month too");
});

// ── companies taken on (CRPs master: months only) ──
ok("onboarded: a quarter is named; a day range is answered by its CRP months, said once in one sentence", () => {
  const q4 = guarded(onboardedPlan("how many companies did we onboard in Q4 2026", none));
  assert.equal(q4.meta?.label, "Q4 2026 (October to December)");
  assert.equal(q4.meta?.crpNote, "");
  assert.match(sqlOf(q4, 0), /between '2026-10-01' and '2026-12-01'/);
  const d = guarded(onboardedPlan("how many companies did we onboard from 1 to 15 dec 2026", none));
  assert.equal(d.meta?.crpNote, "The CRPs master lists roles by month, not by day, so these are all the roles of December 2026, not only 1-15 December 2026.");
  const blocks = [
    block("E1", ["companies", "roles", "crp_lines", "openings", "openings_on_all_crp_lines"], [{ companies: 2, roles: 3, crp_lines: 3, openings: 9, openings_on_all_crp_lines: 9 }]),
    block("E2", ["company", "roles", "openings", "open_roles"], [
      { company: "Quillon", roles: 2, openings: 6, open_roles: 2 },
      { company: "Zentro", roles: 1, openings: 3, open_roles: 1 },
    ]),
  ];
  const h = String(recipeHead(d, blocks));
  assert.match(h, /^\*\*2\*\* companies were taken on in December 2026, with \*\*3\*\* roles and \*\*9\*\* openings/);
  assert.match(h, /\n\nThe CRPs master lists roles by month, not by day, so these are all the roles of December 2026, not only 1-15 December 2026\.$/);
  assert.equal(
    guarded(onboardedPlan("how many companies did we onboard till 15 dec 2026", none)).meta?.crpNote,
    "The CRPs master lists roles by month, not by day, so these are all the roles up to the end of December 2026, not only up to 15 December 2026.",
    "an open start counts every role up to that month, not the last 24 months",
  );
});

// ── applications ──
ok("applications: a day range on the day column; two months named apart set side by side", () => {
  const d = guarded(applicationsPlan("how many applications between 1 and 15 dec 2026", none));
  assert.match(sqlOf(d, 0), /applied_on between '2026-12-01' and '2026-12-15'/);
  const p = guarded(applicationsPlan("application count oct vs dec 2026", none));
  assert.equal(p.meta?.paired, true);
  assert.match(sqlOf(p, 0), /applied_month in \('2026-10', '2026-12'\)/);
  const last = p.calls.length - 1;
  assert.match(sqlOf(p, last), /as month_applied/);
  const blocks = [
    block("E1", ["applications", "from_assessed_pool", "assessed_pool_people", "from_people_outside_the_pool", "companies"], [{ applications: 900, from_assessed_pool: 120, assessed_pool_people: 80, from_people_outside_the_pool: 780, companies: 14 }]),
    block("E2", ["company", "applications", "from_assessed_pool", "assessed_pool_people"], [{ company: "Quillon", applications: 500, from_assessed_pool: 70, assessed_pool_people: 50 }, { company: "Zentro", applications: 400, from_assessed_pool: 50, assessed_pool_people: 30 }]),
    block("E3", ["company", "profiles_sent"], [{ company: "Quillon", profiles_sent: 12 }]),
    block("E4", ["month_applied", "applications", "from_assessed_pool"], [{ month_applied: "October 2026", applications: 550, from_assessed_pool: 65 }, { month_applied: "December 2026", applications: 350, from_assessed_pool: 55 }]),
  ];
  const h = String(recipeHead(p, blocks));
  assert.match(h, /Month by month: October 2026 \*\*550\*\* \(65 from our assessed pool\); December 2026 \*\*350\*\* \(55 from our assessed pool\) \[E4\]\./);
  assert.match(h, /^In October and December 2026/);
});

// ── profiles sent, company by company ──
ok("profiles sent by company: a day range counts a profile on its day, and says how many days are estimates", () => {
  const d = guarded(sentByCompanyMonthPlan("which companies did we send the most profiles to from 1 to 15 dec 2026", none));
  assert.equal(d.meta?.exact, true);
  assert.match(sqlOf(d, 0), /from shares where shared_on between '2026-12-01' and '2026-12-15'/);
  const blocks = [
    block("E1", ["profiles_sent", "people", "companies", "send_dates_estimated"], [{ profiles_sent: 12, people: 11, companies: 2, send_dates_estimated: 5 }]),
    block("E2", ["company", "profiles_sent", "people", "first_seen_on", "last_seen_on", "send_dates_estimated"], [
      { company: "Quillon", profiles_sent: 8, people: 8, first_seen_on: "2026-12-02", last_seen_on: "2026-12-14", send_dates_estimated: 3 },
      { company: "Zentro", profiles_sent: 4, people: 3, first_seen_on: "2026-12-05", last_seen_on: "2026-12-11", send_dates_estimated: 2 },
    ]),
  ];
  const h = String(recipeHead(d, blocks));
  assert.match(h, /^From 1 to 15 December 2026 we sent \*\*12\*\* profiles \(11 people\) to \*\*2\*\* companies \[E1\]; the most went to Quillon 8, Zentro 4 \[E2\]\./);
  assert.match(h, /A profile counts on the day it first appeared in the company's sheet: for \*\*5\*\* of the 12/);
  const m = guarded(sentByCompanyMonthPlan("which companies did we send the most profiles to in november 2026", none));
  assert.match(String(recipeHead(m, blocks)), /A profile's month is the day it first appeared/, "a whole month keeps its own words");
});

// ── a period's funnel ──
ok("month funnel over a day range: the steps name the period; estimated send days and month-only hires said once", () => {
  const f = guarded(monthFunnelPlan("funnel between 1 and 20 nov 2026", none));
  assert.equal(f.meta?.exact, true);
  assert.equal(f.standalone, "Funnel from 1 to 20 November 2026: applied, sent, company interviews, hired");
  assert.ok(f.calls.some((c) => /shared_on between '2026-11-01' and '2026-11-20'/.test(String((c as { sql?: string }).sql))));
  const r = {
    applications: 900, applications_from_assessed_pool: 120, pool_people_who_applied: 80, profiles_sent: 60, people_sent: 50, companies_sent_to: 14,
    people_with_a_company_interview_in_the_month: 12, company_interview_rounds_in_the_month: 15, hired_in_the_month: 1,
    people_sent_who_reached_an_interview: 9, profiles_that_reached_an_interview: 10, send_days_estimated: 7, hires_with_only_a_month: 2,
  };
  const h = String(recipeHead(f, [block("E1", Object.keys(r), [r])]));
  assert.match(h, /^\*\*Funnel from 1 to 20 November 2026\*\* \(each step counts what happened in that period/);
  assert.match(h, /For \*\*7\*\* of these profiles the send day is an estimate/);
  assert.match(h, /\*\*2\*\* hires in November 2026 have only the month recorded, not the day/);
  const q4 = guarded(monthFunnelPlan("funnel for Q4 2026", none));
  assert.deepEqual([q4.meta?.exact, q4.meta?.label], [false, "Q4 2026 (October to December)"]);
});

// ── the wordings each recipe catches, and the ones it leaves alone ──
ok("triggers: placements", () => {
  for (const q of [
    "no. of students selected between 1 and 15 dec 2026",
    "total offers received since october 2026",
    "hw many got placd in oct 2026",
    "how many conversions in Q2 2026",
    "num of people hired in the last 60 days",
    "company-wise selections since september 2026",
    "count of hires after 10 dec 2026",
    "placements till date",
  ])
    assert.equal(routeOf(q), "placements", q);
  for (const q of [
    "how many may get placed next month",
    "what actions should the team take this week to get more offers",
    "how many were selected for TR2 at Quillon",
    "how many got rejected in december 2026",
  ])
    assert.ok(!asksPlacements(q), q);
});
ok("triggers: companies taken on", () => {
  for (const q of ["JDs received last month", "how many new clients came in during q3 2026", "number of positions added in the first half of november 2026", "roles opened in the second half of october 2026", "how many firms did we onboard since 1 oct 2026"])
    assert.equal(routeOf(q), "onboarded", q);
  for (const q of ["how many companies hired our people in december 2026", "how many companies did we send profiles to in october 2026"]) assert.ok(!asksOnboarded(q), q);
});
ok("triggers: applications", () => {
  for (const q of ["applicant count for the first fortnight of december 2026", "applications per company since 20 nov 2026", "compare applications sept vs oct 2026", "how many applicants did we get between 10 and 20 nov 2026", "hw many applications came in nov 2026"])
    assert.equal(routeOf(q), "applications", q);
  for (const q of ["which students applied in december 2026 and got rejected", "who applied in the first half of december 2026"]) assert.ok(!asksApplications(q), q);
});
ok("triggers: profiles sent, company by company", () => {
  for (const q of ["to which clients did we forward the most profiles in sept 2026", "where did we share the most profiles in october 2026", "per company profile count since 15 nov 2026", "which organisations received the most cvs in the second half of november 2026", "top 3 clients by cvs sent in the first half of december 2026"])
    assert.equal(routeOf(q), "sent-by-company", q);
  for (const q of ["why were people rejected at Quillon in november 2026", "which companies rejected the most of our profiles in november 2026"]) assert.ok(!asksSentByCompanyMonth(q), q);
});
ok("triggers: a period's funnel", () => {
  for (const q of ["the pipeline for oct-nov 2026 from applied to hired", "how did the profiles shared between 1 and 10 december 2026 do", "what happened to the cvs we submitted since 15 nov 2026, stage wise", "sept 2026 funnel please", "q4 2026 at a glance: companies, applications, profiles shared and results"])
    assert.equal(routeOf(q), "month-funnel", q);
  assert.ok(!asksMonthFunnel("interviews in the pipeline next week"));
});
ok("triggers: rejections, most and all", () => {
  for (const q of ["which students got rejected most of the time", "who has been rejected the highest number of times", "learners who keep being rejected"]) assert.ok(asksRejectedMost(q), q);
  for (const q of ["which company turned down every single profile we sent", "clients who rejected all our candidates", "which firms rejected each of the profiles we shared"]) assert.ok(asksRejectedAll(q), q);
  assert.notEqual(rankingMode("which students did not clear most of the time"), "rounds", "not clearing is a rejection count, not rounds cleared");
  assert.equal(rankingMode("who cleared the most rounds"), "rounds");
});

console.log(`chat-periods selftest: ${n} groups passed`);
