/**
 * Self-test for the "Ask the pool" fixes of 2026-12-26 (pure parts only: no network, no database, no AI key):
 *   npx tsx scripts/chat-followups-selftest.ts
 * Questions from the app that went wrong: applications counted for the assessed pool only, a month's funnel split into pieces
 * that lost the month, placements answered with a rate, rankings by internal score alone, follow-ups ("go with only
 * december data", "least first") that lost the question before them, and complaints answered with a greeting.
 * Every person and company here is made up.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { applicationsPlan, asksApplications, asksMonthFunnel, asksPlacements, mergedFollowUp, monthOf, monthsOf, placementsPlan, rankingMode, rankingPlan, recipeHead, recipePlan } from "../src/lib/chat/recipes";
import { asksOnboarded, asksSkillsDemand, asksScreeningByCompany, asksNotSent, asksWhoIs, asksWhySelected, companyNeedPlan, matchesAppliedPlan, notSentPlan, onboardedPlan, payFloorOf, screeningByCompanyPlan, skillsDemandPlan, whyScreeningPlan } from "../src/lib/chat/recipes";
import { afterComplaint, asksResumeLinks, complaintOf, lastRealQuestion, termPlan } from "../src/lib/chat/intents";
import { asksDriver, asksHiredResume, asksProductCompare, missingSkillsPlan, productComparePlan, toolOutcomePlan } from "../src/lib/chat/recipes";
import { asksPrepEffect, otherProductHiresPlan, prepEffectPlan } from "../src/lib/chat/recipes";
import { asksSentByCompanyMonth, jobsOnce, rolesOnce, sentByCompanyMonthPlan } from "../src/lib/chat/recipes";
import { compileTool, overviewQueries, placementQueries } from "../src/lib/chat/tools";
import { asksCompanyFunnel, asksSentToCompany, informalWords, maskCompanies } from "../src/lib/chat/recipes";
import { verifyAnswer } from "../src/lib/chat/verify";
import { PRODUCT_RULES_REPLY, PRODUCTS_REPLY } from "../src/lib/chat/intents";
import { answerLead, keepWhole, partsRecipe, withMonth } from "../src/lib/chat/engine";
import { analyzeAsks, askKind } from "../src/lib/chat/split";
import { guardSql } from "../src/lib/chat/sql-guard";
import { AnswerGate, withoutHeadCopies } from "../src/lib/chat/gate";
import type { EvidenceBlock } from "../src/lib/chat/evidence";
import type { Plan } from "../src/lib/chat/planner";

let n = 0;
const ok = (name: string, fn: () => void) => {
  fn();
  n++;
  if (process.env.VERBOSE) console.log(`ok ${name}`);
};
const none = { people: [], companies: [], ambiguousPeople: [] };
const at = (...companies: string[]) => ({ ...none, companies });
const block = (id: string, columns: string[], rows: Array<Record<string, unknown>>): EvidenceBlock => ({ id, title: id, describe: "", sql: "", tool: "sql", columns, rows, total: rows.length, truncated: false });
const TODAY = "2026-12-26";
const DEC = monthOf("december", TODAY)!.ym.slice(0, 4);
const sqlOf = (p: Plan | null | undefined, i: number) => String((p?.calls[i] as { sql?: string } | undefined)?.sql ?? "");
/** every SQL call of a plan passes the read-only guard (entities only, one statement, length cap) */
const guarded = (p: Plan | null) => {
  assert.ok(p, "a plan");
  for (const c of p.calls) if (c.tool === "sql") assert.ok(guardSql(String((c as { sql?: string }).sql)).ok, `${(c as { title?: string }).title}: ${guardSql(String((c as { sql?: string }).sql)).ok ? "" : (guardSql(String((c as { sql?: string }).sql)) as { error: string }).error}`);
  return p;
};

// ── months ──
ok("months, typos and 'this month'", () => {
  assert.deepEqual(monthsOf("in decemeber how many applied", TODAY).map((m) => m.ym), ["2026-12"]);
  assert.deepEqual(monthsOf("dceember data", TODAY).map((m) => m.label), ["December 2026"]);
  assert.deepEqual(monthsOf("november vs december", TODAY).map((m) => m.crp), ["Nov", "Dec"]);
  assert.equal(monthOf("this month", TODAY)?.ym, "2026-12");
  assert.equal(monthOf("last month", TODAY)?.ym, "2026-11");
  assert.equal(monthOf("in march", "2026-01-10")?.ym, "2025-03", "a month later in the year than today is last year's");
  assert.equal(monthOf("may i know how many applied", TODAY), null, "'may' alone is not a month");
  assert.equal(monthOf("how many applied so far", TODAY), null);
});

// ── applications: everyone who applied, not the assessed pool only ──
ok("application questions are the applications recipe; reasons, résumés and matches are not", () => {
  for (const q of [
    "how many applications did Brellis get in december",
    "sort the december companies by number of applications",
    "which company got the fewest applications",
    "how many non assessed vs assessed people applied",
    "how many assessed people applied at least once",
    "why does Brellis have more applications than people, are they duplicates",
  ])
    assert.ok(asksApplications(q), q);
  for (const q of ["why did people not apply to Brellis", "give me the resumes of people who applied to Brellis", "who applied but was not sent", "how many matches did we find"]) assert.ok(!asksApplications(q), q);
});
// what we sent to one company, from sentBlocks: every product, the Academy assessed statuses, the CRPs master (2026-12-27)
const FUNNEL_COLS = ["company", "product", "profiles", "hired", "rejected", "candidate_left", "no_result_yet"];
const STATUS_COLS = ["company", "profiles_sent", "people_sent", "rows_repeating_a_person", "hired", "rejected", "in_company_rounds", "sent_no_reply_yet", "on_hold", "role_closed", "no_show"];
const CRP_COLS = ["company", "roles", "open_roles", "roles_on_hold", "roles_closed", "academy_sent_crps_master", "sheet_rows_read"];
// our screening tool's runs for one company (toolRunsCall, 2026-12-27)
const TOOL_COLS = ["role", "screened_on", "applicant_tab", "applicants_checked", "met_every_must_have", "passed_every_check", "shortlisted", "shortlist_cap", "pool_people_checked", "pool_people_shortlisted", "runs", "applicants_checked_in_all", "met_every_must_have_in_all", "shortlisted_in_all"];
const brellisFunnel = (id: string) =>
  block(id, FUNNEL_COLS, [
    { company: "Brellis", product: "Academy assessed", profiles: 12, hired: 1, rejected: 4, candidate_left: 0, no_result_yet: 7 },
    { company: "Brellis", product: "Edge 2.0", profiles: 6, hired: 0, rejected: 2, candidate_left: 1, no_result_yet: 3 },
    { company: "Brellis", product: "All products", profiles: 18, hired: 1, rejected: 6, candidate_left: 1, no_result_yet: 10 },
  ]);
// one company's applications in ONE block, rows by kind (total, stage, HubSpot stage, post): each read of job_applications cost
// about 1.5 s, and four of them ran past the 6 s limit (2026-12-27)
const APPS_K_COLS = ["kind", "company", "label", "stage_group_of", "applications", "from_assessed_pool", "assessed_pool_people", "from_people_outside_the_pool", "pool_applicants_sent", "job_posts"];
const appsK = (id: string, total: Record<string, unknown>, rest: Array<Record<string, unknown>>) => block(id, APPS_K_COLS, [{ kind: "total", company: "Brellis", label: null, stage_group_of: null, ...total }, ...rest.map((x) => ({ company: "Brellis", ...x }))]);
ok("one company: every application, the assessed part, where they stand and what we sent (every product)", () => {
  const p = guarded(applicationsPlan("How many applications did Brellis get in December?", at("Brellis")));
  assert.equal(p.recipe, "applications");
  assert.equal(p.meta?.mode, "company");
  assert.deepEqual(p.meta?.blocks, ["apps", "funnel", "statuses", "crp", "tabs", "dup"]);
  // one read of HubSpot's applications, the kinds a union over it
  assert.match(sqlOf(p, 0), /^with ja as \(select company, stage_group, stage, role, job_id, uid, from_pool from job_applications where true and company in \('Brellis'\) and applied_month = '\d{4}-12'\) select 'total' as kind/);
  assert.match(sqlOf(p, 0), /union all select 'hubspot', company, stage, stage_group, .* union all select 'post', company, role, .* count\(\*\) over \(\) from ja group by company, role/s);
  assert.equal((sqlOf(p, 0).match(/job_applications/g) ?? []).length, 1);
  // which of the pool's applicants we sent (v-r14: 12 of the 176)
  assert.match(sqlOf(p, 0), /count\(distinct uid\) filter \(where exists \(select 1 from shares s where s\.uid = ja\.uid and s\.company = ja\.company\)\) as pool_applicants_sent/);
  assert.match(sqlOf(p, 1), /from product_funnel where kind = 'shared' and company in \('Brellis'\) group by company, product union all select company, 'All products' as product/);
  assert.match(sqlOf(p, 2), /from shares where company in \('Brellis'\) and shared_month = '\d{4}-12' group by company/);
  assert.match(sqlOf(p, 3), /from requirements where company in \('Brellis'\) group by company, 2, crp_month, crp_year\) r group by company/);
  // the sheet's tabs, their dates taken out of the name (the number check blanks dates in the answer)
  assert.match(sqlOf(p, 4), /regexp_replace\(role, .*\) as sheet_tab, sum\(profiles\) as profiles/);
  const apps = appsK("E1", { applications: 339, from_assessed_pool: 124, assessed_pool_people: 98, from_people_outside_the_pool: 215, pool_applicants_sent: 3, job_posts: null }, [
    { kind: "stage", label: "applied", applications: 300, from_assessed_pool: 100 },
    { kind: "stage", label: "rejected", applications: 39, from_assessed_pool: 24 },
    { kind: "hubspot", label: "Applied", stage_group_of: "applied", applications: 300, from_assessed_pool: 100 },
    { kind: "hubspot", label: "Resume Screening Round Rejected", stage_group_of: "rejected", applications: 30, from_assessed_pool: 20 },
    { kind: "hubspot", label: "TR 1 Rejected", stage_group_of: "rejected", applications: 9, from_assessed_pool: 4 },
  ]);
  const crp12 = block("E4", CRP_COLS, [{ company: "Brellis", roles: 2, open_roles: 1, roles_on_hold: 1, roles_closed: 0, academy_sent_crps_master: 12, sheet_rows_read: 12 }]);
  const blocks1 = [apps, brellisFunnel("E2"), block("E3", STATUS_COLS, [{ company: "Brellis", profiles_sent: 3, people_sent: 3, rows_repeating_a_person: 0, hired: 0, rejected: 1, in_company_rounds: 1, sent_no_reply_yet: 1, on_hold: 0, role_closed: 0, no_show: 0 }]), crp12];
  const head = String(recipeHead(p, blocks1));
  assert.match(head, /^\*\*Brellis\*\* received \*\*339\*\* applications in December \d{4} \[E1\]: 124 from 98 people in our assessed pool, and 215 from people outside the pool/);
  // "applicants", not "people who applied": the HubSpot stage "Applied" is a row name of the block (2026-12-27)
  assert.match(head, /We sent \*\*3\*\* of these 98 assessed-pool applicants to Brellis \[E1\]\./);
  assert.match(head, /Where those applications stand: still at applied 300, rejected 39 \[E1\]/);
  // HubSpot's own stage names, each count next to its name (v-r14 / v-n033)
  assert.match(head, /By HubSpot stage: "Applied" 300 \(100\), "Resume Screening Round Rejected" 30 \(20\), "TR 1 Rejected" 9 \(4\) \(in brackets, from our assessed pool\) \[E1\]\./);
  // a period cuts the Academy assessed sends only; the sheet's all-time total says it has no send dates
  assert.match(head, /In December \d{4} we sent \*\*3\*\* Academy assessed profiles to Brellis \[E3\]: 1 rejected, 1 in the company's rounds now, 1 sent with no reply yet\./);
  assert.match(head, /In all \(the sheets keep no send dates for the other products\), we sent \*\*18\*\* profiles to Brellis counting every product \(12 Academy assessed, 6 Edge 2\.0\) \[E2\]\. Where they stand: \*\*1\*\* hired, 6 rejected, 1 candidate left \(backed out or did not attend\), \*\*10\*\* no result yet/);
  assert.match(head, /Brellis' roles in the CRPs master: 1 open, 1 on hold \[E4\]; on hold and closed roles are not active\./);
  assert.ok(verifyAnswer(head, blocks1, "How many applications did Brellis get in December?").ok, JSON.stringify(verifyAnswer(head, blocks1, "x")));
  // one HubSpot stage per group: the grouped line would say it twice, so only HubSpot's own names
  const oneEach = String(recipeHead(p, [appsK("E1", { applications: 40, from_assessed_pool: 10, assessed_pool_people: 9, from_people_outside_the_pool: 30, pool_applicants_sent: 0, job_posts: null }, [{ kind: "stage", label: "applied", applications: 40, from_assessed_pool: 10 }, { kind: "hubspot", label: "Applied", stage_group_of: "applied", applications: 40, from_assessed_pool: 10 }]), brellisFunnel("E2")]));
  assert.doesNotMatch(oneEach, /Where those applications stand/);
  assert.match(oneEach, /By HubSpot stage: "Applied" 40 \(10\)/);
  // a company whose sheet isn't read: the CRPs master's count, never "we sent 0"
  const q2 = guarded(applicationsPlan("how many applied to Brellis and how many did we share?", at("Brellis")));
  const noneBlocks = [apps, block("E2", FUNNEL_COLS, []), block("E3", STATUS_COLS, []), block("E4", CRP_COLS, [{ company: "Brellis", roles: 1, open_roles: 1, roles_on_hold: 0, roles_closed: 0, academy_sent_crps_master: 8, sheet_rows_read: 0 }])];
  const none = String(recipeHead(q2, noneBlocks));
  assert.match(none, /Brellis' company sheet isn't connected \(or holds no profiles yet\), so outcomes aren't recorded; the CRPs master counts \*\*8\*\* Academy profiles sent \[E4\]\./);
  assert.doesNotMatch(none, /sent \*\*0\*\* profiles|sent 0 profiles/);
  assert.ok(verifyAnswer(none, noneBlocks, "how many applied to Brellis").ok, JSON.stringify(verifyAnswer(none, noneBlocks, "x")));
  // no period: every product first, then the Academy assessed statuses when they say more (all on hold)
  const allTime = String(recipeHead(q2, [apps, brellisFunnel("E2"), block("E3", STATUS_COLS, [{ company: "Brellis", profiles_sent: 12, people_sent: 11, rows_repeating_a_person: 1, hired: 0, rejected: 0, in_company_rounds: 0, sent_no_reply_yet: 0, on_hold: 12, role_closed: 0, no_show: 0 }]), block("E4", CRP_COLS, [])]));
  assert.match(allTime, /We sent \*\*18\*\* profiles to Brellis counting every product \(12 Academy assessed, 6 Edge 2\.0\) \[E2\]\./);
  assert.match(allTime, /The \*\*12\*\* Academy assessed profiles: 12 on hold \(the role is paused\) \[E3\]\. 1 row repeats a person, so \*\*11\*\* different people were sent \(a person can be sent for a second role or tab\) \[E3\]\./);
  // the sheet holds profiles but none from our assessed pool: said, so the reader knows why there are no names (v-r19)
  const noPool = String(recipeHead(q2, [apps, brellisFunnel("E2"), block("E3", STATUS_COLS, []), block("E4", CRP_COLS, [])]));
  assert.match(noPool, /No profile from our assessed pool was sent to Brellis, so names and rounds aren't known for these \[E3\]\./);
  // two or more sheet tabs: each tab's profiles, every product
  const tabs = block("E5", ["company", "sheet_tab", "profiles", "academy_assessed", "no_result_yet"], [{ company: "Brellis", sheet_tab: "JD-1 || QA", profiles: 11, academy_assessed: 8, no_result_yet: 5 }, { company: "Brellis", sheet_tab: "JD-2 || SDE", profiles: 7, academy_assessed: 4, no_result_yet: 5 }]);
  const withTabs = String(recipeHead(q2, [apps, brellisFunnel("E2"), block("E3", STATUS_COLS, []), block("E4", CRP_COLS, []), tabs]));
  assert.match(withTabs, /By sheet tab \(every product\): "JD-1 \|\| QA" 11, "JD-2 \|\| SDE" 7 \[E5\]\./);
  // a tab named with a date or a year gets a line of its own, so its count is never bound to the next tab's name (2026-12-27)
  const dated = block("E5", tabs.columns, [{ company: "Brellis", sheet_tab: "Batch 4- Jul 1 ,2026", profiles: 16, academy_assessed: 0, no_result_yet: 5 }, { company: "Brellis", sheet_tab: "JD-1", profiles: 9, academy_assessed: 4, no_result_yet: 5 }]);
  const datedBlocks = [apps, brellisFunnel("E2"), block("E3", STATUS_COLS, []), block("E4", CRP_COLS, []), dated];
  const withDated = String(recipeHead(q2, datedBlocks));
  assert.match(withDated, /By sheet tab \(every product\) \[E5\]:\n- "Batch 4- Jul 1 ,2026": 16\n- "JD-1": 9/);
  assert.ok(verifyAnswer(withDated, datedBlocks, "how many applied to Brellis").ok, JSON.stringify(verifyAnswer(withDated, datedBlocks, "x")));
  // "how many cleared résumé screening" with no sheet: not recorded, said so
  const sc = guarded(applicationsPlan("for Brellis how many applied, how many we sent and how many cleared résumé screening?", at("Brellis")));
  // 2026-12-27: our screening tool's check of every applicant comes along (its own block, "tool"), named as ours
  assert.deepEqual(sc.meta?.blocks, ["apps", "funnel", "statuses", "crp", "tabs", "screen", "tool", "dup"]);
  assert.match(sqlOf(sc, 5), /from \(select company, role, product, max\(reached\) as reached, .* from product_rounds where round = 'Resume \/ profile screening' and company in \('Brellis'\) group by company, role, product\) x/);
  assert.match(sqlOf(sc, 6), /from screening_runs where company = 'Brellis' and latest_for_its_tab/);
  const toolB = block("E7", TOOL_COLS, [{ role: "Analyst", screened_on: "2026-12-10", applicant_tab: "Need to shortlist", applicants_checked: 180, met_every_must_have: 95, passed_every_check: 40, shortlisted: 20, shortlist_cap: 20, pool_people_checked: 33, pool_people_shortlisted: 7, runs: 1, applicants_checked_in_all: 180, met_every_must_have_in_all: 95, shortlisted_in_all: 20 }]);
  const scBlocks = [apps, block("E2", FUNNEL_COLS, []), block("E3", STATUS_COLS, []), block("E4", CRP_COLS, []), block("E5", ["company", "sheet_tab", "profiles"], []), block("E6", ["company", "academy_assessed_reached"], []), toolB];
  const scHead = String(recipeHead(sc, scBlocks));
  assert.match(scHead, /How many cleared résumé screening at Brellis isn't recorded: its company sheet isn't connected \[E6\]\./);
  assert.match(scHead, /Our screening tool checked \*\*180\*\* Brellis applicants on 10 Dec 2026 \(everyone in the applicant tab, not only our pool\): \*\*95\*\* met every must-have skill, 40 passed every check, and it shortlisted its top \*\*20\*\*, 7 of them from our assessed pool \[E7\]\./);
  assert.ok(verifyAnswer(scHead, scBlocks, "for Brellis how many cleared résumé screening").ok);
});
ok("'are the rest duplicates?': not duplicates, two posts, said first with its numbers", () => {
  const p = guarded(applicationsPlan("125 applications were made to Brellis by 98 people, remaing are duplicates or what", at("Brellis")));
  assert.equal(p.meta?.dup, true);
  // one company: the posts are rows of the apps block (one read of job_applications), so there is no roles block (2026-12-27)
  assert.deepEqual(p.meta?.blocks, ["apps", "funnel", "statuses", "crp", "tabs", "dup"]);
  assert.match(sqlOf(p, 5), /count\(\*\) filter \(where x\.posts >= 2\) as applied_to_more_than_one_post, count\(\*\) filter \(where x\.repeats > 0\) as applied_twice_to_one_post, count\(\*\) filter \(where x\.posts = p\.pool_posts\) as applied_to_every_post/);
  // pool people only: the light applications view
  assert.match(sqlOf(p, 5), /from applications where true and company in \('Brellis'\)/);
  assert.doesNotMatch(sqlOf(p, 5), /job_applications/);
  assert.match(sqlOf(p, 0), /union all select 'post', company, role, null::text, count\(\*\), count\(\*\) filter \(where from_pool\), null::bigint, null::bigint, null::bigint, count\(\*\) over \(\) from ja group by company, role/);
  const dup = block("E6", ["company", "pool_people", "pool_applications", "applied_to_more_than_one_post", "applied_twice_to_one_post", "applied_to_every_post", "posts_with_pool_applicants"], [{ company: "Brellis", pool_people: 98, pool_applications: 125, applied_to_more_than_one_post: 27, applied_twice_to_one_post: 0, applied_to_every_post: 27, posts_with_pool_applicants: 2 }]);
  const posts = [
    { kind: "post", label: "Android Intern A", applications: 981, from_assessed_pool: 84, job_posts: 2 },
    { kind: "post", label: "Android Intern B", applications: 41, from_assessed_pool: 41, job_posts: 2 },
  ];
  const appsTotal = { applications: 1022, from_assessed_pool: 125, assessed_pool_people: 98, from_people_outside_the_pool: 897, pool_applicants_sent: 4, job_posts: null };
  const blocks = [appsK("E1", appsTotal, posts), block("E2", FUNNEL_COLS, []), block("E3", STATUS_COLS, []), block("E4", CRP_COLS, []), block("E5", ["company", "sheet_tab", "profiles"], []), dup];
  const head = String(recipeHead(p, blocks));
  assert.match(head, /^They aren't duplicates: Brellis had \*\*2\*\* job posts, and \*\*27\*\* of the 98 pool people applied to both; nobody applied twice to the same post \[E6\]\. That makes \*\*125\*\* applications from \*\*98\*\* people \[E6\]\./);
  // two posts: "applied to all" is never said; that needs three or more posts
  assert.doesNotMatch(head, /applied to all/);
  assert.match(head, /\*\*By job post\*\* \(applications; in brackets, from our assessed pool\): Android Intern A 981 \(84\); Android Intern B 41 \(41\) \[E1\]/);
  assert.ok(verifyAnswer(head, blocks, "are the rest duplicates").ok, JSON.stringify(verifyAnswer(head, blocks, "x")));
  // real repeats are called repeats
  const rep = String(recipeHead(p, [...blocks.slice(0, 5), block("E6", dup.columns, [{ ...dup.rows[0], applied_to_more_than_one_post: 0, applied_twice_to_one_post: 5 }])]));
  assert.match(rep, /^Brellis had \*\*2\*\* job posts: \*\*5\*\* of the 98 pool people applied more than once to the same post \(repeat applications in HubSpot\)/);
  // three posts, every pool applicant's post among them: "and N applied to all three" (two columns equal, no sum made here)
  const three = [...posts.map((x) => ({ ...x, job_posts: 3 })), { kind: "post", label: "Android Intern C", applications: 20, from_assessed_pool: 12, job_posts: 3 }];
  const all3 = String(recipeHead(p, [appsK("E1", appsTotal, three), ...blocks.slice(1, 5), block("E6", dup.columns, [{ ...dup.rows[0], applied_to_every_post: 9, posts_with_pool_applicants: 3 }])]));
  assert.match(all3, /\*\*27\*\* of the 98 pool people applied to more than one of them, and \*\*9\*\* applied to all three; nobody applied twice/);
  // the posts are unknown (no post rows): the answer still comes first, without a number of posts it can't show
  const noRoles = String(recipeHead(p, [appsK("E1", appsTotal, []), ...blocks.slice(1, 5), dup]));
  assert.match(noRoles, /^They aren't duplicates: \*\*27\*\* of the 98 pool people applied to more than one post at Brellis; nobody applied twice to the same post \[E6\]\. That makes \*\*125\*\* applications from \*\*98\*\* people \[E6\]\./);
});
ok("assessed vs not assessed: applications counted, outsiders never counted as people", () => {
  const p = guarded(applicationsPlan("how many non assessed vs assessed people applied", none));
  assert.equal(p.meta?.mode, "pool");
  assert.ok(p.notes?.some((x) => /Never say no non-assessed person applied/.test(x)));
  assert.equal(p.meta?.focus, "both");
  const e1 = block("E1", ["applications", "from_assessed_pool", "assessed_pool_people_who_applied", "from_people_outside_the_pool", "pct_from_assessed_pool"], [{ applications: 1000, from_assessed_pool: 200, assessed_pool_people_who_applied: 150, from_people_outside_the_pool: 800, pct_from_assessed_pool: 20 }]);
  const e2 = block("E2", ["assessed_pool_people", "applied_at_least_once", "not_applied_yet", "applied_pct", "academy_non_assessed_people_known"], [{ assessed_pool_people: 400, applied_at_least_once: 150, not_applied_yet: 250, applied_pct: 37.5, academy_non_assessed_people_known: 60 }]);
  // one opening per ask (2026-12-27): both sides first, not the all-time total
  const head = String(recipeHead(p, [e1, e2]));
  assert.match(head, /^So far, \*\*150\*\* people from our assessed pool made \*\*200\*\* of the \*\*1,000\*\* applications in HubSpot \(20%\) \[E1\]\.\n\nThe other \*\*800\*\* came from people outside the pool, whom HubSpot doesn't identify: how many of them are Academy non-assessed learners is unknown, not zero \[E1\]\./);
  assert.ok(verifyAnswer(head, [e1, e2], "how many non assessed vs assessed people applied").ok);
  // the pool's reach: how many are in the pool, how many applied at least once, how many have not
  const reach = guarded(applicationsPlan("how many assesed were there and how many applied atleast 1", none));
  assert.equal(reach.meta?.focus, "reach");
  assert.match(sqlOf(reach, 1), /as not_applied_yet,\s+round\(100\.0 \* \(select count\(\*\) from people p where p\.uid in \(select uid from applications where true\)\) \/ nullif\(\(select count\(\*\) from people\), 0\), 1\) as applied_pct/);
  assert.match(String(recipeHead(reach, [e1, e2])), /^\*\*400\*\* people are in our assessed pool; \*\*150\*\* of them \(37\.5%\) applied at least once and \*\*250\*\* have not \[E2\]\./);
  // a month keeps its filter in every subquery
  assert.match(sqlOf(guarded(applicationsPlan("how many assessed people applied at least once in december", none)), 1), /where true and applied_month = '\d{4}-12'\)\) as applied_at_least_once/);
  // "what about the non assessed pool?" right after an applications question keeps its month, and says what can't be counted
  const f = guarded(applicationsPlan("what about non assesed pool", none, "how many applications came in december"));
  assert.equal(f.meta?.mode, "pool");
  assert.equal(f.meta?.focus, "non");
  assert.match(sqlOf(f, 0), /applied_month = '\d{4}-12'/);
  const non = String(recipeHead(f, [e1, e2, block("E3", ["profiles_sent", "hired", "rejected", "no_result_yet"], [{ profiles_sent: 90, hired: 3, rejected: 40, no_result_yet: 47 }])]));
  assert.match(non, /^We know of \*\*60\*\* Academy non-assessed learners, but how many of them applied can't be counted: HubSpot identifies only people in our assessed pool \[E2\]\./);
  assert.match(non, /What is known: we sent \*\*90\*\* Academy non-assessed profiles to companies, and \*\*3\*\* were hired \[E3\]\./);
  assert.doesNotMatch(non, /\bno non-assessed\b|\b0 non-assessed\b/);
  // "which products have active applications": open applications, pool against outside (product not recorded), then the sends
  // with no result yet by product; the product comparison no longer takes it
  const open = guarded(applicationsPlan("Which products have active applications in our placement records", none));
  assert.equal(open.meta?.focus, "open");
  assert.ok(!asksProductCompare("Which products have active applications in our placement records"));
  assert.ok(asksProductCompare("how many profiles did each product send and how many were hired"));
  assert.match(sqlOf(open, 0), /where stage_group in \('applied', 'in_process', 'progressing'\)/);
  const openHead = String(recipeHead(open, [block("E1", ["open_applications", "open_from_assessed_pool", "assessed_pool_people_with_open_applications", "open_from_people_outside_the_pool"], [{ open_applications: 900, open_from_assessed_pool: 300, assessed_pool_people_with_open_applications: 120, open_from_people_outside_the_pool: 600 }]), block("E2", ["product", "no_result_yet", "profiles"], [{ product: "Academy assessed", no_result_yet: 40, profiles: 100 }, { product: "Edge 2.0", no_result_yet: 70, profiles: 200 }])]));
  assert.match(openHead, /^In HubSpot, \*\*300\*\* applications still open \(at Applied, moving ahead or waiting\) are from \*\*120\*\* people in our assessed pool, and \*\*600\*\* are from people outside the pool, whose product isn't recorded \[E1\]\.\n\nProfiles we sent that have no final result yet, by product: Academy assessed 40, Edge 2\.0 70 \[E2\]\./);
});
ok("the companies taken on in a month, zeros included, in the order asked", () => {
  const p = guarded(applicationsPlan("sort december onboarded companies by applications, least first", none));
  assert.equal(p.meta?.mode, "crp");
  assert.equal(p.meta?.dir, "asc");
  assert.match(sqlOf(p, 0), /from q left join a on a\.job_id = q\.job_id group by q\.company order by applications asc/);
  // each role once: a job listed on two CRP lines is one role, and "NA" / "-" are not job ids (2026-12-26)
  assert.match(sqlOf(p, 0), /group by company, 2, crp_month, crp_year/);
  assert.match(sqlOf(p, 0), /case when job_id ~\* '\^\[0-9a-f\]\{8\}-' then job_id end/);
  assert.match(sqlOf(p, 1), /\(select coalesce\(sum\(crp_lines\), 0\) from q\) as crp_lines/);
  assert.match(sqlOf(p, 1), /as companies_with_no_applications/);
  assert.ok(p.notes?.some((x) => /do not guess why a company has few or no applications/.test(x)));
  const e1 = block("E1", ["company", "roles", "openings", "applications", "from_assessed_pool"], [{ company: "Zentro", roles: 1, openings: 2, applications: 0, from_assessed_pool: 0 }, { company: "Quillon", roles: 2, openings: 3, applications: 41, from_assessed_pool: 40 }]);
  const e2 = block("E2", ["companies", "roles", "crp_lines", "openings", "applications", "from_assessed_pool", "companies_with_no_applications"], [{ companies: 2, roles: 3, crp_lines: 4, openings: 5, applications: 41, from_assessed_pool: 40, companies_with_no_applications: 1 }]);
  const head = String(recipeHead(p, [e1, e2]));
  // "fewest first": the zero count and its names are the answer, then the total and the pool's part (2026-12-26 review)
  assert.match(
    head,
    /^\*\*1\*\* of the 2 December \d{4} companies have no applications yet for their December \d{4} roles: Zentro \[E1, E2\]\.\nIn all, the 3 roles \(4 CRP lines: some roles are listed twice\) of the 2 December \d{4} companies got \*\*41\*\* applications, \*\*40\*\* of them from our assessed pool \[E1, E2\]\.\n\n\*\*December \d{4} companies, by applications received\*\* \(.*fewest first\) \[E1\]:\n- Zentro: 0\n- Quillon \(2 roles\): 41 \(40\)$/,
  );
  const d = guarded(applicationsPlan("sort the december companies by applications highest to lowest", none));
  assert.equal(d.meta?.dir, "desc", "'highest to lowest' is most first");
  const dc = guarded(applicationsPlan("sort december onboarded companies by applications, highest first", none));
  assert.equal(dc.meta?.mode, "crp");
  assert.equal(dc.meta?.dir, "desc");
  const dh = String(recipeHead(dc, [block("E1", e1.columns, [...e1.rows].reverse()), e2]));
  assert.match(dh, /^\*\*Quillon\*\* got the most applications to its December \d{4} roles: \*\*41\*\*; the 3 roles \(4 CRP lines: some roles are listed twice\) of the 2 December \d{4} companies got \*\*41\*\* in all, \*\*40\*\* of them from our assessed pool \[E1, E2\]\.\n\*\*1\*\* of the 2 December \d{4} companies have no applications yet for their December \d{4} roles: Zentro \[E1, E2\]\./);
  // no zero count from SQL: no zero sentence (a count made from the rows would be a number no SQL gave)
  assert.doesNotMatch(String(recipeHead(p, [e1, block("E2", ["companies", "roles", "applications"], [{ companies: 2, roles: 3, applications: 41 }])])), /no applications yet|Every one of/);
});

// ── a month at a glance ──
ok("a month's funnel is one recipe and one message", () => {
  const q = "december how many companies, how many applied, how many we shared, stage wise adding up to 100%";
  assert.ok(asksMonthFunnel(q));
  assert.ok(!asksMonthFunnel("how many placements in december"));
  assert.ok(!asksMonthFunnel("why were december profiles rejected"));
  const p = guarded(recipePlan(q, none, false));
  assert.equal(p.recipe, "month-funnel");
  assert.match(sqlOf(p, 1), /round\(100\.0 \* count\(\*\) \/ sum\(count\(\*\)\) over \(\), 1\) as pct/);
  const parts = analyzeAsks(q);
  if (parts.mode === "split") assert.ok(keepWhole(q, parts.parts), "not split into pieces that lose the month");
  const head = String(
    recipeHead(p, [
      block("E1", ["companies_taken_on", "roles_taken_on", "applications", "applications_from_assessed_pool", "profiles_sent", "companies_sent_to", "profiles_that_reached_an_interview", "hired_in_the_month"], [{ companies_taken_on: 31, roles_taken_on: 42, applications: 7000, applications_from_assessed_pool: 900, profiles_sent: 80, companies_sent_to: 12, profiles_that_reached_an_interview: 20, hired_in_the_month: 3 }]),
      block("E2", ["outcome", "profiles", "pct"], [{ outcome: "sent, rounds not started", profiles: 60, pct: 75 }, { outcome: "rejected at resume screening", profiles: 20, pct: 25 }]),
    ]),
  );
  assert.match(head, /- Companies taken on: \*\*31\*\*, with 42 roles/);
  assert.match(head, /\*\*Where the 80 profiles sent in December \d{4} stand now\*\* \(these add up to 100%\) \[E2\]:\n- sent, rounds not started: 60 \(75%\)\n- rejected at resume screening: 20 \(25%\)/);
});
ok("a month's sends: the head leads with what was asked, and where they stand adds up to 100%", () => {
  const e1 = block(
    "E1",
    ["companies_taken_on", "roles_taken_on", "crp_lines", "applications", "applications_from_assessed_pool", "pool_people_who_applied", "profiles_sent", "people_sent", "companies_sent_to", "profiles_that_reached_an_interview", "people_sent_who_reached_an_interview", "people_with_a_company_interview_in_the_month", "company_interview_rounds_in_the_month", "hired_in_the_month"],
    [{ companies_taken_on: 3, roles_taken_on: 4, crp_lines: 5, applications: 900, applications_from_assessed_pool: 120, pool_people_who_applied: 40, profiles_sent: 10, people_sent: 8, companies_sent_to: 3, profiles_that_reached_an_interview: 3, people_sent_who_reached_an_interview: 2, people_with_a_company_interview_in_the_month: 5, company_interview_rounds_in_the_month: 7, hired_in_the_month: 1 }],
  );
  const e2 = block("E2", ["outcome", "profiles", "pct"], [{ outcome: "sent, rounds not started", profiles: 5, pct: 50 }, { outcome: "rejected at resume / profile screening", profiles: 3, pct: 30 }, { outcome: "rejected at assignment", profiles: 1, pct: 10 }, { outcome: "hired", profiles: 1, pct: 10 }]);
  const e3 = block("E3", ["company", "profiles_sent", "hired", "rejected"], [{ company: "Quillon", profiles_sent: 6, hired: 1, rejected: 2 }]);
  const e4 = block("E4", ["profiles", "hired", "hired_pct", "rejected", "rejected_pct", "rounds_not_started", "rounds_not_started_pct", "role_on_hold", "role_on_hold_pct"], [{ profiles: 10, hired: 1, hired_pct: 10, rejected: 4, rejected_pct: 40, rounds_not_started: 5, rounds_not_started_pct: 50, role_on_hold: 0, role_on_hold_pct: 0 }]);
  const sent = guarded(recipePlan("in december how many profiles did we send and what happened to them, stage wise in percentages adding to 100", none, false));
  assert.equal(sent.recipe, "month-funnel");
  assert.equal(sent.meta?.focus, "sent");
  assert.match(sqlOf(sent, 3), /count\(\*\) filter \(where status = 'rejected'\) as rejected, round\(100\.0 \* count\(\*\) filter \(where status = 'rejected'\) \/ nullif\(count\(\*\), 0\), 1\) as rejected_pct/);
  assert.match(sqlOf(sent, 0), /as people_sent_who_reached_an_interview/);
  const h = String(recipeHead(sent, [e1, e2, e3, e4]));
  assert.match(h, /^\*\*10\*\* profiles sent in December \d{4} \(8 people\), to 3 companies; 2 people \(3 profiles\) reached a company interview so far \[E1\]\./);
  assert.match(h, /\*\*Where the 10 profiles sent in December \d{4} stand now\*\* \(these add up to 100%\) \[E4\]:\n- Hired: \*\*1\*\* \(10%\)\n- Rejected: \*\*4\*\* \(40%\)\n- Sent, rounds not started yet: \*\*5\*\* \(50%\)\nRejected, by round: 3 rejected at resume \/ profile screening \(30%\), 1 rejected at assignment \(10%\) \[E2\]\.$/);
  assert.doesNotMatch(h, /Companies taken on|Role on hold/, "nothing unasked first, and no empty group");
  const funnel = guarded(recipePlan("december funnel from applied to sent to interviews to hired", none, false));
  assert.equal(funnel.meta?.focus, "funnel");
  const f = String(recipeHead(funnel, [e1, e2, e3, e4]));
  assert.match(f, /^\*\*December \d{4} funnel\*\* \(each step counts what happened in that month, not one group of people moving down\) \[E1\]:\n- Applied: \*\*900\*\* applications; 120 of them by 40 people in our assessed pool\n- Sent: \*\*10\*\* profiles \(8 people\) to 3 companies\n- Company interviews held: \*\*5\*\* of our people, in 7 rounds\n- Hired in December \d{4}: \*\*1\*\* \(sent in any month\)\n\nFollowing only the 10 profiles sent in December \d{4}: 2 people \(3 profiles\) reached a company interview so far \[E1\]\./);
  const glance = guarded(recipePlan("december how many companies, how many applied, how many we shared, stage wise adding up to 100%", none, false));
  assert.equal(glance.meta?.focus, "glance");
  assert.match(String(recipeHead(glance, [e1, e2, e3, e4])), /^\*\*December \d{4} at a glance\*\* \[E1\]:\n- Companies taken on: \*\*3\*\*, with 4 roles \(5 CRP lines: some roles are listed twice\)\n- Applications: \*\*900\*\*/);
});
ok("each role once: one row per job and month, placeholder job ids never join two roles", () => {
  const s = rolesOnce("company = 'Quillon'");
  assert.match(s, /^select company, coalesce\(case when job_id ~\* '\^\[0-9a-f\]\{8\}-' then job_id end, 'role:' \|\| coalesce\(role, ''\)\) as role_key, crp_month, crp_year/);
  assert.match(s, /max\(coalesce\(academy_sent, 0\)\) as academy_sent, [\s\S]* count\(\*\) as crp_lines\s+from requirements where company = 'Quillon' group by company, 2, crp_month, crp_year$/);
  assert.match(s, /case when bool_or\(state = 'open'\) then 'open' when bool_or\(state = 'on_hold'\) then 'on_hold'/, "open if any of its lines is open");
});
// 2026-12-27: a job listed in October and again in December was two roles in every all-time count ("319 role listings": 297
// jobs). The self-tests have no database, so the rule is checked in the SQL itself, and the plans that count over several
// months are checked to use it
ok("each job once across months: one row per job, openings once, the state of its latest month", () => {
  const s = jobsOnce("company = 'Quillon'");
  assert.ok(guardSql(`select count(*) from (${s}) j`).ok, "the job helper passes the read-only guard");
  // one row per job, never per month: grouped by the job alone, and the job is its real HubSpot id, else the company and role
  assert.match(s, /\s+group by role_key$/, "grouped by the job, not by job and month");
  assert.doesNotMatch(s, /group by[^)]*crp_month/);
  assert.match(s, /coalesce\(case when job_id ~\* '\^\[0-9a-f\]\{8\}-' then job_id end, 'role:' \|\| coalesce\(company, ''\) \|\| '\|' \|\| coalesce\(role, ''\)\) as role_key/, "placeholder ids fall back to the company and the role");
  assert.match(s, /from requirements where company = 'Quillon'\) l\) j/, "the lines are picked before they are grouped");
  // a job listed with 3 openings in October and 3 again in December has 3 openings, and profiles sent the same way
  assert.match(s, /max\(openings\) as openings/);
  assert.doesNotMatch(s, /sum\(openings\)/, "openings are never added up across a job's lines");
  assert.match(s, /max\(coalesce\(academy_sent, 0\)\) as academy_sent, max\(coalesce\(profiles_in_sheet, 0\)\) as profiles_in_sheet/);
  // closed in October, open in December: open (its latest month), and closed in December after an open October: closed
  assert.match(s, /coalesce\(l\.crp_start = max\(l\.crp_start\) over \(partition by l\.role_key\), max\(l\.crp_start\) over \(partition by l\.role_key\) is null\) as latest/);
  assert.match(s, /case when bool_or\(state = 'open'\) filter \(where latest\) then 'open' when bool_or\(state = 'on_hold'\) filter \(where latest\) then 'on_hold'/);
  assert.match(s, /count\(\*\) as crp_lines, count\(distinct crp_start\) as crp_months_listed, /);
  assert.match(s, /string_agg\(distinct to_char\(crp_start, 'YYYY-MM'\), ', ' order by to_char\(crp_start, 'YYYY-MM'\)\) as months_listed/);
  // one CRP month keeps rolesOnce (one row per job in that month); several months read jobs
  // (the roles are wrapped once more to flag, per role, whether its company sheet holds profiles for it: 2026-12-27)
  const one = guarded(onboardedPlan("how many roles came in december?", none));
  assert.match(sqlOf(one, 0), /group by company, 2, crp_month, crp_year\) r\) r$/);
  const span = guarded(onboardedPlan("how many roles came in from october to december?", none));
  assert.match(sqlOf(span, 0), /from requirements where make_date\(crp_year, [^\n]* between '\d{4}-10-01' and '\d{4}-12-01'\) l\) j group by role_key\) r\) r$/);
  assert.match(sqlOf(span, 0), /count\(\*\) as roles, coalesce\(sum\(crp_lines\), 0\) as crp_lines, coalesce\(sum\(openings\), 0\) as openings/, "the openings add up across jobs, each job's once");
  // the fixed tools count jobs too: the manager's overview and the placement to-do list (guarded like the planner's own SQL)
  const open = compileTool(overviewQueries("2026-12-15")).find((q) => q.title.startsWith("Open roles now"));
  assert.ok(open, "the overview still has its open roles");
  assert.deepEqual(open.compiled.entities, ["requirements"]);
  assert.match(open.compiled.sql, /^select count\(\*\) filter \(where state = 'open'\) as open_roles, coalesce\(sum\(openings\) filter \(where state = 'open'\), 0\) as openings_in_open_roles,\s+count\(distinct company\) filter \(where state = 'open'\) as companies_hiring_now from \(select max\(company\) as company, role_key, [\s\S]* group by role_key\) j$/);
  const unsent = compileTool(placementQueries()).find((q) => q.title.startsWith("Open roles with no Academy profile sent yet"));
  assert.ok(unsent, "the placement list still has the open roles with nothing sent");
  assert.match(unsent.compiled.sql, /count\(\*\) over \(\) as open_roles_with_no_profile_sent\s+from \(select max\(company\) as company, role_key, [\s\S]* group by role_key\) j where state = 'open' and academy_sent = 0 and profiles_in_sheet = 0 order by openings desc nulls last, company, role limit 12$/, "the list stops at 12, the count of them all does not");
});
ok("which companies we sent most to in a month: its own recipe, with what the month means", () => {
  for (const q of ["which companies did we send the most profiles to in december?", "top companies by profiles shared in november", "how many profiles did we send to each company in december", "december sends by company, fewest first", "how many companies did we send profiles to in december"]) assert.ok(asksSentByCompanyMonth(q), q);
  for (const q of [
    "How many profiles did we share with companies in October 2026?",
    "which company got the most applications in december and how many did we send them?",
    "in december how many profiles did we send and what happened to them, stage wise in percentages adding to 100",
    "december funnel from applied to sent to interviews to hired",
    "which december roles have no profile sent yet?",
    "which companies had the most profile screening rejections in december",
    "which companies did we send the most profiles to",
  ])
    assert.ok(!asksSentByCompanyMonth(q), q);
  assert.equal(sentByCompanyMonthPlan("which companies did we send the most profiles to in december?", at("Quillon")), null, "one company named: not this list");
  const p = guarded(recipePlan("which companies did we send the most profiles to in december?", none, false));
  assert.equal(p.recipe, "sent-by-company");
  assert.equal(p.meta?.dir, "desc");
  assert.match(sqlOf(p, 0), /count\(\*\) filter \(where shared_on_estimated\) as send_dates_estimated from shares where shared_month = '\d{4}-12'/);
  assert.match(sqlOf(p, 1), /min\(shared_on\) as first_seen_on, .* group by company order by profiles_sent desc, company limit 40/);
  assert.equal(guarded(recipePlan("december sends by company, fewest first", none, false)).meta?.dir, "asc");
  const head = String(
    recipeHead(p, [
      block("E1", ["profiles_sent", "people", "companies", "send_dates_estimated"], [{ profiles_sent: 12, people: 10, companies: 3, send_dates_estimated: 4 }]),
      block("E2", ["company", "profiles_sent", "people", "first_seen_on", "last_seen_on", "send_dates_estimated", "hired", "rejected", "no_result_yet"], [
        { company: "Quillon", profiles_sent: 7, people: 6, first_seen_on: `${DEC}-12-02`, last_seen_on: `${DEC}-12-20`, send_dates_estimated: 4, hired: 0, rejected: 1, no_result_yet: 6 },
        { company: "Zentro", profiles_sent: 3, people: 3, first_seen_on: `${DEC}-12-05`, last_seen_on: `${DEC}-12-09`, send_dates_estimated: 0, hired: 1, rejected: 0, no_result_yet: 2 },
        { company: "Brellis", profiles_sent: 2, people: 2, first_seen_on: `${DEC}-12-11`, last_seen_on: `${DEC}-12-11`, send_dates_estimated: 0, hired: 0, rejected: 2, no_result_yet: 0 },
      ]),
    ]),
  );
  assert.match(head, /^In December \d{4} we sent \*\*12\*\* profiles \(10 people\) to \*\*3\*\* companies \[E1\]; the most went to Quillon 7, Zentro 3, Brellis 2 \[E2\]\.\n/);
  assert.match(head, /A profile's month is the day it first appeared in the company's sheet: for \*\*4\*\* of the 12 that day is an estimate, because the profile was already in the sheet the first time we read it, so their real send days are not known \[E1\]\./);
  assert.match(head, /\n- Quillon: 7 \(6 people\); 4 with an estimated date, first seen \d{4}-12-02\n- Zentro: 3\n- Brellis: 2$/);
  // where they stand now: the month funnel's own groups, from a block of their own, so the writer never adds companies up
  assert.match(sqlOf(p, 2), /^select count\(\*\) as profiles, count\(\*\) filter \(where status = 'selected'\) as hired, round\(100\.0 \* count\(\*\) filter \(where status = 'selected'\) \/ nullif\(count\(\*\), 0\), 1\) as hired_pct, [\s\S]* from shares where shared_month = '\d{4}-12'$/);
  const standing = { profiles: 12, hired: 1, hired_pct: 8.3, rejected: 3, rejected_pct: 25, in_company_rounds: 0, in_company_rounds_pct: 0, rounds_not_started: 6, rounds_not_started_pct: 50, role_on_hold: 0, role_on_hold_pct: 0, role_closed: 2, role_closed_pct: 16.7, did_not_attend: 0, did_not_attend_pct: 0, other_status: 0, other_status_pct: 0 };
  const withStanding = String(
    recipeHead(p, [
      block("E1", ["profiles_sent", "people", "companies", "send_dates_estimated"], [{ profiles_sent: 12, people: 10, companies: 3, send_dates_estimated: 4 }]),
      block("E2", ["company", "profiles_sent", "people", "first_seen_on", "send_dates_estimated"], [{ company: "Quillon", profiles_sent: 12, people: 10, first_seen_on: `${DEC}-12-02`, send_dates_estimated: 4 }]),
      block("E3", Object.keys(standing), [standing]),
    ]),
  );
  assert.match(withStanding, /\n- Quillon: 12 \(10 people\); 4 with an estimated date, first seen \d{4}-12-02\n\n\*\*Where the 12 profiles sent in December \d{4} stand now\*\* \(these add up to 100%\) \[E3\]:\n- Hired: \*\*1\*\* \(8\.3%\)\n- Rejected: \*\*3\*\* \(25%\)\n- Sent, rounds not started yet: \*\*6\*\* \(50%\)\n- Role closed before a result: \*\*2\*\* \(16\.7%\)$/);
  // a month read only from sheets that were already full: one caveat for all, not one per company
  const old = String(recipeHead(p, [block("E1", ["profiles_sent", "people", "companies", "send_dates_estimated"], [{ profiles_sent: 3, people: 3, companies: 1, send_dates_estimated: 3 }]), block("E2", ["company", "profiles_sent", "people", "first_seen_on", "send_dates_estimated"], [{ company: "Quillon", profiles_sent: 3, people: 3, first_seen_on: `${DEC}-12-02`, send_dates_estimated: 3 }])]));
  assert.match(old, /all \*\*3\*\* were already in the sheets the first time we read them, so every one of these days is an estimate/);
  assert.match(old, /\n- Quillon: 3$/);
});

// ── placements: the count first, never a rate in its place ──
/** a plan's blocks in its own order (meta.blocks), each given by its role; a role not given comes back empty (2026-12-26) */
const byRole = (p: Plan, given: Record<string, Array<Record<string, unknown>>>) => ((p.meta?.blocks as string[] | undefined) ?? []).map((role, i) => block(`E${i + 1}`, Object.keys(given[role]?.[0] ?? {}), given[role] ?? []));
const TOTALS = { placements: 25, people_hired: 24, companies: 20 };
ok("placements: counts first; so far and a month together; the rate only when asked, with its base", () => {
  for (const q of ["how many placements so far", "how many placements in december", "placements company wise", "what's our placement rate", "who is our most recent placement", "how many got selected in october", "how many full stack students got placed"]) assert.ok(asksPlacements(q), q);
  for (const q of ["why were people placed", "how many edge placements", "give me resumes of placed students", "how many were selected for TR2 at Quillon"]) assert.ok(!asksPlacements(q), q);
  const both = guarded(placementsPlan("how many placements so far overall and in december", none));
  assert.equal(both.meta?.both, true);
  assert.ok(!(both.meta?.blocks as string[]).includes("rate"), "no rate unless asked");
  const head = String(
    recipeHead(
      both,
      byRole(both, {
        totals: [{ ...TOTALS, placements_in_month: 3, people_hired_in_month: 3 }],
        group: [{ company: "Quillon", placements: 3 }, { company: "Zentro", placements: 2 }],
        people: [{ name: "Zorvik Talmane", company: "Quillon", role: "SDE 1", hired_month: `${DEC}-12`, hired_on: `${DEC}-12-20` }],
      }),
    ),
  );
  assert.match(head, /^\*\*25\*\* placements so far: 24 people hired by 20 companies; \*\*3\*\* of them in December \d{4} \[E1\]\./);
  assert.match(head, /Hired in December \d{4} \[E3\]:\n- \*\*Zorvik Talmane\*\*: Quillon \(SDE 1\), on 20 Dec \d{4}/);
  // the rate asked for comes first, with its division; a count asked with it comes before it (2026-12-26)
  const rateRow = { profiles_sent: 1000, decided_by_the_company: 500, placements: 25, rejected: 475, placed_pct_of_profiles_sent: 2.5, placed_pct_of_decisions: 5, people_sent: 400, people_hired: 24, people_placed_pct: 6 };
  const rate = guarded(placementsPlan("what's our placement rate", none));
  assert.deepEqual(rate.meta?.blocks, ["totals", "group", "people", "rate", "standing"]);
  const rh = String(recipeHead(rate, byRole(rate, { totals: [TOTALS], rate: [rateRow] })));
  assert.match(rh, /^Our placement rate is \*\*2\.5%\*\*: \*\*25\*\* of the \*\*1,000\*\* profiles we sent were hired \(placements divided by profiles sent\) \[E4\]\./);
  assert.match(rh, /it is \*\*5%\*\* \[E4\]\. By people, \*\*24\*\* of the \*\*400\*\* people we sent were hired at least once \(\*\*6%\*\*\)/);
  const countToo = guarded(placementsPlan("how many placements so far and what's the rate", none));
  assert.equal(countToo.meta?.countToo, true);
  const ch = String(recipeHead(countToo, byRole(countToo, { totals: [TOTALS], rate: [rateRow] })));
  assert.match(ch, /^\*\*25\*\* placements so far/, "the count comes before the rate");
  assert.match(ch, /Of the \*\*1,000\*\* profiles we sent, \*\*25\*\* were hired: \*\*2\.5%\*\* \[E4\]/);
  const latest = guarded(placementsPlan("who is our most recent placement", none));
  assert.equal(latest.meta?.latest, true);
  const lh = String(recipeHead(latest, byRole(latest, { totals: [TOTALS], people: [{ name: "Zorvik Talmane", company: "Quillon", role: "SDE 1", hired_month: `${DEC}-12`, hired_on: `${DEC}-12-20`, shared_on: `${DEC}-11-02`, shared_on_estimated: true }, { name: "Quessa Brimley", company: "Zentro", role: null, hired_month: `${DEC}-11`, hired_on: null }] })));
  assert.match(lh, /^Our latest hire is \*\*Zorvik Talmane\*\*: Quillon \(SDE 1\), marked hired on 20 Dec \d{4}; we sent the profile on 2 Nov \d{4} \(an estimate: /);
  assert.match(lh, /Before that: \*\*Quessa Brimley\*\* at Zentro in November \d{4} \[E3\]\./, "a month in words, never 2026-11");
});
ok("placements: the specific ask first; a blank track or mentor is missing data and never leads (2026-12-26)", () => {
  // which track has the most: the named track first, the blank group after it as missing data, a track with none named
  const tr = guarded(placementsPlan("which track has the most placements?", none));
  assert.equal(tr.meta?.top, true);
  // every profile sent is counted (2026-12-27), so a track with no hire has a row and each track keeps its profiles sent
  assert.match(sqlOf(tr, 1), /^select case track when 'fullstack' then 'Full Stack' .* end as track, count\(\*\) filter \(where status = 'selected'\) as placements, count\(distinct uid\) filter \(where status = 'selected'\) as people, count\(\*\) as profiles_sent, count\(distinct uid\) as people_sent from shares where true group by 1 order by bool_or\(track is null\), 2 desc, 1/);
  assert.doesNotMatch(sqlOf(tr, 1), /not recorded/, "a blank group stays blank");
  const th = String(
    recipeHead(
      tr,
      byRole(tr, {
        totals: [{ ...TOTALS, placements_with_track_recorded: 6, people_with_track_recorded: 6 }],
        group: [{ track: "Full Stack", placements: 3, people: 3 }, { track: "AI/ML", placements: 2, people: 2 }, { track: "Frontend", placements: 1, people: 1 }, { track: null, placements: 19, people: 18 }],
        roster: [{ track: "Full Stack", pool_people: 70, placed_people: 3 }, { track: "Backend", pool_people: 20, placed_people: 0 }, { track: null, pool_people: 300, placed_people: 18 }],
      }),
    ),
  );
  assert.match(th, /^\*\*Full Stack\*\* has the most placements among those with a track recorded: \*\*3\*\*, then AI\/ML 2 and Frontend 1 \[E2\]\.\nOnly \*\*6\*\* of the \*\*25\*\* placements have a track recorded \[E1\]\.\nThe other \*\*19\*\* placements \(18 people hired\) have no track recorded: that is missing data, not a track/);
  assert.match(th, /\nBackend \(20 in the pool\) has no placement yet \[E4\]\./);
  // a batch is said as a batch, not a bare year; every placement with a batch is "all", not "only 25 of the 25" (2026-12-26 probes)
  const bt = guarded(placementsPlan("which batch has the most hires", none));
  assert.equal(bt.meta?.by, "yog");
  const bth = String(recipeHead(bt, byRole(bt, { totals: [{ ...TOTALS, placements_with_yog_recorded: 25 }], group: [{ yog: "2026", placements: 19, people: 18 }, { yog: "2027", placements: 6, people: 6 }], roster: [{ yog: "2026", pool_people: 240, placed_people: 18 }, { yog: null, pool_people: 1, placed_people: 0 }] })));
  assert.match(bth, /^The \*\*2026 batch\*\* has the most placements among those with a batch recorded: \*\*19\*\*, then 2027 batch 6 \[E2\]\.\nAll \*\*25\*\* placements have a batch recorded \[E1\]\./);
  assert.match(bth, /\n\*\*1\*\* person in our pool has no batch recorded \[E\d\]\./);
  // "which month had the most hires": the biggest month, though the months come in time order
  const mm = guarded(placementsPlan("which month had the most hires", none));
  assert.equal(mm.meta?.by, "hired_month");
  const mmh = String(recipeHead(mm, byRole(mm, { totals: [TOTALS], group: [{ month: `May ${DEC}`, placements: 4, people: 4 }, { month: `October ${DEC}`, placements: 7, people: 7 }, { month: `December ${DEC}`, placements: 3, people: 3 }] })));
  assert.match(mmh, /^\*\*October \d{4}\*\* had the most placements: \*\*7\*\* \[E2\]\./);
  // "fewest": a month missing between the first and the last is the answer; else the smallest month (2026-12-27)
  const fm = guarded(placementsPlan("which month had the fewest hires", none));
  const gap = String(recipeHead(fm, byRole(fm, { totals: [TOTALS], group: [{ month: `May ${DEC}`, placements: 4, people: 4 }, { month: `July ${DEC}`, placements: 1, people: 1 }, { month: `August ${DEC}`, placements: 2, people: 2 }] })));
  assert.match(gap, new RegExp(`^No placement is recorded in \\*\\*June ${DEC}\\*\\*, between May ${DEC} and August ${DEC}; of the months with one, July ${DEC} had the fewest: 1 \\[E2\\]\\.`));
  const full = String(recipeHead(fm, byRole(fm, { totals: [TOTALS], group: [{ month: `May ${DEC}`, placements: 4, people: 4 }, { month: `June ${DEC}`, placements: 1, people: 1 }, { month: `July ${DEC}`, placements: 1, people: 1 }] })));
  assert.match(full, new RegExp(`^\\*\\*June ${DEC}\\*\\* and \\*\\*July ${DEC}\\*\\* had the fewest placements: \\*\\*1\\*\\* each; every month from May ${DEC} to July ${DEC} had at least one \\[E2\\]\\.`));
  // one company or one mentor named: said once, in plain words (2026-12-26 probes)
  const qc = guarded(placementsPlan("how many placements at Quillon", { people: [], companies: ["Quillon"], ambiguousPeople: [] }));
  const qch = String(recipeHead(qc, byRole(qc, { totals: [{ placements: 4, people_hired: 4, companies: 1, people_sent: 22, placed_pct_of_people_sent: 18.2 }] })));
  assert.match(qch, /^\*\*4\*\* placements at Quillon so far: 4 people hired \[E1\]\.\nThe \*\*4\*\* people hired are \*\*18\.2%\*\* of the \*\*22\*\* we sent to Quillon \[E1\]\./);
  const om = guarded(placementsPlan("how many of Orrin's students got placed", none, "Orrin"));
  const omh = String(recipeHead(om, byRole(om, { totals: [{ placements: 3, people_hired: 3, companies: 3, pool_people: 78, placed_pct_of_pool: 3.8, people_sent: 55, placed_pct_of_people_sent: 5.5 }] })));
  assert.match(omh, /^\*\*3\*\* of Orrin's students hired so far \(\*\*3\*\* placements at \*\*3\*\* companies\): \*\*3\.8%\*\* of Orrin's \*\*78\*\* people in our pool and \*\*5\.5%\*\* of the \*\*55\*\* we sent to companies \[E1\]\./);
  // "who was the last person we placed" is the latest hire, like "most recent"
  for (const q of ["who was the last person we placed", "last student who got an offer"]) assert.equal(guarded(placementsPlan(q, none)).meta?.latest, true, q);
  assert.equal(guarded(placementsPlan("how many placements last month", none)).meta?.latest, false);
  // mentor wise: the named mentors, then the blank group; the best selection rate: the best NAMED mentor, the blank group last
  const mw = guarded(placementsPlan("mentor wise placements", none));
  assert.equal(mw.meta?.by, "mentor");
  const mh = String(recipeHead(mw, byRole(mw, { totals: [{ ...TOTALS, placements_with_mentor_recorded: 5, people_with_mentor_recorded: 5 }], group: [{ mentor: "Tanvi", placements: 3, people: 3 }, { mentor: "Orrin", placements: 2, people: 2 }, { mentor: null, placements: 20, people: 19 }] })));
  assert.match(mh, /^\*\*Placements by mentor:\*\* Tanvi \*\*3\*\*, Orrin \*\*2\*\* \[E2\]\.\nThese are the \*\*5\*\* of the \*\*25\*\* placements with a mentor recorded \[E1\]\./);
  const gm = guarded(placementsPlan("which mentor has the best selection rate?", none));
  assert.deepEqual(gm.meta?.blocks, ["totals", "group", "people", "groupRate", "rateSummary"]);
  const gh = String(
    recipeHead(
      gm,
      byRole(gm, {
        totals: [{ ...TOTALS, placements_with_mentor_recorded: 5 }],
        groupRate: [{ mentor: null, profiles_sent: 400, decided_by_the_company: 120, placements: 20, placed_pct_of_profiles_sent: 5, people_sent: 120, people_hired: 19 }, { mentor: "Tanvi", profiles_sent: 200, decided_by_the_company: 60, placements: 3, placed_pct_of_profiles_sent: 1.5, people_sent: 50, people_hired: 3 }, { mentor: "Ilsa", profiles_sent: 90, decided_by_the_company: 30, placements: 0, placed_pct_of_profiles_sent: 0, people_sent: 20, people_hired: 0 }],
        rateSummary: [{ mentors_with_5_or_more_sent: 2, of_them_with_a_hire: 1, of_them_with_no_hire: 1 }],
      }),
    ),
  );
  assert.match(gh, /^\*\*Tanvi\*\* has the best selection rate: \*\*3\*\* of the \*\*200\*\* profiles sent were hired \(\*\*1\.5%\*\*\) \[E4\]\.\nOf the \*\*2\*\* mentors with 5 or more profiles sent, \*\*1\*\* has at least one hire and 1 has none yet \[E5\]\./, "the blank group's higher rate never wins");
  assert.match(gh, /- Ilsa: 0 of 90 \(0%\); people: 0 of 20 hired\n- No mentor recorded: 20 of 400 \(5%\); missing data, not a mentor \[E4\]/);
  // a named batch: that batch's people first, against all the people hired
  const yb = guarded(placementsPlan("how many of the placed students were from the 2026 batch?", none));
  assert.deepEqual(yb.meta?.value, { key: "2026", words: "2026 batch" });
  assert.match(sqlOf(yb, 2), /shared_on_estimated, yog, case track/, "each hire with their batch, so the head can name that batch's people");
  const yh = String(recipeHead(yb, byRole(yb, { totals: [TOTALS], group: [{ yog: "2026", placements: 19, people: 18 }, { yog: "2027", placements: 5, people: 5 }, { yog: "2025", placements: 1, people: 1 }] })));
  // the total in its own sentence: beside a track's name ("Full Stack") it read as that track's count (2026-12-26)
  assert.match(yh, /^\*\*18\*\* of the people we placed are from the 2026 batch \(\*\*19\*\* placements\) \[E2\]\. That is out of \*\*24\*\* people hired in all \(\*\*25\*\* placements\) \[E1\]\.\nOther batches: 2027: 5 people; 2025: 1 person \[E2\]\./);
  const tp = guarded(placementsPlan("how many full stack students got placed", none));
  const tb = byRole(tp, { totals: [TOTALS], group: [{ track: "Full Stack", placements: 3, people: 3 }, { track: null, placements: 22, people: 21 }] });
  const fh = String(recipeHead(tp, tb));
  assert.match(fh, /^\*\*3\*\* of the people we placed are from the Full Stack track \(\*\*3\*\* placements\) \[E2\]\. That is out of \*\*24\*\*/);
  assert.ok(verifyAnswer(fh, tb as never, "how many full stack students got placed").ok, "24 is not read as the Full Stack count");
  // no hire in that track while some hires have no track: only the record can be said (2026-12-27)
  const noTrack = String(recipeHead(tp, byRole(tp, { totals: [TOTALS], group: [{ track: "Frontend", placements: 3, people: 3 }, { track: null, placements: 22, people: 21 }] })));
  assert.match(noTrack, /^None of the \*\*24\*\* people hired so far is recorded in the Full Stack track \[E2\] \[E1\]\./);
  const allTracked = String(recipeHead(tp, byRole(tp, { totals: [TOTALS], group: [{ track: "Frontend", placements: 25, people: 24 }] })));
  assert.match(allTracked, /^None of the \*\*24\*\* people hired so far is from the Full Stack track/);
  // month against month, in the order asked, months in words
  const vs = guarded(placementsPlan("placements in december vs november", none));
  assert.deepEqual((vs.meta?.months as string[]).map((x) => x.slice(0, 3)), ["Dec", "Nov"]);
  assert.match(sqlOf(vs, 1), /to_char\(to_date\(hired_month, 'YYYY-MM'\), 'FMMonth YYYY'\) as month/);
  const vh = String(recipeHead(vs, byRole(vs, { totals: [{ placements: 5, people_hired: 5, companies: 4 }], group: [{ month: `November ${DEC}`, placements: 2, people: 2 }, { month: `December ${DEC}`, placements: 3, people: 3 }] })));
  assert.match(vh, /^\*\*December \d{4}\*\*: \*\*3\*\* placements \(3 people hired\) vs \*\*November \d{4}\*\*: \*\*2\*\* placements \(2 people hired\) \[E2\]\./);
  // companies with more than one hire: how many, which, and their share of all placements
  const mo = guarded(placementsPlan("which companies hired more than one of our students?", none));
  assert.equal(mo.meta?.many, true);
  const oh = String(recipeHead(mo, byRole(mo, { totals: [TOTALS], group: [{ company: "Quillon", placements: 4, people: 4 }, { company: "Zentro", placements: 2, people: 2 }, { company: "Brellis", placements: 1, people: 1 }], many: [{ companies_hiring_more_than_one: 2, placements_at_them: 6, companies_hiring_one: 18 }] })));
  assert.match(oh, /^\*\*2\*\* companies hired more than one of our people: Quillon \*\*4\*\*, Zentro \*\*2\*\* \[E2\]\.\nTogether they made \*\*6\*\* of our \*\*25\*\* placements; the other 18 companies hired one each \[E\d\] \[E1\]\./);
  // one month: the month's count, the month before, then the month's own sends in the columns' words (no shares)
  const dm = guarded(placementsPlan("how many hires in december", none));
  assert.ok((dm.meta?.blocks as string[]).includes("monthSends"));
  const dh = String(recipeHead(dm, byRole(dm, { totals: [{ ...TOTALS, placements: 3, people_hired: 3, companies: 3, placements_prev_month: 2 }], monthSends: [{ profiles: 80, people: 70, send_dates_estimated: 12, hired: 1, hired_pct: 1.3, rejected: 20, rejected_pct: 25, in_company_rounds: 3, in_company_rounds_pct: 3.8 }] })));
  assert.match(dh, /^\*\*3\*\* placements in December \d{4}: 3 people hired by 3 companies \[E1\]\.\nNovember \d{4} had \*\*2\*\* \[E1\]\./);
  // the people too, and how many send dates are estimates (2026-12-27)
  assert.match(dh, /\*\*80\*\* profiles \(\*\*70\*\* people\) were sent in December \d{4} \[E\d\]\. For \*\*12\*\* of them the send date is an estimate \(the profile was already in the company's sheet when we first read it\), so the month is not exact \[E\d\]\. They are a different group from the hires above: so far \*\*1\*\* of them is hired, 20 rejected and 3 in company rounds now \[E\d\]\./);
  assert.match(sqlOf(dm, (dm.meta?.blocks as string[]).indexOf("monthSends")), /count\(\*\) filter \(where shared_on_estimated\) as send_dates_estimated/);
  assert.doesNotMatch(dh, /3\.8%/);
});

// ── rankings: what companies and our screening did, not internal score alone ──
ok("ranking questions: the mode follows the words", () => {
  assert.equal(rankingMode("give me top 10 candidates in all dimensions"), "overall");
  assert.equal(rankingMode("top 10 candidates whose company selection rate is high, whose our screening rate is high, and mix of both, with their resumes"), "both-rates");
  assert.equal(rankingMode("students with high selection rates and five or more profiles sent"), "company-rate");
  assert.equal(rankingMode("which students cleared the most rounds"), "rounds");
  assert.equal(rankingMode("which companies hire the most"), null);
  assert.equal(rankingMode("top 5 skills candidates miss"), null);
  assert.equal(rankingMode("why are the top candidates rejected"), null);
  // 2026-12-27 review: what the asker means picks the basis
  assert.equal(rankingMode("who are our strongest candidates going by company results rather than internal scores?"), "company-results");
  assert.equal(rankingMode("show top candidates with internal score out of 100 along with their company outcomes"), "internal");
  assert.equal(rankingMode("top 10 academy assessed candidates in all dimensions, not just internal score"), "overall");
  assert.equal(rankingMode("which candidates have high screening rate with us, I mean we shortlist and send them often after they apply?"), "screening-rate");
  assert.equal(rankingMode("candidates with at least 5 profiles sent and the best selection rates"), "company-rate");
  assert.equal(rankingMode("who has been sent to many companies but never selected anywhere?"), "never-selected");
  assert.equal(rankingMode("which job-eligible candidates have never been sent to any company?"), "never-sent");
  assert.equal(rankingMode("which candidates got the highest fit scores from our screening tool?"), "fit");
  assert.equal(rankingMode("which candidates are closest to an offer right now?"), "closest");
  assert.equal(rankingMode("who should we send next?"), "overall");
  assert.equal(rankingMode("top candiates by sreening rate"), "screening-rate");
  assert.equal(rankingMode("what is the mean internal score of our candidates"), null);
  assert.equal(rankingMode("how many candidates have a selection rate above 50%"), null);
});
ok("a ranking is one message, with résumés when asked, and its SQL passes the guard", () => {
  const q = "give me top 10 candidates whose company selection rate is high, and whose our screening rate is high, and mix of both, with their resumes";
  const parts = analyzeAsks(q);
  if (parts.mode === "split") assert.ok(keepWhole(q, parts.parts));
  const p = guarded(rankingPlan(q, none));
  assert.equal(p.meta?.mode, "both-rates");
  assert.deepEqual(p.meta?.blocks, ["list", "ours", "both", "cover"]);
  // three lists, each on a fair base of 5: company rate, our rate, then high on both; the latest résumé beside each person
  assert.match(sqlOf(p, 0), /rz\.resume_url, rz\.resume_company, rz\.resume_via, rz\.resume_on, rank\(\) over \(order by company_selection_pct desc, company_decisions desc\) as pos .* where \(company_decisions >= 5\)\)/);
  assert.match(sqlOf(p, 1), /rank\(\) over \(order by our_screening_pct desc, reviewed_sent desc\) as pos .* where \(reviewed_applications >= 5\)\)/);
  assert.match(sqlOf(p, 2), /order by company_selection_pct \+ our_screening_pct desc\) as pos .* where \(company_decisions >= 5 and reviewed_applications >= 5\)\)/);
  assert.match(sqlOf(p, 3), /as people_with_5_or_more_company_decisions, count\(\*\) filter \(where .*\) as people_with_both/);
  // our screening rate is from our reviews: applied ones, and the applied ones we sent
  assert.match(sqlOf(p, 0), /v as \(select uid, count\(\*\) filter \(where applied\) as ra, count\(\*\) filter \(where applied and sent\) as rs from reviews/);
  // the company rate counts résumé decisions too, not only interview rounds
  assert.match(sqlOf(p, 0), /coalesce\(s\.resume_shortlists, 0\) \+ coalesce\(s\.resume_rejections, 0\) \+ coalesce\(i\.rc, 0\) \+ coalesce\(i\.rr, 0\) as company_decisions/);
  // every tie at the cut is kept, up to 30 rows
  assert.match(sqlOf(p, 0), /where pos <= 10 order by pos, hired desc, name limit 30$/);
  const o = guarded(rankingPlan("top 10 candidates in all dimensions, not just internal score", none));
  assert.equal(o.meta?.mode, "overall");
  assert.match(sqlOf(o, 0), /rank\(\) over \(order by composite desc\) as pos/);
  assert.doesNotMatch(sqlOf(o, 0), /order by hired desc, company_rounds_cleared desc/);
  assert.deepEqual(o.meta?.blocks, ["list", "cover", "unhired"]);
  assert.match(sqlOf(o, 2), /and hired = 0 order by composite desc/);
  // asked floors: "at least 3 decisions", "five or more profiles sent"
  const three = guarded(rankingPlan("rank candidates by company selection rate with at least 3 decisions, give their resume links", none));
  assert.equal(three.meta?.minRate, 3);
  assert.match(sqlOf(three, 0), /where \(company_decisions >= 3\)\)/);
  const five = guarded(rankingPlan("Which candidates have five or more profiles sent and high selection rates?", none));
  assert.equal(five.meta?.minSent, 5);
  assert.match(sqlOf(five, 0), /where \(company_decisions >= 5 and profiles_sent >= 5\)\)/);
  assert.match(sqlOf(five, 1), /as people_with_5_or_more_profiles_sent, .* as of_them_hired, .* as of_them_with_a_round_cleared, .* as of_them_with_neither/);
  // any track or batch: the scope is a filter on the people, and the group is counted under its own name
  const be = guarded(rankingPlan("best backend candidates right now", none));
  assert.match(sqlOf(be, 0), /where true and p\.track = 'backend'\)/);
  assert.match(sqlOf(be, 1), /as people_in_this_track/);
  const batch = guarded(rankingPlan("top 5 candidates of the 2026 batch", none));
  assert.match(sqlOf(batch, 0), /p\.yog = 2026/);
  assert.equal(batch.meta?.k, 5);
  // "and mix of both, with their resumes" right after a rate ranking: both rates
  const f = rankingPlan("and mix of both with their resumes", none, "top 10 candidates whose company selection rate is high");
  assert.equal(f?.meta?.mode, "both-rates");
  // the same ranking asked again without a people word (r03)
  const r3 = rankingPlan("not just internal scores, we should identify based on thier exposure to industry standards, need to identify based on selection rejection rates in either our sreening or company screening, it should be never ever about only internal scores", none, "top 10 candidates in every possible way");
  assert.equal(r3?.meta?.mode, "both-rates");
  // Edge people are not on the card: not this recipe
  assert.equal(rankingPlan("top 10 edge candidates", none), null);
});
ok("ranking first lines: the leader with the basis, the group counts before the list, ties kept, résumé links as recorded", () => {
  const o = guarded(rankingPlan("top 2 candidates in all dimensions", none));
  const head = String(
    recipeHead(
      o,
      byRole(o, {
        list: [
          { name: "Zorvik Talmane", track: "backend", composite: 88.5, hired: 1, company_rounds_cleared: 4, company_rounds_decided: 5, company_clear_pct: 80, company_yes: 6, company_decisions: 7, company_selection_pct: 85.7, internal_score: 80, best_fit_score: 90, dsa_offline_cleared: true, profiles_sent: 3, pos: 1, in_the_top: 3, more_tied_left_out: 0, hired_in_this_list: 2, top_asked: 2 },
          { name: "Quillon Arvo", track: null, composite: 70, hired: 1, company_rounds_cleared: 2, company_rounds_decided: 2, company_yes: 3, company_decisions: 3, company_selection_pct: 100, internal_score: 60, best_fit_score: null, dsa_offline_cleared: false, profiles_sent: 2, pos: 2, in_the_top: 3, more_tied_left_out: 0, hired_in_this_list: 2, top_asked: 2 },
          { name: "Mirela Quent", track: null, composite: 70, hired: 0, company_rounds_cleared: 1, company_rounds_decided: 3, company_yes: 1, company_decisions: 4, company_selection_pct: 25, internal_score: 70, best_fit_score: null, dsa_offline_cleared: false, profiles_sent: 6, pos: 2, in_the_top: 3, more_tied_left_out: 0, hired_in_this_list: 2, top_asked: 2 },
        ],
        cover: [{ people_in_scope: 50, people_sent_to_a_company: 30, people_hired: 4, hires_in_all: 5, people_hired_more_than_once: 1, people_with_a_round_cleared: 9, people_scored_by_our_tool: 20 }],
        unhired: [{ name: "Mirela Quent", track: null, composite: 70 }],
      }),
    ),
  );
  assert.match(head, /^\*\*Zorvik Talmane\*\* ranks first on all the measures together, with a combined score of \*\*88\.5\*\* out of 100: hired 1 time, cleared 4 of 5 \(80%\) company rounds \[E1\]\./);
  assert.match(head, /Of the \*\*30\*\* people we have sent to a company, \*\*4\*\* have been hired and \*\*9\*\* have cleared at least one company round \[E2\]\. Those hired people have \*\*5\*\* hires between them \(1 hired more than once\) \[E2\]\. Our screening tool has scored \*\*20\*\* people \[E2\]\./);
  // the counts come before the list; a tie at the cut is said, never cut off
  assert.ok(head.indexOf("Of the **30**") < head.indexOf("- **Zorvik Talmane**"));
  assert.match(head, /\(3 shown for the 2 asked for: a tie at the cut\) \[E1\]:/);
  assert.match(head, /- \*\*Zorvik Talmane\*\* \(Backend\): combined score 88\.5; hired 1 time; cleared 4 of 5 \(80%\) company rounds; 6 of 7 \(85\.7%\) company decisions went their way; internal score 80; best fit score 90; DSA offline exam cleared; 3 profiles sent/);
  // a rate on fewer than 5 is "X of Y" alone
  assert.match(head, /- \*\*Quillon Arvo\*\*: combined score 70; hired 1 time; cleared 2 of 2 company rounds; 3 of 3 \(100%\) company decisions went their way/);
  assert.match(head, /2 of the 3 people listed have already been hired \[E1\]\./);
  assert.match(head, /\*\*Strongest not hired yet\*\* \[E3\]: Mirela Quent/);
  assert.doesNotMatch(head, /places/);
  // the latest résumé: where and how it was used, only what is recorded
  const r = guarded(rankingPlan("rank candidates by company selection rate with at least 3 decisions, give their resume links", none));
  const rh = String(
    recipeHead(
      r,
      byRole(r, {
        list: [
          { name: "Zorvik Talmane", track: null, company_selection_pct: 100, company_yes: 4, company_decisions: 4, resume_shortlists: 1, company_rounds_cleared: 3, company_rounds_decided: 3, company_clear_pct: 100, hired: 1, profiles_sent: 1, resume_url: "https://files.example.com/zt.pdf", resume_company: "Brellis", resume_via: "sent_by_us", resume_on: "2026-05-01", pos: 1, in_the_top: 2, more_tied_left_out: 0, hired_in_this_list: 1, top_asked: 10 },
          { name: "Quillon Arvo", track: null, company_selection_pct: 75, company_yes: 3, company_decisions: 4, resume_shortlists: 1, company_rounds_cleared: 2, company_rounds_decided: 3, company_clear_pct: 66.7, hired: 0, profiles_sent: 2, resume_url: "https://files.example.com/qa.pdf", resume_company: null, resume_via: null, resume_on: "2026-12-12", pos: 2, in_the_top: 2, more_tied_left_out: 0, hired_in_this_list: 1, top_asked: 10 },
        ],
        cover: [{ people_in_scope: 50, people_sent_to_a_company: 30, people_hired: 4, hires_in_all: 4, people_hired_more_than_once: 0, people_with_a_round_cleared: 9, people_scored_by_our_tool: 20, people_with_3_or_more_company_decisions: 12 }],
      }),
    ),
  );
  assert.match(rh, /^\*\*Zorvik Talmane\*\* has the highest company selection rate: \*\*100%\*\* \(4 of 4 company decisions\) \[E1\]\./);
  assert.match(rh, /\*\*12\*\* of the 30 people we have sent to a company have 3 or more company decisions, the base for a fair rate \[E2\]\./);
  assert.match(rh, /résumé: \[Open resume\]\(https:\/\/files\.example\.com\/zt\.pdf\) \(Brellis, sent by us 1 May 2026\)/);
  // no company and no way recorded: the link and the date only, nothing made up
  assert.match(rh, /résumé: \[Open resume\]\(https:\/\/files\.example\.com\/qa\.pdf\) \(12 Dec 2026\)/);
  assert.doesNotMatch(rh, /company not recorded|applied 12 Dec/);
  const v = verifyAnswer(rh, [block("E1", ["name", "company_selection_pct", "company_yes", "company_decisions", "resume_shortlists", "company_rounds_cleared", "company_rounds_decided", "hired", "profiles_sent"], [
    { name: "Zorvik Talmane", company_selection_pct: 100, company_yes: 4, company_decisions: 4, resume_shortlists: 1, company_rounds_cleared: 3, company_rounds_decided: 3, hired: 1, profiles_sent: 1 },
    { name: "Quillon Arvo", company_selection_pct: 75, company_yes: 3, company_decisions: 4, resume_shortlists: 1, company_rounds_cleared: 2, company_rounds_decided: 3, hired: 0, profiles_sent: 2 },
  ]), block("E2", ["people_sent_to_a_company", "people_with_3_or_more_company_decisions"], [{ people_sent_to_a_company: 30, people_with_3_or_more_company_decisions: 12 }])], "rank candidates by company selection rate with at least 3 decisions");
  assert.deepEqual(v.misbound, []);
});
ok("ranking heads per basis: both rates in three lists, our screening rate, never hired, the 5+ profiles group, wide ties (2026-12-27)", () => {
  const top1 = { pos: 1, in_the_top: 1, rows_shown: 1, more_tied_left_out: 0, top_asked: 10 };
  const cover = { people_in_scope: 500, people_sent_to_a_company: 260, people_hired: 24, hires_in_all: 25, people_hired_more_than_once: 1, people_with_a_round_cleared: 80, people_scored_by_our_tool: 190 };
  const reviewed = { reviewed_applications_in_all: 2000, reviewed_sent_in_all: 210, reviewed_sent_pct: 10.5, people_reviewed: 320, people_sent_after_review: 130, people_with_5_or_more_reviewed: 180, first_review_on: "2026-11-28", last_review_on: "2026-12-14", jobs_reviewed: 59 };
  // both rates: three lists (company rate, our rate, high on both), led by the person high on both, with our overall rate and the bases
  const b = guarded(rankingPlan("whose company selection rate is high and whose our screening rate is high, and mix of both", none));
  assert.equal(b.meta?.mode, "both-rates");
  assert.deepEqual(b.meta?.blocks, ["list", "ours", "both", "cover"]);
  assert.match(sqlOf(b, 1), /rank\(\) over \(order by our_screening_pct desc, reviewed_sent desc\) as pos from card where \(reviewed_applications >= 5\)/);
  assert.match(sqlOf(b, 2), /where \(company_decisions >= 5 and reviewed_applications >= 5\)/);
  // our rate comes from our shortlisting reviews, never from applications matched to company sheets
  assert.match(sqlOf(b, 0), /v as \(select uid, count\(\*\) filter \(where applied\) as ra, count\(\*\) filter \(where applied and sent\) as rs from reviews/);
  assert.doesNotMatch(sqlOf(b, 0), /applications_we_sent/);
  const bBlocks = byRole(b, {
    list: [{ name: "Zorvik Talmane", track: null, company_selection_pct: 100, company_yes: 6, company_decisions: 6, resume_shortlists: 2, company_rounds_cleared: 4, company_rounds_decided: 4, company_clear_pct: 100, hired: 1, profiles_sent: 3, ...top1, hired_in_this_list: 1 }],
    ours: [{ name: "Quillon Arvo", track: null, our_screening_pct: 60, reviewed_sent: 3, reviewed_applications: 5, hired: 0, ...top1, hired_in_this_list: 0 }],
    both: [{ name: "Mirela Quent", track: null, company_selection_pct: 80, company_yes: 4, company_decisions: 5, company_rounds_cleared: 2, company_rounds_decided: 3, company_clear_pct: 66.7, our_screening_pct: 50, reviewed_sent: 3, reviewed_applications: 6, hired: 0, ...top1, hired_in_this_list: 0 }],
    cover: [{ ...cover, ...reviewed, people_with_5_or_more_company_decisions: 62, people_with_both: 45 }],
  });
  // each block carries its call's title, as in the engine ("… (5 or more company decisions)" names the base for the number check)
  bBlocks.forEach((x, i) => (x.title = String((b.calls[i] as { title?: string }).title)));
  const bh = String(recipeHead(b, bBlocks));
  assert.match(bh, /^\*\*Mirela Quent\*\* is highest on both: 80% of company decisions went their way \(4 of 5\), and we sent 3 of their 6 reviewed applications \(50%\) \[E3\]\./);
  assert.match(bh, /\nOverall we sent \*\*210\*\* of the \*\*2,000\*\* applications we reviewed \(\*\*10\.5%\*\*\), and sent \*\*130\*\* of the \*\*320\*\* people we reviewed at least once \[E4\]\. Our reviews cover 59 jobs from 28 Nov 2026 to 14 Dec 2026 \[E4\]\./);
  assert.match(bh, /\*\*62\*\* people have 5 or more company decisions, \*\*180\*\* have 5 or more reviewed applications, and \*\*45\*\* have both \[E4\]\./);
  const [l1, l2, l3] = ["**Highest company selection rate", "**Sent most often after our review (5 or more reviewed applications)** [E2]:", "**High on both: company selection rate and our screening rate** [E3]:"].map((s) => bh.indexOf(s));
  assert.ok(l1 > 0 && l1 < l2 && l2 < l3, "the three lists in order");
  assert.match(bh, /- \*\*Quillon Arvo\*\*: we sent 3 of 5 \(60%\) reviewed applications\n/);
  assert.match(bh, /- \*\*Mirela Quent\*\*: 80% of company decisions \(4 of 5\); cleared 2 of 3 company rounds; we sent 3 of 6 \(50%\) reviewed applications/);
  assert.deepEqual(verifyAnswer(bh, bBlocks, "whose company selection rate is high and whose our screening rate is high, and mix of both").misbound, []);
  // our screening rate alone: the leader, our overall rate, and the base (people with no review are not in it)
  const s = guarded(rankingPlan("which candidates have high screening rate with us, I mean we shortlist and send them often after they apply?", none));
  const sh = String(recipeHead(s, byRole(s, { list: [{ name: "Quillon Arvo", track: null, our_screening_pct: 60, reviewed_sent: 3, reviewed_applications: 5, hired: 0, ...top1, hired_in_this_list: 0 }], cover: [{ ...cover, ...reviewed }] })));
  assert.match(sh, /^\*\*Quillon Arvo\*\* is the one we send most often after our review: we sent 3 of 5 reviewed applications \(\*\*60%\*\*\) \[E1\]\.\nOverall we sent \*\*210\*\* of the \*\*2,000\*\*/);
  assert.match(sh, /\*\*180\*\* people have 5 or more reviewed applications, the base for a fair rate; people with no review are not in it \[E2\]\./);
  // never hired: ranked by companies, not profiles (two profiles at one company are one company)
  const ns = guarded(rankingPlan("who has been sent to many companies but never selected anywhere?", none));
  assert.equal(ns.meta?.mode, "never-selected");
  assert.match(sqlOf(ns, 0), /rank\(\) over \(order by companies_sent_to desc, profiles_sent desc\) as pos/);
  const nh = String(recipeHead(ns, byRole(ns, {
    list: [{ name: "Zorvik Talmane", track: null, companies_sent_to: 30, profiles_sent: 36, rejected_profiles: 20, closed_or_on_hold: 9, company_rounds_cleared: 1, hired: 0, internal_score: 90, ...top1, top_asked: 25, hired_in_this_list: 0 }],
    cover: [{ ...cover, people_sent_never_hired: 236, of_them_sent_to_10_or_more_companies: 21, of_them_with_no_round_cleared: 180 }],
  })));
  assert.match(nh, /^\*\*Zorvik Talmane\*\* has been sent to the most companies without a hire: \*\*30\*\* companies \(36 profiles\) \[E1\]\.\n\*\*236\*\* of the \*\*260\*\* people we have sent to a company have no hire yet; \*\*21\*\* of them were sent to 10 or more companies, and \*\*180\*\* have never cleared a company round \[E2\]\./);
  assert.match(nh, /- \*\*Zorvik Talmane\*\*: sent to 30 companies \(36 profiles\); 20 rejected, 9 closed or on hold; 1 company round cleared; internal score 90/);
  // "five or more profiles sent and high selection rates": the 5+ group's size, hires, rounds and neither, before the list
  const five = guarded(rankingPlan("Which candidates have five or more profiles sent and high selection rates?", none));
  const fh = String(recipeHead(five, byRole(five, {
    list: [{ name: "Zorvik Talmane", track: null, company_selection_pct: 100, company_yes: 8, company_decisions: 8, resume_shortlists: 3, company_rounds_cleared: 5, company_rounds_decided: 5, company_clear_pct: 100, hired: 2, profiles_sent: 9, ...top1, hired_in_this_list: 1 }],
    cover: [{ ...cover, people_with_5_or_more_profiles_sent: 80, of_them_hired: 12, of_them_with_a_round_cleared: 45, of_them_with_neither: 35, of_them_with_5_or_more_company_decisions: 52 }],
  })));
  assert.match(fh, /^\*\*Zorvik Talmane\*\* has the highest company selection rate among people with 5 or more profiles sent: \*\*100%\*\* \(8 of 8 company decisions\) \[E1\]\.\nOf the \*\*80\*\* people with 5 or more profiles sent, \*\*12\*\* have been hired at least once, \*\*45\*\* have cleared at least one company round and \*\*35\*\* have neither \[E2\]\. \*\*52\*\* of them have 5 or more company decisions, the base for a fair rate \[E2\]\./);
  assert.match(fh, /- \*\*Zorvik Talmane\*\*: \*\*100%\*\* of company decisions \(8 of 8: 3 résumé shortlists, 5 rounds cleared\); cleared 5 of 5 \(100%\) company rounds; hired 2 times; 9 profiles sent/);
  // a tie wider than the 30 rows shown: how many make the top, how many are shown, how many more tie; a list with no hire
  // has no second "Strongest not hired yet" list (it is that list already)
  const be = guarded(rankingPlan("best backend candidates right now", none));
  const wide = Array.from({ length: 30 }, (_, i) => ({ name: `Talvo Quessin ${i + 1}`, track: "backend", composite: 60, hired: 0, company_rounds_cleared: 1, company_rounds_decided: 2, company_yes: 1, company_decisions: 2, company_selection_pct: 50, internal_score: 70, best_fit_score: null, dsa_offline_cleared: false, profiles_sent: 2, pos: 1, in_the_top: 34, rows_shown: 30, more_tied_left_out: 4, hired_in_this_list: 0, top_asked: 10 }));
  const wh = String(recipeHead(be, byRole(be, { list: wide, cover: [{ people_in_this_track: 28, people_sent_to_a_company: 20, people_hired: 0, hires_in_all: 0, people_hired_more_than_once: 0, people_with_a_round_cleared: 10, people_scored_by_our_tool: 9, pool_people: 500, people_with_a_track_recorded: 191 }], unhired: [{ name: "Talvo Quessin 1", track: "backend", composite: 60 }] })));
  assert.match(wh, /\(34 people make the top 10 asked for, because of a tie at the cut; the first 30 are shown\) \[E1\]:/);
  assert.match(wh, /- … and 4 more tied with the last one listed \[E1\]/);
  // 2026-12-27 (v-r02): the people our tool scored are said, and the pool-wide count is its own sentence (it was bound to the group)
  assert.match(wh, /\*\*28\*\* people are in the Backend track; none of them has been hired yet, 10 have cleared at least one company round, and our screening tool has scored 9 of them \[E2\]\. \(A track is recorded for 191 of the 500 people in our assessed pool \[E2\]\.\)/);
  assert.doesNotMatch(wh, /Strongest not hired yet/);
});
ok("ranking words in other people's wording, and the groups and filters they name (2026-12-27 probes)", () => {
  // our own screening in other words; "most" alone or a plain list is not a rate
  assert.equal(rankingMode("which students do we forward most often after reviewing their applications"), "screening-rate");
  assert.equal(asksApplications("which students do we forward most often after reviewing their applications"), false);
  assert.equal(rankingMode("who gets shortlisted by us the most after applying"), "screening-rate");
  assert.equal(rankingMode("which candidates did we send to Quillon after they applied"), null);
  // hires in other words; "most recently" asks when, not who ranks highest
  assert.equal(rankingMode("which learners got selected the most"), "company-results");
  assert.equal(rankingMode("who has the highest number of offers"), "company-results");
  assert.equal(rankingMode("who got placed most recently?"), null);
  // a measure only a person has needs no people word; a person's detail or a mentor's people is not a ranking
  assert.equal(rankingMode("top 10 by academy score"), "internal");
  assert.equal(rankingMode("rank by rounds cleared"), "rounds");
  assert.equal(rankingMode("what is the phone number of the top student"), null);
  assert.equal(rankingMode("what salary does the top candidate expect"), null);
  assert.equal(rankingMode("whose mentees got the most selections?"), null);
  // never sent, with or without "eligible"
  assert.equal(rankingMode("students with internal score above 80 who are not with any company yet"), "never-sent");
  assert.equal(rankingMode("who hasn't been shared with any company yet"), "never-sent");
  const ns = guarded(rankingPlan("students with internal score above 80 who are not with any company yet", none));
  assert.match(sqlOf(ns, 0), /where \(profiles_sent = 0 and internal_score >= 80\)/);
  assert.doesNotMatch(sqlOf(ns, 0), /job_eligible and/);
  const nsh = String(recipeHead(ns, byRole(ns, {
    list: [{ name: "Zorvik Talmane", track: null, internal_score: 96, applications: 1, hired: 0, readable_resume: true, open_role_matches: 0, not_sent_reviews: 0, latest_not_sent_reason: null, pos: 1, in_the_top: 1, rows_shown: 1, more_tied_left_out: 0, hired_in_this_list: 0, top_asked: 25 }],
    cover: [{ people_in_scope: 500, people_sent_to_a_company: 263, people_hired: 24, hires_in_all: 25, people_hired_more_than_once: 1, people_with_a_round_cleared: 80, people_scored_by_our_tool: 194, people_asked_about: 8, people_never_sent: 237, never_sent_who_applied: 154, job_eligible_people: 488, job_eligible_never_sent: 228, never_sent_who_applied_on_hubspot: 149, of_them_with_no_open_role_match: 4, of_them_who_never_applied: 2, of_them_with_a_review_not_sent: 4 }],
  })));
  assert.match(nsh, /^Of the \*\*500\*\* people in our assessed pool, \*\*237\*\* have never been sent to any company; \*\*154\*\* of them have applied to jobs on HubSpot themselves \[E2\]\./);
  assert.match(nsh, /- \*\*Zorvik Talmane\*\*: internal score 96; 1 application; no open-role match/);
  // "not hired yet" in other words
  assert.equal(guarded(rankingPlan("strongest candidates who haven't got an offer yet", none)).meta?.notHired, true);
  // a skill narrows the list to résumés that mention it as a word ("java" never finds "javascript"), in one scan
  const j = guarded(rankingPlan("top 3 java candidates", none));
  assert.equal(j.meta?.skill, "Java");
  assert.match(sqlOf(j, 0), /p\.uid in \(select d\.uid from documents d where d\.doc_type = 'resume' and d\.text ~\* '\\yjava\\y\(\?! \?script\)' offset 0\)/);
  assert.equal(guarded(rankingPlan("top 3 javascript candidates", none)).meta?.skill, "JavaScript");
  assert.equal(guarded(rankingPlan("best machine learning candidates", none)).meta?.skill, "", "a track word stays the track");
  assert.equal(guarded(rankingPlan("best students who excel at company rounds", none)).meta?.skill, "", "'excel at' is not the Excel skill");
  // a field with no skill of its own is a résumé keyword scope too, named by what it matches (2026-12-27)
  const ds = guarded(rankingPlan("best data science candidates", none));
  assert.equal(ds.meta?.skill, "data science, machine learning or statistics");
  assert.match(sqlOf(ds, 0), /data scien\[a-z\]\*\|machine learning/);
  assert.equal(guarded(rankingPlan("top 5 devops candidates", none)).meta?.skill, "DevOps or cloud tools");
  assert.equal(guarded(rankingPlan("who is best at penetration testing", none)).meta?.skill, "security or ethical hacking", "penetration testing is security work, not QA");
  assert.equal(guarded(rankingPlan("strongest candidates in manual testing", none)).meta?.skill, "testing or QA tools");
  const jh = String(recipeHead(j, byRole(j, {
    list: [{ name: "Zorvik Talmane", track: null, composite: 80, hired: 1, company_rounds_cleared: 3, company_rounds_decided: 3, company_yes: 4, company_decisions: 4, company_selection_pct: 100, internal_score: 90, best_fit_score: null, dsa_offline_cleared: false, profiles_sent: 2, pos: 1, in_the_top: 1, rows_shown: 1, more_tied_left_out: 0, hired_in_this_list: 1, top_asked: 3 }],
    cover: [{ people_whose_resume_mentions_it: 250, people_sent_to_a_company: 150, people_hired: 16, hires_in_all: 16, people_hired_more_than_once: 0, people_with_a_round_cleared: 52, people_scored_by_our_tool: 100, pool_people: 500, people_with_a_readable_resume: 446 }],
    unhired: [{ name: "Quillon Arvo", track: null, composite: 60 }],
  })));
  assert.match(jh, /^\*\*Zorvik Talmane\*\* ranks first among people whose résumé mentions Java on all the measures together/);
  assert.match(jh, /\n\*\*250\*\* people have a résumé that mentions Java, going by a keyword search of the résumés, not a fit check \(of the 500 people in our assessed pool, 446 have a readable résumé on file\); 16 of them have been hired, 52 have cleared at least one company round, and our screening tool has scored 100 of them \[E2\]\./);
  // who to send to a company next: not the people already sent there, ranked on everything they did
  const st = guarded(rankingPlan("who should we send to Quillon next", at("Quillon")));
  assert.equal(st.meta?.sendTo, "Quillon");
  assert.match(sqlOf(st, 0), /\(card\.uid not in \(select uid from shares where company = 'Quillon'\)\)/);
  assert.doesNotMatch(sqlOf(st, 0), /and company = 'Quillon'/, "the card is not cut to that company");
  const sth = String(recipeHead(st, byRole(st, {
    list: [{ name: "Zorvik Talmane", track: null, composite: 70, hired: 0, company_rounds_cleared: 4, company_rounds_decided: 6, company_yes: 7, company_decisions: 9, company_selection_pct: 77.8, internal_score: 86, best_fit_score: 82, dsa_offline_cleared: true, profiles_sent: 6, pos: 1, in_the_top: 1, rows_shown: 1, more_tied_left_out: 0, hired_in_this_list: 0, top_asked: 10 }],
    cover: [{ people_in_scope: 500, people_sent_to_a_company: 263, people_hired: 24, hires_in_all: 24, people_hired_more_than_once: 0, people_with_a_round_cleared: 80, people_scored_by_our_tool: 194, people_to_choose_from: 469 }],
  })));
  assert.match(sth, /^\*\*Zorvik Talmane\*\* ranks first among people not yet sent to Quillon on all the measures together/);
  assert.match(sth, /\nThe list chooses from \*\*469\*\* people not hired yet and not yet sent to Quillon \[E2\]\.\nOf the \*\*263\*\* people we have sent to a company, \*\*24\*\*/);
  // who to send to the open roles: the people our matching tool found an open role for
  assert.match(sqlOf(guarded(rankingPlan("who should we send to the open roles", none)), 0), /\(exists \(select 1 from job_matches j where j\.uid = card\.uid\)\)/);
  // the group asked about holds for "closest to an offer" too
  assert.match(sqlOf(guarded(rankingPlan("which backend candidates are closest to an offer right now?", none)), 0), /and s\.uid in \(select p\.uid from people p where true and p\.track = 'backend'\)/);
  // a period named in a ranking is said not to cut it (the card counts every date), and nothing is said when none is named
  const pr = guarded(rankingPlan("who cleared the most company rounds in november", none));
  assert.equal(pr.meta?.allDates, true);
  assert.equal(st.meta?.allDates, false);
  assert.equal(guarded(rankingPlan("top 10 candidates as of today", none)).meta?.allDates, false, "the standing up to now is what the card counts");
  assert.doesNotMatch(sth, /cover all dates/);
  const prh = String(recipeHead(pr, byRole(pr, {
    list: [{ name: "Zorvik Talmane", track: null, composite: 70, hired: 1, company_rounds_cleared: 8, company_rounds_rejected: 2, company_rounds_decided: 10, profiles_sent: 6, pos: 1, in_the_top: 1, rows_shown: 1, more_tied_left_out: 0, hired_in_this_list: 1, top_asked: 10 }],
    cover: [{ company_rounds_cleared_in_all: 198, people_with_a_round_cleared: 80, people_with_5_or_more_rounds_cleared: 13 }],
  })));
  assert.match(prh, /^\*\*Zorvik Talmane\*\* cleared the most company rounds: \*\*8\*\*, with 2 rejected \[E1\]\.\nThese numbers cover all dates: the ranking does not cut by the period you named\.\nIn all, \*\*198\*\*/);
});
ok("a separate ask next to a ranking still splits the message", () => {
  assert.ok(!keepWhole("how many placements so far, and who are the top 5 candidates?", [{ text: "how many placements so far", dependsOnPrevious: false }, { text: "who are the top 5 candidates?", dependsOnPrevious: false }]));
});

// ── the month goes to every piece of a split message ──
ok("one month named: every piece gets it, except definitions and 'so far' pieces", () => {
  const parts = withMonth("in december, how many were placed and what is TR1, and how many applied so far", [
    { text: "in december, how many were placed", dependsOnPrevious: false },
    { text: "what is TR1", dependsOnPrevious: false },
    { text: "how many applied so far", dependsOnPrevious: false },
    { text: "why were people rejected", dependsOnPrevious: false },
  ]);
  assert.deepEqual(parts.map((p) => p.text), ["in december, how many were placed", "what is TR1", "how many applied so far", `why were people rejected in December ${DEC}`]);
  const two = [{ text: "how many placed", dependsOnPrevious: false }];
  assert.deepEqual(withMonth("november vs december: how many placed", two), two, "two months: left alone");
});

// ── follow-ups that change only the month, the order or how much ──
ok("follow-ups keep the question before them", () => {
  assert.match(String(mergedFollowUp("go with only december data", "how many placements so far")), /^how many placements in December \d{4}$/);
  assert.equal(mergedFollowUp("give me least first", "sort the december companies by applications"), "sort the december companies by applications, fewest first");
  assert.equal(mergedFollowUp("no all 42", "which companies did we onboard in december"), "which companies did we onboard in december, list all of them");
  assert.equal(mergedFollowUp("what about Asha", "how many placements so far"), null, "a new subject is a new question");
  assert.equal(mergedFollowUp("december", ""), null, "nothing before it");
  // the merged question is resolved again, so a company named before is kept
  const p = recipePlan("only december", none, true, undefined, "how many applications did Brellis get", [], (q) => (/brellis/i.test(q) ? at("Brellis") : none));
  assert.equal(p?.meta?.mode, "company");
  assert.match(sqlOf(p, 0), /company in \('Brellis'\) and applied_month = '\d{4}-12'/);
});

// ── complaints are answered by answering again ──
ok("a complaint is not a question; the last real question is answered again", () => {
  assert.deepEqual(complaintOf("these answers are vague and not readable"), { doubt: false });
  assert.deepEqual(complaintOf("this is wrong, cross check"), { doubt: true });
  assert.deepEqual(complaintOf("wrong data. check again"), { doubt: true });
  assert.equal(complaintOf("how many were placed in december? the last one was wrong"), null, "a question inside it is answered as a question");
  assert.equal(complaintOf("hi"), null);
  assert.equal(lastRealQuestion([{ q: "how many placed so far" }, { q: "this is vague" }, { q: "not readable, try again" }]), 0);
  assert.equal(lastRealQuestion([{ q: "this is vague" }]), -1);
});

// ── a writer note copied into the answer never reaches the screen ──
ok("writer notes copied word for word are dropped", () => {
  const b = block("E1", ["company", "applications"], [{ company: "Quillon", applications: 41 }]);
  const g = new AnswerGate([b], "");
  const shown = g.push("Quillon received 41 applications [E1].\nWhen you compare the groups in [E5], say each group's size: 3 groups.\nThat is a small number [E1].\n") + g.end();
  assert.match(shown, /Quillon received 41/);
  assert.doesNotMatch(shown, /When you compare|each group's size/);
});

// ── the answer first, then how it was counted; nothing said twice; no instruction shown (2026-12-26) ──
ok("the code-written answer leads, the reading comes under it, a sorry sits on the answer's own line", () => {
  const head = "We sent 9 people to Quillon: 7 in rounds now, 0 hired and 1 rejected [E1].";
  const assume = "How I counted: profiles we sent, by company.";
  assert.equal(answerLead("", head, assume), `${head}\n\n_${assume}_\n\n`);
  assert.equal(answerLead("Sorry about that, here is exactly what the data shows:", head, assume), `Sorry about that, here is exactly what the data shows: ${head}\n\n_${assume}_\n\n`);
  assert.equal(answerLead("Sorry about that, here is exactly what the data shows:", null, assume), `Sorry about that, here is exactly what the data shows:\n\n_${assume}_\n\n`);
  assert.equal(answerLead("Sorry about that, here is the answer again, more directly:", "- Zorvik Talmane: 3 sent [E1]"), "Sorry about that, here is the answer again, more directly:\n\n- Zorvik Talmane: 3 sent [E1]\n\n");
  assert.equal(answerLead("", null, undefined), "");
  // the first two sentences a reader sees hold the answer, also after a sorry
  const firstTwo = (t: string) => t.split(/(?<=[.!?])\s+|\n\s*\n/).filter((s) => s.trim()).slice(0, 2).join(" ");
  assert.match(firstTwo(answerLead("Sorry about that, I counted it again from the data; here is exactly what I counted:", head, assume)), /9 people to Quillon: 7 in rounds now/);
});
ok("a line that says the code-written head again is left out, and a heading of the head is never held", () => {
  const head = "**Profiles we sent to Quillon, by product** (hired out of profiles):\n- Academy assessed: 6 hired of 120 profiles (15% of 40 company decisions) [E1]\n- Edge 2.0: 1 hired of 9 profiles (1 of 3 company decisions) [E1]";
  const b = block("E1", ["product", "profiles", "hired", "company_decisions", "hired_pct_of_decisions"], [
    { product: "Academy assessed", profiles: 120, hired: 6, company_decisions: 40, hired_pct_of_decisions: 15 },
    { product: "Edge 2.0", profiles: 9, hired: 1, company_decisions: 3, hired_pct_of_decisions: 33.3 },
  ]);
  const g = new AnswerGate([b], "how did academy do against edge at quillon", false, "", undefined, { head });
  const shown = g.push("**Profiles we sent to Quillon, by product**\n- Academy assessed: 6 hired of 120 profiles (15% of 40 company decisions).\nAcademy assessed sent far more profiles than the other products [E1], so its count of hires is higher.\n") + g.end();
  assert.doesNotMatch(shown, /Profiles we sent to Quillon/);
  assert.doesNotMatch(shown, /6 hired of 120/);
  assert.match(shown, /^Academy assessed sent far more profiles/);
  // without the head the same lines are shown (only the copy goes)
  const plain = new AnswerGate([b], "how did academy do against edge at quillon");
  assert.match(plain.push("- Academy assessed: 6 hired of 120 profiles (15% of 40 company decisions) [E1].\n") + plain.end(), /6 hired of 120/);
});
ok("lines the gate never saw lose their copies of the head too", () => {
  const head = "We sent **9** people to Quillon: 7 in rounds now, 0 hired and 1 rejected [E1].";
  const text = "We sent 9 people to Quillon: 7 in rounds now, 0 hired and 1 rejected.\n\nMost of them are still in the company's rounds, so results are due [E1].";
  assert.equal(withoutHeadCopies(text, head), "Most of them are still in the company's rounds, so results are due [E1].");
  assert.equal(withoutHeadCopies("Nothing here says it again [E1].", head), "Nothing here says it again [E1].");
  // said again in other words (80% of its words from the head) goes; a sentence that adds its own point stays
  assert.equal(withoutHeadCopies("Of the 9 people we sent to Quillon, 7 are in rounds now, 0 hired and 1 rejected [E1]. Most results are still to come.", head), "Most results are still to come.");
  assert.equal(withoutHeadCopies("Only 1 of the 9 people we sent to Quillon has been rejected so far, so most are still in play [E1].", head), "Only 1 of the 9 people we sent to Quillon has been rejected so far, so most are still in play [E1].");
  assert.equal(withoutHeadCopies("**Quillon**\n- We sent 9 people to Quillon: 7 in rounds now, 0 hired and 1 rejected [E1]\n\nThe one rejection came at TR1 [E1].", head), "The one rejection came at TR1 [E1].");
});
ok("a two-word 'company: count' line of the head is not listed again", () => {
  const head = "**Companies, by profiles sent in December 2026** (most first) [E2]:\n- Quillon: 19\n- Zentro: 4 (3 people)";
  assert.equal(withoutHeadCopies("- Quillon: 19\n- Brellis: 2\n\nQuillon took the most of them [E2].", head), "- Brellis: 2\n\nQuillon took the most of them [E2].");
  // a two-word line that is not a list line, or not in the head, stays
  assert.equal(withoutHeadCopies("Quillon: 19\n\nQuillon took the most of them [E2].", head), "Quillon: 19\n\nQuillon took the most of them [E2].");
  const b = block("E2", ["company", "profiles_sent", "people"], [{ company: "Quillon", profiles_sent: 19, people: 19 }, { company: "Brellis", profiles_sent: 2, people: 2 }]);
  const g = new AnswerGate([b], "which companies did we send the most profiles to in december", false, "", undefined, { head });
  const shown = g.push("Quillon took the most profiles of all [E2].\n- Quillon: 19\n- Brellis: 2 [E2]\n") + g.end();
  assert.match(shown, /^Quillon took the most profiles of all/);
  assert.doesNotMatch(shown, /Quillon: 19/);
  assert.match(shown, /Brellis: 2/);
});
ok("an instruction copied from a writer note is left out; the fact it asked for stays", () => {
  const b = block("E1", ["track", "people_with_a_decision", "hired", "hired_pct"], [{ track: "fullstack", people_with_a_decision: 36, hired: 3, hired_pct: 8.3 }, { track: "devops", people_with_a_decision: 3, hired: 1, hired_pct: 33.3 }]);
  const notes = [
    "The companies did not write down why they rejected anyone: say that once, early. Never present a reason as the company's.",
    `In [E1], only devops (3) has fewer than 5 people with a decision: give the counts (for example "1 of 3"), not a percentage, and say it is too few to compare. Do not say this about any other row.`,
  ];
  const g = new AnswerGate([b], "hired share by track", false, "", undefined, { notes });
  const shown = g.push("Fullstack has 3 hired of 36 people with a decision [E1].\nThe companies did not write down why they rejected anyone.\nFor devops, give the counts, not a percentage, and say it is too few to compare.\nDo not say this about any other row.\n") + g.end();
  assert.match(shown, /Fullstack has 3 hired of 36/);
  assert.match(shown, /The companies did not write down why they rejected anyone\./);
  assert.doesNotMatch(shown, /give the counts|Do not say this/);
});
ok("an empty block's mark is not a value, and column short forms read as words", () => {
  const b = block("E1", ["track", "people_with_a_decision", "hired", "hired_pct"], [{ track: "devops", people_with_a_decision: 3, hired: 1, hired_pct: 33.3 }]);
  const g = new AnswerGate([b], "hired share by track");
  const shown = g.push("Devops has 1 hired of 3 people with a decision [E1].\nExamples: (nothing found) [E1]\n- Our reviews: nothing found\n- devops (3 people with a decision, 1 hired, 33.3 hired pct) [E1]\n") + g.end();
  assert.doesNotMatch(shown, /nothing found/);
  assert.match(shown, /33\.3% hired/);
});
ok("a split question's plan names the recipes of its parts", () => {
  assert.deepEqual(partsRecipe([null, null]), {});
  assert.deepEqual(partsRecipe(["improve-chances", null]), { recipe: "improve-chances", recipes: ["improve-chances", null] });
  assert.deepEqual(partsRecipe(["placements", "why-selected"]), { recipe: "placements + why-selected", recipes: ["placements", "why-selected"] });
  assert.deepEqual(partsRecipe(["ranking", undefined, "ranking"]), { recipe: "ranking", recipes: ["ranking", null, "ranking"] });
});

// ── the companies and roles taken on in a month ──
ok("onboarded: totals and every company; no profile sent; open / on hold / closed; a pay floor", () => {
  for (const q of ["we need all the companies onboarded for academy in decemeber 2026", "total openings in december", "which december roles have no profile sent yet?", "how many december roles are open, on hold and closed?", "which december companies pay 8 LPA or more?"]) assert.ok(asksOnboarded(q), q);
  for (const q of ["how many companies did we send profiles to in december", "how many placements in december", "how many applications in december"]) assert.ok(!asksOnboarded(q), q);
  assert.equal(payFloorOf("8 LPA+ roles"), 8);
  assert.equal(payFloorOf("12 lakh or more"), 12);
  const p = guarded(onboardedPlan("we need all the companies onboarded for academy in december 2026", none));
  assert.equal(p.meta?.mode, "companies");
  assert.match(sqlOf(p, 0), /from requirements where crp_month = 'Dec' and crp_year = 2026/);
  const head = String(
    recipeHead(p, [
      block("E1", ["companies", "roles", "openings", "open_roles", "on_hold_roles", "closed_roles", "roles_with_no_profile_sent"], [{ companies: 2, roles: 3, openings: 7, open_roles: 2, on_hold_roles: 1, closed_roles: 0, roles_with_no_profile_sent: 1 }]),
      block("E2", ["company", "roles", "openings", "open_roles"], [{ company: "Quillon", roles: 2, openings: 5, open_roles: 1 }, { company: "Zentro", roles: 1, openings: 2, open_roles: 1 }]),
    ]),
  );
  assert.equal(head, "**2** companies were taken on in December 2026, with **3** roles and **7** openings (CRPs master) [E1] [E2]:\n- Quillon: 2 roles, 5 openings\n- Zentro: 1 role, 2 openings");
  assert.equal(guarded(onboardedPlan("which december roles have no profile sent yet?", none)).meta?.mode, "unsent");
  assert.equal(guarded(onboardedPlan("how many december roles are open, on hold and closed?", none)).meta?.mode, "state");
  const pay = guarded(onboardedPlan("which december companies pay 8 LPA or more?", none));
  assert.equal(pay.meta?.floor, 8);
  assert.match(sqlOf(pay, 1), /where ctc_min >= 8 order by/);
  assert.match(sqlOf(pay, 2), /where ctc_min < 8 order by/, "the roles below the line too");
  assert.equal(guarded(onboardedPlan("total openings in december", none)).meta?.mode, "openings");
  // the same question in other words: companies or roles we did not send to, for any month
  for (const q of ["which companies did we not send any profile to in december", "which november roles haven't we sent anyone to", "october companies we didn’t send profiles to"]) assert.equal(onboardedPlan(q, none)?.meta?.mode, "unsent", q);
  assert.equal(onboardedPlan("which candidates did we not send in december", none), null, "people, not roles");
});
ok("onboarded heads: roles once, CRP lines said apart, nothing-sent split from other profiles, open first, pay in LPA", () => {
  const p = guarded(onboardedPlan("how many companies did we onboard in december and how many roles?", none));
  // one row per role (a job on two CRP lines is one role), and every total from that
  assert.match(sqlOf(p, 0), /group by company, 2, crp_month, crp_year/);
  assert.match(sqlOf(p, 0), /as roles_with_no_assessed_profile_sent, .* as roles_with_nothing_sent_at_all/);
  const totals = { companies: 2, roles: 3, crp_lines: 4, openings: 7, openings_on_all_crp_lines: 9, open_roles: 2, on_hold_roles: 1, closed_roles: 0, companies_with_open_roles: 1, lowest_ctc_lpa: 6, highest_ctc_lpa: 20, roles_with_no_assessed_profile_sent: 2, roles_with_nothing_sent_at_all: 1, companies_with_nothing_sent_at_all: 1, roles_with_only_other_profiles_in_the_sheet: 1 };
  const t1 = (extra: Record<string, unknown> = {}) => block("E1", Object.keys({ ...totals, ...extra }), [{ ...totals, ...extra }]);
  const companies = block("E2", ["company", "roles", "openings", "open_roles"], [{ company: "Quillon", roles: 2, openings: 5, open_roles: 1 }, { company: "Zentro", roles: 1, openings: 2, open_roles: 1 }]);
  assert.match(String(recipeHead(p, [t1(), companies])), /^\*\*2\*\* companies were taken on in December \d{4}, with \*\*3\*\* roles \(4 CRP lines: some roles are listed twice\) and \*\*7\*\* openings \(9 if every CRP line is added up\) \(CRPs master\) \[E1\] \[E2\]:/);
  // no profile sent: none at all first, then the roles whose company sheet already holds other profiles, then the total
  const u = guarded(onboardedPlan("which december roles have no profile sent yet?", none));
  // the products of the sheet tabs FOR THAT ROLE (2026-12-27: a tab naming the role, or the company's whole sheet when its
  // tabs can't be told apart), not of every tab of the company
  assert.match(sqlOf(u, 1), /\(select string_agg\(distinct pf\.product, ', ' order by pf\.product\) from product_funnel pf where pf\.kind = 'shared' and pf\.profiles > 0 and pf\.crp_months ~ '\\yDec\\y' and pf\.company = r\.company and \(position\(lower\(r\.role\) in lower\(pf\.role\)\) > 0 or /);
  const unsentRows = block("E2", ["company", "role", "openings", "state", "ctc_text", "other_profiles_in_the_company_sheet"], [
    { company: "Zentro", role: "QA", openings: 2, state: "on_hold", ctc_text: "6", other_profiles_in_the_company_sheet: null },
    { company: "Quillon", role: "SDE", openings: 1, state: "open", ctc_text: "12", other_profiles_in_the_company_sheet: "Edge 1.0, Not known" },
  ]);
  const L = monthOf("december")!.label; // the plans read "december" against today, as the app does
  assert.equal(
    String(recipeHead(u, [t1(), unsentRows])),
    `**1** of the 3 ${L} roles, at **1** company, have no profile sent at all yet [E1] [E2]:\n- Zentro: QA (2 openings, on hold)\n**1** more role has no profile from our assessed pool by the CRPs count and the role's own sheet, but the company's sheet for ${L} already holds profiles [E1] [E2]:\n- Quillon: SDE (1 opening); in the sheet: Edge 1.0, not identified\nIn all, **2** roles have no profile from our assessed pool yet, by the CRPs count and the role's own sheet [E1].`,
  );
  // open / on hold / closed: roles, not CRP lines; the companies with open roles when companies are asked about
  const s = guarded(onboardedPlan("how many companies have open roles in the december CRP", none));
  assert.equal(s.meta?.mode, "state");
  const notOpen = block("E2", ["state", "company", "role", "openings"], [{ state: "on_hold", company: "Zentro", role: "QA", openings: 2 }]);
  assert.match(String(recipeHead(s, [t1(), notOpen])), /^\*\*1\*\* of the 2 December \d{4} companies have open roles: \*\*2\*\* of the 3 roles are open, \*\*1\*\* on hold and \*\*0\*\* closed \(4 CRP lines: some roles are listed twice\) \[E1\]\.\n- On hold: Zentro \(QA\) \[E2\]/);
  // pay: companies at or above the floor, the roles below it, and pay written in LPA
  const pay = guarded(onboardedPlan("which december companies pay 8 LPA or more?", none));
  const floorTotals = { pay_floor_lpa: 8, companies_at_or_above_pay_floor: 1, roles_at_or_above_pay_floor: 2, roles_below_pay_floor: 1 };
  const payHead = String(
    recipeHead(pay, [
      t1(floorTotals),
      block("E2", ["company", "role", "ctc_text", "ctc_min", "ctc_max", "openings", "state"], [{ company: "Quillon", role: "SDE", ctc_text: "12 - 20", ctc_min: 12, ctc_max: 20, openings: 1, state: "open" }, { company: "Quillon", role: "Intern", ctc_text: "40-50K", ctc_min: 8, ctc_max: 8, openings: 2, state: "open" }]),
      block("E3", ["company", "role", "ctc_text", "ctc_min"], [{ company: "Zentro", role: "QA", ctc_text: "6", ctc_min: 6 }]),
    ]),
  );
  assert.match(payHead, /^\*\*1\*\* December \d{4} company has at least one role paying 8 LPA or more/);
  assert.match(payHead, /\nBelow 8 LPA: \*\*1\*\* role \[E1\]; lowest paid first \[E3\]:\n- Zentro: QA, 6 LPA\n/);
  assert.match(payHead, /- Quillon: SDE, 12 - 20 LPA\n- Quillon: Intern, 40-50K/, "a stipend stays as written");
  // a product's name is no count: "Edge 2.0" next to "on hold" is not a wrong number
  const v = verifyAnswer("- Quillon: SDE (10 openings, on hold); in the sheet: Academy assessed, Edge 2.0", [block("E2", ["company", "role", "openings", "state", "other_profiles_in_the_company_sheet"], [{ company: "Quillon", role: "SDE", openings: 10, state: "on_hold", other_profiles_in_the_company_sheet: "Academy assessed, Edge 2.0" }, { company: "Zentro", role: "QA", openings: 1, state: "on_hold", other_profiles_in_the_company_sheet: "Edge 1.0" }])]);
  assert.deepEqual(v.misbound, []);
  // a line made from the data ("profiles sent 82, people 61"): the comma ends the number, so 82 is not called people
  const sentTotals = block("E1", ["profiles_sent", "people", "companies", "send_dates_estimated"], [{ profiles_sent: 82, people: 61, companies: 25, send_dates_estimated: 20 }]);
  assert.deepEqual(verifyAnswer("Profiles sent in December: profiles sent 82, people 61, companies 25, send dates estimated 20 [E1].", [sentTotals]).misbound, []);
  assert.deepEqual(verifyAnswer("Profiles sent in December: people 61, profiles sent 82 [E1].", [sentTotals]).misbound, []);
  // without the comma it is still a wrong count
  assert.equal(verifyAnswer("We sent profiles to 82 people [E1].", [sentTotals]).misbound.length, 1);
});

// ── what companies ask for ──
ok("skills demand: every skill, one skill against our people, companies hiring for a skill", () => {
  assert.equal(asksSkillsDemand("what companies exactly needs most commonly"), "all");
  assert.equal(asksSkillsDemand("most asked skills in december roles"), "all");
  assert.equal(asksSkillsDemand("how many roles need python and how many of our candidates know python?"), "one");
  assert.equal(asksSkillsDemand("which companies are hiring for GenAI or LLM roles?"), "hiring-for");
  assert.equal(asksSkillsDemand("most common must-have skills missing in rejected resumes"), null, "missing skills: their own recipe");
  // 2026-12-27: each JOB once (jobsOnce) per must-have skill, the share out of every role in scope; every number a SQL cell
  const all = guarded(skillsDemandPlan("most asked skills in december roles", none));
  assert.match(sqlOf(all, 0), /cross join lateral unnest\(string_to_array\(j\.mandatory_tech, ','\)\)/);
  assert.match(sqlOf(all, 0), /crp_month = 'Dec' and crp_year = \d{4}/);
  assert.match(sqlOf(all, 0), /group by role_key/, "a job listed twice counts once");
  const aBlocks = [
    block("E1", ["skill", "roles", "companies", "all_roles", "pct_of_roles"], [
      { skill: "Python", roles: 12, companies: 9, all_roles: 20, pct_of_roles: 60 },
      { skill: "React", roles: 1, companies: 1, all_roles: 20, pct_of_roles: 5 },
    ]),
    block("E2", ["roles", "roles_with_must_haves", "roles_without_must_haves"], [{ roles: 20, roles_with_must_haves: 19, roles_without_must_haves: 1 }]),
  ];
  const head = String(recipeHead(all, aBlocks));
  assert.match(head, /^\*\*Python\*\* is the must-have skill companies ask for most in December \d{4} roles: \*\*12\*\* of the 20 roles ask for it \(60%\), at 9 companies \[E1\]\.\n- React: 1 role at 1 company \[E1\]\n1 of the 20 roles gives no must-have skills \[E2\]\.$/);
  assert.ok(verifyAnswer(head, aBlocks, "most asked skills in december roles").ok, JSON.stringify(verifyAnswer(head, aBlocks)));
  assert.doesNotMatch(head, /listing/, "roles, never listings");
  // a pay floor, a month range and "least" are cuts of the same count (2026-12-27, v-n069)
  const pay = guarded(skillsDemandPlan("for 12 lpa+ roles which skills r companies asking for the most", none));
  assert.match(sqlOf(pay, 0), /ctc_min >= 12/);
  assert.match(String(recipeHead(pay, aBlocks)), /ask for most in roles paying 12 LPA or more: \*\*12\*\* of the 20 roles/);
  const span = guarded(skillsDemandPlan("top skills companies wanted in october to december roles", none));
  assert.match(sqlOf(span, 0), /between '\d{4}-10-01' and '\d{4}-12-01'/);
  const least = guarded(skillsDemandPlan("which skills are least asked by companies in their roles?", none));
  assert.match(sqlOf(least, 0), /order by roles asc/);
  assert.match(String(recipeHead(least, aBlocks)), /ask for least/);
  // one skill: its must-have tags only ("%java%" also found JavaScript roles), our people by résumé text (tech_stack is a track label)
  const one = guarded(skillsDemandPlan("how many roles need python and how many of our candidates know python?", none));
  assert.match(sqlOf(one, 0), /', ' \|\| lower\(mandatory_tech\) \|\| ', ' like '%, python, %'/);
  assert.match(sqlOf(one, 0), /group by role_key/);
  assert.doesNotMatch(sqlOf(one, 1), /tech_stack/);
  assert.match(sqlOf(one, 1), /doc_type = 'resume'/);
  const java = guarded(skillsDemandPlan("how many roles need java?", none));
  assert.match(sqlOf(java, 0), /like '%, java, %'/);
  assert.doesNotMatch(sqlOf(java, 0), /javascript/);
  // "on their resume" next to "how many roles need X" is the same count; one part of a group is that part alone
  assert.equal(asksSkillsDemand("how many roles need docker n how many of our ppl actually have docker on their resume?"), "one");
  assert.equal(asksSkillsDemand("how many of our people have docker on their resume?"), null, "our people only: not what companies ask");
  const docker = guarded(skillsDemandPlan("how many roles need docker n how many of our ppl actually have docker on their resume?", none));
  assert.match(sqlOf(docker, 0), /like '%, docker, %'/);
  assert.doesNotMatch(sqlOf(docker, 0), /kubernetes/, "Docker asked: not the Kubernetes-only roles");
  assert.equal(docker.meta?.label, "Docker");
  assert.equal(guarded(skillsDemandPlan("how many jobs require LLM skills?", none)).meta?.label, "LLM");
  const oBlocks = [
    block("E1", ["roles", "companies", "open_roles", "openings"], [{ roles: 14, companies: 11, open_roles: 3, openings: 40 }]),
    block("E2", ["assessed_pool_people", "with_resume_on_file", "resume_mentions_it", "no_resume_on_file"], [{ assessed_pool_people: 50, with_resume_on_file: 46, resume_mentions_it: 41, no_resume_on_file: 4 }]),
    block("E3", ["company", "role", "openings", "state", "ctc_text"], [{ company: "Quillon", role: "SDE", openings: 2, state: "open", ctc_text: "8 LPA" }]),
  ];
  const oh = String(recipeHead(one, oBlocks));
  assert.equal(oh, "**14** roles at 11 companies ask for Python as a must-have, 3 of them open now [E1]. **41** of our 50 assessed pool people mention Python in their résumé; 46 have a résumé on file and 4 have none [E2].");
  assert.ok(verifyAnswer(oh, oBlocks, "how many roles need python and how many of our candidates know python?").ok, JSON.stringify(verifyAnswer(oh, oBlocks)));
  const oh1 = String(recipeHead(one, [block("E1", ["roles", "companies", "open_roles", "openings"], [{ roles: 1, companies: 1, open_roles: 1, openings: 2 }]), oBlocks[1], oBlocks[2]]));
  assert.match(oh1, /^\*\*1\*\* role at 1 company asks for Python as a must-have, open now \[E1\]/, "one role: singular");
  // hiring for: open roles, unless a month is named
  const hf = guarded(skillsDemandPlan("which companies are hiring for GenAI or LLM roles?", none));
  assert.match(sqlOf(hf, 0), /\) r where state = 'open'$/);
  assert.match(sqlOf(hf, 0), /like '%, genai, %'.* or .*like '%, llm, %'/);
  const hBlocks = [
    block("E1", ["roles", "companies", "open_roles", "openings"], [{ roles: 3, companies: 2, open_roles: 3, openings: 5 }]),
    block("E2", ["company", "roles", "role_names"], [{ company: "Quillon", roles: 2, role_names: "AI Engineer; ML Intern" }, { company: "Zentro", roles: 1, role_names: "GenAI Developer" }]),
  ];
  const hh = String(recipeHead(hf, hBlocks));
  assert.equal(hh, "**2** companies have open roles that ask for GenAI / LLM as a must-have: **3** open roles [E1].\n- Quillon: 2 (AI Engineer; ML Intern) [E2]\n- Zentro: 1 (GenAI Developer) [E2]");
  assert.ok(verifyAnswer(hh, hBlocks, "which companies are hiring for GenAI or LLM roles?").ok, JSON.stringify(verifyAnswer(hh, hBlocks)));
  const dec = guarded(skillsDemandPlan("which companies are hiring for python in december?", none));
  assert.doesNotMatch(sqlOf(dec, 0), /\) r where state = 'open'$/, "a named month: every role of that month");
  const rn = guarded(skillsDemandPlan("who's hiring for java roles rn?", none));
  assert.match(sqlOf(rn, 0), /\) r where state = 'open'$/);
  // 2026-12-27 probes: "companies that need X" is the companies list; a count or our people named keeps the count
  assert.equal(asksSkillsDemand("companies that need React"), "hiring-for");
  assert.equal(asksSkillsDemand("firms looking for Java developers"), "hiring-for");
  assert.equal(asksSkillsDemand("how many companies need React"), "one");
  assert.equal(asksSkillsDemand("companies that need react, and do our people know it"), "one");
  // "Node.js" is Node.js, not JavaScript too; DSA is a must-have tag of its own
  assert.equal(guarded(skillsDemandPlan("companies needing Node.js", none)).meta?.label, "Node.js");
  assert.equal(guarded(skillsDemandPlan("which companies want react js devs", none)).meta?.label, "React");
  const dsa = guarded(skillsDemandPlan("how many roles need DSA", none));
  assert.match(sqlOf(dsa, 0), /like '%, dsa, %'/);
  // "how many openings need python in december": the roles asking for Python in that month, with their openings
  assert.equal(asksOnboarded("how many openings need python in december"), false);
  // "new jobs" are roles taken on, each job once; "candidates got new jobs" is about hires (2026-12-27)
  for (const q of ["new jobs added in december", "did we get new jobs in december", "jobs we got in november"]) assert.ok(asksOnboarded(q), q);
  for (const q of ["which candidates got new jobs in december", "who got new jobs in december", "which students got a new job in november"]) assert.ok(!asksOnboarded(q), q);
  const op = guarded(skillsDemandPlan("how many openings need python in december", none));
  assert.match(sqlOf(op, 0), /crp_month = 'Dec' and crp_year = \d{4}/);
  const opH = String(recipeHead(op, [block("E1", ["roles", "companies", "open_roles", "openings"], [{ roles: 12, companies: 9, open_roles: 4, openings: 30 }]), oBlocks[1], oBlocks[2]]));
  assert.match(opH, /^\*\*12\*\* roles in December \d{4} \(30 openings\) at 9 companies ask for Python as a must-have, 4 of them open now \[E1\]\./);
  // open roles asked: "12 open roles", not "12 roles in open roles, 12 of them open now"
  const openQ = "how many open roles need LLM skills";
  const openH = String(recipeHead(guarded(skillsDemandPlan(openQ, none)), [block("E1", ["roles", "companies", "open_roles", "openings"], [{ roles: 12, companies: 9, open_roles: 12, openings: 30 }]), oBlocks[1], oBlocks[2]]));
  assert.match(openH, /^\*\*12\*\* open roles at 9 companies ask for LLM as a must-have \[E1\]\./);
  assert.ok(verifyAnswer(opH, [block("E1", ["roles", "companies", "open_roles", "openings"], [{ roles: 12, companies: 9, open_roles: 4, openings: 30 }]), oBlocks[1]], "how many openings need python in december").ok);
});

// ── follow-ups that keep the question before's company or mentor (2026-12-27) ──
ok("follow-ups: 'applied there' keeps the company, 'they' keeps the mentor's people", () => {
  const brellis = (x: string) => (/\bbrellis\b/i.test(x) ? at("Brellis") : none);
  const p = recipePlan("ok and overall? everyone who applied there, not just the suggested ones", none, true, undefined, "did the ppl our matching tool suggested for Brellis actually apply?", [], brellis);
  assert.deepEqual([p?.recipe, p?.meta?.cos], ["applications", "Brellis"]);
  const g = recipePlan("no i want top 10 in every possible way, they shud stay top 10 whichever metric we use", none, true, undefined, "top 10 of orrin's students, compare them on all dimensions together", ["Orrin"]);
  assert.equal(g?.recipe, "ranking");
  assert.match(String(g?.meta?.group), /Orrin/);
  // no follow-up word: the mentor is not carried
  assert.doesNotMatch(String(recipePlan("top 10 candidates on all dimensions", none, true, undefined, "top 10 of orrin's students", ["Orrin"])?.meta?.group ?? ""), /Orrin/);
});

// ── résumé screening, company by company ──
ok("résumé screening by company: most rejections, zero rejections with what zero means, one month", () => {
  assert.equal(asksScreeningByCompany("Which companies had the most profile screening rejections?"), "most");
  assert.equal(asksScreeningByCompany("Which companies had zero profile screening rejections?"), "zero");
  assert.equal(asksScreeningByCompany("which companies reject our profiles most at résumé screening? give counts"), "most");
  // every company we sent to, from the profiles (shares); the sheets say only whether the round is there (2026-12-27)
  const z = guarded(screeningByCompanyPlan("Which companies had zero profile screening rejections?", none));
  assert.deepEqual(z.meta?.blocks, ["counts", "list"]);
  assert.match(sqlOf(z, 0), /from shares group by company\), r as \(select company from product_rounds where round = 'Resume \/ profile screening' group by company\)/);
  assert.match(sqlOf(z, 0), /as of_them_no_screening_round_in_sheet,[\s\S]*as of_them_screening_round_in_sheet,[\s\S]*as of_them_round_but_no_result_yet,[\s\S]*as of_them_cleared_with_none_rejected/);
  const zb = [
    block("E1", ["companies_sent_to", "with_no_screening_rejection", "of_them_no_screening_round_in_sheet", "of_them_screening_round_in_sheet", "of_them_round_but_no_result_yet", "of_them_cleared_with_none_rejected", "with_no_rejection_at_any_round", "with_a_screening_rejection"], [{ companies_sent_to: 30, with_no_screening_rejection: 20, of_them_no_screening_round_in_sheet: 12, of_them_screening_round_in_sheet: 8, of_them_round_but_no_result_yet: 5, of_them_cleared_with_none_rejected: 3, with_no_rejection_at_any_round: 14, with_a_screening_rejection: 10 }]),
    block("E2", ["company", "what_it_means", "profiles_sent", "profiles_that_cleared_screening", "hired", "did_not_attend", "role_state"], [
      { company: "Quillon", what_it_means: "cleared it, none rejected", profiles_sent: 8, profiles_that_cleared_screening: 3, hired: 0, did_not_attend: 5, role_state: "open" },
      { company: "Zentro", what_it_means: "round in the sheet, no result yet", profiles_sent: 4, profiles_that_cleared_screening: 0, hired: 0, did_not_attend: 0, role_state: "closed" },
    ]),
  ];
  const head = String(recipeHead(z, zb));
  // 2026-12-27 (v-n035): the companies that did reject someone there are in the first sentence
  assert.match(head, /^\*\*20\*\* companies have no résumé-screening rejection recorded, out of the \*\*30\*\* companies we sent assessed-pool profiles to; \*\*10\*\* have a résumé-screening rejection recorded \[E1\]\.\n\nFor most of them that is not a real zero: \*\*12\*\* have no résumé-screening round in their sheet, so a screening result isn't recorded at all \[E1\]\.\n\nThe other \*\*8\*\* have the round in their sheet, but \*\*5\*\* of them show no result for our profiles yet \[E1\]\./);
  assert.match(head, /- Quillon: 3 of 8 cleared it, 5 did not attend/);
  assert.match(head, /\*\*Round in the sheet, no result for our profiles yet\*\* \[E2\]: Zentro \(role closed\)\./);
  assert.ok(verifyAnswer(head, zb, "Which companies had zero profile screening rejections?").ok);
  // most: the share of all rejections first, then the companies, then every product
  const mo = guarded(screeningByCompanyPlan("which companies reject our profiles most at résumé screening? give counts", none));
  assert.deepEqual(mo.meta?.blocks, ["list", "totals", "products"]);
  const mb = [
    block("E1", ["company", "rejected_at_resume_screening", "profiles_sent", "rejected_in_all", "role_state"], [{ company: "Quillon", rejected_at_resume_screening: 9, profiles_sent: 12, rejected_in_all: 10, role_state: "open" }, { company: "Zentro", rejected_at_resume_screening: 4, profiles_sent: 4, rejected_in_all: 4, role_state: "closed" }]),
    block("E2", ["rejected_at_resume_screening", "rejected_in_all", "companies_rejecting_at_screening", "pct_of_rejections"], [{ rejected_at_resume_screening: 13, rejected_in_all: 30, companies_rejecting_at_screening: 2, pct_of_rejections: 43.3 }]),
    block("E3", ["company", "rejected_at_screening_all_products", "reached_screening_all_products"], [{ company: "Brellis", rejected_at_screening_all_products: 40, reached_screening_all_products: 50 }]),
  ];
  const mh = String(recipeHead(mo, mb));
  assert.match(mh, /^\*\*13\*\* of the \*\*30\*\* rejected assessed-pool profiles \(43\.3%\) were rejected at résumé \/ profile screening, at \*\*2\*\* companies \[E2\]\.\n\nThe most: \*\*Quillon\*\* 9, Zentro 4 \[E1\]\./);
  assert.match(mh, /Companies never wrote down why they rejected anyone/);
  assert.ok(verifyAnswer(mh, mb, "which companies reject our profiles most at résumé screening? give counts").ok);
  const dec = guarded(screeningByCompanyPlan("companies with zero profile screening rejections in december", none));
  assert.equal(dec.meta?.mode, "zero-month");
  assert.match(sqlOf(dec, 0), /from shares where shared_month = '\d{4}-12'/);
  // 2026-12-27 (v-r08 / v-n035): a zero at another round named is the same count at that round, its clears read from the
  // interview rounds; "cos" are companies too
  assert.equal(asksScreeningByCompany("any cos that never rejected anyone at the assignment round?"), "zero");
  assert.equal(asksScreeningByCompany("lot of companies show 0 rejections in TR1 for our ppl.. is that real?"), "zero");
  assert.equal(asksScreeningByCompany("which companies hired most of our people?"), null);
  // the zero said other ways (2026-12-27 probes); no round named and no screening word is no zero of this kind
  assert.equal(asksScreeningByCompany("companies with no TR2 rejections"), "zero");
  assert.equal(asksScreeningByCompany("companies that haven't rejected anyone in technical round 1"), "zero");
  assert.equal(asksScreeningByCompany("which companies rejected no one at the resume stage?"), "zero");
  assert.equal(asksScreeningByCompany("how many companies have no rejections at all?"), null);
  const as = guarded(screeningByCompanyPlan("any cos that never rejected anyone at the assignment round?", none));
  assert.deepEqual([as.meta?.stage, as.meta?.slug], ["Assignment", "assignment"]);
  assert.match(sqlOf(as, 0), /count\(\*\) filter \(where status = 'rejected' and drop_stage = 'Assignment'\) as rejected_at_assignment,/);
  assert.match(sqlOf(as, 0), /exists \(select 1 from interviews i where i\.uid = s\.uid and i\.company = s\.company and i\.round = 'Assignment' and i\.result = 'cleared'\)\) as profiles_that_cleared_assignment/);
  assert.match(sqlOf(as, 0), /from shares s group by company\), r as \(select company from product_rounds where round = 'Assignment' group by company\)/);
  assert.match(sqlOf(as, 1), /order by \(c\.profiles_that_cleared_assignment > 0\) desc, c\.profiles_that_cleared_assignment desc, c\.profiles_sent desc/);
  const ab = [
    block("E1", ["companies_sent_to", "with_no_assignment_rejection", "of_them_no_assignment_round_in_sheet", "of_them_assignment_round_in_sheet", "of_them_round_but_no_result_yet", "of_them_cleared_with_none_rejected", "with_no_rejection_at_any_round", "with_a_assignment_rejection"], [{ companies_sent_to: 30, with_no_assignment_rejection: 26, of_them_no_assignment_round_in_sheet: 20, of_them_assignment_round_in_sheet: 6, of_them_round_but_no_result_yet: 4, of_them_cleared_with_none_rejected: 2, with_no_rejection_at_any_round: 14, with_a_assignment_rejection: 4 }]),
    block("E2", ["company", "what_it_means", "profiles_sent", "profiles_that_cleared_assignment", "hired", "did_not_attend", "role_state"], [{ company: "Quillon", what_it_means: "cleared it, none rejected", profiles_sent: 8, profiles_that_cleared_assignment: 3, hired: 1, did_not_attend: 0, role_state: "open" }]),
  ];
  const ah = String(recipeHead(as, ab));
  assert.match(ah, /^\*\*26\*\* companies have no assignment rejection recorded, out of the \*\*30\*\* companies we sent assessed-pool profiles to; \*\*4\*\* have an assignment rejection recorded \[E1\]\.\n\nFor most of them that is not a real zero: \*\*20\*\* have no assignment round in their sheet, so a result for it isn't recorded at all \[E1\]\./);
  assert.match(ah, /\(14 companies have no rejection at any round \[E1\]\.\)/);
  assert.match(ah, /- Quillon: 3 of 8 cleared it, 1 hired/);
  assert.ok(verifyAnswer(ah, ab, "any cos that never rejected anyone at the assignment round?").ok, JSON.stringify(verifyAnswer(ah, ab)));
  assert.match(String(guarded(screeningByCompanyPlan("companies with 0 rejections in TR1", none)).assume), /has a Technical round 1 at all/, "no 'round round'");
  // 2026-12-27: a clear only in our own records at a company whose sheet has no such round is its own group, so the groups add up
  // (it was counted both among the sheets with no such round and among the "cleared" of the sheets with the round)
  assert.match(sqlOf(as, 0), /and c\.profiles_that_cleared_assignment > 0 and r\.company is not null\) as of_them_cleared_with_none_rejected,\s+count\(\*\) filter \(where c\.rejected_at_assignment = 0 and c\.profiles_that_cleared_assignment > 0 and r\.company is null\) as of_them_cleared_with_no_round_in_sheet/);
  assert.match(sqlOf(as, 1), /when c\.profiles_that_cleared_assignment > 0 then 'cleared it, no such round in the sheet'/);
  const ab2 = [
    block("E1", [...ab[0].columns, "of_them_cleared_with_no_round_in_sheet"], [{ ...ab[0].rows[0], of_them_cleared_with_no_round_in_sheet: 1 }]),
    block("E2", ab[1].columns, [...ab[1].rows, { company: "Zentro", what_it_means: "cleared it, no such round in the sheet", profiles_sent: 22, profiles_that_cleared_assignment: 1, hired: 4, did_not_attend: 0, role_state: "open" }]),
  ];
  const ah2 = String(recipeHead(as, ab2));
  assert.match(ah2, /\n\n\*\*1\*\* company with no such round in its sheet has a clear in our own records \[E1\]: Zentro: 1 of 22 cleared it, 4 hired \[E2\]\.\n\n\*\*Cleared it, none rejected\*\* \[E2\]:\n- Quillon: 3 of 8 cleared it, 1 hired$/);
  assert.ok(verifyAnswer(ah2, ab2, "any cos that never rejected anyone at the assignment round?").ok, JSON.stringify(verifyAnswer(ah2, ab2)));
});

// ── applicants not sent, matches, a company's needs ──
ok("not sent: who applied, who we sent, what our tool and reviews said about the rest", () => {
  for (const q of ["why we sent only 1 profile", "cross check whether remaining people were bad...", "we got so many Brellis applicants but sent very few, were the rest weak?"]) assert.ok(asksNotSent(q), q);
  assert.equal(notSentPlan("why we sent only 1 profile", none), null, "needs the company");
  const p = guarded(notSentPlan("we got so many Brellis applicants but sent very few, were the rest weak? check what our screening tool said", at("Brellis")));
  assert.equal(p.recipe, "not-sent");
  const head = String(recipeHead(p, [block("E1", ["applications_in_all", "pool_people_who_applied", "applied_and_sent", "applied_not_sent", "people_we_sent_in_all", "not_sent_checked_by_our_tool", "not_sent_but_on_our_tools_shortlist", "not_sent_met_every_must_have", "not_sent_job_eligible"], [{ applications_in_all: 339, pool_people_who_applied: 98, applied_and_sent: 1, applied_not_sent: 97, people_we_sent_in_all: 1, not_sent_checked_by_our_tool: 40, not_sent_but_on_our_tools_shortlist: 5, not_sent_met_every_must_have: 8, not_sent_job_eligible: 30 }])]));
  assert.match(head, /^\*\*Brellis\*\*: 339 applications in all; \*\*98\*\* people from our assessed pool applied, we sent \*\*1\*\* of them and \*\*97\*\* were not sent \[E1\]\./);
  assert.match(head, /our screening tool checked \*\*40\*\*: 5 were on its shortlist and 8 met every must-have skill; 30 are job-eligible \[E1\]/);
  // no tool run for the company: said as no check, never "0 met every must-have skill" (2026-12-27)
  const roles = (p.meta?.blocks as string[]) ?? [];
  const noRun = roles.map((role, i) =>
    role === "counts"
      ? block(`E${i + 1}`, ["applications_in_all", "pool_people_who_applied", "applied_and_sent", "applied_not_sent", "people_we_sent_in_all", "not_sent_checked_by_our_tool", "not_sent_but_on_our_tools_shortlist", "not_sent_met_every_must_have", "not_sent_job_eligible"], [{ applications_in_all: 120, pool_people_who_applied: 60, applied_and_sent: 6, applied_not_sent: 54, people_we_sent_in_all: 6, not_sent_checked_by_our_tool: 0, not_sent_but_on_our_tools_shortlist: 0, not_sent_met_every_must_have: 0, not_sent_job_eligible: 50 }])
      : block(`E${i + 1}`, ["x"], []),
  );
  const nh = String(recipeHead(p, noRun));
  assert.match(nh, /- Our screening tool has no check of the 54 not sent \(it has not been run for Brellis\), so it can't say whether they were weak; 50 are job-eligible \[E1\]\./);
  assert.doesNotMatch(nh, /0 met every must-have/);
  assert.ok(verifyAnswer(nh, noRun, "were the rest weak").ok, JSON.stringify(verifyAnswer(nh, noRun)));
  // "how many we sent" / "were the remaining people bad" right after a question about one company: that company
  const f = recipePlan("cross check whether remaining people were bad", none, true, undefined, "how many applications did Brellis get", [], (q) => (/brellis/i.test(q) ? at("Brellis") : none));
  assert.equal(f?.recipe, "not-sent");
});
ok("matches against applications; 'all of them, not just the matches' after it", () => {
  const p = guarded(matchesAppliedPlan("did the people our matching tool found for Brellis apply to it?", at("Brellis")));
  assert.equal(p.recipe, "matches-applied");
  const all = matchesAppliedPlan("what about all of them, not just the matches?", at("Brellis"), "did the people our matching tool found for Brellis apply to it?");
  assert.equal(all?.recipe, "applications");
  assert.equal(all?.meta?.mode, "company");
  // the matches stay in the answer: "all of them" widens the question, it doesn't drop what was asked before (2026-12-27)
  assert.ok((all?.meta?.blocks as string[]).includes("matches"));
});

// ── one company: what we sent (every product), person by person, and the whole funnel (2026-12-27) ──
const STATUS_ROW = { company: "Brellis", profiles_sent: 12, people_sent: 11, rows_repeating_a_person: 1, hired: 1, rejected: 4, in_company_rounds: 5, sent_no_reply_yet: 2, on_hold: 0, role_closed: 0, no_show: 0 };
const CRP_ROW = { company: "Brellis", roles: 2, open_roles: 2, roles_on_hold: 0, roles_closed: 0, academy_sent_crps_master: 12, sheet_rows_read: 18 };
const DROPS = (id: string) => block(id, ["round_of_rejection", "rejected_profiles", "people"], [{ round_of_rejection: "Resume Screening", rejected_profiles: 3, people: 3 }, { round_of_rejection: "TR1", rejected_profiles: 1, people: 1 }]);
ok("how many we sent to one company: every product, then person by person when asked", () => {
  for (const q of ["how many profiles did we send to Brellis", "no. of resumes shared with Brellis", "how many profiles did we send to Brellis and what happened to each", "total cvs forwarded to Brellis", "status of every candidate at Brellis", "Brellis: list the people and where each one stands"]) assert.ok(asksSentToCompany(q), q);
  // no each/every word: "what happened to our profiles at X", "how did our candidates do at X" (2026-12-27)
  for (const q of ["what happened to our profiles at Brellis", "how did our candidates do at Brellis?", "what happened to the students we sent to brellis", "how are our people doing with Brellis"]) assert.ok(asksSentToCompany(q), q);
  for (const q of ["how many applied to Brellis", "why did we send only 3 profiles to Brellis", "show me the Brellis funnel", "what does Brellis need", "what happened in each round at Brellis"]) assert.ok(!asksSentToCompany(q), q);
  const p = guarded(recipePlan("how many profiles did we send to Brellis and what happened to each", at("Brellis"), false));
  assert.equal(p.recipe, "sent-to-company");
  assert.equal(p.meta?.each, true);
  // the sheet's tabs come last (2026-12-27, v-r19 / v-n027: sends by tab, every product)
  assert.deepEqual(p.meta?.blocks, ["funnel", "statuses", "crp", "drops", "people", "tabs"]);
  assert.match(sqlOf(p, 0), /union all select company, 'All products' as product/);
  assert.match(sqlOf(p, 4), /from shares where company = 'Brellis' order by case status when 'selected' then 0/);
  // a period cuts the Academy assessed rows only
  assert.match(sqlOf(guarded(recipePlan("how many profiles did we share with Brellis in december", at("Brellis"), false)), 1), /from shares where company in \('Brellis'\) and shared_month = '\d{4}-12'/);
  const blocks = [
    brellisFunnel("E1"),
    block("E2", STATUS_COLS, [STATUS_ROW]),
    block("E3", CRP_COLS, [CRP_ROW]),
    DROPS("E4"),
    block("E5", ["name", "role", "status", "drop_stage", "last_round", "shared_on"], [
      { name: "Zorvik Talmane", role: "Backend Intern", status: "selected", drop_stage: null, last_round: "HR", shared_on: "2026-11-02" },
      { name: "Meriva Okonde", role: "Backend Intern", status: "in_process", drop_stage: null, last_round: "TR2", shared_on: "2026-11-02" },
      { name: "Tavish Rennick", role: "Backend Intern", status: "rejected", drop_stage: "TR1", last_round: "TR1", shared_on: "2026-11-09" },
      { name: "Ilsabet Corwen", role: "Backend Intern", status: "rejected", drop_stage: "Resume Screening", last_round: null, shared_on: "2026-11-09" },
    ]),
  ];
  const head = String(recipeHead(p, blocks));
  assert.match(head, /^We sent \*\*18\*\* profiles to Brellis counting every product \(12 Academy assessed, 6 Edge 2\.0\) \[E1\]\. Where they stand: \*\*1\*\* hired, 6 rejected, 1 candidate left \(backed out or did not attend\), \*\*10\*\* no result yet \(still in the company's process\) \[E1\]\./);
  assert.match(head, /The \*\*12\*\* Academy assessed profiles: 1 hired, 4 rejected, 5 in the company's rounds now, 2 sent with no reply yet \[E2\]\. 1 row repeats a person, so \*\*11\*\* different people were sent \(a person can be sent for a second role or tab\) \[E2\]\./);
  assert.match(head, /Where the rejected Academy assessed profiles stopped: Resume Screening: 3; TR1: 1 \[E4\]\./);
  assert.match(head, /\*\*Each Academy assessed profile\*\* \[E5\]:\n- Zorvik Talmane: hired\n- Meriva Okonde: in the company's rounds now \(latest round: TR2\)\n- Tavish Rennick: rejected at TR1\n- Ilsabet Corwen: rejected at resume screening/);
  const v = verifyAnswer(head, blocks, "how many profiles did we send to Brellis and what happened to each");
  assert.ok(v.ok, JSON.stringify(v));
  // a company with no sheet read: the CRPs master's count, never "we sent 0"
  const bare = String(recipeHead(guarded(recipePlan("how many profiles did we send to Brellis", at("Brellis"), false)), [block("E1", FUNNEL_COLS, []), block("E2", STATUS_COLS, []), block("E3", CRP_COLS, [{ ...CRP_ROW, academy_sent_crps_master: 8, sheet_rows_read: 0 }]), DROPS("E4"), block("E5", ["name"], [])]));
  assert.match(bare, /^Brellis' company sheet isn't connected \(or holds no profiles yet\), so outcomes aren't recorded; the CRPs master counts \*\*8\*\* Academy profiles sent \[E3\]\./);
  assert.doesNotMatch(bare, /sent \*\*0\*\*|sent 0\b/);
});
ok("one company's whole funnel: applications first, then the people sent, every product, the rounds", () => {
  for (const q of ["show me the Brellis funnel", "what happened to everyone who applied to Brellis", "Brellis end to end, from application to hire", "Brellis pipeline stage by stage"]) assert.ok(asksCompanyFunnel(q), q);
  assert.ok(!asksCompanyFunnel("why is the Brellis funnel so thin"));
  const p = guarded(recipePlan("show me the Brellis funnel", at("Brellis"), false));
  assert.equal(p.recipe, "company-funnel");
  // the sheet's tabs come last (2026-12-27, v-n027)
  assert.deepEqual(p.meta?.blocks, ["apps", "funnel", "statuses", "crp", "rounds", "drops", "hired", "tool", "tabs"]);
  assert.match(sqlOf(p, 4), /from interviews where company = 'Brellis' and round_type in \('interview', 'test'\) group by round order by min\(/);
  assert.match(sqlOf(p, 7), /from screening_runs where company = 'Brellis' and latest_for_its_tab/);
  const blocks = [
    block("E1", ["applications", "from_assessed_pool", "assessed_pool_people", "from_people_outside_the_pool", "still_at_applied", "rejected_in_hubspot", "moved_ahead_or_waiting", "hired_in_hubspot", "role_closed_in_hubspot"], [{ applications: 339, from_assessed_pool: 124, assessed_pool_people: 98, from_people_outside_the_pool: 215, still_at_applied: 337, rejected_in_hubspot: 2, moved_ahead_or_waiting: 0, hired_in_hubspot: 0, role_closed_in_hubspot: 0 }]),
    brellisFunnel("E2"),
    block("E3", STATUS_COLS, [STATUS_ROW]),
    block("E4", CRP_COLS, [CRP_ROW]),
    block("E5", ["round", "reached", "cleared", "rejected", "did_not_attend", "waiting"], [{ round: "Resume Screening", reached: 11, cleared: 6, rejected: 3, did_not_attend: 0, waiting: 2 }, { round: "TR1", reached: 6, cleared: 4, rejected: 1, did_not_attend: 1, waiting: 0 }]),
    DROPS("E6"),
    block("E7", ["name", "role", "hired_month"], [{ name: "Zorvik Talmane", role: "Backend Intern", hired_month: "2026-12" }]),
    // two applicant tabs: the total first, then each tab (2026-12-27)
    block("E8", TOOL_COLS, [
      { role: null, screened_on: "2026-12-22", applicant_tab: "Need to Shortlist", applicants_checked: 400, met_every_must_have: 300, passed_every_check: 250, shortlisted: 250, shortlist_cap: null, pool_people_checked: 50, pool_people_shortlisted: 30, runs: 2, applicants_checked_in_all: 460, met_every_must_have_in_all: 330, shortlisted_in_all: 265 },
      { role: null, screened_on: "2026-12-23", applicant_tab: "Batch 2", applicants_checked: 60, met_every_must_have: 30, passed_every_check: 28, shortlisted: 15, shortlist_cap: 15, pool_people_checked: 9, pool_people_shortlisted: 2, runs: 2, applicants_checked_in_all: 460, met_every_must_have_in_all: 330, shortlisted_in_all: 265 },
    ]),
  ];
  const head = String(recipeHead(p, blocks));
  assert.match(head, /Our screening tool checked \*\*460\*\* Brellis applicants in 2 applicant tabs \(everyone in each tab, not only our pool\): \*\*330\*\* met every must-have skill and 265 were shortlisted \[E8\]\. By tab:\n- "Need to Shortlist" on 22 Dec 2026: 400 checked, 300 with every must-have, 250 shortlisted\n- "Batch 2" on 23 Dec 2026: 60 checked, 30 with every must-have, 15 shortlisted \(its limit was 15\) \[E8\]\./);
  assert.match(head, /^\*\*Brellis\*\* got \*\*339\*\* applications in HubSpot \(124 from 98 people in our assessed pool, the other 215 from people outside it\); \*\*337\*\* still at Applied, 2 rejected \[E1\]\.\n\n\*\*11\*\* different people from our assessed pool were sent \[E3\]\. Their sheet rows number 12: 1 row repeats a person \[E3\]\. \(A person sent for a second role or tab has a row for each\.\)\n\nWe sent \*\*18\*\* profiles to Brellis counting every product/);
  assert.match(head, /The Academy assessed profiles: 1 hired, 4 rejected, 5 in the company's rounds now, 2 sent with no reply yet \[E3\]\. Hired: Zorvik Talmane \[E7\]\./);
  assert.match(head, /\*\*Round by round\*\* \(Academy assessed people, from Brellis' sheet\) \[E5\]:\n- Resume Screening: 6 cleared, 3 rejected, 2 waiting of 11 reached\n- TR1: 4 cleared, 1 rejected, 1 did not attend of 6 reached/);
  assert.ok(verifyAnswer(head, blocks, "show me the Brellis funnel").ok);
});
ok("why we sent only one: the sends counted over every product come first; no review of ours = not recorded", () => {
  const p = guarded(notSentPlan("why did we send only 1 profile to Brellis", at("Brellis")));
  assert.equal(p.meta?.premise, true);
  assert.equal(guarded(notSentPlan("we got so many Brellis applicants but sent very few, were the rest weak?", at("Brellis"))).meta?.premise, false);
  const counts = block("E1", ["applications_in_all", "pool_people_who_applied", "applied_and_sent", "applied_not_sent", "people_we_sent_in_all", "not_sent_checked_by_our_tool", "not_sent_but_on_our_tools_shortlist", "not_sent_met_every_must_have", "not_sent_job_eligible"], [{ applications_in_all: 339, pool_people_who_applied: 98, applied_and_sent: 1, applied_not_sent: 97, people_we_sent_in_all: 1, not_sent_checked_by_our_tool: 20, not_sent_but_on_our_tools_shortlist: 2, not_sent_met_every_must_have: 5, not_sent_job_eligible: 40 }]);
  const blocks = [counts, block("E2", ["our_tool_said", "people", "avg_fit_score"], []), block("E3", ["our_reason", "people"], []), block("E4", ["name"], []), block("E5", ["name", "role", "shared_on", "status", "drop_stage", "last_round", "fit_score"], [{ name: "Zorvik Talmane", role: "Backend Intern", shared_on: "2026-12-02", status: "in_process", drop_stage: null, last_round: "TR1", fit_score: 81 }]), brellisFunnel("E6"), block("E7", STATUS_COLS, [STATUS_ROW]), block("E8", CRP_COLS, [CRP_ROW])];
  const head = String(recipeHead(p, blocks));
  assert.match(head, /^We sent \*\*18\*\* profiles to Brellis counting every product \(12 Academy assessed, 6 Edge 2\.0\) \[E6\]\./);
  assert.match(head, /- Why the others weren't sent is not recorded: none of our reviews for Brellis gives a reason \[E3\]\./);
  assert.match(head, /- From our assessed pool we sent: Zorvik Talmane \(in the company's rounds now \(latest round: TR1\)\) \[E5\]\./);
  // 2026-12-27: the tool's run over every applicant, then our pool's people it checked and we did not send, answered first
  // (with no premise) as "X of Y", the shortlisted names in their own line
  const weak = guarded(notSentPlan("we got so many Brellis applicants but sent very few, were the rest weak?", at("Brellis")));
  assert.deepEqual(weak.meta?.blocks, ["counts", "tool", "reviews", "strongest", "sent", "funnel", "statuses", "crp", "runs", "pool", "apps"]);
  // the counts read each set once, and every application to the company (the slow count) is its own call (2026-12-27)
  assert.match(sqlOf(weak, 0), /^with a as \(select distinct uid from applications where company = 'Brellis'\), s as /);
  assert.doesNotMatch(sqlOf(weak, 0), /job_applications/);
  assert.equal(sqlOf(weak, 10), "select count(*) as applications_in_all from job_applications where company = 'Brellis'");
  assert.match(sqlOf(weak, 8), /from screening_runs where company = 'Brellis' and latest_for_its_tab/);
  assert.match(sqlOf(weak, 9), /bool_or\(excluded_reason like 'Cleared every gate%'\) as cleared, bool_or\(excluded_reason = 'No domain internship \/ experience'\) as no_domain, min\(rank\) as tool_rank/);
  const run = block("E9", TOOL_COLS, [{ role: "SDE", screened_on: "2026-12-14", applicant_tab: "Need to shortlist", applicants_checked: 250, met_every_must_have: 120, passed_every_check: 70, shortlisted: 20, shortlist_cap: 20, pool_people_checked: 90, pool_people_shortlisted: 4, runs: 1, applicants_checked_in_all: 250, met_every_must_have_in_all: 120, shortlisted_in_all: 20 }]);
  const pool = block("E10", ["tool_checked_not_sent", "of_them_met_every_must_have", "of_them_missed_a_must_have", "of_them_on_the_tools_shortlist", "of_them_passed_every_check_below_the_shortlist", "of_them_no_domain_work", "shortlisted_not_sent"], [{ tool_checked_not_sent: 89, of_them_met_every_must_have: 40, of_them_missed_a_must_have: 49, of_them_on_the_tools_shortlist: 3, of_them_passed_every_check_below_the_shortlist: 20, of_them_no_domain_work: 17, shortlisted_not_sent: "Quillon Arvane (#2), Zorvik Talmane (#5), Merel Okafor (#11)" }]);
  const wb = [...blocks, run, pool];
  const wh = String(recipeHead(weak, wb));
  assert.match(wh, /^Our screening tool checked \*\*250\*\* Brellis applicants on 14 Dec 2026 \(everyone in the applicant tab, not only our pool\): \*\*120\*\* met every must-have skill, 70 passed every check, and it shortlisted its top \*\*20\*\*, 4 of them from our assessed pool \[E9\]\.\nAbout half of the people we did not send were not weak by our tool's check: of the \*\*89\*\* people from our assessed pool it checked and we did not send, \*\*40\*\* met every must-have skill and 49 missed at least one \[E10\]\./);
  assert.match(wh, /Of them, \*\*3\*\* were on its shortlist; 20 passed every check but ranked below its shortlist; 17 had no internship or work in the job's domain \(they met every must-have\) \[E10\]\.\n- On its shortlist, and we did not send them\. Best first: Quillon Arvane \(#2\), Zorvik Talmane \(#5\), Merel Okafor \(#11\) \[E10\]\./);
  assert.match(wh, /- Of the 97 who applied in HubSpot and were not sent, our tool checked 20; 40 are job-eligible \[E1\]\./);
  assert.doesNotMatch(wh, /the rest (?:were|was) (?:weak|bad)/);
  const wv = verifyAnswer(wh, wb, "were the rest weak");
  assert.ok(wv.ok, JSON.stringify(wv));
  // every application from its own block; the counts block timing out keeps the tool's lines and the sends
  const noAll = block("E1", counts.columns.filter((x) => x !== "applications_in_all"), [Object.fromEntries(Object.entries(counts.rows[0]).filter(([k]) => k !== "applications_in_all"))]);
  const apps = block("E11", ["applications_in_all"], [{ applications_in_all: 339 }]);
  const ah = String(recipeHead(weak, [noAll, ...wb.slice(1), apps]));
  assert.match(ah, /\*\*Brellis\*\*: 339 applications in all \[E11\]; \*\*98\*\* people from our assessed pool applied/);
  assert.ok(verifyAnswer(ah, [noAll, ...wb.slice(1), apps], "were the rest weak").ok);
  const failed = { ...noAll, rows: [], error: "canceling statement due to statement timeout" };
  const fh = String(recipeHead(weak, [failed, ...wb.slice(1), apps]));
  assert.match(fh, /^Our screening tool checked \*\*250\*\* Brellis applicants/);
  assert.match(fh, /We sent \*\*18\*\* profiles to Brellis counting every product/);
  assert.doesNotMatch(fh, /\[E1\]/);
});

// ── applications: open roles with nothing sent, the list's answer first, the stage asked first (2026-12-27) ──
ok("open roles with applicants but no profile sent; the list says the total and the fewest first; a stage asked comes first", () => {
  const ou = guarded(applicationsPlan("which open roles got the most applicants but have no profiles sent yet", none));
  assert.equal(ou.meta?.mode, "open-unsent");
  assert.match(sqlOf(ou, 0), /where is_open and academy_sent = 0 and profiles_in_sheet = 0 order by applications desc/);
  const ob = [
    block("E1", ["company", "role", "applications", "from_assessed_pool", "profiles_from_any_product_in_the_company_sheets"], [{ company: "Brellis", role: "Backend Intern", applications: 406, from_assessed_pool: 74, profiles_from_any_product_in_the_company_sheets: 0 }, { company: "Zentro", role: null, applications: 12, from_assessed_pool: 3, profiles_from_any_product_in_the_company_sheets: 6 }]),
    block("E2", ["open_roles", "open_roles_with_no_profile_sent"], [{ open_roles: 62, open_roles_with_no_profile_sent: 18 }]),
  ];
  const oh = String(recipeHead(ou, ob));
  assert.match(oh, /^\*\*18\*\* of the 62 open roles have no Academy profile sent yet \(none in the CRPs master's count and none in their company sheet\) \[E2\]\.\n\n\*\*Most applicants first\*\* \(every application; in brackets, from our assessed pool\) \[E1\]:\n- Brellis, Backend Intern: 406 \(74\)\n- Zentro, role not named: 12 \(3\); 6 profiles from other products are in Zentro's sheets \(all its roles\)$/);
  assert.ok(verifyAnswer(oh, ob, "which open roles got the most applicants but have no profiles sent yet").ok);
  // the same open roles asked without "applicants", or "never sent" / "nobody has been shared" (2026-12-27 probes: AI planner)
  for (const q of ["which open roles have no profiles sent yet?", "open roles where nobody has been shared", "open roles we never sent anyone to", "list open jobs with zero profiles forwarded"])
    assert.equal(guarded(applicationsPlan(q, none)).meta?.mode, "open-unsent", q);
  assert.equal(applicationsPlan("which roles did we send profiles to?", none), null, "sent, not unsent: no open-unsent list");
  // the list: the total and the company (or the tie) at the top of the order asked come first
  const lp = guarded(applicationsPlan("which company got the fewest applications in december", none));
  assert.equal(lp.meta?.mode, "list");
  assert.equal(lp.meta?.dir, "asc");
  const TOT = ["applications", "from_assessed_pool", "assessed_pool_people", "from_people_outside_the_pool", "companies", "past_applied", "pct_from_assessed_pool"];
  const tot = block("E1", TOT, [{ applications: 42, from_assessed_pool: 30, assessed_pool_people: 20, from_people_outside_the_pool: 12, companies: 3, past_applied: 2, pct_from_assessed_pool: 71.4 }]);
  const list = block("E2", ["company", "applications", "from_assessed_pool", "assessed_pool_people"], [{ company: "Zentro", applications: 1, from_assessed_pool: 0, assessed_pool_people: 0 }, { company: "Quillon", applications: 1, from_assessed_pool: 1, assessed_pool_people: 1 }, { company: "Brellis", applications: 40, from_assessed_pool: 29, assessed_pool_people: 19 }]);
  const lh = String(recipeHead(lp, [tot, list, block("E3", ["company", "profiles_sent"], [])]));
  assert.match(lh, /^In all in December \d{4}: \*\*42\*\* applications to \*\*3\*\* companies; 30 of them from 20 people in our assessed pool \[E1\]\.\n\*\*Zentro\*\* and \*\*Quillon\*\* got the fewest: \*\*1\*\* each \[E2\]\./);
  assert.doesNotMatch(lh, /and \d+ more/, "no count made up in code");
  // fewest first still names the company with the most, from SQL window columns (2026-12-27)
  assert.match(sqlOf(lp, 1), /first_value\(company\) over \(order by count\(\*\) desc, company\) as most_applications_company, max\(count\(\*\)\) over \(\) as most_applications/);
  const most = { most_applications_company: "Brellis", most_applications: 40 };
  const list2 = block("E2", [...list.columns, "most_applications_company", "most_applications"], list.rows.map((x) => ({ ...x, ...most })));
  const lh2 = String(recipeHead(lp, [tot, list2, block("E3", ["company", "profiles_sent"], [])]));
  assert.match(lh2, /got the fewest: \*\*1\*\* each \[E2\]\.\nThe most: \*\*Brellis\*\* with 40 \[E2\]\./);
  assert.ok(verifyAnswer(lh2, [tot, list2], "which company got the fewest applications in december").ok, JSON.stringify(verifyAnswer(lh2, [tot, list2])));
  assert.doesNotMatch(sqlOf(guarded(applicationsPlan("which company got the most applications in december", none)), 1), /most_applications_company/);
  // "least first" alone keeps the applications list; "listed for December", "every company" or "zero" asks for the month's companies
  assert.equal(guarded(applicationsPlan("sort the december companies by applications, fewest first", none)).meta?.mode, "list");
  assert.equal(guarded(applicationsPlan("companies listed for december by applications, least first", none)).meta?.mode, "crp");
  assert.equal(guarded(applicationsPlan("december companies with the fewest applications, include every company", none)).meta?.mode, "crp");
  assert.equal(guarded(applicationsPlan("how many applications did they get, fewest first", none, "which companies did we onboard in december")).meta?.mode, "crp");
  // "how many are still at the applied stage": that stage first, every number from a column
  const tp = guarded(applicationsPlan("how many applications in december are still at the applied stage", none));
  assert.equal(tp.meta?.mode, "totals");
  assert.equal(tp.meta?.stageAsked, "applied");
  const stage = block("E4", ["stage", "applications", "from_assessed_pool"], [{ stage: "applied", applications: 40, from_assessed_pool: 29 }, { stage: "rejected", applications: 2, from_assessed_pool: 1 }]);
  const tb = [tot, list, block("E3", ["company", "profiles_sent"], []), stage];
  const th = String(recipeHead(tp, tb));
  assert.match(th, /^In December \d{4}, \*\*40\*\* of the \*\*42\*\* applications are still at Applied \[E4, E1\]\. Only \*\*2\*\* have moved past that stage \[E1\]\.\nIn all, jobs received \*\*42\*\* applications in HubSpot in December \d{4} \[E1\]: 30 from 20 people in our assessed pool \(71\.4%\)/);
  assert.ok(verifyAnswer(th, tb, "how many applications in december are still at the applied stage").ok);
});
ok("a company's needs and our fit: one message, one recipe", () => {
  const q = "what does Brellis need and how many of our people fit?";
  const a = analyzeAsks(q);
  if (a.mode === "split") assert.ok(keepWhole(q, a.parts));
  const p = guarded(companyNeedPlan(q, at("Brellis")));
  assert.equal(p.recipe, "company-need");
  // open roles first, each JOB once with the months that list it (2026-12-27); sends counted from the CRP month of the earliest
  // open role; résumé chunks joined per person
  assert.match(sqlOf(p, 0), /^with j as \(select max\(company\) as company, role_key, [\s\S]* group by role_key\)\s+select company, role, months_listed, /);
  assert.match(sqlOf(p, 0), /\(select count\(\*\) from j where state = 'open'\) as open_roles, \(select count\(\*\) from j\) as roles_listed\s+from j order by \(state = 'open'\) desc, last_listed desc nulls last, role limit 8$/);
  assert.match(sqlOf(p, 5), /from \(select max\(company\) as company, role_key, [\s\S]* group by role_key\) r where r\.state = 'open' and r\.mandatory_tech is not null order by r\.last_listed desc/);
  assert.match(sqlOf(p, 3), /count\(\*\) filter \(where shared_on >= \(select min\(make_date\(crp_year, .*\)\) from requirements where company = 'Brellis' and state = 'open'\)\) as sent_since_the_open_roles_came_in/);
  assert.match(sqlOf(p, 4), /count\(distinct uid\) as pool_people_scored, max\(fit_score\) as best_fit_score, .* from screening where company = 'Brellis'/);
  assert.match(sqlOf(p, 5), /lower\(string_agg\(d\.text, ' '\)\) as text from documents d where d\.doc_type = 'resume'/);
  assert.match(sqlOf(p, 5), /regexp_replace\(trim\(skill\), '\(\[\^a-z0-9 \]\)', '\\\\\\1', 'g'\)/, "a skill like c++ is matched as written");
  const head = String(
    recipeHead(p, [
      // the Platform Intern job is listed in October and again in December: one row, one role, its openings once
      block("E1", ["company", "role", "months_listed", "openings", "ctc_text", "state", "mandatory_tech", "optional_tech", "pass_out", "open_roles", "roles_listed"], [
        { company: "Brellis", role: "Platform Intern", months_listed: "2026-10, 2026-12", openings: 2, ctc_text: "10", state: "open", mandatory_tech: "C++, Linux", optional_tech: "Go", pass_out: null, open_roles: 1, roles_listed: 2 },
        { company: "Brellis", role: "QA Intern", months_listed: "2026-09", openings: 1, ctc_text: "8-10", state: "closed", mandatory_tech: "Python", optional_tech: "Python", pass_out: null, open_roles: 1, roles_listed: 2 },
      ]),
      block("E2", ["people_matched", "matched_70_pct_or_more", "avg_match_pct", "best_match_pct"], [{ people_matched: 0, matched_70_pct_or_more: 0, avg_match_pct: null, best_match_pct: null }]),
      block("E3", ["name", "role", "match_pct"], []),
      block("E4", ["profiles_sent", "hired", "rejected", "no_result_yet", "open_roles_came_in", "sent_since_the_open_roles_came_in", "hired_since_then", "rejected_since_then", "no_result_yet_since_then"], [{ profiles_sent: 9, hired: 1, rejected: 3, no_result_yet: 5, open_roles_came_in: "Dec 2026", sent_since_the_open_roles_came_in: 6, hired_since_then: 0, rejected_since_then: 2, no_result_yet_since_then: 4 }]),
      block("E5", ["pool_people_scored", "best_fit_score", "avg_fit_score", "met_every_must_have", "shortlisted_by_tool"], [{ pool_people_scored: 1, best_fit_score: 25, avg_fit_score: 25, met_every_must_have: 0, shortlisted_by_tool: 0 }]),
      block("E6", ["role", "months_listed", "mandatory_tech", "pool_resumes_mentioning_every_must_have", "pool_people_with_a_resume"], [{ role: "Platform Intern", months_listed: "2026-10, 2026-12", mandatory_tech: "C++, Linux", pool_resumes_mentioning_every_must_have: 12, pool_people_with_a_resume: 300 }]),
    ]),
  );
  assert.equal(
    head,
    [
      "**Brellis** has **1** open role in the CRPs master (2 roles listed in all) [E1]:",
      "- Platform Intern (open, listed October 2026 and December 2026; 10 LPA, 2 openings): must-haves C++, Linux; good to have Go",
      "- QA Intern (closed, listed September 2026; 8-10 LPA, 1 opening): must-haves Python",
      "Our screening tool checked **1** person from our pool for Brellis: best fit score **25**; 0 met every must-have skill, and 0 were shortlisted by it [E5].",
      "Pool résumés that mention every must-have skill of an open role (a keyword hit, not a fit check), of 300 pool people with a résumé: Platform Intern: **12** (listed October 2026 and December 2026) [E6].",
      "We sent 9 Academy assessed profiles to Brellis in all, **6** of them since Dec 2026, when its open roles came in: 0 hired, 2 rejected, 4 with no result yet [E4].",
    ].join("\n"),
  );
  // 2026-12-27 (v-n040): the tool's shortlist by name, best fit first and right after the open roles; and what we sent from the
  // three places it is written, so a company whose sheet isn't read is never "we have not sent any profile"
  assert.deepEqual(p.meta?.blocks, ["roles", "matches", "best", "sent", "tool", "keywords", "shortlist", "funnel", "statuses", "crp"]);
  assert.match(sqlOf(p, 6), /from screening where company = 'Brellis' and shortlisted_by_tool group by uid, name order by fit_score desc nulls last/);
  const needBlocks = [
    block("E1", ["company", "role", "months_listed", "openings", "ctc_text", "state", "mandatory_tech", "optional_tech", "pass_out", "open_roles", "roles_listed"], [
      { company: "Brellis", role: "Platform Intern", months_listed: "2026-12", openings: 2, ctc_text: "10", state: "open", mandatory_tech: "C++, Linux", optional_tech: null, pass_out: null, open_roles: 1, roles_listed: 1 },
    ]),
    block("E2", ["people_matched", "matched_70_pct_or_more", "avg_match_pct", "best_match_pct"], [{ people_matched: 0, matched_70_pct_or_more: 0, avg_match_pct: null, best_match_pct: null }]),
    block("E3", ["name", "role", "match_pct"], []),
    block("E4", ["profiles_sent", "hired", "rejected", "no_result_yet"], [{ profiles_sent: 0, hired: 0, rejected: 0, no_result_yet: 0 }]),
    block("E5", ["pool_people_scored", "best_fit_score", "avg_fit_score", "met_every_must_have", "shortlisted_by_tool"], [{ pool_people_scored: 40, best_fit_score: 88, avg_fit_score: 51, met_every_must_have: 9, shortlisted_by_tool: 3 }]),
    block("E6", ["role", "months_listed", "mandatory_tech", "pool_resumes_mentioning_every_must_have", "pool_people_with_a_resume"], []),
    block("E7", ["name", "fit_score", "best_rank", "sent"], [{ name: "Zorvik Talmane", fit_score: 88, best_rank: 1, sent: false }, { name: "Quillon Ardev", fit_score: 81, best_rank: 2, sent: true }, { name: "Orrin Vale", fit_score: 77, best_rank: 3, sent: false }]),
    block("E8", FUNNEL_COLS, []),
    block("E9", STATUS_COLS, []),
    block("E10", CRP_COLS, [{ company: "Brellis", roles: 1, open_roles: 1, roles_on_hold: 0, roles_closed: 0, academy_sent_crps_master: 11, sheet_rows_read: 0 }]),
  ];
  const need = String(recipeHead(p, needBlocks));
  assert.match(need, /^\*\*Brellis\*\* has \*\*1\*\* open role in the CRPs master \[E1\]\.\nOur screening tool shortlisted \*\*3\*\* of the \*\*40\*\* people from our pool it checked for Brellis/);
  assert.match(need, /Shortlisted by our tool, best fit first: Zorvik Talmane \(fit 88\), Quillon Ardev \(fit 81, sent\), Orrin Vale \(fit 77\) \[E7\]\./);
  assert.match(need, /the CRPs master counts \*\*11\*\* Academy profiles sent \[E10\]/);
  assert.doesNotMatch(need, /have not sent any profile/);
  assert.ok(verifyAnswer(need, needBlocks, q).ok, JSON.stringify(verifyAnswer(need, needBlocks, q)));
});

// ── why rejected at company screening; closest to an offer; a rate per company ──
ok("why rejected at résumé screening: the round, where, and what differs", () => {
  const p = guarded(whyScreeningPlan("why are our people getting rejected at company screening?", none));
  assert.equal(p.recipe, "why-screening");
  // 2026-12-27 (n056): the count and its share of every rejection first, each product's pass rate, then our own checks
  assert.deepEqual(p.meta?.blocks, ["base", "products", "where", "skills", "score", "missing"]);
  assert.match(sqlOf(p, 0), /resume_share_of_rejections_pct/);
  assert.match(sqlOf(p, 1), /round\(100\.0 \* sum\(cleared\) \/ nullif\(sum\(cleared\) \+ sum\(rejected\), 0\), 1\) as pass_pct/);
  assert.doesNotMatch(p.calls.map((c) => String(c.sql)).join(" "), /join screening|company in \(select company/);
  const fixture = [
    block("E1", ["rejected_at_resume_screening", "people_rejected_there", "companies_that_rejected_there", "rejected_profiles_all_rounds", "resume_share_of_rejections_pct"], [{ rejected_at_resume_screening: 150, people_rejected_there: 70, companies_that_rejected_there: 30, rejected_profiles_all_rounds: 400, resume_share_of_rejections_pct: 37.5 }]),
    block("E2", ["product", "reached", "cleared", "rejected", "decided", "pass_pct"], [
      { product: "Academy assessed", reached: 300, cleared: 100, rejected: 150, decided: 250, pass_pct: 40 },
      { product: "Edge 2.0", reached: 500, cleared: 240, rejected: 160, decided: 400, pass_pct: 60 },
    ]),
    block("E3", ["company", "rejected_at_resume_screening"], [{ company: "Quillon", rejected_at_resume_screening: 40 }, { company: "Brellis", rejected_at_resume_screening: 12 }]),
    block("E4", ["profiles", "profiles_checked", "profiles_missing_a_must_have", "must_haves_found_pct"], [
      { profiles: "rejected at résumé screening", profiles_checked: 140, profiles_missing_a_must_have: 70, must_haves_found_pct: 61.5 },
      { profiles: "got past résumé screening", profiles_checked: 200, profiles_missing_a_must_have: 40, must_haves_found_pct: 80 },
    ]),
    block("E5", ["profiles", "profile_count", "people", "avg_internal_score", "job_eligible_pct"], [
      { profiles: "rejected at résumé screening", profile_count: 150, people: 70, avg_internal_score: 61.2, job_eligible_pct: 90 },
      { profiles: "got past résumé screening", profile_count: 210, people: 120, avg_internal_score: 69.9, job_eligible_pct: 95 },
    ]),
    block("E6", ["skill", "rejected_profiles_missing_it", "rejected_profiles_checked"], [{ skill: "kubernetes", rejected_profiles_missing_it: 9, rejected_profiles_checked: 12 }, { skill: "golang", rejected_profiles_missing_it: 4, rejected_profiles_checked: 20 }]),
  ];
  const head = String(recipeHead(p, fixture));
  assert.equal(
    head,
    [
      "**150** of our profiles were rejected at the companies' résumé / profile screening: 37.5% of all 400 rejected profiles, 70 people at 30 companies [E1]. The companies did not write down why. Academy assessed profiles clear that round 40% of the time (100 of 250 decided), against 60% for Edge 2.0 (240 of 400) [E2].",
      "- Most of these rejections: Quillon 40, Brellis 12 [E3].",
      "By our own word match (not the companies' reasons), **70** of the 140 profiles rejected there miss at least one must-have skill of their job in the résumé, against 40 of the 200 that got past it, a higher share [E4]. The profiles rejected there have an average internal score of 61.2, against 69.9 for the ones that got past it [E5]. Most often missing from those résumés: kubernetes (9 of 12 checked), golang (4 of 20 checked) [E6].",
    ].join("\n\n"),
  );
  const v = verifyAnswer(head, fixture);
  assert.ok(v.ok, JSON.stringify(v));
  // one company: no "where" block, the company named as the one that did not write its reasons down
  const one = guarded(whyScreeningPlan("why does Brellis reject our profiles at resume screening?", { ...none, companies: ["Brellis"] }));
  assert.deepEqual(one.meta?.blocks, ["base", "products", "skills", "score", "missing"]);
  const oneHead = String(recipeHead(one, [block("E1", fixture[0].columns, [{ rejected_at_resume_screening: 1, people_rejected_there: 1, companies_that_rejected_there: 1, rejected_profiles_all_rounds: 3, resume_share_of_rejections_pct: 33.3 }])]));
  assert.equal(oneHead, "**1** of our profiles was rejected at Brellis's résumé / profile screening: 33.3% of all 3 rejected profiles, 1 person [E1]. Brellis did not write down why.");
});
ok("closest to an offer, and the selection rate per company or mentor", () => {
  assert.equal(rankingMode("which candidates are closest to an offer right now?"), "closest");
  assert.equal(rankingMode("which candidates got the highest fit scores from our screening tool?"), "fit");
  // 2026-12-27: ranked by internal score, as asked, with the company outcomes beside it (n048)
  assert.equal(rankingMode("show top candidates with internal score out of 100 along with their company outcomes"), "internal");
  const c = guarded(rankingPlan("which candidates are closest to an offer right now?", none));
  assert.match(sqlOf(c, 0), /where s\.status in \('in_process', 'awaiting'\)/);
  const g = guarded(placementsPlan("which companies have the best selection rate for our profiles, at least 5 sent?", none));
  assert.equal(g.meta?.groupRate, true);
  assert.match(sqlOf(g, 3), /group by 1 having count\(\*\) >= 5 order by placed_pct_of_profiles_sent desc/);
  const head = String(recipeHead(g, byRole(g, { totals: [TOTALS], groupRate: [{ company: "Quillon", profiles_sent: 6, decided_by_the_company: 5, placements: 3, placed_pct_of_profiles_sent: 50 }], rateSummary: [{ companies_with_5_or_more_sent: 9, of_them_with_a_hire: 4, of_them_with_no_hire: 5 }] })));
  // the best company first, then how many companies reach the base and how many of them have a hire (2026-12-26)
  assert.match(head, /^\*\*Quillon\*\* has the best selection rate: \*\*3\*\* of the \*\*6\*\* profiles sent were hired \(\*\*50%\*\*\) \[E4\]\.\nOf the \*\*9\*\* companies with 5 or more profiles sent, \*\*4\*\* have at least one hire and 5 have none yet \[E5\]\./);
  assert.match(head, /\*\*Selection rate by company\*\* \(placements out of profiles sent; 5 or more sent; best first\) \[E4\]:\n- Quillon: 3 of 6 \(50%\)/);
  assert.equal(guarded(placementsPlan("which mentor has the best selection rate?", none)).meta?.groupRate, true);
  assert.equal(guarded(rankingPlan("rank candidates by company selection rate with at least 3 decisions, give their resume links", none)).calls[0] !== undefined, true);
  // the combined score's own "3 or more profiles sent" rule is in the card; the list's filter is the decisions asked for
  const d3 = sqlOf(rankingPlan("rank candidates by company selection rate with at least 3 decisions", none), 0);
  assert.doesNotMatch(d3, /where \([^)]*profiles_sent >= 3/, "decisions are not profiles sent");
  assert.match(d3, /where \(company_decisions >= 3\)\)/);
});

// ── wrong turns fixed ──
ok("questions that went to the wrong plan", () => {
  assert.equal(asksWhoIs("who is waiting for company results?", none), null);
  assert.ok(!asksWhySelected("Why are our people not getting selected for 8 LPA+ companies?"));
  assert.ok(!asksPlacements("what should we do this month to get more placements?"));
  assert.ok(!asksMonthFunnel("which company got the most applications in december and how many did we send them?"));
  assert.equal(guarded(recipePlan("which company got the most applications in december and how many did we send them?", none, false)).meta?.mode, "list");
});
ok("a complaint before the ask: only the ask; 'go with only december data' changes the last question", () => {
  assert.equal(afterComplaint("again it is showing wrong data, i guess, quillon, zentro are wrong data, go with only decemeber data, and also let me know interviews in progress and what to do for thoose"), "go with only decemeber data, and also let me know interviews in progress and what to do for thoose");
  assert.equal(afterComplaint("this was wrong earlier. how many were placed in december?"), "how many were placed in december?");
  assert.equal(afterComplaint("how many profiles were sent to the wrong role and which companies"), null, "the ask comes first: left alone");
  assert.equal(afterComplaint("125 applications to Quillon, duplicates or what, also split by stage i didn't get your point"), null);
  assert.equal(askKind("go with only december data"), "modify");
  const a = analyzeAsks("go with only december data, and also let me know interviews in progress and what to do for those");
  assert.equal(a.mode, "split");
  assert.equal(a.parts.length, 2);
});

// ── adversarial wordings (2026-12-26 review): each of these went to the wrong plan ──
ok("résumé links: not the hired people when the question says not hired, a round, a count or what résumés show", () => {
  assert.equal(asksHiredResume("Send me the resumes of people who were not selected at Quillon"), false);
  assert.equal(asksHiredResume("share the CVs of students who are not placed yet"), false);
  assert.equal(asksHiredResume("Share the resume of the student selected for TR2 at Quillon"), false);
  assert.equal(asksHiredResume("How many hired students have resume links?"), false);
  assert.equal(asksHiredResume("Share the resumes of Edge candidates who got placed"), false);
  assert.equal(asksResumeLinks("What do resumes of selected students have in common?"), false);
  assert.equal(asksWhySelected("What do resumes of selected students have in common?"), true);
  assert.equal(asksHiredResume("latest hire resume"), true);
  assert.equal(recipePlan("send me the cv of the latest selected candidate", none, false)?.standalone, "The résumé of our latest hire");
  const nov = recipePlan("Share resumes of students placed in November", none, false);
  assert.equal(nov?.recipe, "hired-resume");
  assert.match(sqlOf(nov, 0), /hired_month = '\d{4}-11'/);
  assert.equal(recipePlan("resume links of people hired last week", none, false)?.recipe ?? null, null);
});
ok("does X go with getting hired: 'be' is not B.E., DSA is the DSA exam, mock scores and college tiers are not ours", () => {
  assert.equal(asksDriver("Can placements be improved?"), null);
  assert.equal(asksDriver("Would it be better to send more profiles to get more hires?"), null);
  assert.equal(asksDriver("Does the DSA score matter for getting hired?")?.label, "dsa_offline_exam");
  assert.equal(asksDriver("Is there a correlation between mock interview scores and selection?"), null);
  assert.equal(asksDriver("Are tier 1 college students more likely to get hired?"), null);
  assert.equal(asksDriver("Do job-eligible people get hired more?")?.label, "job_eligibility");
  assert.equal(asksDriver("Does a B.E. degree help in getting placed?")?.label, "degree");
});
ok("Academy vs Edge data questions are not the definition; status words and data words are not names", () => {
  assert.equal(termPlan("What's the difference between Academy and Edge hiring?"), null);
  assert.equal(termPlan("Academy vs Edge - what is the TR1 clear %?"), null);
  assert.ok(termPlan("what is the difference between an academy assessed and a non-assessed candidate?"));
  for (const q of ["who's on bench?", "who is pending feedback?", "who is free for interviews tomorrow?", "Is TR1 clearance higher in Academy assessed?", "Does internal score matter more for Edge or Academy hires?"]) assert.equal(asksWhoIs(q, none), null, q);
  assert.ok(asksWhoIs("who is Zorvik Talmane?", none));
});
ok("product comparison: a month, a pay floor, the idiom 'an edge', product companies, the tool, skills and people per product", () => {
  const dec = guarded(productComparePlan("Academy vs Edge in December", none));
  assert.match(sqlOf(dec, 0), /crp_months ~ '\\yDec\\y'/);
  assert.match(sqlOf(dec, 1), /\(company, role\) in \(select company, role from product_funnel/);
  const pay = guarded(productComparePlan("Compare Academy vs Edge hiring for 8 LPA+ roles", none));
  assert.match(sqlOf(pay, 0), /company in \(select company from requirements where ctc_min >= 8\)/);
  assert.equal(productComparePlan("How many Academy vs Edge profiles did we send this week?", none), null);
  assert.equal(asksProductCompare("What gives our Academy students an edge in interviews?"), false);
  assert.equal(asksProductCompare("How many students got hired by the product companies this year?"), false);
  assert.equal(productComparePlan("Of the people our screening tool shortlisted, how many Academy vs Edge got hired?", none), null);
  assert.equal(productComparePlan("Which must-have skills are Academy profiles missing compared to Edge?", none), null);
  const people = guarded(productComparePlan("How many people does each product have?", none));
  assert.match(sqlOf(people, 0), /from all_candidates group by 1/);
  assert.match(String(productComparePlan("How many Academy and Edge profiles were rejected at TR1 and HR round?", none)?.standalone), /technical round 1 and hr round/);
});
ok("missing skills: any round, a month, and the people when asked; the tool: a month and the people", () => {
  const tr1 = guarded(missingSkillsPlan("Which must-have skills are missing for people rejected in TR1?", none));
  assert.match(sqlOf(tr1, 0), /drop_stage in \('Technical round 1'\)/);
  assert.match(sqlOf(guarded(missingSkillsPlan("What keywords are missing from resumes of people not shortlisted by companies?", none)), 0), /drop_stage = 'Resume \/ profile screening'/);
  const ppl = guarded(missingSkillsPlan("list the rejected students who lack the must-have skills", none));
  assert.match(sqlOf(ppl, 0), /must_haves_not_found/);
  assert.equal(ppl.calls.length, 2);
  assert.match(sqlOf(guarded(missingSkillsPlan("skills missing in profiles rejected in december", none)), 0), /shared_month = '\d{4}-12'/);
  const t = guarded(toolOutcomePlan("Which candidates did the screening tool reject for Quillon?", at("Quillon")));
  assert.equal(t.calls.length, 3);
  assert.match(sqlOf(t, 2), /where not t\.shortlisted/);
  assert.equal(toolOutcomePlan("How many people did our screening tool shortlist this week?", none), null);
  assert.equal(rankingMode("How many people did our screening tool shortlist this week?"), null);
  assert.equal(recipePlan("Is the AI shortlisting accurate?", none, false)?.recipe, "tool-outcome");
});
ok("selection rate by college: the pool sheet's college joined to the profiles sent; a zero-rejection month is not the month funnel", () => {
  const p = guarded(placementsPlan("selection rate by college", none));
  assert.equal(p.meta?.by, "college");
  assert.match(sqlOf(p, 3), /left join people p on p\.uid = s\.uid/);
  assert.equal(placementsPlan("placements by branch", none)?.meta?.by, "specialization");
  assert.equal(asksMonthFunnel("companies with zero profile screening rejections in december"), false);
});

ok("hires of Edge and non-assessed people: counted per company sheet, never the Academy assessed recipes", () => {
  const non = guarded(otherProductHiresPlan("which academy non-assessed students got hired, at which companies and when? did they have anything in common?", none));
  assert.equal(non.recipe, "product-hires");
  assert.match(sqlOf(non, 0), /from product_funnel where kind = 'shared' and product in \('Academy non-assessed'\)/);
  assert.equal(recipePlan("which academy non-assessed students got hired, at which companies and when?", none, false)?.recipe, "product-hires");
  assert.deepEqual(otherProductHiresPlan("Edge candidates who got placed", none)?.meta?.products, ["Edge 2.0", "Edge 1.0"]);
  const dec = guarded(otherProductHiresPlan("how many edge 2.0 hires in december", none));
  assert.match(sqlOf(dec, 0), /product in \('Edge 2\.0'\) and crp_months ~ '\\yDec\\y'/);
  assert.equal(otherProductHiresPlan("how many academy students got placed vs edge students", none), null);
  assert.equal(otherProductHiresPlan("why are non-assessed students not getting placed", none), null);
  assert.equal(otherProductHiresPlan("does having an edge in interviews help get hired", none), null);
  assert.equal(otherProductHiresPlan("how many placements so far", none), null);
  const head = recipeHead(non, [block("E1", ["product", "hired", "profiles", "rejected", "no_result_yet"], [{ product: "Academy non-assessed", hired: 9, profiles: 1301, rejected: 31, no_result_yet: 1200 }]), block("E2", ["company", "role", "product", "hired", "profiles", "crp_months"], [{ company: "Quillon", role: "SDE", product: "Academy non-assessed", hired: 3, profiles: 40, crp_months: "Sep" }])]);
  assert.match(String(head), /\*\*9 hires\*\* from Academy non-assessed, out of 1,301 profiles we sent \[E1\]/);
  assert.match(String(head), /counted, not named/);
  assert.match(String(head), /- Quillon · SDE: 3 hired, CRP month Sep/);
});
ok("does our prep help: company TR1 results with and without our prep, by track", () => {
  assert.ok(asksPrepEffect("does the interview prep we give actually help? TR1 clear rate when prep was done vs not done"));
  assert.equal(asksPrepEffect("who needs prep this week"), false);
  const p = guarded(prepEffectPlan("is our interview prep actually helping? TR1 clear rate for people we prepped vs not prepped", none));
  assert.equal(p.recipe, "prep-effect");
  assert.match(sqlOf(p, 0), /round_type = 'interview' and round = 'Technical round 1'/);
  assert.match(sqlOf(p, 1), /coalesce\(track, 'no track'\) as track/);
  const head = recipeHead(p, [block("E1", ["prep", "decided", "cleared", "rejected", "cleared_pct"], [{ prep: "prep done", decided: 20, cleared: 12, rejected: 8, cleared_pct: 60 }, { prep: "prep not done", decided: 10, cleared: 3, rejected: 7, cleared_pct: 30 }, { prep: "prep not recorded", decided: 5, cleared: 2, rejected: 3, cleared_pct: 40 }])]);
  assert.match(String(head), /people who got our prep: 60% cleared \(12 of 20 with a result\); people without it: 30% cleared \(3 of 10 with a result\) \[E1\]/);
  assert.match(String(head), /- prep not recorded: 40% cleared/);
});
ok("never sent: an internal-score floor and what may be holding each person back", () => {
  const p = guarded(rankingPlan("job eligible academy people with internal score 80+ who were never sent to any company - who are they and what's blocking each one", none));
  assert.match(sqlOf(p, 0), /job_eligible and profiles_sent = 0 and internal_score >= 80/);
  assert.match(sqlOf(p, 0), /as readable_resume/);
  assert.match(sqlOf(p, 0), /as latest_not_sent_reason/);
  const head = recipeHead(p, [block("E1", ["name", "track", "internal_score", "applications", "readable_resume", "open_role_matches", "not_sent_reviews", "latest_not_sent_reason"], [{ name: "Zorvik Talmane", track: "Backend", internal_score: 84, applications: 0, readable_resume: false, open_role_matches: 0, not_sent_reviews: 1, latest_not_sent_reason: "skills gap" }])]);
  assert.match(String(head), /Zorvik Talmane\*\* \(Backend\): internal score 84; no applications; no readable résumé on file; no open-role match; our review said not to send \(skills gap\)/);
});
ok("a named company by product: each role and the Academy assessed hires by name; how to tell a product from a sheet", () => {
  const p = guarded(productComparePlan("Quillon end to end: which roles did we send for, how many academy assessed, non-assessed and edge profiles in each role, and who got hired", at("Quillon")));
  assert.equal(p.calls.length, 3);
  assert.match(sqlOf(p, 1), /group by company, role, product/);
  assert.match(sqlOf(p, 2), /from shares where status = 'selected' and company in \('Quillon'\)/);
  assert.equal(termPlan("im new - what's the actual difference between edge 2.0 and edge 1.0 students, and how do i tell from a company sheet which product a candidate is from?")?.reply, PRODUCT_RULES_REPLY);
  assert.equal(termPlan("what is the difference between an academy assessed and a non-assessed candidate?")?.reply, PRODUCTS_REPLY);
  assert.match(String(termPlan("what does ID done mean?")?.reply), /interview drive/);
});

// ── the companies unit (2026-12-27): informal words, names masked before the triggers, progress, end statuses, tool reasons ──
ok("informal words: short forms and typos reach the triggers; names and 'n' are never changed", () => {
  assert.equal(informalWords("what happend to all the brellis applicants"), "what happened to all the brellis applicants");
  assert.equal(informalWords("hows the brellis process going for our ppl"), "how is the brellis process going for our people");
  assert.equal(informalWords("why r there more brellis applications than folks"), "why are there more brellis applications than people");
  assert.equal(informalWords("any cos that never rejected anyone"), "any companies that never rejected anyone");
  assert.equal(informalWords("which compny hired most"), "which company hired most");
  // "cos" as "because", "n" as "and", and a lone "r" stay as typed
  assert.equal(informalWords("cos we sent them late"), "cos we sent them late");
  assert.equal(informalWords("how many applied n how many we shared"), "how many applied n how many we shared");
  assert.equal(informalWords("r and d roles at brellis"), "r and d roles at brellis");
  // the recipes read them: these went to the AI planner
  assert.equal(recipePlan("what happend to all the brellis applicants?", at("Brellis"), false)?.recipe, "company-funnel");
  assert.equal(recipePlan("why r there more brellis applications than ppl who applied?", at("Brellis"), false)?.meta?.dup, true);
  assert.equal(recipePlan("any cos that never rejected anyone at the assignment round?", none, false)?.recipe, "screening-by-company");
});
ok("a company's name is masked before the triggers: 'Insights' is not a why, 'Deccan' or 'Market' not a month", () => {
  assert.equal(maskCompanies("coherent market insights: how many applied?", ["Coherent Market Insights"]), "zqco: how many applied?");
  assert.equal(maskCompanies("how many applied to a.p. moller", ["A.P. Moller"]), "how many applied to zqco");
  // no literal hit (an alias the resolver matched): the words stay as typed
  assert.equal(maskCompanies("how many applied to cmi", ["Coherent Market Insights"]), "how many applied to cmi");
  const p = recipePlan("Brellis Insights: how many applied, how many we sent and how many cleared resume screening?", at("Brellis Insights"), false);
  assert.equal(p?.recipe, "applications");
  assert.equal(p?.meta?.cos, "Brellis Insights");
});
ok("company progress: 'how's X going', 'any update on X', 'where are we with X' list who is still in its process, furthest round first", () => {
  for (const q of ["how is the Brellis process going for our people", "any update on Brellis for our candidates", "where are we with Brellis", "what's the progress at Brellis", "how are things at Brellis"]) assert.ok(asksSentToCompany(q), q);
  // a round named stays with the round questions
  assert.ok(!asksSentToCompany("how is Brellis's interview process going"));
  const p = guarded(recipePlan("hows the brellis process going for our ppl", at("Brellis"), false));
  assert.equal(p.recipe, "sent-to-company");
  assert.match(sqlOf(p, 4), /order by case status when 'selected' then 0 .* desc nulls last, name limit 40/);
  const people = Array.from({ length: 14 }, (_, i) => ({ name: `Zorvik ${String.fromCharCode(65 + i)}`, role: "Backend Intern", status: i < 2 ? "in_process" : "rejected", drop_stage: i < 2 ? null : "Resume Screening", last_round: i === 0 ? "TR1" : i === 1 ? "Resume Screening" : null, shared_on: "2026-11-02" }));
  const blocks = [brellisFunnel("E1"), block("E2", STATUS_COLS, [{ company: "Brellis", profiles_sent: 14, people_sent: 14, rows_repeating_a_person: 0, hired: 0, rejected: 12, in_company_rounds: 2, sent_no_reply_yet: 0, on_hold: 0, role_closed: 0, no_show: 0 }]), block("E3", CRP_COLS, []), block("E4", ["round_of_rejection", "rejected_profiles", "people"], []), block("E5", ["name", "role", "status", "drop_stage", "last_round", "shared_on"], people), block("E6", ["company", "sheet_tab", "profiles"], [])];
  const head = String(recipeHead(p, blocks));
  // more than 12 people and no "each" word: still the people in the process, by name
  assert.match(head, /\*\*Still in Brellis' process, furthest round first\*\* \[E5\]:\n- Zorvik A: in the company's rounds now \(latest round: TR1\)\n- Zorvik B: in the company's rounds now \(latest round: Resume Screening\)/);
  assert.doesNotMatch(head, /Zorvik C/);
  assert.ok(verifyAnswer(head, blocks, "hows the brellis process going").ok, JSON.stringify(verifyAnswer(head, blocks, "x")));
});
ok("companies by an end status other than rejected: closed, on hold, no result, with the others next to them", () => {
  const p = guarded(recipePlan("which companies just closed every profile we sent without giving any result?", none, false));
  assert.equal(p.recipe, "rejected-all");
  assert.equal(p.meta?.end, "closed");
  assert.equal(recipePlan("companies that left every profile on hold", none, false)?.meta?.end, "on_hold");
  assert.equal(recipePlan("which companies never gave any result for our profiles?", none, false)?.meta?.end, "no_result");
  assert.equal(recipePlan("which companies rejected every profile we sent", none, false)?.meta?.end, undefined);
});
ok("a rate per company is the placements rate list, not a ranking of people", () => {
  for (const q of ["best selection rate by company, only counting ones where we sent 10+ profiles", "company-wise hiring rate for companies with 10+ profiles", "conversion % for each company we sent 8+ profiles to"]) assert.equal(rankingMode(q), null, q);
  assert.notEqual(rankingMode("rank candidates by company selection rate"), null);
  assert.equal(recipePlan("best selection rate by company, only counting ones where we sent 10+ profiles", none, false)?.recipe, "placements");
});
ok("our screening tool's runs: where the others stopped, and a re-run's different people shortlisted", () => {
  const p = guarded(recipePlan("show me the Brellis funnel", at("Brellis"), false));
  assert.match(sqlOf(p, 7), /below_fit_bar, fit_bar, missed_a_must_have, no_domain_experience, could_not_assess, runs_of_tab, shortlisted_across_runs_of_tab/);
  const cols = [...TOOL_COLS, "below_fit_bar", "fit_bar", "missed_a_must_have", "no_domain_experience", "could_not_assess", "runs_of_tab", "shortlisted_across_runs_of_tab"];
  const run = { role: "Analyst", screened_on: "2026-12-10", applicant_tab: "Need to shortlist", applicants_checked: 254, met_every_must_have: 18, passed_every_check: 9, shortlisted: 9, shortlist_cap: 20, pool_people_checked: 31, pool_people_shortlisted: 2, runs: 1, applicants_checked_in_all: 254, met_every_must_have_in_all: 18, shortlisted_in_all: 9, below_fit_bar: 222, fit_bar: 55, missed_a_must_have: 15, no_domain_experience: 8, could_not_assess: 0, runs_of_tab: 2, shortlisted_across_runs_of_tab: 13 };
  const blocks = [block("E1", ["kind", "hubspot_stage", "applications", "from_assessed_pool", "assessed_pool_people", "from_people_outside_the_pool"], []), block("E2", FUNNEL_COLS, []), block("E3", STATUS_COLS, []), block("E4", CRP_COLS, []), block("E5", ["round"], []), block("E6", ["round_of_rejection"], []), block("E7", ["name"], []), block("E8", cols, [run])];
  const head = String(recipeHead(p, blocks));
  assert.match(head, /Its shortlist could hold up to 20 \[E8\]\. Where the others stopped \(the first check each failed, by our tool\): \*\*222\*\* scored below its fit bar of 55, 15 missed a must-have skill, 8 had no internship or work in the job's domain \[E8\]\./);
  assert.match(head, /It ran \*\*2\*\* times on this tab \(the counts are the latest run's\); across the runs it shortlisted \*\*13\*\* different people \[E8\]\./);
  assert.ok(verifyAnswer(head, blocks, "show me the Brellis funnel").ok, JSON.stringify(verifyAnswer(head, blocks, "x")));
});
ok("not sent: 'anyone from our pool' puts the pool's counts first; 'were they weak' puts the tool's verdict first", () => {
  assert.ok(asksNotSent("cross check if those pool ppl were actually weak..."));
  assert.ok(asksNotSent("were the people we didn't send to Brellis actually weak?"));
  const p = guarded(notSentPlan("why didnt we send anyone from our pool", at("Brellis")));
  assert.equal(p.meta?.poolFocus, true);
  assert.equal(guarded(notSentPlan("why did we send only 1 profile to Brellis", at("Brellis"))).meta?.poolFocus, false);
  // the tool's verdict leads a "were they weak?" ask even when it names our pool (2026-12-27)
  assert.equal(guarded(notSentPlan("brellis got 700 applicants and we barely sent anyone from our pool, were the rest just weak?", at("Brellis"))).meta?.poolFocus, false);
  assert.equal(guarded(notSentPlan("cross check if those pool people were actually weak", at("Brellis"))).meta?.poolFocus, false);
});
ok("not sent: the verdict on our pool comes right after the tool's count sentence, before where every applicant stopped", () => {
  const p = guarded(notSentPlan("cross check whether the remaining people were bad", at("Brellis")));
  const cols = ["role", "screened_on", "applicant_tab", "applicants_checked", "met_every_must_have", "passed_every_check", "shortlisted", "shortlist_cap", "pool_people_checked", "pool_people_shortlisted", "below_fit_bar", "fit_bar", "missed_a_must_have", "no_domain_experience", "could_not_assess", "runs_of_tab", "shortlisted_across_runs_of_tab", "runs", "applicants_checked_in_all", "met_every_must_have_in_all", "shortlisted_in_all"];
  const run = { role: "Sales", screened_on: "2026-12-14", applicant_tab: "Need to shortlist", applicants_checked: 336, met_every_must_have: 171, passed_every_check: 96, shortlisted: 20, shortlist_cap: 20, pool_people_checked: 124, pool_people_shortlisted: 5, below_fit_bar: 15, fit_bar: 55, missed_a_must_have: 150, no_domain_experience: 75, could_not_assess: 0, runs_of_tab: 1, shortlisted_across_runs_of_tab: 20, runs: 1, applicants_checked_in_all: 336, met_every_must_have_in_all: 171, shortlisted_in_all: 20 };
  const poolCols = ["tool_checked_not_sent", "of_them_met_every_must_have", "of_them_missed_a_must_have", "of_them_on_the_tools_shortlist", "of_them_passed_every_check_below_the_shortlist", "of_them_no_domain_work", "of_them_not_assessed_in_a_run", "shortlisted_not_sent", "passed_every_check_not_sent"];
  const pool = { tool_checked_not_sent: 120, of_them_met_every_must_have: 63, of_them_missed_a_must_have: 57, of_them_on_the_tools_shortlist: 4, of_them_passed_every_check_below_the_shortlist: 29, of_them_no_domain_work: 30, of_them_not_assessed_in_a_run: 0, shortlisted_not_sent: "Zorvik Talmane (#3)", passed_every_check_not_sent: "Quillon Ardev (#34)" };
  const ids = (p.meta?.blocks as string[]) ?? [];
  const blocks = ids.map((k, i) => (k === "runs" ? block(`E${i + 1}`, cols, [run]) : k === "pool" ? block(`E${i + 1}`, poolCols, [pool]) : block(`E${i + 1}`, ["n"], [])));
  const head = String(recipeHead(p, blocks));
  const first2 = head.split(/(?<=[.!?])\s+|\n\s*\n/).slice(0, 2).join(" ");
  assert.match(first2, /of the \*\*120\*\* people from our assessed pool it checked and we did not send/, head);
  assert.ok(head.indexOf("Where the others stopped") > head.indexOf("of the **120**"), head);
});
ok("matches vs applications: the best matches by name and the post the matched people applied to", () => {
  const p = guarded(matchesAppliedPlan("the folks our matching tool found for Brellis - did any of them actually apply?", at("Brellis")));
  assert.equal(p.recipe, "matches-applied");
  assert.match(sqlOf(p, 2), /from job_applications where company = 'Brellis' group by role/);
  const blocks = [
    block("E1", ["people_matched", "matched_and_applied", "matched_not_applied", "matched_and_sent", "roles_matched_to", "open_roles_matched_to"], [{ people_matched: 11, matched_and_applied: 4, matched_not_applied: 7, matched_and_sent: 0, roles_matched_to: "SDE | QA", open_roles_matched_to: 2 }]),
    block("E2", ["name", "match_pct", "applied", "sent"], [{ name: "Zorvik Talmane", match_pct: 98, applied: false, sent: false }, { name: "Quillon Ardev", match_pct: 95, applied: true, sent: false }]),
    block("E3", ["job_post", "first_applied_month", "applications", "matched_people_who_applied", "applications_in_all", "job_posts"], [{ job_post: "Voice Agent Engineer - JD 1", first_applied_month: "2026-09", applications: 782, matched_people_who_applied: 4, applications_in_all: 782, job_posts: 1 }]),
  ];
  const head = String(recipeHead(p, blocks));
  assert.match(head, /The post they applied to: "Voice Agent Engineer - JD 1" \(applications from September 2026\) 4 of them \[E3\]\./);
  assert.match(head, /Best matches: Zorvik Talmane \(98%\), Quillon Ardev \(95%, applied\) \[E2\]\./);
  assert.ok(verifyAnswer(head, blocks, "did any of them apply").ok, JSON.stringify(verifyAnswer(head, blocks, "x")));
});

console.log(`chat follow-ups selftest: ${n} checks passed`);
