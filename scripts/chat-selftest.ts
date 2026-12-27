/**
 * Self-test for "Ask the pool" (pure parts only: no network, no database, no AI key):
 *   npx tsx scripts/chat-selftest.ts
 * The DSL compiler (filters, measures, escaping, validation errors, additive totals), the SQL guard (what it lets
 * through and what it refuses), the name resolver (exact, fuzzy, ambiguous, companies), the fast-path router, the
 * planner-output normaliser, evidence totals and the answer verifier (numbers, percentages, grouped citations).
 * Every person and company here is made up.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { compileQuery, DslError, lit } from "../src/lib/chat/dsl";
import { guardSql } from "../src/lib/chat/sql-guard";
import { buildIndex, companyAliases, companyKey, jaroWinkler, resolve, resolveCompanyName, resolvePersonName } from "../src/lib/chat/resolver";
import { fastPath, interviewAsk, periodOf, personFocus } from "../src/lib/chat/router";
import { applicationCounts, otherHalf, thoseCompanies, withOutcome } from "../src/lib/chat/engine";
import { asAsked, bestForRole, inProcess, noProfileSent, rolesNotOpenings, roundsAsked, withPeople } from "../src/lib/chat/as-asked";
import { ANSWER_SYSTEM, wholeList } from "../src/lib/chat/answer";
import { asksResumeLinks, closestNames, mentorPlan, overviewPlan, resumePlan, termPlan, vaguePlan } from "../src/lib/chat/intents";
import { safeLink } from "../src/components/chat/types";
import { keyFacts, missingFacts, topLine } from "../src/lib/chat/key-facts";
import { deletable } from "../src/lib/chat/refresh";
import { buildFacts, canonicalInterview, isApplicantTab, roundResult, type FactShare, type FactSchedule } from "../src/lib/chat/facts";
import { chartFor } from "../src/lib/chat/chart";
import { AnswerGate, asksInterviewsOnly, noGender, splitUnits } from "../src/lib/chat/gate";
import { COMPANY_FOCUS, companyQueries, compileTool, INTERVIEW_FOCUS, interviewQueries, overviewQueries, PERSON_FOCUS, personQueries, placementQueries, summaryQueries } from "../src/lib/chat/tools";
import { normalizePlan, parsePlanJson, plannerSystem } from "../src/lib/chat/planner";
import { countsOf, cutByLimit, totalsOf, trendOf, type EvidenceBlock } from "../src/lib/chat/evidence";
import { citationIds, falseNone, groupsCalledRows, misboundNumbers, notTheirs, rightNames, unknownNames, rowsCalledPeople, withoutWrongRounds, verifyAnswer } from "../src/lib/chat/verify";
import { buildBatch } from "../src/lib/chat/executor";
import { ENTITIES, GLOSSARY, setCompanyAliases, withClause } from "../src/lib/chat/semantic-model";
import { blockForPrompt, overviewLead, safeLead } from "../src/lib/chat/evidence";
import { chatCapInr, chatPaidLeft, loadChatSpend, paidFeatureAllowed, recordLlmCall, usdInr } from "../src/lib/llm/usage";
import { allowance, chatKeyPreference, keyOrder, messageCostUsd } from "../src/lib/chat/stats";
import { allowanceText } from "../src/components/chat/allowance";
import { looseQuery, searchSql, tsQuery } from "../src/lib/chat/search";
import { cellShown, groupByAge, plainWords, titleFrom, type Chat } from "../src/components/chat/types";
import { formsOf, normSkill, SKILL_FORMS } from "../src/lib/chat/skills";
import { chunkText, headingOf, jsonToText, scrubContacts } from "../src/lib/chat/ingest";

let n = 0;
const ok = (name: string, fn: () => void) => {
  fn();
  n++;
  if (process.env.VERBOSE) console.log(`  ✓ ${name}`);
};

/* ---------------- DSL ---------------- */
ok("literal escaping", () => {
  assert.equal(lit("O'Brien"), "'O''Brien'");
  const l = lit("x'; drop table people; --");
  assert.equal(l.slice(1, -1).replace(/''/g, "").includes("'"), false, "a quote can never close the literal");
});

ok("count by group with filters", () => {
  const c = compileQuery({
    entity: "shares",
    measures: [{ fn: "count", as: "rejections" }],
    group_by: ["drop_stage"],
    filters: [
      { field: "status", op: "eq", value: "rejected" },
      { field: "ctc_min", op: "gte", value: 8 },
    ],
  });
  assert.match(c.sql, /^select drop_stage, count\(\*\) as rejections from shares where /);
  assert.match(c.sql, /lower\(status\) = lower\('rejected'\)|= lower\('rejected'\)/);
  assert.match(c.sql, /ctc_min >= 8/);
  assert.match(c.sql, /group by drop_stage order by rejections desc/);
  assert.deepEqual(c.entities, ["shares"]);
  assert.deepEqual(c.additive, ["rejections"]);
});

ok("count_distinct is never additive", () => {
  const c = compileQuery({ entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people" }], group_by: ["status"] });
  assert.deepEqual(c.additive, []);
});

ok("anti-join (not_in_entity) pulls in the sub-entity", () => {
  const c = compileQuery({ entity: "people", select: ["name", "uid"], filters: [{ field: "uid", op: "not_in_entity", sub_entity: "shares" }] });
  assert.match(c.sql, /uid not in \(select uid from shares/);
  assert.deepEqual(c.entities.sort(), ["people", "shares"]);
});

ok("validation errors name the problem", () => {
  assert.throws(() => compileQuery({ entity: "salaries" }), DslError);
  assert.throws(() => compileQuery({ entity: "people", select: ["phone"] }), /phone/);
  assert.throws(() => compileQuery({ entity: "shares", measures: [{ fn: "avg", field: "company" }] }), /not a number/);
  assert.throws(() => compileQuery({ entity: "shares", measures: [{ fn: "count", as: "n" }], group_by: ["status"], order_by: [{ by: "company" }] }), /order_by/);
});

ok("label binding in the DSL: a subset next to its total, and percentages, in one query", () => {
  const c = compileQuery({
    entity: "shares",
    measures: [
      { fn: "count", as: "shares" },
      { fn: "count", as: "selected", where: [{ field: "status", op: "eq", value: "selected" }] },
      { fn: "pct", as: "selection_pct", where: [{ field: "status", op: "eq", value: "selected" }] },
    ],
  });
  assert.match(c.sql, /count\(\*\) as shares, count\(\*\) filter \(where .*'selected'.*\) as selected, round\(100\.0 \* count\(\*\) filter \(where .*\) \/ nullif\(count\(\*\), 0\), 1\) as selection_pct/);
  assert.match(c.describe, /count where status eq selected as selected/);
});

ok("label binding in the DSL: labels the SQL doesn't compute are refused", () => {
  const values = { "shares.status": ["shared", "rejected", "selected"] };
  // the bug seen in the eval: two identical counts labelled total / selected
  assert.throws(
    () => compileQuery({ entity: "shares", measures: [{ fn: "count", as: "total_shares" }, { fn: "count", as: "selected_shares" }], filters: [{ field: "ctc_min", op: "gte", value: 8 }] }, values),
    /compute the same thing/,
  );
  // one count labelled "selected" with nothing filtering status
  assert.throws(() => compileQuery({ entity: "shares", measures: [{ fn: "count", as: "selected_shares" }], filters: [{ field: "ctc_min", op: "gte", value: 8 }] }, values), /labelled "selected"/);
  // fine: the query itself filters status
  assert.doesNotThrow(() => compileQuery({ entity: "shares", measures: [{ fn: "count", as: "selected_shares" }], filters: [{ field: "status", op: "eq", value: "selected" }] }, values));
  assert.throws(() => compileQuery({ entity: "shares", measures: [{ fn: "pct", as: "rate" }] }), /needs "where"/);
});

ok("a count that says hired must count hired people (\"78 of Rakesh's people got hired\")", () => {
  // the scenario bug: every one of a mentor's people, labelled "hired"
  assert.throws(() => compileQuery({ entity: "people", measures: [{ fn: "count_distinct", field: "uid", as: "rakesh_hired" }], filters: [{ field: "mentor", op: "eq", value: "Rakesh" }] }), /says "hired"/);
  // fine: hired comes from a shares sub-filter on status
  assert.doesNotThrow(() => compileQuery({ entity: "people", measures: [{ fn: "count_distinct", field: "uid", as: "rakesh_hired" }], filters: [{ field: "mentor", op: "eq", value: "Rakesh" }, { field: "uid", op: "in_entity", sub_entity: "shares", sub_filters: [{ field: "status", op: "eq", value: "selected" }] }] }));
  // fine: a word that isn't an outcome
  assert.doesNotThrow(() => compileQuery({ entity: "people", measures: [{ fn: "count_distinct", field: "uid", as: "rakesh_people" }], filters: [{ field: "mentor", op: "eq", value: "Rakesh" }] }));
});
ok("words are defined in plain English, and data questions are left alone", () => {
  assert.match(termPlan("what does TR1 mean?")?.reply ?? "", /first technical interview/);
  assert.match(termPlan("What is CTC")?.reply ?? "", /cost to company/);
  assert.match(termPlan("define OA")?.reply ?? "", /online assessment/);
  assert.match(termPlan("what is the internal score")?.reply ?? "", /0 to 100/);
  assert.equal(termPlan("what does TR1 mean")?.intent, "chitchat");
  assert.equal(termPlan("what is Asha Rao's internal score"), null);
  assert.equal(termPlan("what is the placement rate"), null);
  assert.equal(termPlan("how many cleared TR1"), null);
});

ok("limits are capped", () => {
  assert.match(compileQuery({ entity: "people", limit: 100000 }).sql, /limit 500$/);
  assert.match(compileQuery({ entity: "people" }).sql, /limit 50$/);
});

ok("no entity exposes phone or email", () => {
  for (const e of ENTITIES) for (const f of e.fields) assert.ok(!/phone|email|mobile/i.test(f.name), `${e.name}.${f.name}`);
});

ok("WITH clause holds only the entities used", () => {
  const w = withClause(["shares"]);
  assert.match(w, /^with company_alias as \(select null::text/);
  assert.match(w, /\nshares as \(/);
  assert.ok(!/\bapplications as\b/.test(w));
  assert.ok(!/company_alias/.test(withClause(["scores"])), "entities without a company column need no alias table");
});

ok("company spellings → one canonical company (alias table)", () => {
  const a = companyAliases([
    ["Neurofin", 13], ["Neurofin AI Technologies", 15], ["NoBroker", 4], ["Nobroker", 1], ["nobroker.com", 1],
    ["A.P. Moller", 14], ["A.P. Moller - Maersk", 9], ["Deccan AI", 7], ["Tata 1mg", 5], ["Tata Steel", 2], ["Calix", 6],
  ]);
  assert.equal(a["neurofin"], "Neurofin AI Technologies");
  assert.equal(a["nobroker"], "NoBroker");
  assert.equal(a["nobroker.com"], "NoBroker");
  assert.equal(a["a.p. moller - maersk"], "A.P. Moller");
  assert.equal(a["deccan ai"], undefined, "a one-spelling company has no alias");
  assert.equal(a["tata steel"], undefined, "different companies sharing a first word stay apart");
  assert.equal(a["calix"], undefined);
  setCompanyAliases({ "o'neil labs": "O'Neil" });
  assert.match(withClause(["shares"]), /\('o''neil labs', 'O''Neil'\)/, "alias literals are escaped");
  setCompanyAliases({});
});

ok("company names the planner writes snap to the real company (typos, short forms)", () => {
  const ix = buildIndex({ people: [], companies: ["Calix", "Neurofin AI Technologies", "Rapyuta Robotics", "Stan"], companyAliases: { neurofin: "Neurofin AI Technologies" } });
  assert.equal(resolveCompanyName(ix, "claix"), "Calix");
  assert.equal(resolveCompanyName(ix, "Neurofin"), "Neurofin AI Technologies");
  assert.equal(resolveCompanyName(ix, "rapyuta"), "Rapyuta Robotics");
  assert.equal(resolveCompanyName(ix, "Acme"), undefined, "an unknown company is not forced onto a real one");
  assert.deepEqual(resolve(ix, "why are candidates rejected in claix").companies, ["Calix"]);
  assert.deepEqual(resolve(ix, "neurofin rejections").companies, ["Neurofin AI Technologies"]);
});

ok("batch: one select, one key per query", () => {
  const sql = buildBatch([
    { id: "E1", sql: "select count(*) n from people", entities: ["people"] },
    { id: "E2", sql: "select status, count(*) n from shares group by status", entities: ["shares"] },
  ]);
  assert.match(sql, /json_build_object\('E1', .*'E2', /s);
  assert.equal((sql.match(/\bpeople as \(/g) ?? []).length, 1);
});

/* ---------------- SQL guard ---------------- */
ok("guard lets a normal analytic SELECT through", () => {
  const g = guardSql(
    "select p.mentor, count(*) filter (where s.status = 'selected') as selected, round(100.0 * count(*) filter (where s.status = 'selected') / nullif(count(*), 0), 1) pct from shares s join people p on p.uid = s.uid group by p.mentor;",
  );
  assert.ok(g.ok, g.error);
  assert.deepEqual(g.entities.sort(), ["people", "shares"]);
  assert.ok(!g.sql.endsWith(";"));
});

ok("guard allows EXISTS and CTEs over entities", () => {
  assert.ok(guardSql("select name from people p where exists (select 1 from shares s where s.uid = p.uid)").ok);
  assert.ok(guardSql("with x as (select uid from shares) select count(*) from people where uid in (select uid from x)").ok);
});

ok("guard refuses writes, other tables, multiple statements and dangerous functions", () => {
  const bad = [
    "delete from people",
    "update people set name = 'x'",
    "insert into people (uid) values ('1')",
    "select * from app.pool_candidates",
    "select * from pg_catalog.pg_tables",
    "select 1; select 2",
    "select pg_sleep(10)",
    "select * from dblink('x', 'y')",
    "select current_setting('foo')",
    "with recursive r as (select 1 union all select 1 from r) select * from r",
    "select 'people'::regclass",
    "drop table people",
  ];
  for (const sql of bad) assert.equal(guardSql(sql).ok, false, sql);
});

/* ---------------- resolver ---------------- */
const index = buildIndex({
  people: [
    { uid: "u1", name: "Asha Rao" },
    { uid: "u2", name: "Ravi Kumar Teja" },
    { uid: "u3", name: "Ravi Shankar" },
    { uid: "u4", name: "Ravi Prakash" },
    { uid: "u5", name: "Meenakshi Sundaram" },
  ],
  companies: ["Acme Robotics Pvt Ltd", "Zentra AI", "Globex Technologies"],
});

ok("exact and fuzzy names", () => {
  assert.equal(resolve(index, "tell me about Asha Rao").people[0]?.uid, "u1");
  assert.equal(resolve(index, "status of meenakshi sundaram").people[0]?.uid, "u5");
  assert.equal(resolve(index, "status of Meenakshi Sundram").people[0]?.uid, "u5", "one typo");
  assert.ok(jaroWinkler("sundaram", "sundram") > 0.92);
});

ok("a shared first name is ambiguous", () => {
  const r = resolve(index, "tell me about Ravi");
  assert.equal(r.people.length, 0);
  assert.ok(r.ambiguousPeople.length >= 3);
  assert.equal(resolvePersonName(index, "Ravi").match, undefined);
  assert.equal(resolvePersonName(index, "Ravi Shankar").match?.uid, "u3");
});

ok("companies by key, without suffixes", () => {
  assert.equal(companyKey("Acme Robotics Pvt. Ltd."), companyKey("acme robotics"));
  assert.deepEqual(resolve(index, "how is acme robotics going").companies, ["Acme Robotics Pvt Ltd"]);
  assert.equal(resolveCompanyName(index, "globex"), "Globex Technologies");
});

ok("a whole short name beats other people sharing its first word", () => {
  const ix = buildIndex({ people: [{ uid: "s1", name: "Sunil T" }, { uid: "s2", name: "Sunil Kumar Reddy" }, { uid: "s3", name: "Sunil Varma" }], companies: [] });
  assert.equal(resolve(ix, "tell me about Sunil T").people[0]?.uid, "s1");
  assert.equal(resolve(ix, "tell me about Sunil Varma").people[0]?.uid, "s3");
});

ok("a plural data word or one fuzzy word never names a person (2026-12-27)", () => {
  const ix = buildIndex({ people: [{ uid: "z1", name: "Ratesh Quillon" }, { uid: "z2", name: "Zorvik Talmane" }], companies: [] });
  // "rates" is the plural of a data word, not a name close to "Ratesh"
  for (const q of ["Which candidates have five or more profiles sent and high selection rates?", "candidates with at least 5 profiles sent and the best selection rates"]) {
    const r = resolve(ix, q);
    assert.equal(r.people.length + r.ambiguousPeople.length, 0, q);
  }
  // one word names a person only when it is exact; two words with one typo still do
  assert.equal(resolve(ix, "how is Zorvk doing").people.length, 0);
  assert.equal(resolve(ix, "how is Zorvik doing").people[0]?.uid, "z2");
  assert.equal(resolve(ix, "status of Zorvik Talmne").people[0]?.uid, "z2");
});

/* ---------------- router ---------------- */
ok("fast path: one person lookup, greetings; counting goes to the planner", () => {
  const p = fastPath("tell me about Asha Rao", resolve(index, "tell me about Asha Rao"));
  assert.equal(p?.calls[0].tool, "person");
  assert.equal(p?.calls[0].name, "u1");
  assert.equal(fastPath("hello", resolve(index, "hello"))?.intent, "chitchat");
  assert.equal(fastPath("how many people did Acme Robotics select", resolve(index, "how many people did Acme Robotics select")), null);
  assert.equal(fastPath("tell me about Ravi", resolve(index, "tell me about Ravi"))?.intent, "clarify");
});

/* ---------------- planner output ---------------- */
ok("normalizePlan fixes loose JSON-mode shapes", () => {
  const p = normalizePlan({
    intent: "aggregate",
    calls: [
      {
        tool: "query",
        entity: "shares",
        group_by: "status",
        filters: [{ field: "drop_stage", op: "eq", value: ["Technical round 1", "Technical round 2"] }],
        order_by: { by: "n", dir: "desc" },
        limit: "10",
      },
    ],
  });
  const c = p.calls[0];
  assert.deepEqual(c.group_by, ["status"]);
  assert.equal(c.filters![0].op, "in");
  assert.deepEqual(c.filters![0].values, ["Technical round 1", "Technical round 2"]);
  assert.deepEqual(c.order_by, [{ by: "n", dir: "desc" }]);
  assert.equal(c.limit, 10);
  assert.equal(normalizePlan({ calls: [] }).intent, "not_in_data");
  assert.equal(parsePlanJson('```json\n{"intent":"chitchat","calls":[]}\n```').intent, "chitchat");
  assert.throws(() => parsePlanJson("no json here"));
});

/* ---------------- evidence + verifier ---------------- */
const block = (over: Partial<EvidenceBlock>): EvidenceBlock => ({
  id: "E1",
  title: "t",
  describe: "d",
  sql: "",
  tool: "query",
  columns: ["status", "shares"],
  rows: [
    { status: "rejected", shares: 360 },
    { status: "selected", shares: 23 },
    { status: "shared", shares: 1144 },
  ],
  total: 3,
  truncated: false,
  ...over,
});

ok("totals only for complete additive results", () => {
  const b = block({});
  assert.deepEqual(totalsOf(b.rows, ["shares"], false), { shares: 1527 });
  assert.equal(totalsOf(b.rows, ["shares"], true), undefined);
  assert.equal(totalsOf(b.rows, [], false), undefined);
  assert.equal(cutByLimit("select a from b limit 3", 3), true, "a top-3 list has no pool-wide total");
  assert.equal(cutByLimit("select a from b limit 100", 3), false);
});

ok("verifier: copied numbers, totals and derived percentages pass", () => {
  const b = block({ totals: { shares: 1527 } });
  const v = verifyAnswer("23 of 1,527 shares (1.5%) were selected [E1]. 360 were rejected [E1].", [b]);
  assert.ok(v.ok, JSON.stringify(v));
  assert.equal(v.numbersChecked >= 4, true);
});

ok("verifier: invented numbers and missing blocks are caught", () => {
  const v = verifyAnswer("41 people were selected [E1]. See also [E7].", [block({})]);
  assert.equal(v.ok, false);
  assert.deepEqual(v.unsupported, ["41"]);
  assert.deepEqual(v.badCitations, ["E7"]);
});

ok("verifier: grouped citations count as citations", () => {
  assert.deepEqual(citationIds("Twenty-three were hired [E1, E5] and more [E2; E3]."), ["E1", "E5", "E2", "E3"]);
  const v = verifyAnswer("23 were selected [E1, E2].", [block({}), block({ id: "E2" })]);
  assert.ok(v.ok);
  assert.equal(v.uncitedNumberSentences, 0);
});

ok("verifier: a number under the wrong label is caught", () => {
  const b = block({});
  const v = verifyAnswer("360 shares were selected [E1].", [b]);
  assert.equal(v.ok, false);
  assert.equal(v.misbound.length, 1);
  assert.match(v.misbound[0], /360 next to "selected" \(the data has 23\)/);
  assert.ok(verifyAnswer("23 shares were selected and 360 were rejected [E1].", [b]).ok);
});

ok("verifier: label binding uses the nearest label, so lists of names pass", () => {
  const cos = block({ columns: ["company", "selections"], rows: [{ company: "Emergent", selections: 4 }, { company: "Deccan AI", selections: 3 }, { company: "MoEngage", selections: 3 }] });
  assert.deepEqual(misboundNumbers("Emergent leads with 4 selections, followed by Deccan AI and MoEngage, which each have 3 [E1].", [cos], new Set()), []);
  assert.equal(misboundNumbers("Emergent made 3 selections [E1].", [cos], new Set()).length, 1);
  // years and totals are not bound
  assert.deepEqual(misboundNumbers("In 2026, Emergent made 4 [E1].", [cos], new Set()), []);
});

ok("verifier: label binding has no false alarms on real answer shapes (from the eval)", () => {
  const stages = block({ columns: ["drop_stage", "rejections"], rows: [{ drop_stage: "Resume / profile screening", rejections: 162 }, { drop_stage: "Technical round 1", rejections: 73 }, { drop_stage: "Technical round 2", rejections: 15 }] });
  assert.deepEqual(misboundNumbers("* Technical round 1: 73 rejections [E1]", [stages], new Set()), [], "digits inside a label");
  const status = block({ columns: ["status", "shares"], rows: [{ status: "rejected", shares: 20 }, { status: "shared", shares: 9 }, { status: "no_show", shares: 2 }] });
  assert.deepEqual(misboundNumbers("20 candidates were rejected, 9 are currently shared, and 2 were no-shows [E1].", [status], new Set()), []);
  const rate = block({ columns: ["total_shares", "selected", "selection_pct"], rows: [{ total_shares: 1100, selected: 23, selection_pct: 2.1 }] });
  assert.deepEqual(misboundNumbers("23 selected out of 1,100 total shares [E1].", [rate], new Set()), [], "totals are not group-bound");
  assert.equal(misboundNumbers("1,100 were selected [E1].", [rate], new Set()).length, 0, "a generic total is skipped (the DSL check owns that case)");
  // a number belongs to the closest label BEFORE it, even when the next clause's label is nearer
  const avg = block({ columns: ["drop_stage", "shares", "avg_internal_score"], rows: [{ drop_stage: "Resume / profile screening", shares: 2, avg_internal_score: 84 }, { drop_stage: "Technical round 1", shares: 2, avg_internal_score: 71 }] });
  assert.deepEqual(misboundNumbers("The 2 profiles dropped at resume / profile screening had internal scores of 94 and 74 (average internal score 84), while the 2 dropped at Technical round 1 averaged 71 [E1].", [avg], new Set([94, 74])), []);
  assert.equal(misboundNumbers("Profiles dropped at Technical round 1 averaged 84 [E1].", [avg], new Set()).length, 1, "a real swap is still caught");
  const st = block({ columns: ["status", "avg_internal_score"], rows: [{ status: "in_process", avg_internal_score: 44 }, { status: "awaiting", avg_internal_score: 46 }] });
  assert.deepEqual(misboundNumbers("Those in process or awaiting have scores of 44 and 46 respectively [E1].", [st], new Set()), [], "respectively pairs by order");
  assert.deepEqual(misboundNumbers("Those still in process average 44–46 [E1].", [st], new Set()), [], "a range spans groups");
  // dates are not counts; a difference of two numbers shown in the same sentence is checkable
  const wk = block({ columns: ["oct", "nov"], rows: [{ oct: 68, nov: 45 }] });
  assert.equal(verifyAnswer("13 profiles were shared between December 7th and 12 Dec [E1].", [block({ columns: ["shares"], rows: [{ shares: 13 }] })]).ok, true);
  assert.equal(verifyAnswer("November had 45 rejections vs 68 in October, 23 fewer [E1].", [wk]).ok, true);
  assert.equal(verifyAnswer("November had 23 fewer rejections [E1].", [wk]).ok, false, "a bare difference with no operands shown is not checkable");
});

ok("verifier: numbers from the question are allowed", () => {
  assert.ok(verifyAnswer("For 8 LPA+ companies, 23 were selected [E1].", [block({})], "selected at 8 lpa+?").ok);
});

/* ---------------- documents ---------------- */
ok("contact details never reach the search tables", () => {
  const t = scrubContacts("A | +91 9000000001 | a.b+x@mail.com | github.com/x | 90000 00001 | +91-90000-00001 | 2023–2027 | 8.55 | id 1234567890123\u0000");
  assert.equal(/9000000001|90000|mail\.com|\u0000/.test(t), false);
  assert.match(t, /github\.com\/x/);
  assert.match(t, /2023–2027 \| 8\.55 \| id 1234567890123/);
});

ok("resumes are cut at section headings, nothing is lost", () => {
  assert.equal(headingOf("PROJECTS:"), "projects");
  assert.equal(headingOf("Built three projects for a client"), null);
  const body = "Built an inventory service. ".repeat(20);
  const cs = chunkText(`NAME\n${body}\nPROJECTS\n${body}\nTECHNICAL SKILLS\n${"Java, Python, Kafka. ".repeat(20)}`);
  assert.deepEqual(cs.map((c) => c.section), [null, "projects", "technical skills"]);
  // one piece per project: a wrapped sentence that starts with a capital is not a new project
  const proj = (t: string) => `${t}\n• Built the backend with an event queue and a relational database for a few hundred daily users of the\nService, including retries.\n• ${"Added tests and monitoring for it. ".repeat(6)}\n`;
  const ps = chunkText(`PROJECTS\n${proj("Alpha Inventory 2026")}${proj("Beta Voice Bot")}${proj("Gamma Maps")}`);
  assert.deepEqual(ps.map((c) => /Alpha|Beta|Gamma/.exec(c.text)?.[0]), ["Alpha", "Beta", "Gamma"]);
  const mixed = chunkText("PROJECTS\nMaps App | React Native Jul 2024\n• Built a maps app used by students, raising engagement a lot this term.\nINTERNSHIPS\nAcme | AI Intern\n• Fine-tuned ranking models for job matching at work.");
  assert.deepEqual(mixed.map((c) => c.section), ["projects", "internships"], "a short project is not filed under the next heading");
  const long = chunkText("word ".repeat(2000));
  assert.ok(long.length > 4 && long.every((c) => c.text.length <= 2000));
  assert.equal(long.map((c) => c.text).join(" ").split(/\s+/).filter(Boolean).length, 2000);
  assert.equal(jsonToText({ result: "Not selected", fileName: "x", nested: { whyNot: "No project" } }), "result: Not selected\nwhy not: No project");
});

ok("search keywords and names can't reach SQL as SQL", () => {
  assert.equal(tsQuery(["RAG", "vector database", "node.js", "'); drop table x; --"]), "'rag' | 'vector' <-> 'database' | 'node' <-> 'js' | 'drop' <-> 'table' <-> 'x'");
  assert.equal(tsQuery(["", "--"]), null);
  const s = searchSql({ query: "it's a test", keywords: ["o'neil"], company: "O'Brien Labs", uids: ["u'1"], docType: "resume" }, [0.1, NaN]);
  assert.match(s.sql, /company = 'O''Brien Labs'/);
  assert.match(s.sql, /d\.uid in \('u''1'\)/);
  assert.match(s.sql, /'\[0\.100000,0\]'::extensions\.halfvec\(768\)/);
  assert.deepEqual(s.entities, ["documents", "shares"]);
  const vecOnly = searchSql({ query: "x" }, [0.1]).sql;
  assert.ok(vecOnly.includes("1.0 as w"), "integer weights would make every score 0 (1 / 61 = 0)");
  assert.ok(vecOnly.includes("as materialized"), "exact scan, never the approximate index");
  assert.match(searchSql({ query: "x" }, null).sql, /where false/, "nothing to search with → no rows, not an error");
});

ok("an entity brings the entities it reads, first, and a costly one is not materialized", () => {
  const w = withClause(["skill_match"]);
  // skill_match reads shares (and each share's own job through fact_requirement), no longer every requirement of the company
  assert.ok(w.indexOf("shares as (") > 0 && w.indexOf("fact_requirement as (") >= 0);
  assert.ok(w.indexOf("skill_match as not materialized (") > w.indexOf("shares as ("));
  const r = withClause(["requirements"]);
  assert.ok(r.indexOf("requirements as (") > 0);
});

ok("must-have skill spellings", () => {
  assert.equal(normSkill("Node.js"), "node js");
  assert.equal(normSkill("C++"), "c++");
  assert.ok(SKILL_FORMS[normSkill("PowerBI")].includes("power bi"));
  assert.equal(SKILL_FORMS.go.includes("go"), false, "'go' is an English word");
  for (const [k, forms] of Object.entries(SKILL_FORMS)) for (const f of [k, ...forms]) assert.equal(normSkill(f), f, `"${f}" must be written normalised`);
});

ok("document snippets reach the answer model uncut, other cells stay short", () => {
  const long = "a ".repeat(200).trim();
  const p = blockForPrompt(block({ columns: ["name", "snippet"], rows: [{ name: long, snippet: long }] }));
  const [name, snippet] = p.split("\n").pop()!.split(" | ");
  assert.equal(name.length, 90);
  assert.equal(snippet, long);
});

ok("questions about what a person has done go to the planner, not the fast path", () => {
  const idx = buildIndex({ people: [{ uid: "u1", name: "Asha Rao" }], companies: ["Acme"] });
  assert.equal(fastPath("what projects are in Asha Rao's resume", resolve(idx, "what projects are in Asha Rao's resume")), null);
});

ok("verifier: digits inside an id or the search score are not evidence; snippets bind no labels", () => {
  const b = block({ tool: "search", columns: ["name", "uid", "snippet", "relevance"], rows: [{ name: "Asha Rao", uid: "41-88", snippet: "Served 300 users", relevance: 29.7 }] });
  assert.deepEqual(verifyAnswer("Asha Rao served 300 users [E1].", [b]).unsupported, []);
  assert.deepEqual(verifyAnswer("Asha Rao served 41 users [E1].", [b]).unsupported, ["41"]);
  assert.deepEqual(misboundNumbers("Asha Rao served 300 users [E1].", [b], new Set()), []);
});

ok("a list of people from documents has one row per person, not one per piece", () => {
  const f = [{ field: "text", op: "contains" as const, value: "docker" }];
  assert.match(compileQuery({ entity: "documents", select: ["name", "uid"], filters: f }).sql, /select distinct name, uid/);
  assert.doesNotMatch(compileQuery({ entity: "documents", filters: f }).sql, /distinct/);
});

ok("document search covers the Academy pool only, interview notes included", () => {
  for (const spec of [{ query: "kafka" }, { query: "panel focus", company: "Acme", docType: "rsa" as const }]) {
    const sql = searchSql(spec, null).sql;
    assert.match(sql, /and exists \(select 1 from app\.pool_candidates p where p\.uid = d\.uid and p\.removed_at is null\)|where exists \(select 1 from app\.pool_candidates/);
    assert.doesNotMatch(sql, /d\.uid is null or/);
  }
});

ok("chat history: grouped by age, newest first, named after the first question", () => {
  const now = new Date(2026, 11, 13, 15, 0).getTime();
  const h = 3_600_000;
  const chat = (id: string, updatedAt: number): Chat => ({ id, title: id, createdAt: updatedAt, updatedAt, msgs: [] });
  const g = groupByAge([chat("old", now - 90 * 24 * h), chat("a", now - 5 * h), chat("b", now - h), chat("y", now - 20 * h), chat("w", now - 4 * 24 * h)], now);
  assert.deepEqual(g.map((x) => [x.label, x.chats.map((c) => c.id).join()]), [["Today", "b,a"], ["Yesterday", "y"], ["Previous 7 days", "w"], ["Older", "old"]]);
  assert.equal(titleFrom("  why are   people rejected? "), "Why are people rejected?");
  assert.ok(titleFrom("x".repeat(200)).length <= 60);
});

ok("chat tables show words, not database codes", () => {
  assert.equal(cellShown("in_process", "status"), "In company rounds");
  assert.equal(cellShown("no_response", "prep"), "Did not pick up our prep call");
  assert.equal(cellShown("2026-12-07", "interview_on"), "7 Dec 2026");
  assert.equal(cellShown(2026, "yog"), "2026");
  assert.equal(cellShown(1527, "shares"), "1,527");
  assert.equal(cellShown(null), "–");
  assert.equal(plainWords('1 "in_process" at Digitap.ai'), '1 "in process" at Digitap.ai');
});

/* ---------------- company interviews, kept apart from internal assessments ---------------- */
const TODAY = "2026-12-13"; // a Sunday
const share = (o: Partial<FactShare>): FactShare => ({ id: 1, uid: "u1", sheetId: "s1", tab: "JD-1", company: "Acme", role: "SDE", status: "in_process", rounds: [], changedAt: Date.parse("2026-12-01T00:00:00Z"), outcomeOn: null, ...o });
const slot = (o: Partial<FactSchedule>): FactSchedule => ({ uid: "u1", company: "Acme", jobId: "", round: "TR1", entryDay: "2026-12-05", day: "2026-12-08", time: "4:30 PM", state: "completed", prep: "done", prepBy: "Meera", ...o });

ok("round names and round cells in one spelling", () => {
  assert.equal(canonicalInterview("TR Round 1")?.round, "Technical round 1");
  assert.equal(canonicalInterview("TR-2")?.round, "Technical round 2");
  assert.equal(canonicalInterview("HR Round")?.type, "interview");
  assert.equal(canonicalInterview("Online Assessment")?.type, "test");
  assert.equal(canonicalInterview("Resume Screening"), null);
  assert.equal(roundResult("Not reached"), null);
  assert.equal(roundResult("Rejected"), "rejected");
  assert.equal(roundResult("No Show"), "no_show");
  assert.equal(roundResult("Selected"), "cleared");
});

ok("a role that closed makes its profiles closed, not active", () => {
  const f = buildFacts({ shares: [share({ status: "shared" })], requirements: [{ key: "r1", sheetId: "s1", role: "SDE", jobId: "", crpMonth: "Oct", finalStatus: "Closed from NxtWave", stage: "", idStatus: "", idMonth: "", idYear: 2026 }], schedule: [], today: TODAY });
  assert.deepEqual(f.statusOverride.closed, [1]);
});

ok("an interview held with no answer yet waits for the result; a later round means the earlier one was cleared", () => {
  const held = buildFacts({ shares: [share({})], requirements: [], schedule: [slot({})], today: TODAY }).interviews;
  assert.deepEqual(held.map((r) => [r.round, r.result, r.on]), [["Technical round 1", "result_awaited", "2026-12-08"]]);
  const both = buildFacts({ shares: [share({})], requirements: [], schedule: [slot({}), slot({ round: "TR2", day: "2026-12-14", state: "scheduled" as FactSchedule["state"] })], today: TODAY }).interviews;
  assert.deepEqual(both.map((r) => [r.round, r.result]), [["Technical round 1", "cleared"], ["Technical round 2", "upcoming"]]);
});

ok("periods: weeks start on Monday, a month without a year is the latest one", () => {
  assert.deepEqual([periodOf("this week", TODAY)?.from, periodOf("this week", TODAY)?.to], ["2026-12-07", "2026-12-13"]);
  assert.equal(periodOf("next week", TODAY)?.from, "2026-12-14");
  assert.deepEqual([periodOf("in november", TODAY)?.from, periodOf("in november", TODAY)?.to], ["2026-11-01", "2026-11-30"]);
  assert.equal(periodOf("in jan", "2026-01-10")?.from, "2026-01-01");
  assert.equal(periodOf("tomorrow", TODAY)?.to, "2026-12-14");
  assert.equal(periodOf("the weekend", TODAY), null);
});

ok("plain interview questions need no planner; anything more specific does", () => {
  const f = (q: string) => interviewAsk(q, TODAY)?.focus ?? null;
  assert.equal(f("who has interviews today?"), "schedule");
  assert.equal(f("How many interviews are there this week?"), "schedule");
  assert.equal(f("which interviews are coming up?"), "upcoming");
  assert.equal(f("which interviews are waiting for results?"), "awaiting");
  assert.equal(f("which candidates are currently in interviews?"), "active");
  assert.equal(f("how did people do in interviews in november?"), "results");
  assert.equal(f("why are our people getting rejected in interviews?"), "why");
  for (const q of ["who has an interview with Acme today", "which backend people have interviews this week", "what are the internal interview marks", "who cleared TR1", "how many interviews did Rakesh's people have this week", "how many interviews"]) assert.equal(f(q), null, q);
});

ok("marks and interviews are different parts of a person's picture", () => {
  assert.equal(personFocus("Asha's marks"), "marks");
  assert.equal(personFocus("how did Asha's interviews go"), "interviews");
  assert.equal(personFocus("tell me about Asha"), "overview");
  const entities = (fq: "marks" | "interviews") => personQueries("u1", fq).map((q) => q.spec.entity);
  assert.ok(!entities("interviews").some((e) => ["scores", "internal_rounds"].includes(String(e))), "no internal marks in an interview answer");
  assert.ok(!entities("marks").includes("interviews"), "no company interviews in a marks answer");
});

ok("every fixed tool compiles, and interview tools never read internal rounds", () => {
  for (const x of PERSON_FOCUS) compileTool(personQueries("u1", x));
  for (const x of COMPANY_FOCUS) compileTool(companyQueries("Acme", x));
  compileTool(placementQueries());
  compileTool(placementQueries("Meera"));
  compileTool(summaryQueries("2026-12-07", TODAY));
  for (const x of INTERVIEW_FOCUS)
    for (const q of compileTool(interviewQueries(x, { from: "2026-11-01", to: "2026-11-30", mentor: "Meera", company: "Acme", ctcMin: 8 }))) assert.ok(!q.compiled.entities.some((e) => e === "internal_rounds" || e === "scores"), q.title);
});

/* ---------------- charts ---------------- */
const blk = (o: Partial<EvidenceBlock>): EvidenceBlock => ({ id: "E1", title: "Rejections by round", describe: "", sql: "", tool: "query", columns: ["drop_stage", "rejections"], rows: [], total: 0, truncated: false, ...o });

ok("charts: rounds in their order, months as a line, lists and small splits as text", () => {
  const bar = chartFor(blk({ rows: [{ drop_stage: "Technical round 1", rejections: 9 }, { drop_stage: "Resume / profile screening", rejections: 5 }, { drop_stage: "HR round", rejections: 2 }, { drop_stage: "Technical round 2", rejections: 0 }] }));
  assert.equal(bar?.kind, "bar");
  assert.deepEqual(bar?.points.map((p) => p.label), ["Resume / profile screening", "Technical round 1", "HR round"]);
  assert.equal(bar?.whole, 16);
  const line = chartFor(blk({ title: "Applications by month", columns: ["applied_month", "n"], rows: [{ applied_month: "2025-03", n: 7 }, { applied_month: "2025-01", n: 4 }, { applied_month: "2025-02", n: 5 }] }));
  assert.equal(line?.kind, "line");
  assert.deepEqual(line?.points.map((p) => p.label), ["Jan 2025", "Feb 2025", "Mar 2025"]);
  assert.equal(chartFor(blk({ columns: ["name", "uid", "n"], rows: [{ name: "A", uid: "1", n: 5 }, { name: "B", uid: "2", n: 5 }, { name: "C", uid: "3", n: 5 }] })), undefined);
  assert.equal(chartFor(blk({ rows: [{ drop_stage: "HR round", rejections: 9 }, { drop_stage: "Assignment", rejections: 5 }] })), undefined);
});

ok("a trend is described as it is", () => {
  const p = (label: string, value: number) => ({ label, value });
  assert.match(trendOf([p("Jan", 4), p("Feb", 9), p("Mar", 7), p("Apr", 1)], "Apr is not over yet."), /highest Feb = 9; lowest Jan = 4; fell in Mar;.*Apr is not over yet/);
  assert.match(trendOf([p("Jan", 4), p("Feb", 9), p("Mar", 12)]), /never fell/);
});

/* ---------------- nothing wrong is shown ---------------- */
ok("sentences are cut at sentence ends, not at initials", () => {
  assert.deepEqual(splitUnits("A.P. Moller took 2. Next", true).units, ["A.P. Moller took 2. Next"]);
  assert.deepEqual(splitUnits("We sent them [E1]. Next one.", true).units, ["We sent them [E1]. ", "Next one."]);
});

ok("the gate stops a wrong first sentence, drops later wrong ones and what leans on them", () => {
  const b = blk({ rows: [{ drop_stage: "HR round", rejections: 2 }, { drop_stage: "Technical round 1", rejections: 9 }], total: 2 });
  const first = new AnswerGate([b], "");
  assert.equal(first.push("There were 77 rejections [E1].\n"), "");
  assert.equal(first.leadFailed, true);
  const g = new AnswerGate([b], "");
  const shown = g.push("Technical round 1 rejected 9 [E1].\n- HR round rejected 55 [E1].\n- This shows HR is hard.\n- HR round rejected 2 [E1].\n") + g.end();
  assert.match(shown, /rejected 9/);
  assert.match(shown, /rejected 2 /);
  assert.doesNotMatch(shown, /55|HR is hard/);
  const t = new AnswerGate([b], "");
  assert.doesNotMatch(t.push("Technical round 1 rejected 9 [E1].\n| Round | n |\n") + t.end(), /\|/);
});

ok("counts in a list are made here and checked: people and rows apart", () => {
  const rows = [["u1", "Acme"], ["u1", "Acme"], ["u2", "Acme"], ["u3", "Brix"]].map(([uid, company]) => ({ name: uid, uid, company }));
  const counts = countsOf(rows, ["name", "uid", "company"], 4);
  assert.deepEqual(counts?.company, [["Acme", 3, 2], ["Brix", 1]]);
  assert.equal(countsOf(rows, ["name", "uid", "company"], 40), undefined, "never for a cut list");
  const b = blk({ tool: "interviews", columns: ["name", "uid", "company"], rows, total: 4, counts });
  assert.equal(verifyAnswer("Acme has 3 and Brix has 1 [E1].", [b]).ok, true);
  assert.equal(verifyAnswer("There are 3 at Brix [E1].", [b]).ok, false);
});

ok("verifier: other word forms, filter values, 'x of y' in one row and initials are no false alarms", () => {
  const b = blk({ title: "Average internal score (80 or more)", columns: ["result", "interviews", "avg_internal_score"], rows: [{ result: "cleared", interviews: 53, avg_internal_score: 74.64 }, { result: "rejected", interviews: 76, avg_internal_score: 66.75 }], total: 2 });
  assert.deepEqual(verifyAnswer("People who clear TR1 have a higher average (74.64) than those who are rejected (66.75) [E1].", [b]).misbound, []);
  const c = blk({ columns: ["company", "with_a_result", "rejected"], rows: [{ company: "Nova AI Technologies", with_a_result: 23, rejected: 17 }, { company: "Brix", with_a_result: 12, rejected: 11 }], total: 2 });
  assert.equal(verifyAnswer("Nova AI rejected 17 out of 23 [E1].", [c]).ok, true);
  assert.equal(verifyAnswer("Nova AI rejected 12 [E1].", [c]).ok, false);
});

ok("a skill is found in every spelling, and only that skill", () => {
  assert.ok(formsOf("Power BI").includes("powerbi") && formsOf("PowerBI").includes("power bi"));
  assert.ok(formsOf("React").includes("react js"));
  assert.ok(!formsOf("MySQL").includes("sql"));
  assert.deepEqual(formsOf("Java"), ["java"]);
  const c = compileQuery({ entity: "skill_match", filters: [{ field: "skill", op: "eq", value: "Power BI" }] });
  assert.match(c.sql, /'% powerbi %'/);
  assert.match(compileQuery({ entity: "requirements", filters: [{ field: "mandatory_tech", op: "contains", value: "java" }] }).sql, /like any \(array\['% java %'\]\)/);
});

ok("profiles shared per month = everything sent, not the status shared", () => {
  const values = { "shares.status": ["shared", "rejected"] };
  const c = compileQuery({ entity: "shares", measures: [{ fn: "count", as: "profiles_shared" }], group_by: ["shared_month"], order_by: [{ by: "profiles_shared", dir: "desc" }] }, values);
  assert.match(c.sql, /as profiles_sent .*order by profiles_sent desc/);
  assert.throws(() => compileQuery({ entity: "shares", measures: [{ fn: "count", as: "rejected_profiles" }], group_by: ["shared_month"] }, values), DslError);
});

ok("company interviews and our own exams stay apart in the answer", () => {
  assert.equal(asksInterviewsOnly("How did Asha's interviews go?"), true);
  assert.equal(asksInterviewsOnly("who has TR1 this week"), true);
  assert.equal(asksInterviewsOnly("why do people fail interviews"), false);
  assert.equal(asksInterviewsOnly("what are the internal marks of people with interviews"), false);
  const b = blk({ columns: ["company", "result"], rows: [{ company: "Acme", result: "rejected" }], total: 1 });
  const g = new AnswerGate([b], "How did Asha's interviews go?");
  const shown = g.push("Acme rejected Asha in TR1 [E1].\n- Check their internal assessment marks.\n\n**You could ask next**\n- What is their internal score?\n- Who else is at Acme?\n") + g.end();
  assert.match(shown, /Acme rejected/);
  assert.match(shown, /Who else/);
  assert.doesNotMatch(shown, /internal/);
  const only = new AnswerGate([b], "x", true);
  assert.equal((only.push("**You could ask next**\n- Who else is at Acme?\n") + only.end()).trim(), "", "questions alone are no answer");
});

ok("marks out of a maximum are checked as a pair", () => {
  const b = blk({ columns: ["assessment", "score", "max_score"], rows: [{ assessment: "Bucket A TR-2", score: 76, max_score: 100 }, { assessment: "Old offline assessment", score: 147.4, max_score: 230 }], total: 2 });
  assert.equal(verifyAnswer("They scored 76 out of 100 in Bucket A TR-2 and 147.4 out of 230 in the old offline assessment [E1].", [b]).ok, true);
  assert.equal(verifyAnswer("They scored 76/230 in Bucket A TR-2 [E1].", [b]).ok, false);
});

ok("a role called Application Developer is not an applicant tab", () => {
  assert.equal(isApplicantTab(" AI Application Developer || Batch 1"), false);
  assert.equal(isApplicantTab("Application Support Engineer"), false);
  for (const t of ["Applied Users", "Academy Applied", "Total Applications", "Form Responses 1"]) assert.equal(isApplicantTab(t), true, t);
});

ok("company overview: 'hired' is the selected column, and a wrong first sentence is replaced by one made from the data", () => {
  const b = blk({ tool: "company", title: "Acme: overall (all profiles we sent)", columns: ["profiles_sent", "people", "selected", "rejected", "still_active"], rows: [{ profiles_sent: 33, people: 28, selected: 2, rejected: 20, still_active: 0 }], total: 1 });
  assert.equal(verifyAnswer("We have hired 2 people at Acme out of 33 profiles sent [E1].", [b]).ok, true);
  assert.equal(verifyAnswer("20 were hired out of 33 profiles [E1].", [b]).ok, false);
  assert.equal(overviewLead([b]), "We sent 33 profiles to Acme, 28 different people (some went for more than one role): 2 hired, 20 rejected [E1].");
  const g = new AnswerGate([b], "How is Acme going?", true, overviewLead([b]));
  const shown = g.push("Acme hired 20 people [E1].\n\nIt rejected 20 [E1].\n") + g.end();
  assert.match(shown, /^We sent 33 profiles to Acme, 28 different people \(some went for more than one role\): 2 hired, 20 rejected \[E1\]\./);
});
ok("company overview: in the company's rounds apart from no reply yet, and the people in rounds by name (2026-12-27)", () => {
  const o = blk({ tool: "company", title: "Acme: Academy assessed profiles we sent (company sheets)", columns: ["profiles_sent", "people", "selected", "rejected", "still_active", "in_company_rounds", "sent_no_reply_yet"], rows: [{ profiles_sent: 18, people: 18, selected: 0, rejected: 11, still_active: 7, in_company_rounds: 3, sent_no_reply_yet: 4 }], total: 1 });
  assert.equal(overviewLead([o]), "We sent 18 profiles to Acme: none hired, 11 rejected, 3 in the company's rounds now, 4 sent with no reply yet [E1].");
  const next = blk({ id: "E2", tool: "company", title: "Acme: interviews coming up or waiting for a result", columns: ["name", "uid", "round", "result", "interview_on", "interview_time", "prep"], rows: [{ name: "Zorvik Talmane", uid: "u1", round: "Technical round 2", result: "to_be_scheduled", interview_on: null, interview_time: null, prep: null }, { name: "Quillon Ashbury", uid: "u2", round: "Technical round 1", result: "result_awaited", interview_on: null, interview_time: null, prep: null }], total: 2 });
  const miss = missingFacts("We sent 18 profiles to Acme [E1]. 3 are in the company's rounds [E1].", keyFacts("how is the Acme process going for our people?", [o, next]));
  assert.match(miss, /\*\*In the company's rounds now:\*\* Zorvik Talmane \(Technical round 2, date not fixed yet\); Quillon Ashbury \(Technical round 1, waiting for the result\) \[E2\]\./);
  assert.doesNotMatch(missingFacts("Zorvik Talmane and Quillon Ashbury are in the rounds [E2]. We sent 18 profiles [E1].", keyFacts("how is the Acme process going for our people?", [o, next])), /In the company's rounds now/);
  assert.equal(verifyAnswer(overviewLead([o]), [o]).ok, true);
});

ok("a rate comes with its two numbers, and different people get their own total", () => {
  const c = compileQuery({ entity: "shares", measures: [{ fn: "pct", as: "selection_rate", where: [{ field: "status", op: "eq", value: "selected" }] }] });
  assert.deepEqual(c.columns, ["out_of", "selected", "selection_rate"]);
  const d = compileQuery({ entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people" }], group_by: ["company"] });
  assert.match(d.overallSql ?? "", /^select count\(distinct uid\) as people from shares$/);
  const b = blk({ columns: c.columns, rows: [{ out_of: 985, selected: 16, selection_rate: 1.6 }], total: 1, title: "Selection rate" });
  assert.equal(verifyAnswer("The selection rate is 1.6%, based on 16 selections out of 985 profiles [E1].", [b]).ok, true);
  assert.equal(safeLead([b]), "Selection rate: 1.6% (16 of 985) [E1].");
});

ok("interviews are never called people", () => {
  const b = blk({ columns: ["interviews_rejected", "people_rejected_at_least_once"], rows: [{ interviews_rejected: 86, people_rejected_at_least_once: 54 }], total: 1 });
  assert.equal(verifyAnswer("Companies rejected 86 people [E1].", [b]).ok, false);
  assert.equal(verifyAnswer("Companies rejected 54 people in 86 interviews [E1].", [b]).ok, true);
});

ok("no guessed reasons, and a company's test is not called internal", () => {
  const b = blk({ describe: "REAL company interviews: dates", columns: ["company", "result"], rows: [{ company: "Acme", result: "cleared" }], total: 1 });
  const g = new AnswerGate([b], "why were they rejected at Acme?");
  const shown = g.push("The company did not write down why [E1].\n- Acme let them through the internal online assessment [E1].\n- It is likely that their bar is high.\n") + g.end();
  assert.doesNotMatch(shown, /likely|internal/);
  assert.match(shown, /through the online assessment/);
});

ok("groups can be filtered by their number, and the number of groups is known", () => {
  const c = compileQuery({ entity: "shares", measures: [{ fn: "count_distinct", field: "company", as: "companies" }], group_by: ["name", "uid"], having: [{ by: "companies", op: "gt", value: 1 }] });
  assert.match(c.sql, /group by name, uid having count\(distinct company\) > 1/);
  assert.match(c.countSql ?? "", /count\(\*\)::int as people from \(select 1 from shares group by name, uid having/);
  assert.throws(() => compileQuery({ entity: "shares", measures: [{ fn: "count", as: "n" }], group_by: ["company"], having: [{ by: "nope", op: "gt", value: 1 }] }), DslError);
});

ok("a short list: the number of people in the first sentence is the list's, also in words; empty labels go", () => {
  const b = blk({ columns: ["name", "uid", "company"], rows: ["A", "B", "C"].map((x) => ({ name: x, uid: x, company: "Acme" })), total: 3, people: 3 });
  const g = new AnswerGate([b], "who reached HR?", false, "", 3);
  assert.equal(g.push("Two people reached the HR round [E1].\n"), "");
  assert.equal(g.leadFailed, true);
  const k = new AnswerGate([b], "who reached HR?", false, "", 3);
  const shown = k.push("Three people reached the HR round [E1].\n\n**Details**\n\n**You could ask next**\n- Who is at Acme?\n") + k.end();
  assert.doesNotMatch(shown, /Details/);
});

ok("rejected once: 'Rejected' typed into later columns is no interview, and the profile ended at the first one", () => {
  const f = buildFacts({ shares: [{ id: 1, uid: "u1", sheetId: "s", tab: "T", company: "Acme", role: "R", status: "rejected", rounds: [{ name: "HR Round", value: "Rejected" }, { name: "Assessment Round", value: "Rejected" }], changedAt: 0, outcomeOn: null }], requirements: [], schedule: [], today: "2026-12-13" });
  assert.deepEqual(f.dropStage, [[1, "HR round"]]);
  assert.deepEqual(f.interviews.map((i) => [i.round, i.result]), [["HR round", "rejected"]]);
});

ok("a peak over time is the highest value", () => {
  const b = blk({ columns: ["applied_month", "applications", "hired"], rows: [{ applied_month: "2026-09", applications: 1500, hired: 2 }, { applied_month: "2026-10", applications: 2127, hired: 3 }, { applied_month: "2026-11", applications: 2523, hired: 0 }], total: 3 });
  assert.equal(verifyAnswer("Applications peaked in October 2026 with 2,127 applications [E1].", [b]).ok, false);
  assert.equal(verifyAnswer("Applications peaked in November 2026 with 2,523 applications [E1].", [b]).ok, true);
  assert.equal(verifyAnswer("October had the highest number of hires (3) [E1].", [b]).ok, true);
});

ok("pieces are never counted as people", () => {
  const c = compileQuery({ entity: "skill_match", measures: [{ fn: "count" }], group_by: ["skill"], filters: [{ field: "company", op: "eq", value: "Acme" }] });
  assert.match(c.sql, /count\(distinct uid\) as people/);
  assert.deepEqual(c.additive, []);
});

ok("people out of interviews is caught", () => {
  const b = blk({ columns: ["company", "interviews_rejected", "interviews_with_a_result", "different_people_rejected", "different_people_with_a_result"], rows: [{ company: "Nova AI", interviews_rejected: 17, interviews_with_a_result: 23, different_people_rejected: 16, different_people_with_a_result: 17 }], total: 1 });
  assert.ok(rowsCalledPeople("Nova AI has 17 people rejected out of 23 [E1].", [b]).length);
  assert.equal(rowsCalledPeople("Nova AI has 16 people rejected out of 17 [E1].", [b]).length, 0);
  assert.equal(rowsCalledPeople("16 people were rejected out of 23 interviews [E1].", [b]).length, 0);
  assert.ok(rowsCalledPeople("Coach the 17 people currently in the interview pipeline [E1].", [b]).length);
});

ok("a broken pool read never empties the document store", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => String(i));
  assert.equal(deletable(ids(4), 1400).length, 4);
  assert.equal(deletable(ids(61), 1400).length, 0);
  assert.equal(deletable(ids(12), 100).length, 0);
});

ok("a chart draws the interviews, not the people count beside them", () => {
  const c = chartFor({ title: "Results by round", truncated: false, columns: ["round", "interviews_rejected", "different_people_rejected"], rows: [["Technical round 1", 75, 56], ["Technical round 2", 14, 13], ["HR round", 6, 5]].map(([round, interviews_rejected, different_people_rejected]) => ({ round, interviews_rejected, different_people_rejected })) } as never);
  assert.equal(c?.points[0].value, 75);
});
ok("a round's number is part of its name", () => {
  const b = blk({ columns: ["name", "round", "result"], rows: ["Technical round 1", "Technical round 2", "HR round"].map((round) => ({ name: "Asha Rao", round, result: "cleared" })), total: 3 });
  b.counts = { result: [["cleared", 3, 1]] } as never;
  assert.deepEqual(misboundNumbers("Asha Rao cleared the Technical round 1, Technical round 2, and the HR round [E1].", [b], new Set()), []);
});
ok("people who applied is every applicant", () => {
  compileQuery({ entity: "applications", measures: [{ fn: "count", as: "applications" }, { fn: "count_distinct", field: "uid", as: "people_who_applied" }] }, { "applications.stage": ["Applied"] });
});
ok("still active must match the data", () => {
  const b = blk({ columns: ["profiles_sent", "still_active", "rejected"], rows: [{ profiles_sent: 14, still_active: 0, rejected: 12 }], total: 1 });
  assert.ok(rowsCalledPeople("Out of 14 profiles, 12 were rejected and one is still active for a new role [E1].", [b]).length);
  assert.equal(rowsCalledPeople("12 were rejected and 0 are still active [E1].", [b]).length, 0);
});
ok("the row count of a total is not an answer", () => {
  const b = blk({ columns: ["graduates"], rows: [{ graduates: 243 }], total: 1 });
  assert.equal(verifyAnswer("There is **1** 2026 graduate in the pool [E1].", [b]).ok, false);
  assert.equal(verifyAnswer("There are 243 graduates from 2026 in the pool [E1].", [b]).ok, true);
});
ok("no one applied must match the data", () => {
  const b = blk({ columns: ["people_applied"], rows: [{ people_applied: 2 }], total: 1 });
  const sel = blk({ id: "E2", columns: ["profiles_sent", "selected"], rows: [{ profiles_sent: 22, selected: 0 }], total: 1 });
  const int = blk({ id: "E3", columns: ["people_interviewed"], rows: [{ people_interviewed: 1 }], total: 1 });
  assert.ok(falseNone("No one from our pool applied to Nova AI, and we have not sent any profiles there.", [b]).length);
  assert.equal(falseNone("**No one reached interviews or was selected** at Nova AI [E3].", [int]).length, 1);
  assert.equal(falseNone("No one was selected at Nova AI [E2].", [sel]).length, 0);
  assert.equal(falseNone("No one applied this month [E1].", [b]).length, 0);
});
ok("the facts an answer must not leave out", () => {
  const next = blk({ tool: "company", title: "Nova AI: interviews coming up or waiting for a result", columns: ["name", "uid", "round", "result", "interview_on", "interview_time"], rows: [{ name: "Asha Rao", uid: "u1", round: "Technical round 2", result: "upcoming", interview_on: "2026-12-14", interview_time: "4:30 PM" }, { name: "Ravi Kumar", uid: "u2", round: "Technical round 1", result: "result_awaited", interview_on: "2026-12-11", interview_time: null }], total: 2 });
  const f = keyFacts("what is the interview status at Nova AI", [next]);
  assert.equal(missingFacts("We sent 6 profiles to Nova AI [E1].", f), "**Interview coming up:** Asha Rao, Technical round 2 at Nova AI, 14 Dec 2026, 4:30 PM [E1].");
  assert.equal(missingFacts("Asha Rao has TR2 today [E1].", f), "");
  assert.ok(verifyAnswer(missingFacts("", f), [next]).ok);
  // how it ended
  const end = blk({ tool: "query", describe: "list of interviews where company eq Nova AI and round neq Assignment (REAL company interviews)", columns: ["name", "uid", "round", "result", "share_status"], rows: ["Technical round 1", "HR round"].map((round) => ({ name: "Asha Rao", uid: "u1", round, result: "cleared", share_status: "selected" })), total: 2, people: 1 });
  assert.equal(missingFacts("Asha Rao cleared all rounds [E1].", keyFacts("what happened after that", [end])), "**Asha Rao** was hired by Nova AI [E1].");
  assert.equal(missingFacts("Asha Rao was selected by Nova AI [E1].", keyFacts("what happened after that", [end])), "");
  // a document search names people
  const s = blk({ tool: "search", columns: ["name", "uid", "snippet", "has_keyword"], rows: ["Asha Rao", "Ravi Kumar", "Meera Nair", "Dev Shah"].map((name, i) => ({ name, uid: `u${i}`, snippet: "x", has_keyword: i < 3 })), total: 4, truncated: true });
  assert.equal(missingFacts("The full list is in the table below.", keyFacts("who knows opencv", [s])), "**Closest matches:** Asha Rao, Ravi Kumar and Meera Nair [E1].");
  assert.equal(missingFacts("Asha Rao, Ravi Kumar and Dev Shah built one [E1].", keyFacts("who knows opencv", [s])), "");
  assert.equal(verifyAnswer("I found 4 people with OpenCV experience [E1].", [s]).ok, false);
  // a period: the zeros count too
  const of = (id: string, title: string, rows: Record<string, unknown>[]) => blk({ id, tool: "summary", title, columns: Object.keys(rows[0] ?? {}), rows, total: rows.length });
  const week = [of("E1", "Company interviews from 14 Dec 2026 to 20 Dec 2026", [{ name: "Asha Rao" }, { name: "Ravi Kumar" }]), of("E2", "Results that came in on 14 Dec 2026", []), of("E3", "People hired on 14 Dec 2026", []), of("E4", "Profiles we sent on 14 Dec 2026, by company", [])];
  assert.equal(missingFacts("There are two company interviews. No profiles were sent.", keyFacts("summary of this week", week)), "");
  assert.match(missingFacts("There are two company interviews.", keyFacts("summary of this week", week)), /2 company interviews in the schedule, no profiles sent, no final results and no people hired \[E1, E4, E2, E3\]/);
});
ok("an interview list about one company says how it ended", () => {
  const call = { tool: "query", entity: "interviews", select: ["name", "round", "result"], filters: [{ field: "company", op: "eq", value: "Nova AI" }] } as never as Parameters<typeof withOutcome>[0];
  withOutcome(call);
  assert.ok(call.select?.includes("share_status"));
  const all = { tool: "query", entity: "interviews", select: ["name", "round"], filters: [{ field: "round", op: "eq", value: "HR round" }] } as never as Parameters<typeof withOutcome>[0];
  withOutcome(all);
  assert.equal(all.select?.includes("share_status"), false);
});
ok("people have no gender in an answer", () => {
  assert.equal(noGender("She also cleared the HR round."), "They also cleared the HR round.");
  assert.equal(noGender("He has cleared TR1 and his result is awaited."), "They have cleared TR1 and their result is awaited.");
  assert.equal(noGender("Hershel and Shekhar cleared it."), "Hershel and Shekhar cleared it.");
});
ok("applied = every application, with the people behind it", () => {
  const c = { tool: "query", entity: "applications", measures: [{ fn: "count", as: "applied", where: [{ field: "stage", op: "eq", value: "Applied" }] }], filters: [{ field: "company", op: "eq", value: "Acme" }] } as never as Parameters<typeof applicationCounts>[0];
  applicationCounts(c, "funnel for Acme: how many applied, how many shared");
  const sql = compileQuery(c as never).sql;
  assert.doesNotMatch(sql, /lower\('Applied'\)/);
  assert.match(sql, /count\(distinct uid\).* as different_people_who_applied/);
});
ok("the rate for 8 LPA+ roles is a share of the 8 LPA+ profiles", () => {
  const big = { field: "ctc_min", op: "gte" as const, value: 8 };
  const sel = { field: "status", op: "eq" as const, value: "selected" };
  for (const extra of [[], [{ fn: "count" as const, as: "profiles", where: [big] }], [{ fn: "count" as const, as: "profiles" }]]) {
    const c = compileQuery({ entity: "shares", measures: [...extra, { fn: "pct", as: "selection_rate", where: [big, sel] }] });
    assert.match(c.sql, /where [^()]*ctc_min/);
    assert.equal(c.sql.match(/ctc_min/g)!.length, 1);
  }
  // a share of the rejected at one stage stays what it is
  const d = compileQuery({ entity: "shares", measures: [{ fn: "pct", as: "p", where: [sel, { field: "ctc_min", op: "gte", value: 8 }] }, { fn: "count", as: "rejected", where: [{ field: "status", op: "eq", value: "rejected" }] }] });
  assert.doesNotMatch(d.sql, /from shares where/);
});
ok("the same label in other words, and a short first line for a small table", () => {
  const b = blk({ columns: ["last_round", "rejected"], rows: [{ last_round: "Resume / profile screening", rejected: 700 }, { last_round: "Technical round 1", rejected: 90 }], total: 2 });
  for (const t of ["700 were rejected at resume or profile screening [E1].", "700 were rejected at resume screening and 90 at Technical round 1 [E1]."]) assert.equal(verifyAnswer(t, [b]).ok, true, t);
  assert.equal(verifyAnswer("90 were rejected at resume screening and 700 at Technical round 1 [E1].", [b]).ok, false);
  const m = blk({ title: "Hires by mentor", columns: ["mentor", "hires"], rows: [{ mentor: null, hires: 17 }, { mentor: "Rakesh", hires: 3 }, { mentor: "Faraaz", hires: 2 }], total: 3 });
  const lead = safeLead([m])!;
  assert.match(lead, /Rakesh 3, Faraaz 2 \(not recorded: 17\) \[E1\]/);
  assert.ok(verifyAnswer(lead, [m]).ok);
  const f = keyFacts("which mentor has the most hires", [m]);
  assert.match(missingFacts("Rakesh has the most, 3 hires [E1].", f), /for 17 more, no mentor is recorded/);
  assert.ok(verifyAnswer(missingFacts("Rakesh has the most, 3 hires [E1].", f), [m]).ok);
  assert.equal(missingFacts("Rakesh has the most, 3 hires; 17 have no mentor recorded [E1].", f), "");
});
ok("suggested questions are never shown alone, and a short role list is named in full", () => {
  const b = blk({ columns: ["n"], rows: [{ n: 4 }], total: 1, title: "Profiles" });
  const g = new AnswerGate([b], "how many", true);
  assert.doesNotMatch(g.push("There are 99 [E1].\n\nYou could ask next\n- Who are they?\n") + g.end(), /Who are they/);
  const r = blk({ tool: "query", columns: ["company", "role", "ctc_text"], rows: [{ company: "Acme", role: "SDE 1" }, { company: "Nova AI", role: "AI Engineer" }], total: 2 });
  assert.match(missingFacts("There are 2 roles [E1].", keyFacts("new roles this week", [r])), /Acme\*\*: SDE 1[^]*Nova AI\*\*: AI Engineer/);
  assert.equal(missingFacts("Acme wants an SDE 1 and Nova AI an AI Engineer [E1].", keyFacts("new roles this week", [r])), "");
});
ok("a skill from somebody else's resume is not given to this person", () => {
  const s = blk({ tool: "search", columns: ["name", "uid", "snippet", "has_keyword"], rows: [{ name: "Asha Rao", uid: "u1", snippet: "Deployed with Docker on AWS", has_keyword: true }, { name: "Ravi Kumar", uid: "u2", snippet: "LangGraph agents, Pinecone, Docker", has_keyword: true }], total: 2 });
  assert.deepEqual(notTheirs("- **Asha Rao**: uses Docker with LangGraph and Pinecone [E1].", [s])?.terms, ["LangGraph", "Pinecone"]);
  assert.equal(notTheirs("- **Asha Rao**: deployed with Docker on AWS [E1].", [s]), null);
  assert.equal(notTheirs("Asha Rao uses Docker, Ravi Kumar also uses LangGraph [E1].", [s]), null);
});
ok("the number of companies in a cut list is not the number of rejections", () => {
  const c = compileQuery({ entity: "shares", measures: [{ fn: "count", as: "rejections" }], group_by: ["company"], filters: [{ field: "status", op: "eq", value: "rejected" }] });
  assert.match(c.overallSql ?? "", /^select count\(\*\).* as rejections from shares where/);
  const b = blk({ sql: c.sql, columns: ["company", "rejections"], rows: [{ company: "Acme", rejections: 12 }, { company: "Nova AI", rejections: 11 }], total: 34, truncated: true, totals: { rejections: 131 } });
  assert.match(blockForPrompt(b), /34 is NOT a count of rejections.*[^]*TOTALS over all rows: rejections = 131/);
  assert.equal(groupsCalledRows("The companies rejected 34 profiles in all [E1].", [b]).length, 1);
  assert.equal(groupsCalledRows("34 companies rejected 131 profiles in all [E1].", [b]).length, 0);
  assert.equal(verifyAnswer("34 companies rejected 131 profiles in all, led by Acme with 12 [E1].", [b]).ok, true);
});
ok("names are written as in the data", () => {
  const b = blk({ columns: ["name", "company"], rows: [{ name: "Meenakshi R" }, { name: "Kiran Teja" }, { name: "K. Ravi Kumar" }, { name: "Syed Imran Basha" }], total: 4 });
  assert.equal(rightNames("- **Menakshi R**: Calix, Culture fit round [E1]", [b]), "- **Meenakshi R**: Calix, Culture fit round [E1]");
  for (const t of ["Kiran Teja has Technical round 2.", "Ask Syed Imran Basha and K. Ravi Kumar.", "Calix has a culture fit round.", "Syed Naveed Ahmed is not in it."]) assert.equal(rightNames(t, [b]), t);
});
ok("a question with two halves looks for people who have both", () => {
  const a = { tool: "search", query: "RAG", keywords: ["rag"], doc_type: "resume" };
  const b = { tool: "search", query: "college events", keywords: ["organised", "club"], doc_type: "resume" };
  const p = { intent: "list", calls: [a, b] } as never as Parameters<typeof otherHalf>[0];
  assert.deepEqual(otherHalf(p, p.calls[0], "who has RAG experience and has also organised college events"), ["organised", "club"]);
  assert.equal(otherHalf(p, p.calls[0], "who has RAG experience or organised college events"), undefined);
  assert.equal(looseQuery(["organised", "events", "react", "docker"]), "'organis':* | 'organiz':* | 'event':* | 'react' | 'docker'");
  const s = searchSql({ query: "RAG", keywords: ["rag"], docType: "resume", also: ["organised"] }, null);
  assert.match(s.sql, /d\.uid in \(select d2\.uid/);
  const row = (name: string) => ({ name, uid: name, snippet: "x", has_keyword: true });
  const blocks = [["Asha Rao", "Ravi Kumar"], ["Ravi Kumar", "Meera Nair"]].map((names, i) => blk({ id: `E${i + 1}`, tool: "search", describe: s.describe, columns: ["name", "uid", "snippet", "has_keyword"], rows: names.map(row), total: 2 }));
  assert.equal(missingFacts("Here they are.", keyFacts("who has both", blocks)), "**Closest matches:** Ravi Kumar [E1].");
});
ok("strong people are named, and a mistyped number is put right", () => {
  const b = blk({ sql: "select name from people order by internal_score desc nulls last limit 50", columns: ["name", "uid", "internal_score"], rows: ["Asha Rao", "Ravi Kumar", "Meera Nair"].map((name, i) => ({ name, uid: name, internal_score: 97 - i })), total: 335, people: 335 });
  assert.match(missingFacts("335 people are idle.", keyFacts("which strong people are idle", [b])), /Highest internal scores:\*\* Asha Rao \(97\), Ravi Kumar \(96\) and Meera Nair \(95\)/);
  // ties at the top are named in full, not cut at 6
  const tied = blk({ sql: "select name from people order by internal_score desc nulls last fetch first 5 rows with ties", columns: ["name", "uid", "internal_score"], rows: [["Asha Rao", 98], ["Ravi Kumar", 97], ["Meera Nair", 97], ["Kiran Teja", 97], ["Arun Das", 97], ["Lata Iyer", 97], ["Vijay Pal", 97]].map(([name, sc]) => ({ name, uid: name, internal_score: sc })), total: 7, people: 7 });
  const f = missingFacts("Here they are.", keyFacts("top 5 by internal score", [tied]));
  assert.match(f, /Asha Rao \(98\); 6 people tied at 97: .*Vijay Pal/);
  const g = new AnswerGate([b], "how many are idle");
  assert.equal((g.push("There are 3,35 people idle [E1].\n") + g.end()).trim(), "There are 335 people idle [E1].");
});
ok("a rate brings its two numbers, a person's status the companies", () => {
  const r = blk({ title: "Selection rate", columns: ["out_of", "selected", "selection_rate"], rows: [{ out_of: 985, selected: 16, selection_rate: 1.6 }], total: 1 });
  assert.match(missingFacts("The rate is 1.6% [E1].", keyFacts("selection rate", [r])), /16 of 985/);
  assert.equal(missingFacts("The rate is 1.6%: 16 of 985 [E1].", keyFacts("selection rate", [r])), "");
  const p = blk({ tool: "person", title: "Asha Rao: Companies we sent the profile to, and where it stands now", columns: ["company", "status", "drop_stage"], rows: [{ company: "Acme", status: "rejected", drop_stage: "Online assessment" }, { company: "Nova AI", status: "in_process", drop_stage: null }], total: 2 });
  const f = missingFacts("Asha Rao has no offer yet.", keyFacts("What is the status of Asha Rao?", [p]));
  assert.match(f, /^\*\*Sent to:\*\* Acme \(rejected at Online assessment\), Nova AI \([a-z ]+\) \[E1\]\.$/, f);
  assert.equal(missingFacts("Acme rejected them [E1].", keyFacts("What is the status of Asha Rao?", [p])), "");
});

ok("the paid key: never for the chat, and only for the listed features", () => {
  const keep = { ...process.env };
  delete process.env.CHAT_PAID_KEY;
  delete process.env.GEMINI_PAID_FEATURES;
  assert.deepEqual(["chat", "chat-embed", "domain_screening", "prep_document"].map(paidFeatureAllowed), [false, false, true, true]);
  process.env.GEMINI_PAID_FEATURES = "domain_screening, jd_autofill";
  assert.deepEqual(["chat", "jd_autofill", "domain_screening", "prep_document"].map(paidFeatureAllowed), [false, true, true, false]);
  process.env.GEMINI_PAID_FEATURES = "domain_screening,chat";
  process.env.CHAT_PAID_KEY = "after-free";
  assert.deepEqual(["chat", "chat-embed", "chat-eval-judge"].map(paidFeatureAllowed), [true, false, false]);
  for (const k of ["CHAT_PAID_KEY", "GEMINI_PAID_FEATURES"]) keep[k] === undefined ? delete process.env[k] : (process.env[k] = keep[k]);
});

ok("the chat's rupee cap: free keys first, the paid key under the cap, then free keys only", () => {
  const keep = { ...process.env };
  const names = ["CHAT_PAID_KEY", "GEMINI_PAID_FEATURES", "CHAT_DAILY_INR", "USD_INR", "GEMINI_PAID_DAILY_USD", "DATABASE_URL"];
  const g = globalThis as Record<string, unknown>;
  const saved = [g.__chatPaidSpend, g.__llmMeter];
  g.__chatPaidSpend = g.__llmMeter = undefined;
  for (const k of names) delete process.env[k];
  const ready = { free: true, paid: true };
  const spend = (feature: string, tier: "paid" | "free", usd: number) => recordLlmCall({ provider: "gemini", model: "gemini-3.5-flash-lite", tier, feature, ok: true, usage: { input: (usd / 0.3) * 1e6, cached: 0, output: 0, thinking: 0 } });
  assert.equal(chatKeyPreference(), "free-only"); // switched off unless asked for
  assert.equal(allowance(ready).left, null);
  Object.assign(process.env, { CHAT_PAID_KEY: "after-free", GEMINI_PAID_FEATURES: "domain_screening,chat" });
  void loadChatSpend(); // no database here: starts at 0
  assert.deepEqual([chatCapInr(), usdInr()], [85, 95]);
  assert.equal(chatKeyPreference(), "free-first");
  assert.equal(keyOrder("free-first"), undefined);
  const full = allowance(ready).left!;
  assert.ok(full > 100 && full < 200, String(full));
  spend("domain_screening", "paid", 2); // another feature's money
  spend("chat", "free", 2); // a free call costs nothing
  assert.equal(allowance(ready).left, full);
  spend("chat", "paid", 0.4);
  assert.equal(allowance(ready).spentInr, 38);
  assert.ok(allowance(ready).left! < full);
  spend("chat", "paid", 0.5); // 0.90 of 0.895 dollars
  assert.equal(chatPaidLeft(), 0);
  assert.equal(chatKeyPreference(), "free-only");
  assert.deepEqual([allowance(ready).left, allowance(ready).mode, allowance({ free: false, paid: true }).mode], [0, "free-only", "backup"]);
  process.env.CHAT_DAILY_INR = "0";
  assert.equal(chatKeyPreference(), "free-only");
  [g.__chatPaidSpend, g.__llmMeter] = saved;
  for (const k of names) keep[k] === undefined ? delete process.env[k] : (process.env[k] = keep[k]);
});

ok("messages left: plain words for every state", () => {
  const a = { asked: 12, left: 140, mode: "normal" as const, capInr: 85, spentInr: 3.4 };
  assert.equal(allowanceText(a).text, "12 asked today · about 140 messages left today");
  assert.match(allowanceText(a).title, /₹3\.40 of today's ₹85 used/);
  assert.equal(allowanceText(a, true).text, "about 140 messages left");
  assert.equal(allowanceText({ ...a, left: 1 }, true).text, "about 1 message left");
  assert.match(allowanceText({ ...a, left: 0, mode: "free-only" }).text, /free AI only/);
  assert.match(allowanceText({ ...a, left: 0, mode: "backup" }).text, /backup AI/);
  assert.equal(allowanceText({ ...a, asked: null, left: null }).text, "");
  assert.ok(Math.abs(messageCostUsd([]) - 0.006) < 1e-9);
  assert.ok(messageCostUsd(Array(200).fill(0.002)) < 0.0025);
});

ok("interview questions: later in the week, typos, and the whole pipeline", () => {
  assert.deepEqual(periodOf("any other interviews later in the week", "2026-12-14"), { from: "2026-12-15", to: "2026-12-20", said: "later in the week" });
  assert.equal(periodOf("interviews tommorow", "2026-12-14")?.from, "2026-12-15");
  assert.equal(interviewAsk("can you please cross check again, may be expected or in progress interviews, that might happen next week", "2026-12-13")?.focus, "pipeline");
  assert.equal(interviewAsk("Are there any other interviews scheduled for later in the week?", "2026-12-14")?.from, "2026-12-15");
  const titles = compileTool(interviewQueries("pipeline", { from: "2026-12-21", to: "2026-12-27" })).map((q) => q.title);
  // 2026-12-26: the period's dated rounds first, then the rounds open now and the sheet rows that only look like live interviews
  assert.ok(titles[0].startsWith("Company interview rounds dated from"));
  assert.deepEqual(titles.slice(1), ["Company interview rounds open now (lined up, due or waiting for a result)", "Company interview rounds open now, one by one (with the prep and the sheet's last update)", "Rounds the company has put on hold (paused), by company", "Profiles the company sheet still shows at a round (not all are live interviews), in all, with how many had no update for 30 days or more", "Profiles the company sheet still shows at a round (not all are live interviews), by company"]);
  assert.ok(compileTool(interviewQueries("schedule", { from: "2099-01-01", to: "2099-01-07" })).some((q) => q.title.startsWith("Interviews due")));
});
ok("a company we never sent anyone to says so", () => {
  const o = blk({ tool: "company", title: "FirstClub: overall (all profiles we sent)", columns: ["profiles_sent", "people", "selected"], rows: [{ profiles_sent: 0, people: 0, selected: 0 }], total: 1 });
  const w = blk({ id: "E2", tool: "company", title: "FirstClub: what they asked for", columns: ["role", "state", "ctc_text"], rows: [{ role: "Business Analyst", state: "open", ctc_text: "8-12" }], total: 1 });
  assert.equal(overviewLead([o]), "We have not sent any profile to FirstClub yet [E1].");
  assert.match(missingFacts("Nobody is in process [E1].", keyFacts("anyone in process for FirstClub", [o, w])), /we have not sent anyone to FirstClub; their role: Business Analyst \(open, 8-12 LPA\)/);
});

ok("a count written in the singular binds to its plural column", () => {
  const b = blk({ columns: ["total_interviews", "rejections", "rejection_pct", "different_people_total_interviews", "different_people_rejections"], rows: [{ total_interviews: 205, rejections: 107, rejection_pct: 52.2, different_people_total_interviews: 90, different_people_rejections: 69 }], total: 1 });
  assert.equal(verifyAnswer("107 company interviews ended in a rejection out of 205 total company interviews, involving 69 different people [E1].", [b]).ok, true);
});

ok("what are those companies: the companies of the last answer", () => {
  const st = { people: [], companies: ["Calix"], listedCompanies: ["A.P. Moller", "Zaggle", "Calix"] };
  const p = thoseCompanies("what are thoose companiess..?", st);
  assert.ok(p);
  assert.match(compileQuery((p!.calls[0] as never)).sql, /company[^]*in \(/i);
  assert.equal(thoseCompanies("what are those companies hiring for?", st), null);
  assert.equal(thoseCompanies("what are those companies", { people: [], companies: [] }), null);
});

ok("the plan has no limit the person did not ask for", () => {
  const tr1 = { intent: "aggregate", calls: [{ tool: "interviews", focus: "results", from: "2026-01-01", to: "2026-12-14" }] } as never as Parameters<typeof asAsked>[0];
  assert.equal(asAsked(tr1, "How many people cleared TR1?").plan.calls[0].from, undefined);
  assert.equal(asAsked(tr1, "How many people cleared TR1 this year?").plan.calls[0].from, "2026-01-01");
  const why = { intent: "analysis", calls: [{ tool: "query", title: "Main reasons (8 LPA+)", entity: "reviews", measures: [{ fn: "count", as: "n" }], filters: [{ field: "sent", op: "eq", value: false }, { field: "ctc_min", op: "gte", value: 8 }] }] } as never as Parameters<typeof asAsked>[0];
  const a = asAsked(why, "Why are our candidates not getting shortlisted for jobs?").plan.calls[0];
  assert.deepEqual([a.filters?.length, a.title], [1, "Main reasons"]);
  assert.equal(asAsked(why, "Why are we not shortlisted for 8 LPA jobs?").plan.calls[0].filters?.length, 2);
  assert.equal(asAsked(why, "and why?", "Who was rejected for 8 LPA+ roles?").plan.calls[0].filters?.length, 2);
  const t = { tool: "query", entity: "shares", measures: [{ fn: "count", as: "n" }], group_by: ["status"], order_by: [{ by: "n", dir: "desc" }] } as never as Parameters<typeof roundsAsked>[0];
  roundsAsked(t, "At which round do most share rejections happen?");
  assert.match(compileQuery(t as never).sql, /group by drop_stage/);
  const r = { tool: "query", entity: "requirements", measures: [{ fn: "count", as: "november_openings" }, { fn: "sum", field: "openings", as: "total_openings" }] } as never as Parameters<typeof rolesNotOpenings>[0];
  rolesNotOpenings(r);
  assert.deepEqual(r.measures?.map((m) => m.as), ["november_roles", "total_openings"]);
  const best = bestForRole({ intent: "lookup", calls: [{ tool: "company", name: "Acme" }] } as never, "who are our strongest academy people for the AI Engineer role", ["Acme"]);
  assert.equal(best.calls[0].entity, "job_matches");
});
ok("no made-up rounds, reasons or 'today'", () => {
  const b = blk({ tool: "interviews", columns: ["name", "company", "last_round"], rows: [{ name: "Asha Rao", company: "Acme", last_round: "Technical round 1" }, { name: "Ravi Kumar", company: "Acme", last_round: null }], total: 2, people: 2 });
  assert.equal(withoutWrongRounds("- **Acme**: Asha Rao (TR1), Ravi Kumar (TR1) [E1].", [b]), "- **Acme**: Asha Rao (TR1), Ravi Kumar [E1].");
  const c = blk({ columns: ["company", "cleared"], rows: [{ company: "Acme", cleared: 13 }, { company: "Nova AI", cleared: 4 }], total: 2 });
  const g = new AnswerGate([c], "how many cleared TR2");
  const shown = g.push("Acme has 13 people who cleared TR2 today [E1].\n\n**Why**\n- Companies reject quickly when core skills are weak.\n- The companies did not write down why.\n") + g.end();
  assert.match(shown, /cleared TR2 \[E1\]/);
  assert.doesNotMatch(shown, /core skills/);
  assert.match(shown, /did not write down why/);
});
ok("the facts of a person's interviews and of all interviews", () => {
  const p = blk({ tool: "person", title: "Asha Rao: Company interviews, round by round", columns: ["company", "round", "round_type", "result"], rows: [{ company: "Acme", round: "Technical round 1", round_type: "interview", result: "rejected" }, { company: "Nova AI", round: "HR round", round_type: "interview", result: "cleared" }], total: 2 });
  assert.match(missingFacts("One was cleared at Nova AI [E1].", keyFacts("How did Asha Rao's interviews go?", [p])), /Acme, Technical round 1: rejected; Nova AI, HR round: cleared/);
  const t = blk({ tool: "interviews", title: "All company interviews held", columns: ["interviews_held", "interviews_cleared", "interviews_rejected", "waiting_for_the_result"], rows: [{ interviews_held: 240, interviews_cleared: 98, interviews_rejected: 107, waiting_for_the_result: 7 }], total: 1 });
  const f = missingFacts("TR1 is the hardest round [E1].", keyFacts("how are people doing in interviews?", [t]));
  assert.match(f, /240 company interviews held: 98 cleared, 107 rejected, 7 waiting/);
  assert.ok(verifyAnswer(f, [t]).ok);
});

ok("'sent' is every profile we sent, and a company answer says how many", () => {
  const top = { intent: "list", calls: [{ tool: "query", entity: "shares", measures: [{ fn: "count", as: "profiles_sent" }], group_by: ["company"], filters: [{ field: "status", op: "neq", value: "closed" }] }] } as never as Parameters<typeof asAsked>[0];
  assert.equal(asAsked(top, "Which 3 companies have received the most profiles from us?").plan.calls[0].filters?.length, 0);
  assert.equal(asAsked(top, "Which companies have the most active profiles?").plan.calls[0].filters?.length, 1);
  const c = compileQuery({ entity: "shares", measures: [{ fn: "count", as: "total_shared" }], filters: [{ field: "status", op: "in", values: ["selected", "rejected"] }] });
  assert.deepEqual(c.columns, ["profiles_with_the_statuses_counted_here"]);
  const b = blk({ tool: "company", title: "Acme: overall (all profiles we sent)", columns: ["profiles_sent", "people", "selected", "rejected", "still_active"], rows: [{ profiles_sent: 33, people: 28, selected: 2, rejected: 20, still_active: 0 }], total: 1 });
  assert.match(missingFacts("All roles are closed [E1].", keyFacts("How is Acme going?", [b])), /We sent 33 profiles to Acme, 28 different people \(some went for more than one role\): 2 hired, 20 rejected/);
});

ok("a percentage must come from the data, not from any pair of numbers", () => {
  const b = blk({ sql: "select drop_stage, count(*) from shares group by drop_stage order by 2 desc", columns: ["drop_stage", "total_shares", "rejected", "rejection_pct"], rows: [{ drop_stage: "Resume / profile screening", total_shares: 136, rejected: 136, rejection_pct: 100 }, { drop_stage: "Technical round 1", total_shares: 54, rejected: 54, rejection_pct: 100 }, { drop_stage: null, total_shares: 673, rejected: 0, rejection_pct: 0 }], total: 3, totals: { total_shares: 985, rejected: 312, rejection_pct: 31.7 } });
  assert.equal(verifyAnswer("Academy people are being rejected before any interview for 8 LPA+ roles 68% of the time, and the companies did not write down why [E1].", [b]).ok, false);
  assert.equal(verifyAnswer("44% of the rejections happen at resume screening [E1].", [b]).ok, true);
  assert.equal(verifyAnswer("31.7% of the 985 profiles were rejected [E1].", [b]).ok, true);
});

ok("the hired person is named, a breakdown is complete, roles are not cut to the open ones", () => {
  const p = blk({ tool: "company", title: "Stan: people we sent", columns: ["name", "uid", "role", "status"], rows: [{ name: "Asha Rao", uid: "1", role: "SDE", status: "selected" }, ...Array.from({ length: 8 }, (_, i) => ({ name: `P ${i}`, uid: `p${i}`, role: "SDE", status: "rejected" }))], total: 9, people: 9 });
  assert.equal(missingFacts("One person was hired at Stan [E1].", keyFacts("what happened with stan, did anyone get selected", [p])), "**Asha Rao** was hired by Stan [E1].");
  const m = blk({ sql: "select mentor, count(*) from shares group by mentor order by 2", columns: ["mentor", "people_hired"], rows: [{ mentor: "Rakesh", people_hired: 3 }, { mentor: "Faraaz", people_hired: 2 }, { mentor: null, people_hired: 17 }], total: 3 });
  assert.match(missingFacts("Rakesh has the most, 3 [E1]. For 17 more, no mentor is recorded [E1].", keyFacts("mentor wise how many people got hired", [m])), /In full:\*\* Rakesh 3, Faraaz 2 \[E1\]/);
  const r = { intent: "list", calls: [{ tool: "query", entity: "requirements", select: ["company", "role"], filters: [{ field: "state", op: "eq", value: "open" }, { field: "role", op: "contains", value: "Business Analyst" }] }] } as never as Parameters<typeof asAsked>[0];
  assert.equal(asAsked(r, "which other roles have business analyst requirements").plan.calls[0].filters?.length, 1);
  assert.equal(asAsked(r, "which open roles need a business analyst").plan.calls[0].filters?.length, 2);
});

ok("a list that stopped half-way gets only what is missing, and the top one is said first", () => {
  const rows = [["Acme", "SDE", 10, 12], ["Acme", "QA", 8, 8], ["Nova AI", "AI Engineer", 15, 15]].map(([company, role, ctc_min, ctc_max]) => ({ company, role, ctc_min, ctc_max }));
  const r = blk({ tool: "query", columns: ["company", "role", "ctc_min", "ctc_max"], rows, total: 3 });
  assert.equal(missingFacts("* **Acme**: SDE, 10 to 12 LPA [E1]\n* **Nova AI**: AI Engineer [E1]", keyFacts("open roles", [r])), "* **Acme**: QA, 8 LPA [E1]");
  const m = blk({ sql: "select applied_month, count(*) from applications group by applied_month order by 2", columns: ["applied_month", "applications"], rows: [{ applied_month: "2026-11", applications: 2523 }, { applied_month: "2026-10", applications: 2127 }], total: 2 });
  assert.match(topLine("Which month had the most applications?", [m]), /^Nov 2026 has the most applications: 2,523\. Next: Oct 2026, 2,127 \[E1\]\.$/);
  assert.equal(topLine("applications by month", [m]), "");
  const h = blk({ id: "E4", tool: "interviews", title: "Hired by Stan", describe: "list of shares where company eq Stan", columns: ["name", "uid", "company", "role", "status"], rows: [{ name: "Asha Rao", uid: "1", company: "Stan", role: "SDE", status: "selected" }], total: 1, people: 1 });
  assert.equal(missingFacts("Three rounds were cleared [E1].", keyFacts("what happened after that", [h])), "**Asha Rao** was hired by Stan [E4].");
});

ok("a filter never fights another one", () => {
  const r = { intent: "list", calls: [{ tool: "query", entity: "requirements", select: ["company", "role"], filters: [{ field: "role", op: "contains", value: "Business Analyst" }, { field: "role", op: "neq", value: "Business Analyst" }, { field: "company", op: "neq", value: "Calix" }] }] } as never as Parameters<typeof asAsked>[0];
  assert.deepEqual(asAsked(r, "which other roles have business analyst requirements").plan.calls[0].filters?.map((f) => f.field), ["role", "company"]);
});

ok("one meaning for 'in process' vs 'active', and 30-person list limit matches prompt", () => {
  const inProcTerm = GLOSSARY.find((g) => g.term.includes("in process"));
  const activeTerm = GLOSSARY.find((g) => g.term.startsWith("active"));
  assert.ok(inProcTerm && !/'shared'/.test(inProcTerm.means.split("(")[0]), "in process excludes 'shared'");
  assert.ok(activeTerm && /'shared'/.test(activeTerm.means), "active includes 'shared'");
  const sys = plannerSystem({ enums: {}, counts: {} as never });
  assert.doesNotMatch(sys, /Q: which company has the most profiles still in process\s*\n[^\n]*"shared"/);
  const c1 = { tool: "query" as const, entity: "shares", filters: [{ field: "status" as const, op: "in" as const, values: ["shared", "in_process", "awaiting"] }] };
  inProcess(c1, "which company has the most profiles still in process");
  assert.deepEqual(c1.filters[0].values, ["in_process", "awaiting"]);
  const c2 = { tool: "query" as const, entity: "shares", filters: [{ field: "status" as const, op: "in" as const, values: ["shared", "in_process", "awaiting"] }] };
  inProcess(c2, "which company has the most active profiles");
  assert.deepEqual(c2.filters[0].values, ["shared", "in_process", "awaiting"]);
  assert.match(ANSWER_SYSTEM, /"Who" with 30 or fewer people/);
  assert.doesNotMatch(ANSWER_SYSTEM, /"Who" with 15 or fewer people/);
  assert.ok(wholeList("list", [blk({ columns: ["name", "uid"], rows: Array.from({ length: 25 }, (_, i) => ({ name: `P${i}`, uid: `u${i}` })), total: 25, people: 25 })]));
  assert.equal(wholeList("list", [blk({ columns: ["name", "uid"], rows: Array.from({ length: 31 }, (_, i) => ({ name: `P${i}`, uid: `u${i}` })), total: 31, people: 31 })]), undefined);
});

ok("intents decided by code: resume links, overview, questions that need more", () => {
  const people = [{ uid: "u1", name: "Asha Rao" }, { uid: "u2", name: "Ravi Kumar" }, { uid: "u3", name: "Ravi Kumar Shetty" }];
  const none = { people: [], ambiguousPeople: [], companies: [] };
  const asha = { people: [{ uid: "u1", name: "Asha Rao", score: 1, matched: [] }], ambiguousPeople: [], companies: [] };
  const today = "2026-12-15";
  for (const q of ["give me resume link of Asha Rao", "Asha Rao's resume", "send cv of asha", "resume links of people who applied to Acme this week", "I want resume PDF/Link for some other student -any"]) assert.ok(asksResumeLinks(q), q);
  for (const q of ["whose resume mentions kafka", "how many resumes mention react", "does Asha's resume show React projects in their resume"]) assert.equal(asksResumeLinks(q), false, q);
  assert.ok(asksResumeLinks("Link i meant", "can you give resume for Asha"));
  const p = resumePlan("give me resume link of Asha Rao", asha, today, { people })!;
  assert.equal(p.calls[0].entity, "resumes");
  assert.deepEqual(p.calls[0].filters, [{ field: "uid", op: "eq", value: "u1" }]);
  assert.equal(resumePlan("give me resume links", none, today, { people })!.intent, "clarify");
  const typo = resumePlan("resume link of Asha Rau", none, today, { people })!;
  assert.match(typo.clarify!.question!, /couldn't find "Asha Rau"/);
  assert.deepEqual(typo.clarify!.options, ["Resume links of Asha Rao"]);
  const week = resumePlan("resume links of people who applied to Acme this week", { ...none, companies: ["Acme"] }, today, { people })!;
  assert.deepEqual(week.calls[0].filters?.map((f) => f.field), ["company", "on_date", "via"]);
  assert.equal(week.calls.length, 2, "and the latest ones of any date");
  const follow = resumePlan("Link i meant", none, today, { people }, { question: "can you give resume for Asha Rao", r: asha })!;
  assert.deepEqual(follow.calls[0].filters, [{ field: "uid", op: "eq", value: "u1" }]);
  assert.equal(overviewPlan("what's going on in the academy?", none, today)!.calls[0].tool, "overview");
  assert.equal(overviewPlan("give me an update on placements this week", none, today)!.calls[0].tool, "summary");
  assert.equal(overviewPlan("how many people were hired", none, today), null);
  assert.equal(vaguePlan("any drill downs?", false)!.intent, "clarify");
  assert.deepEqual(vaguePlan("any drill downs?", true)!.clarify!.options![0], "Split that by round");
  assert.equal(vaguePlan("show visualisation", true), null, "after an answer the planner redraws it");
  assert.equal(vaguePlan("how many people were hired", false), null);
  assert.deepEqual(closestNames({ people }, "ravi kumar shety"), ["Ravi Kumar Shetty", "Ravi Kumar"]);
});
ok("people first: profile counts come with different people; overview compiles", () => {
  const c = { tool: "query", entity: "shares", measures: [{ fn: "count", as: "rejections" }], group_by: ["company"], filters: [{ field: "status", op: "eq", value: "rejected" }] } as never as Parameters<typeof withPeople>[0];
  withPeople(c);
  assert.deepEqual(c.measures?.map((m) => m.as), ["rejections", "different_people"]);
  assert.match(compileQuery(c as never).sql, /count\(distinct uid\)/);
  const two = { tool: "query", entity: "shares", measures: [{ fn: "count", as: "profiles_sent" }, { fn: "count", as: "selected", where: [{ field: "status", op: "eq", value: "selected" }] }] } as never as Parameters<typeof withPeople>[0];
  withPeople(two);
  assert.deepEqual(two.measures?.map((m) => m.as), ["profiles_sent", "selected", "people_sent", "people_selected"]);
  compileQuery(two as never);
  assert.equal(compileTool(overviewQueries("2026-12-15")).length, 6);
});
ok("resume links: written by code, safe, never checked as numbers", () => {
  const url = "https://nw-forms-backend-media-static.s3.ap-south-1.amazonaws.com/2026/11/05/abc-123.pdf";
  const b = blk({ title: "Resume links", columns: ["name", "uid", "company", "role", "via", "on_date", "resume_url"], rows: [{ name: "Asha Rao", uid: "u1", company: "Acme", role: "SDE", via: "applied", on_date: "2026-11-05", resume_url: url }, { name: "Asha Rao", uid: "u1", company: "Nova AI", role: "AI", via: "applied", on_date: "2026-11-07", resume_url: url }], total: 2 });
  const add = missingFacts("Asha Rao has 1 resume file, used for 2 applications [E1].", keyFacts("resume of Asha Rao", [b]));
  assert.equal(add, `* Acme, Nova AI; applied 7 Nov 2026: [Open resume](${url}) [E1]`);
  assert.ok(verifyAnswer(`Asha Rao has 1 resume file [E1].\n${add}`, [b]).ok);
  assert.match(blockForPrompt(b), /\(link\)/);
  assert.doesNotMatch(blockForPrompt(b), /amazonaws/);
  assert.ok(safeLink(url));
  for (const bad of ["http://evil.example/x.pdf", "https://evil.example/x.pdf", "javascript:alert(1)"]) assert.equal(safeLink(bad), false, bad);
});
ok("resume links say only what is recorded; one person's hiring-company file comes first, files counted (2026-12-27)", () => {
  const u = (n: number) => `https://nw-forms-backend-media-static.s3.ap-south-1.amazonaws.com/2026/12/0${n}/zt-${n}.pdf`;
  // no via and no company column: no made-up "applied", no "company not recorded", just the link and the date
  const bare = blk({ title: "Resume links", columns: ["name", "uid", "on_date", "resume_url"], rows: [{ name: "Zorvik Talmane", uid: "z1", on_date: "2026-12-02", resume_url: u(1) }], total: 1 });
  assert.equal(missingFacts("", keyFacts("resume of Zorvik Talmane", [bare])), `* 2 Dec 2026: [Open resume](${u(1)}) [E1]`);
  // seven files: the newest five are applications, the file sent to the company that hired them is older
  const rows = [
    ...[9, 8, 7, 6, 5].map((d) => ({ name: "Zorvik Talmane", uid: "z1", company: `Co${d}`, role: "SDE", via: "applied", on_date: `2026-12-0${d}`, resume_url: u(d) })),
    { name: "Zorvik Talmane", uid: "z1", company: "Brellis", role: "SDE", via: "sent_by_us", on_date: "2026-11-02", resume_url: u(2) },
    { name: "Zorvik Talmane", uid: "z1", company: "Quillon", role: "SDE", via: "sent_by_us", on_date: "2026-11-20", resume_url: u(3) },
  ];
  const files = blk({ title: "Resume links", columns: ["name", "uid", "company", "role", "via", "on_date", "resume_url"], rows, total: rows.length });
  const count = blk({ id: "E2", title: "Resume files on record", columns: ["resume_files", "uses", "files_sent_by_us", "latest_on", "hired_at"], rows: [{ resume_files: 7, uses: 7, files_sent_by_us: 2, latest_on: "2026-12-09", hired_at: "Brellis" }], total: 1 });
  const lines = missingFacts("", keyFacts("resume of Zorvik Talmane", [files, count])).split("\n");
  assert.match(lines[0], /^\* Brellis \(SDE\); sent by us 2 Nov 2026: \[Open resume\]/, "the hiring company's file first");
  assert.match(lines[1], /^\* Quillon \(SDE\); sent by us 20 Nov 2026: /, "then the latest file we sent");
  assert.match(lines[2], /^\* Co9 \(SDE\); applied 9 Dec 2026: /);
  assert.equal(lines.length, 6);
  assert.equal(lines[5], "The rest are in the table below (7 different files on record).");
});

ok("a count of people is never called profiles", () => {
  const b = blk({ columns: ["company", "people_sent", "people_rejected"], rows: [{ company: "Acme", people_sent: 19, people_rejected: 12 }], total: 1 });
  const p = blk({ id: "E2", columns: ["people_sent", "profiles_sent", "rejected"], rows: [{ people_sent: 19, profiles_sent: 23, rejected: 13 }], total: 1 });
  assert.equal(verifyAnswer("19 profiles were sent to Acme [E1].", [b]).ok, false);
  assert.equal(verifyAnswer("In all, 19 people were sent (23 profiles) [E2].", [b, p]).ok, true);
});

ok("backup writers: no invented names or claims; rates and 'no profile sent' stay right", () => {
  const b = blk({ title: "TR2 clears by company", columns: ["company", "people_cleared_tr2"], rows: [{ company: "Rapyuta Robotics", people_cleared_tr2: 3 }, { company: "Stan", people_cleared_tr2: 1 }], total: 2 });
  assert.deepEqual(unknownNames("13 people cleared TR2 at Accenture [E1].", [b], "how many people cleared TR2"), ['"Accenture" is not in the data']);
  assert.deepEqual(unknownNames("Rapyuta Robotics has the most, 3 people [E1].", [b]), []);
  const g = new AnswerGate([b], "how many people cleared TR2");
  g.strict = true;
  assert.doesNotMatch(g.push("Rapyuta Robotics has the most, 3 people [E1].\n\n- Infosys has 2 people [E1].\n") + g.end(), /Infosys/);
  const s = blk({ tool: "search", describe: "document search: closest by meaning + exact words (cobol, mainframe)", columns: ["name", "uid", "snippet", "has_keyword"], rows: [{ name: "Asha Rao", uid: "u1", snippet: "Incident management at a bank, DB connectivity", has_keyword: false }], total: 1 });
  assert.deepEqual(notTheirs("- **Asha Rao** worked on COBOL issues at a bank [E1].", [s])?.terms, ["COBOL"]);
  assert.equal(notTheirs("- **Asha Rao**: the resume does not mention COBOL [E1].", [s]), null);
  const r = { tool: "query", entity: "requirements", select: ["company", "role"], filters: [{ field: "state", op: "eq", value: "open" }, { field: "academy_sent", op: "eq", value: 0 }] } as never as Parameters<typeof noProfileSent>[0];
  noProfileSent(r);
  assert.deepEqual(r.filters?.map((f) => f.field), ["state", "academy_sent", "profiles_in_sheet"]);
  const rate = { tool: "query", entity: "shares", measures: [{ fn: "count", as: "shares" }, { fn: "count", as: "selected", where: [{ field: "status", op: "eq", value: "selected" }] }, { fn: "pct", as: "selection_pct", where: [{ field: "status", op: "eq", value: "selected" }] }] } as never as Parameters<typeof withPeople>[0];
  withPeople(rate);
  assert.equal(rate.measures?.length, 3, "a rate stays a share of profiles");
});

ok("nobody found means no near-miss list; 'at which companies' names them", () => {
  const s = blk({ tool: "search", columns: ["name", "uid", "snippet", "has_keyword"], rows: ["Asha Rao", "Ravi Kumar", "Meera Nair"].map((name, i) => ({ name, uid: `u${i}`, snippet: "x", has_keyword: false })), total: 3 });
  assert.equal(missingFacts("No resumes in the data mention COBOL [E1].", keyFacts("does anyone have COBOL experience", [s])), "");
  const c = blk({ sql: "select company, count(distinct uid) from interviews group by company order by 2 desc", columns: ["company", "people_cleared_tr2"], rows: [{ company: "Acme", people_cleared_tr2: 3 }, { company: "Nova AI", people_cleared_tr2: 2 }], total: 2 });
  assert.match(missingFacts("5 people cleared TR2 at 2 companies [E1].", keyFacts("how many people cleared TR2 and at which companies", [c])), /Acme 3, Nova AI 2/);
});

ok("scenarios 15 Dec: my people, what about, whole words, ties, rates, the right column", () => {
  const m = mentorPlan("which of my people have interviews this week", ["Rakesh", "Faraaz"])!;
  assert.equal(m.intent, "clarify");
  assert.deepEqual(m.clarify!.options, ["which of Rakesh's people have interviews this week", "which of Faraaz's people have interviews this week"]);
  assert.deepEqual(mentorPlan("how many students have I not called in the last 30 days", ["Rakesh"])!.clarify!.options, ["how many students has Rakesh not called in the last 30 days"]);
  assert.equal(mentorPlan("which of Rakesh's people have interviews", ["Rakesh"]), null);
  assert.equal(mentorPlan("what should I do today to increase placements", ["Rakesh"]), null);
  assert.equal(vaguePlan("what about last month", false)!.clarify!.options![1], "How many people were hired last month");
  assert.equal(vaguePlan("what about last month", true), null);
  const w = compileQuery({ entity: "people", select: ["name"], filters: [{ field: "college", op: "word", values: ["iit", "indian institute of technology"] }] } as never);
  assert.match(w.sql, /~\* '\\m\(iit\|indian\\s\+institute\\s\+of\\s\+technology\)\\M'/);
  const top = compileQuery({ entity: "people", select: ["name", "internal_score"], order_by: [{ by: "internal_score", dir: "desc" }], limit: 5 } as never);
  assert.match(top.sql, /fetch first 5 rows with ties$/);
  assert.ok(cutByLimit(top.sql, 5));
  const r = blk({ title: "Placement rate", columns: ["pool_people", "people_hired", "placement_pct"], rows: [{ pool_people: 493, people_hired: 23, placement_pct: 4.7 }], total: 1 });
  assert.equal(safeLead([r]), "Placement: 4.7% (23 of 493) [E1].");
  const t = blk({ sql: "select track, count(*) from shares group by track", columns: ["track", "people_sent", "people_hired"], rows: [{ track: "fullstack", people_sent: 90, people_hired: 3 }, { track: "frontend", people_sent: 101, people_hired: 1 }], total: 2 });
  assert.match(missingFacts("Frontend has 101 people sent [E1].", keyFacts("which track gets placed the most", [t])), /Most:\*\* fullstack 3 people hired \(next: frontend, 1\)/i);
});

console.log(`chat selftest: ${n} checks passed`);
