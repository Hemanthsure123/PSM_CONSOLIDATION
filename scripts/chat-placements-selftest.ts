/**
 * Self-test for the placements and months fixes of 2026-12-27 (pure parts only: no network, no database, no AI key):
 *   npx tsx scripts/chat-placements-selftest.ts
 * A named batch is a filter, count floors ("3 or more"), least / fewest with zero groups and the not-recorded group, the first
 * or last hire with its day, one mentor's profiles sent, job types, a product's hire rate with the hires no product could be
 * matched to, the CRPs master's count for the month asked, "nothing sent" in more words, pay written as a rupee amount, and a
 * short subject before the asks. The facts are written by code (recipeHead), and every number in them passes verifyAnswer.
 * Every person and company here is made up.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import {
  applicationsPlan,
  asksLeast,
  asksOnboarded,
  asksPlacements,
  asksSentToCompany,
  batchOf,
  countFloorOf,
  endAsked,
  jobTypeOf,
  onboardedPlan,
  otherProductHiresPlan,
  placementsPlan,
  recipeHead,
  sentBlocks,
  sentToCompanyPlan,
} from "../src/lib/chat/recipes";
import { analyzeAsks } from "../src/lib/chat/split";
import { guardSql } from "../src/lib/chat/sql-guard";
import { verifyAnswer } from "../src/lib/chat/verify";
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
const sqlOf = (p: Plan | null | undefined, i: number) => String((p?.calls[i] as { sql?: string } | undefined)?.sql ?? "");
/** every SQL call of a plan passes the read-only guard */
const guarded = (p: Plan | null) => {
  assert.ok(p, "a plan");
  for (const c of p.calls) if (c.tool === "sql") assert.ok(guardSql(String((c as { sql?: string }).sql)).ok, String((c as { title?: string }).title));
  return p;
};
/** the plan's blocks in its own role order (meta.blocks), with the rows given per role; a role not given is an empty block */
const blocksFor = (p: Plan, rows: Record<string, Array<Record<string, unknown>>>) =>
  ((p.meta?.blocks as string[] | undefined) ?? []).map((role, i) => block(`E${i + 1}`, Object.keys(rows[role]?.[0] ?? { none: 0 }), rows[role] ?? []));
/** the code head, with every number checked against the blocks */
const headOf = (p: Plan, blocks: EvidenceBlock[], q: string) => {
  const h = recipeHead(p, blocks);
  assert.ok(h, `a head for "${q}"`);
  const v = verifyAnswer(h, blocks, q);
  assert.ok(v.ok, `numbers of "${q}": ${JSON.stringify({ unsupported: v.unsupported, misbound: v.misbound, bad: v.badCitations })}\n${h}`);
  return h;
};

// ── the shared readers ──
ok("batchOf, countFloorOf, asksLeast, endAsked and jobTypeOf read the words people use", () => {
  for (const [q, y] of [["2026 passouts which companies", 2026], ["which cos hired '26 grads?", 2026], ["placements month wise for class of 2026", 2026], ["first hire of the 2k27 batch", 2027], ["students who passed out in 2025", 2025], ["26 batch placements", 2026]] as const)
    assert.equal(batchOf(q)?.year, y, q);
  assert.equal(batchOf("placements in 2026"), null, "a year alone is not a batch");
  assert.deepEqual(countFloorOf("which cos took 3 or more of our students?"), { n: 3, words: "3 or more", subject: "company" });
  assert.equal(countFloorOf("firms with over 3 hires")?.n, 4, "over 3 is 4 or more");
  assert.equal(countFloorOf("students who got 2 or more offers")?.subject, "person");
  assert.equal(countFloorOf("people hired more than once")?.n, 2);
  assert.equal(countFloorOf("selection rate with at least 5 profiles sent")?.subject, "base");
  for (const q of ["roles paying 8 lpa or more", "top 3 companies", "placed within 30 days or more"]) assert.equal(countFloorOf(q), null, q);
  for (const q of ["least placed track", "which mentor has the fewest placements", "bottom track by hires", "lowest conversion company"]) assert.ok(asksLeast(q), q);
  for (const q of ["at least 5 sent", "companies with minimum 2 placements"]) assert.ok(!asksLeast(q), q);
  assert.equal(endAsked("first hire in december"), "first");
  assert.equal(endAsked("most recent hire"), "last");
  assert.equal(endAsked("last month placements"), "", "last month is a period, not the last hire");
  assert.deepEqual(jobTypeOf("how many got full time jobs"), { type: "Full time", by: false });
  assert.deepEqual(jobTypeOf("placements by job type"), { type: "", by: true });
  assert.equal(jobTypeOf("intern cum fulltime offers")?.type, "Intern cum fulltime");
  assert.equal(jobTypeOf("placements so far"), null);
});

// ── a named batch cuts every block; alone it is the batch's own count ──
const TOTAL_COLS = { placements: 0, people_hired: 0, companies: 0, pool_people: 0, placed_pct_of_pool: 0, people_sent: 0, placed_pct_of_people_sent: 0, profiles_sent: 0 };
ok("where did the 2026 batch get placed: the batch is a filter on every block, the companies are the grouping", () => {
  const q = "where did the 2026 batch get placed";
  const p = guarded(placementsPlan(q, none));
  assert.equal(p.meta?.by, "company");
  assert.deepEqual(p.meta?.batch, { year: 2026, words: "2026 batch", cut: true });
  for (let i = 0; i < p.calls.length; i++) assert.match(sqlOf(p, i), /yog = 2026/, `block ${i + 1}`);
  const v = placementsPlan("how many of the placed ones are 2027 passouts?", none);
  assert.equal(v?.meta?.by, "yog", "no other dimension: the batch's own count");
  assert.deepEqual(v?.meta?.batch, { year: 2027, words: "2027 batch", cut: false });
  const h = headOf(
    p,
    blocksFor(p, {
      totals: [{ ...TOTAL_COLS, placements: 9, people_hired: 8, companies: 5, pool_people: 120, placed_pct_of_pool: 6.7, people_sent: 60, placed_pct_of_people_sent: 13.3, profiles_sent: 140 }],
      group: [
        { company: "Quillon", placements: 3, people: 3 },
        { company: "Brellis", placements: 2, people: 2 },
        { company: "Varek Labs", placements: 2, people: 2 },
        { company: "Orrinex", placements: 1, people: 1 },
        { company: "Talmane AI", placements: 1, people: 1 },
      ],
    }),
    q,
  );
  assert.match(h, /^Our \*\*2026 batch\*\* has \*\*9\*\* placements so far: \*\*8\*\* people hired by \*\*5\*\* companies \[E1\]/);
  assert.match(h, /of the \*\*120\*\* people of the 2026 batch in our pool/);
  assert.match(h, /\*\*By company\*\* \(most first\) \[E2\]: Quillon 3, Brellis 2, Varek Labs 2; one each: Orrinex, Talmane AI\./);
});

// ── count floors ──
ok("which cos took 3 or more of our students: the companies at the floor, their share, and the rest", () => {
  const q = "which cos took 3 or more of our students?";
  const p = guarded(placementsPlan(q, none));
  assert.equal(p.meta?.coFloor, 3);
  const fl = (p.meta?.blocks as string[]).indexOf("floor");
  assert.match(sqlOf(p, fl), /count\(\*\) filter \(where n >= 3\) as companies_with_3_or_more_placements/);
  const h = headOf(
    p,
    blocksFor(p, {
      totals: [{ ...TOTAL_COLS, placements: 12, people_hired: 11, companies: 6, pool_people: 300, placed_pct_of_pool: 3.7, people_sent: 150, placed_pct_of_people_sent: 7.3, profiles_sent: 400 }],
      group: [
        { company: "Quillon", placements: 4, people: 4 },
        { company: "Brellis", placements: 3, people: 3 },
        { company: "Varek Labs", placements: 2, people: 2 },
        { company: "Orrinex", placements: 1, people: 1 },
        { company: "Talmane AI", placements: 1, people: 1 },
        { company: "Zorvik Systems", placements: 1, people: 1 },
      ],
      floor: [{ companies_with_3_or_more_placements: 2, placements_at_them: 7, other_companies_with_a_placement: 4, placements_at_the_others: 5, most_placements_at_one_company: 4 }],
    }),
    q,
  );
  assert.match(h, /^\*\*2\*\* companies hired 3 or more of our people: Quillon \*\*4\*\*, Brellis \*\*3\*\*/);
  assert.match(h, /Together they made \*\*7\*\* of our \*\*12\*\* placements; the other \*\*5\*\* placements are at \*\*4\*\* companies that hired fewer/);
  assert.equal(placementsPlan("students who got 2 or more offers", none)?.meta?.personFloor, 2);
});

// ── least / fewest: zero groups included, ties named, the not-recorded group never leads ──
const TRACK_TOTALS = { ...TOTAL_COLS, placements: 9, people_hired: 9, companies: 6, pool_people: 300, placed_pct_of_pool: 3, people_sent: 120, placed_pct_of_people_sent: 7.5, profiles_sent: 500, placements_with_track_recorded: 4, people_with_track_recorded: 4 };
ok("which track has the fewest placements: a track with none leads, with its profiles sent; no track recorded never leads", () => {
  const q = "which track has the fewest placements";
  const p = guarded(placementsPlan(q, none));
  assert.equal(p.meta?.by, "track");
  assert.equal(p.meta?.least, true);
  assert.match(sqlOf(p, 1), /count\(\*\) as profiles_sent, count\(distinct uid\) as people_sent from shares where true group by 1 order by bool_or\(track is null\), 2, 1/);
  const group = [
    { track: "Backend", placements: 0, people: 0, profiles_sent: 40, people_sent: 9 },
    { track: "Frontend", placements: 1, people: 1, profiles_sent: 30, people_sent: 7 },
    { track: "Full Stack", placements: 3, people: 3, profiles_sent: 210, people_sent: 61 },
    { track: null, placements: 5, people: 5, profiles_sent: 220, people_sent: 43 },
  ];
  const h = headOf(p, blocksFor(p, { totals: [TRACK_TOTALS], group }), q);
  assert.match(h, /^\*\*Backend\*\* has the fewest placements of the tracks: \*\*0\*\*, with \*\*40\*\* profiles sent \(9 people\), then Frontend 1 and Full Stack 3/);
  assert.doesNotMatch(h.split("\n")[0], /not recorded/);
  // two tracks with none: both named, each with its profiles sent
  const tie = [{ track: "Backend", placements: 0, people: 0, profiles_sent: 40, people_sent: 9 }, { track: "Frontend", placements: 0, people: 0, profiles_sent: 30, people_sent: 7 }, ...group.slice(2)];
  const h2 = headOf(p, blocksFor(p, { totals: [{ ...TRACK_TOTALS, placements: 8, people_hired: 8, placements_with_track_recorded: 3, people_with_track_recorded: 3 }], group: tie }), q);
  assert.match(h2, /^\*\*Backend\*\* and \*\*Frontend\*\* have the fewest placements of the tracks: \*\*0\*\* each/);
});

// ── the first or last hire of a period: who, where, which day ──
ok("first hire in december 2026: the person, the company and the day in the first sentence", () => {
  const q = "first hire in december 2026";
  const p = guarded(placementsPlan(q, none));
  assert.equal(p.meta?.earliest, true);
  const pi = (p.meta?.blocks as string[]).indexOf("people");
  assert.match(sqlOf(p, pi), /count\(outcome_on\) over \(partition by hired_month\) as hires_with_a_day_that_month/);
  assert.match(sqlOf(p, pi), /order by hired_month asc nulls last, outcome_on asc nulls last, name limit 8/);
  const person = (name: string, company: string, role: string, hired_on: string) => ({ name, company, role, hired_month: "2026-12", hired_on, shared_on: "2026-11-20", shared_on_estimated: false, yog: 2026, track: "Full Stack", mentor: "Orrin", hires_that_month: 2, hires_with_a_day_that_month: 2 });
  const h = headOf(
    p,
    blocksFor(p, {
      totals: [{ placements: 2, people_hired: 2, companies: 2, placements_prev_month: 1, data_up_to: "2026-12-20" }],
      group: [{ company: "Quillon", placements: 1, people: 1 }, { company: "Brellis", placements: 1, people: 1 }],
      people: [person("Zorvik Talmane", "Quillon", "SDE Intern", "2026-12-04"), person("Varek Orrin", "Brellis", "Analyst", "2026-12-11")],
    }),
    q,
  );
  assert.match(h, /^The first placement in December 2026 was \*\*Zorvik Talmane\*\* at Quillon \(SDE Intern\), marked hired on 4 Dec 2026/);
});

// ── a job type, as the CRP marks the role ──
ok("how many placements are full time roles: the cut first, then every job type", () => {
  const q = "how many placements are full time roles";
  const p = guarded(placementsPlan(q, none));
  assert.deepEqual(p.meta?.jobType, { type: "Full time", by: false });
  assert.match(sqlOf(p, 0), /job_type = 'Full time'/);
  const h = headOf(
    p,
    blocksFor(p, {
      totals: [{ ...TOTAL_COLS, placements: 3, people_hired: 3, companies: 2, pool_people: 300, placed_pct_of_pool: 1, people_sent: 40, placed_pct_of_people_sent: 7.5, profiles_sent: 90 }],
      group: [{ company: "Quillon", placements: 2, people: 2 }, { company: "Brellis", placements: 1, people: 1 }],
      jobType: [
        { job_type: "Intern cum fulltime", placements: 8, people: 8, all_placements: 12 },
        { job_type: "Full time", placements: 3, people: 3, all_placements: 12 },
        { job_type: "Internship", placements: 1, people: 1, all_placements: 12 },
      ],
    }),
    q,
  );
  assert.match(h, /^\*\*3\*\* of our \*\*12\*\* placements so far are in roles marked Full time \(3 people hired\)/);
  assert.match(h, /By job type, as the CRP marks the role/);
});

// ── one mentor: the profiles sent, and the placements with no mentor recorded ──
ok("how many of my students got placed (a mentor asking): profiles sent, hired or not, and the not-recorded caveat", () => {
  const q = "how many of my students got placed";
  const p = guarded(placementsPlan(q, none, "Orrin"));
  assert.match(sqlOf(p, 0), /as placements_with_no_mentor_recorded/);
  const h = headOf(
    p,
    blocksFor(p, {
      totals: [{ ...TOTAL_COLS, placements: 2, people_hired: 2, companies: 2, pool_people: 30, placed_pct_of_pool: 6.7, people_sent: 12, placed_pct_of_people_sent: 16.7, profiles_sent: 50, placements_with_no_mentor_recorded: 7, people_with_no_mentor_recorded: 6 }],
      group: [{ company: "Quillon", placements: 1, people: 1 }, { company: "Brellis", placements: 1, people: 1 }],
    }),
    q,
  );
  assert.match(h, /In all we sent \*\*50\*\* profiles of Orrin's students \(\*\*12\*\* people sent\), hired or not/);
  assert.match(h, /\*\*7\*\* placements \(6 people hired\) have no mentor recorded, so some of them may be Orrin's students too/);
});

// ── products outside the assessed pool: the rate, the comparison, the hires no product could be matched to ──
const PH_TOTALS = ["product", "hired", "profiles", "hired_pct_of_profiles_sent", "rejected", "no_result_yet"];
ok("edge 1.0 vs edge 2.0: the one with more placements first, both rates, the unmatched hires, profiles not people", () => {
  const q = "edge 1.0 vs edge 2.0 - which one has more placements?";
  const p = guarded(otherProductHiresPlan(q, none));
  assert.equal(p.meta?.compare, true);
  assert.deepEqual(p.meta?.blocks, ["totals", "where", "unmatched"]);
  assert.match(sqlOf(p, 0), /round\(100\.0 \* sum\(hired\) \/ nullif\(sum\(profiles\), 0\), 1\) as hired_pct_of_profiles_sent/);
  assert.match(sqlOf(p, 2), /product = 'Not known'/);
  const blocks = [
    block("E1", PH_TOTALS, [
      { product: "Edge 2.0", hired: 12, profiles: 800, hired_pct_of_profiles_sent: 1.5, rejected: 300, no_result_yet: 488 },
      { product: "Edge 1.0", hired: 20, profiles: 640, hired_pct_of_profiles_sent: 3.1, rejected: 200, no_result_yet: 420 },
    ]),
    block("E2", ["company", "role", "product", "hired", "profiles", "crp_months"], [{ company: "Quillon", role: "SDE", product: "Edge 1.0", hired: 6, profiles: 40, crp_months: "May" }]),
    block("E3", ["hired_not_matched_to_a_product", "profiles_not_matched_to_a_product"], [{ hired_not_matched_to_a_product: 9, profiles_not_matched_to_a_product: 700 }]),
  ];
  const h = headOf(p, blocks, q);
  assert.match(h, /^\*\*Edge 1\.0\*\* has more placements: \*\*20\*\* hires out of \*\*640\*\* profiles sent \(\*\*3\.1%\*\*\), against \*\*12\*\* out of \*\*800\*\* for Edge 2\.0 \(\*\*1\.5%\*\*\) \[E1\]/);
  assert.match(h, /\*\*9\*\* hired profiles in the company sheets could not be matched to any product \(product not known\)/);
  assert.match(h, /These are profiles \(sheet rows\), not people/);
  assert.doesNotMatch(h, /\b(?:no|0|zero) edge\b/i);
  // one product, asked as a rate
  const r = guarded(otherProductHiresPlan("edge 2.0 conversion rate", none));
  assert.deepEqual(r.meta?.products, ["Edge 2.0"]);
  const h1 = headOf(r, [block("E1", PH_TOTALS, [{ product: "Edge 2.0", hired: 12, profiles: 800, hired_pct_of_profiles_sent: 1.5, rejected: 300, no_result_yet: 488 }]), block("E2", ["company"], []), block("E3", ["hired_not_matched_to_a_product", "profiles_not_matched_to_a_product"], [{ hired_not_matched_to_a_product: 0, profiles_not_matched_to_a_product: 0 }])], "edge 2.0 conversion rate");
  assert.match(h1, /\*\*12 hires\*\* from Edge 2\.0, out of 800 profiles we sent \(\*\*1\.5%\*\*, hires divided by profiles sent\) \[E1\]/);
  assert.doesNotMatch(h1, /could not be matched/, "no unmatched line for 0");
  assert.deepEqual(otherProductHiresPlan("how many hires came from external", none)?.meta?.products, ["External"]);
  assert.deepEqual(otherProductHiresPlan("non assessed vs assessed hires", none)?.meta?.products, ["Academy assessed", "Academy non-assessed"]);
  assert.equal(otherProductHiresPlan("what % of edge profiles got rejected", none), null, "a rate of another outcome");
  assert.ok(!asksPlacements("how many hires came from external"), "external is a product, not the assessed pool's placements");
});

// ── the CRPs master's own count for the month asked ──
const FUNNEL_COLS = ["company", "product", "profiles", "hired", "rejected", "candidate_left", "no_result_yet"];
const STATUS_COLS = ["company", "profiles_sent", "people_sent", "rows_repeating_a_person", "hired", "rejected", "in_company_rounds", "sent_no_reply_yet", "on_hold", "role_closed", "no_show"];
const CRP_COLS = ["company", "roles", "open_roles", "roles_on_hold", "roles_closed", "academy_sent_crps_master", "sheet_rows_read"];
ok("how many did we send to Quillon in october: the CRPs master's count for its October roles too, never a 0", () => {
  const four = sentBlocks(["Quillon"], "", "", "", { where: "crp_month = 'Oct' and crp_year = 2026", label: "October 2026" });
  assert.equal(four.length, 4);
  assert.match(String((four[3] as { sql?: string }).sql), /coalesce\(sum\(academy_sent\), 0\) as academy_sent_crps_master_in_period from \(select company/);
  assert.match(String((four[3] as { sql?: string }).sql), /company in \('Quillon'\) and crp_month = 'Oct' and crp_year = 2026/);
  assert.equal(sentBlocks(["Quillon"]).length, 3, "no month, no fourth block");
  const q = "how many profiles did we send to Quillon in october 2026";
  const p = guarded(sentToCompanyPlan(q, at("Quillon")));
  assert.deepEqual((p.meta?.blocks as string[]).slice(0, 4), ["funnel", "statuses", "crp", "crpPeriod"]);
  assert.equal(p.meta?.crpLabel, "October 2026");
  const rows = (period: number) => [
    block("E1", FUNNEL_COLS, [
      { company: "Quillon", product: "Academy assessed", profiles: 14, hired: 1, rejected: 6, candidate_left: 0, no_result_yet: 7 },
      { company: "Quillon", product: "All products", profiles: 30, hired: 1, rejected: 12, candidate_left: 1, no_result_yet: 16 },
    ]),
    block("E2", STATUS_COLS, [{ company: "Quillon", profiles_sent: 11, people_sent: 11, rows_repeating_a_person: 0, hired: 1, rejected: 5, in_company_rounds: 5, sent_no_reply_yet: 0, on_hold: 0, role_closed: 0, no_show: 0 }]),
    block("E3", CRP_COLS, [{ company: "Quillon", roles: 3, open_roles: 3, roles_on_hold: 0, roles_closed: 0, academy_sent_crps_master: 19, sheet_rows_read: 30 }]),
    block("E4", ["company", "academy_sent_crps_master_in_period"], [{ company: "Quillon", academy_sent_crps_master_in_period: period }]),
    block("E5", ["round_of_rejection", "rejected_profiles", "people"], []),
    block("E6", ["name", "role", "status", "drop_stage", "last_round", "shared_on"], []),
  ];
  const h = headOf(p, rows(13), q);
  assert.match(h, /The CRPs master counts \*\*13\*\* Academy profiles sent for Quillon's October 2026 roles \[E4\]/);
  const h0 = headOf(p, rows(0), q);
  assert.doesNotMatch(h0, /CRPs master counts/, "a 0 is never written");
  assert.doesNotMatch(h0, /\b(?:sent|shared)\s+(?:0|no|zero)\s+profiles?/);
});

// ── applications: fewest first over the month's companies, "top", and the count for the company at the top ──
ok("applications: fewest first for a month's companies lists the ones with none; 'top' is the list; the top company's CRP count", () => {
  const crp = applicationsPlan("which nov 2026 companies got the least no. of applications", none);
  assert.equal(crp?.meta?.mode, "crp");
  assert.equal(crp?.meta?.dir, "asc");
  assert.equal(applicationsPlan("which company got the fewest applications", none)?.meta?.mode, "list");
  assert.equal(applicationsPlan("which company got the most applications in nov 2026", none)?.meta?.dir, "desc");
  const top = guarded(applicationsPlan("top company by applications in september 2026 and profiles sent to it", none));
  assert.equal(top.meta?.mode, "list");
  assert.equal(top.meta?.sendTop, true);
  assert.equal(top.meta?.crpLabel, "September 2026");
  assert.ok((top.meta?.blocks as string[]).includes("crpPeriod"));
});

ok("applications: a floor on each company's applications is the list over the floor, never the pool's reach", () => {
  const p = guarded(applicationsPlan("which companies got more than 500 applications in october 2026", none));
  assert.equal(p.meta?.mode, "list");
  assert.equal(p.meta?.appFloor, 500);
  assert.equal(p.meta?.appOp, ">");
  assert.match(sqlOf(p, 0), /, 500 as application_floor from job_applications/);
  assert.match(sqlOf(p, 1), /count\(\*\) over \(\) as companies_over_the_floor from job_applications .* group by company having count\(\*\) > 500 order by applications desc/);
  const at = applicationsPlan("clients with 300+ applicants in december 2026", none);
  assert.equal(at?.meta?.appFloor, 300);
  assert.equal(at?.meta?.appOp, ">=");
  // "applied at least once" is still the pool's reach; people with N applications are not a company floor
  assert.equal(applicationsPlan("how many assessed applied at least once", none)?.meta?.mode, "pool");
  assert.equal(applicationsPlan("which students have at least 3 applications", none)?.meta?.appFloor, undefined);
  const totals = ["applications", "from_assessed_pool", "assessed_pool_people", "from_people_outside_the_pool", "companies", "past_applied", "pct_from_assessed_pool", "application_floor"];
  const t = (n: number) => block("E1", totals, [{ applications: 900, from_assessed_pool: 300, assessed_pool_people: 120, from_people_outside_the_pool: 600, companies: 9, past_applied: 400, pct_from_assessed_pool: 33.3, application_floor: n }]);
  const list = (rows: Array<Record<string, unknown>>) => block("E2", ["company", "applications", "from_assessed_pool", "assessed_pool_people", "companies_over_the_floor"], rows);
  const sent = block("E3", ["company", "profiles_sent"], []);
  const q = "which companies got more than 500 applications in october 2026";
  const h = headOf(p, [t(500), list([{ company: "Quillon", applications: 640, from_assessed_pool: 90, assessed_pool_people: 70, companies_over_the_floor: 1 }]), sent], q);
  assert.match(h, /^\*\*1\*\* company got more than 500 applications in October 2026 \[E2\] \[E1\]\./);
  assert.match(h, /\n\*\*Quillon\*\* got the most: \*\*640\*\*/);
  const h0 = headOf(p, [t(500), list([]), sent], q);
  assert.match(h0, /^No company got more than 500 applications in October 2026 \[E1\]\./);
  assert.doesNotMatch(h0, /by company\*\*/, "no empty list under a heading");
});

ok("'profiles went to X' is a send", () => {
  assert.equal(sentToCompanyPlan("how many profiles went to Quillon in november 2026", at("Quillon"))?.recipe, "sent-to-company");
  assert.equal(sentToCompanyPlan("how many cvs went to Quillon", at("Quillon"))?.recipe, "sent-to-company");
});

// ── "nothing sent" in more words ──
ok("roles with nothing sent, said many ways, are the onboarded recipe's unsent roles; people and applicants are not", () => {
  for (const q of ["which nov roles havent got even one profile sent yet?", "nov roles with zero profiles shared", "december roles where not a single profile was sent", "which oct jds have no cvs forwarded", "roles from september with nobody sent"]) {
    assert.ok(asksOnboarded(q), q);
    assert.equal(onboardedPlan(q, none)?.meta?.mode, "unsent", q);
  }
  assert.notEqual(onboardedPlan("nov roles that haven't got any applicants", none)?.meta?.mode, "unsent", "applicants, not profiles sent");
  assert.ok(!asksOnboarded("students we haven't sent to any company"), "people, not roles");
});

ok("nothing sent is decided per role: a tab naming the role, else the company's whole sheet when its tabs can't be told apart", () => {
  const q = "which nov roles havent got even one profile sent yet?";
  const p = guarded(onboardedPlan(q, none));
  const totals = sqlOf(p, 0);
  // the flag is worked out once per role, then counted (the guard caps SQL at 6,000 chars)
  assert.match(totals, /\(select r\.\*, exists \(select 1 from product_funnel pf where .* as in_sheet from \(/);
  assert.match(totals, /count\(\*\) filter \(where r\.academy_sent = 0 and r\.profiles_in_sheet = 0 and not r\.in_sheet\) as roles_with_nothing_sent_at_all/);
  assert.match(totals, /as companies_with_no_assessed_profile_sent/);
  // a tab names the role ("JD - 1 || Data apprentice" holds Data Apprentice) ...
  assert.match(totals, /position\(lower\(r\.role\) in lower\(pf\.role\)\) > 0 or /);
  // ... or the company has one role that month, or none of its tabs names any of its roles
  assert.match(totals, /\(select count\(distinct coalesce\(.*\) from requirements q2 where q2\.company = r\.company and crp_month = 'Nov' and crp_year = \d{4}\) = 1 or not exists \(select 1 from requirements q3 join product_funnel pf3/);
  assert.ok(totals.length <= 6000, "under the guard's cap");
  const h = headOf(
    p,
    [
      block("E1", ["roles", "roles_with_no_assessed_profile_sent", "roles_with_nothing_sent_at_all", "companies_with_nothing_sent_at_all", "roles_with_only_other_profiles_in_the_sheet", "companies_with_no_assessed_profile_sent"], [
        { roles: 12, roles_with_no_assessed_profile_sent: 3, roles_with_nothing_sent_at_all: 2, companies_with_nothing_sent_at_all: 2, roles_with_only_other_profiles_in_the_sheet: 1, companies_with_no_assessed_profile_sent: 2 },
      ]),
      block("E2", ["company", "role", "openings", "state", "ctc_text", "other_profiles_in_the_company_sheet"], [
        { company: "Quillon", role: "SDE Intern", openings: 4, state: "on_hold", ctc_text: "8", other_profiles_in_the_company_sheet: null },
        { company: "Brellis", role: "Analyst", openings: 1, state: "open", ctc_text: "10", other_profiles_in_the_company_sheet: null },
        { company: "Quillon", role: "Data Apprentice", openings: 2, state: "open", ctc_text: "9", other_profiles_in_the_company_sheet: "Edge 2.0" },
      ]),
    ],
    q,
  );
  assert.match(h, /^\*\*2\*\* of the 12 November \d{4} roles, at \*\*2\*\* companies, have no profile sent at all yet/);
  assert.match(h, /\n- Quillon: SDE Intern \(4 openings, on hold\)\n- Brellis: Analyst \(1 opening\)\n\*\*1\*\* more role has/);
  assert.match(h, /\nIn all, \*\*3\*\* roles at \*\*2\*\* companies have no profile from our assessed pool yet/);
});

// ── pay written as a rupee amount ──
ok("a CRP pay cell written in rupees is printed from the parsed LPA, never as '50000 LPA'", () => {
  const q = "which oct 2026 companies are paying 12 lpa or above";
  const p = guarded(onboardedPlan(q, none));
  assert.equal(p.meta?.mode, "pay");
  const h = headOf(
    p,
    [
      block("E1", ["companies", "companies_at_or_above_pay_floor", "roles", "roles_at_or_above_pay_floor", "roles_below_pay_floor", "crp_lines"], [{ companies: 4, companies_at_or_above_pay_floor: 1, roles: 4, roles_at_or_above_pay_floor: 1, roles_below_pay_floor: 3, crp_lines: 4 }]),
      block("E2", ["company", "role", "ctc_text", "ctc_min", "ctc_max"], [{ company: "Quillon", role: "SDE", ctc_text: "15", ctc_min: 15, ctc_max: 15 }]),
      block("E3", ["company", "role", "ctc_text", "ctc_min", "ctc_max"], [
        { company: "Brellis", role: "SDE", ctc_text: "50000", ctc_min: 6, ctc_max: 6 },
        { company: "Varek Labs", role: "Analyst", ctc_text: "Rs. 4,80,000", ctc_min: 4.8, ctc_max: 4.8 },
        { company: "Orrinex", role: "QA Intern", ctc_text: "8-10", ctc_min: 8, ctc_max: 10 },
      ]),
    ],
    q,
  );
  assert.match(h, /- Brellis: SDE, 6 LPA \(the CRP writes it as a monthly amount in rupees\)/);
  assert.match(h, /- Varek Labs: Analyst, 4\.8 LPA \(the CRP writes it as rupees a year\)/);
  assert.match(h, /- Orrinex: QA Intern, 8-10 LPA/);
  assert.doesNotMatch(h, /50,?000 LPA|4,80,000 LPA/);
});

// ── a rate asked about one company is the placements rate, not "how many we sent" ──
ok("quillon conversion with a 'how many we sent vs got hired': the placements rate; the round's clear rate stays with rounds", () => {
  assert.ok(!asksSentToCompany("quillon conversion? how many we sent vs got hired, and how did u calculate the %"));
  assert.ok(asksSentToCompany("how many profiles did we send to Quillon"));
  assert.ok(asksPlacements("hiring rate at Quillon?"));
  assert.ok(!asksPlacements("success rate in TR1"), "a round's clear rate");
  assert.ok(!asksPlacements("which round has the fewest selections"));
  const p = guarded(placementsPlan("quillon conversion? how many we sent vs got hired, and how did u calculate the %", at("Quillon")));
  assert.equal(p.meta?.rate, true);
  assert.equal(p.meta?.countToo, false, "the rate leads, with its division");
});

// ── a short subject before the asks, and a bare "how many we shared" ──
ok("a short subject first is carried into the asks after it; a bare 'how many we shared' joins the ask before it", () => {
  assert.equal(analyzeAsks("quillon conversion? how many we sent vs got hired, and how did u calculate the %").mode, "joint");
  assert.equal(analyzeAsks("most applied company in oct, how many we shared").mode, "joint");
  assert.equal(analyzeAsks("what % of profiles we sent got hired, and show the formula").mode, "joint", "the formula is the working of the ask before it");
  // two asks after the subject: split as before, each with the subject
  const two = analyzeAsks("Nov numbers? how many hired and how many sent");
  assert.equal(two.mode, "split");
  assert.deepEqual(two.parts.map((x) => x.text), ["Nov numbers: how many hired?", "Nov numbers: how many sent?"]);
  const s = analyzeAsks("Quillon update? how many got hired, and what does TR1 mean");
  assert.equal(s.mode, "split");
  assert.deepEqual(
    s.parts.map((x) => x.text),
    ["Quillon update: how many got hired?", "What does TR1 mean?"],
    "the subject goes into the count, not into the definition",
  );
  // a first piece that asks something of its own is not a subject; a definition right after a name keeps both asks
  assert.equal(analyzeAsks("what does TR1 mean? and how many cleared it").parts[0].text.includes(":"), false);
  assert.deepEqual(analyzeAsks("Quillon status? and what does TR1 mean exactly").parts.map((x) => x.text), ["Quillon status?", "What does TR1 mean exactly?"]);
});

console.log(`chat-placements self-test: ${n} checks passed`);
