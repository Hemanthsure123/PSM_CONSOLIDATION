/**
 * Self-test for "Ask the pool" V1 (pure parts only: no network, no database, no AI key):
 *   npx tsx scripts/chat-v1-selftest.ts
 * Splitting a question into its asks, the splits of a total (dimensions), the answer written by code (no model), short
 * forms explained once, database codes in plain words, and how the parts of one answer share their evidence ids.
 * Every person and company here is made up.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { analyzeAsks, askKind, perEntity, splitQuestion } from "../src/lib/chat/split";
import { DIM_PREFIX, dimensionFacts, dimensionNote, dimensionsFor, withDimensions } from "../src/lib/chat/dimensions";
import { composeAnswer } from "../src/lib/chat/compose";
import { Explainer, plainCodes, withoutRepeats } from "../src/lib/chat/plain";
import { headline, shiftIds } from "../src/lib/chat/engine";
import { peopleIn, rateOf, type EvidenceBlock } from "../src/lib/chat/evidence";
import type { Plan, PlanCall } from "../src/lib/chat/planner";

let n = 0;
const ok = (name: string, fn: () => void) => {
  fn();
  n++;
  if (process.env.VERBOSE) console.log(`ok ${name}`);
};

// ── splitting a question into its asks ──
ok("different asks are answered one by one", () => {
  const a = analyzeAsks("how many people are in company rounds right now, why do people get rejected the most, and what is a no show?");
  assert.equal(a.mode, "split");
  assert.equal(a.parts.length, 3);
  assert.match(a.parts[2].text, /no show/i);
});
ok("numbered asks are split", () => {
  const a = analyzeAsks("1. how many interviews happened in october 2. who got hired in october");
  assert.ok(a.parts.length >= 2);
});
ok("one ask stays whole", () => {
  assert.equal(analyzeAsks("how many people did we place in october").mode, "single");
  assert.equal(analyzeAsks("compare Nimbus Labs and Orbit Pay on people sent and hired").mode, "single");
});
ok("an ask that points back stays with the one before it", () => {
  const a = analyzeAsks("who got hired in october and which of them are fullstack");
  assert.notEqual(a.mode, "split");
});
ok("abbreviations do not end a sentence", () => {
  const parts = splitQuestion("how many people are in rounds at A.P. Nimbus right now?");
  assert.equal(parts.length, 1);
});
ok("a shared scope goes with every ask", () => {
  const a = analyzeAsks("For 8 LPA+ companies, how many people did we send and why were people rejected?");
  if (a.mode === "split") for (const p of a.parts) assert.match(p.text, /8 LPA/i);
});
ok("kinds of asks", () => {
  assert.equal(askKind("how many people are in the pool"), "count");
  assert.equal(askKind("what does TR1 mean"), "define");
  assert.equal(askKind("why do people get rejected"), "why");
});
ok("tell me about two companies → once per company", () => {
  const parts = perEntity("tell me about Nimbus Labs and Orbit Pay", ["Nimbus Labs", "Orbit Pay"]);
  assert.equal(parts?.length, 2);
  assert.equal(perEntity("compare Nimbus Labs and Orbit Pay", ["Nimbus Labs", "Orbit Pay"]), null);
});

// ── splits of a total ──
const hired: PlanCall = { tool: "query", title: "People hired", entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people_hired" }], filters: [{ field: "status", op: "eq", value: "selected" }] } as unknown as PlanCall;
ok("a total gets two splits by default", () => {
  const d = dimensionsFor(hired, "how many people got hired");
  assert.equal(d.length, 2);
  assert.ok(!d.includes("status"), "the status is fixed by the filter");
});
ok("named splits come first, up to four", () => {
  const d = dimensionsFor(hired, "hires by track, mentor and month");
  assert.deepEqual(d.slice(0, 3), ["track", "mentor", "hired_month"]);
});
ok("a fixed field is never split again", () => {
  const call = { ...hired, filters: [...(hired.filters ?? []), { field: "track", op: "eq", value: "backend" }] } as PlanCall;
  assert.ok(!dimensionsFor(call, "break it down by track").includes("track"));
});
ok("two companies named → one number each", () => {
  const call = { ...hired, filters: [{ field: "company", op: "in", values: ["Nimbus Labs", "Orbit Pay"] }] } as unknown as PlanCall;
  assert.equal(dimensionsFor(call, "how many did we send to Nimbus Labs and Orbit Pay")[0], "company");
});
ok("a rate is not split unless a split is asked for", () => {
  const rate = { ...hired, filters: [], measures: [{ fn: "pct", as: "selection_rate", where: [{ field: "status", op: "eq", value: "selected" }] }] } as unknown as PlanCall;
  assert.equal(withDimensions({ intent: "aggregate", calls: [rate] }, "what is the selection rate overall").calls.length, 1);
  assert.ok(withDimensions({ intent: "aggregate", calls: [rate] }, "what is the selection rate by company").calls.length > 1);
});
ok("one count with a condition is split; a comparison or two numbers are not", () => {
  const eligible = { tool: "query", entity: "people", measures: [{ fn: "count_distinct", field: "uid", as: "total_people" }, { fn: "count_distinct", field: "uid", as: "eligible_people", where: [{ field: "job_eligible", op: "eq", value: true }] }] } as unknown as PlanCall;
  assert.ok(withDimensions({ intent: "aggregate", calls: [eligible] }, "how many people are job eligible").calls.length > 1);
  assert.equal(withDimensions({ intent: "aggregate", calls: [eligible] }, "how many people are job eligible compared with the rest").calls.length, 1);
  assert.equal(withDimensions({ intent: "aggregate", calls: [eligible] }, "how many people are there and how many are job eligible").calls.length, 1);
});
ok("placements by company are ranked by hires, unless sent is asked", () => {
  const sel = [{ field: "status", op: "eq", value: "selected" }];
  const byCo = { tool: "query", entity: "shares", group_by: ["company"], measures: [{ fn: "count_distinct", field: "uid", as: "people_sent" }, { fn: "count_distinct", field: "uid", as: "hired_people", where: sel }], order_by: [{ by: "people_sent", dir: "desc" }], limit: 8 } as unknown as PlanCall;
  const q = withDimensions({ intent: "analysis", calls: [byCo] }, "analyse placements by company");
  assert.equal(q.calls[0].measures?.[0].as, "hired_people");
  assert.equal(q.calls[0].order_by?.[0].by, "hired_people");
  assert.equal(withDimensions({ intent: "analysis", calls: [byCo] }, "profiles sent and hired by company").calls[0].order_by?.[0].by, "people_sent");
});
ok("withDimensions adds split calls, once", () => {
  const p: Plan = { intent: "aggregate", calls: [hired] };
  const q = withDimensions(p, "how many people got hired");
  assert.equal(q.calls.length, 3);
  assert.ok(q.calls.slice(1).every((c) => c.title?.startsWith(DIM_PREFIX) && c.group_by?.length === 1));
  assert.equal(withDimensions(q, "how many people got hired").calls.length, 3, "idempotent");
  assert.equal(withDimensions({ intent: "list", calls: [hired] }, "who got hired").calls.length, 1, "lists keep their shape");
});

const block = (b: Partial<EvidenceBlock>): EvidenceBlock => ({ id: "E1", title: "", describe: "", sql: "", tool: "query", columns: [], rows: [], total: 0, truncated: false, ...b });
const total = block({ id: "E1", title: "People hired", columns: ["people_hired"], rows: [{ people_hired: 9 }], total: 1 });
const byCompany = block({ id: "E2", title: `${DIM_PREFIX}company`, columns: ["company", "people_hired"], rows: [{ company: "Nimbus Labs", people_hired: 5 }, { company: "Orbit Pay", people_hired: 3 }, { company: null, people_hired: 1 }], total: 3 });
ok("a split asked for is added by code when the writer left it out", () => {
  const f = dimensionFacts([total, byCompany], "how many people got hired, by company");
  assert.equal(f.length, 1);
  assert.match(f[0].line, /By company.*Nimbus Labs 5, Orbit Pay 3; not recorded 1 \[E2\]/);
  assert.equal(f[0].said("Nimbus Labs hired 5 and Orbit Pay 3"), true);
  assert.equal(f[0].said("9 people were hired"), false);
  assert.match(dimensionNote([total, byCompany], "hires by company"), /asked for the split in \[E2\]/);
});
ok("a split not asked for: only what stands out (the person sees the chart)", () => {
  const f = dimensionFacts([total, byCompany], "how many people got hired");
  assert.equal(f[0].line, "**By company:** Nimbus Labs leads with 5 (people hired) [E2].");
  assert.equal(f[0].said("most were at Nimbus Labs"), true);
  assert.match(dimensionNote([total, byCompany], "how many people got hired"), /what stands out/);
});
ok("groups named in the question are each given", () => {
  const f = dimensionFacts([total, byCompany], "how many did we send to Nimbus Labs and Orbit Pay");
  assert.match(f[0].line, /Nimbus Labs 5, Orbit Pay 3/);
});
ok("a plan that groups gets the other splits the question names", () => {
  const grouped = { ...hired, filters: [], group_by: ["mentor"] } as unknown as PlanCall;
  const q = withDimensions({ intent: "analysis", calls: [grouped] }, "analyse placements across tracks, mentors, months and companies");
  const added = q.calls.slice(1).map((c) => c.group_by?.[0]);
  assert.deepEqual(added, ["track", "hired_month", "company"]);
  assert.ok(q.calls.find((c) => c.group_by?.[0] === "hired_month")?.filters?.some((f) => (f as { value?: unknown }).value === "selected"), "hires by month count hires only");
  assert.equal(withDimensions({ intent: "analysis", calls: [grouped] }, "placements by mentor").calls.length, 1, "one named split: the plan stands");
});

// ── the answer written by code ──
ok("code writes a complete answer from the rows", () => {
  const facts = dimensionFacts([total, byCompany]);
  const a = composeAnswer("how many people got hired", "aggregate", [total, byCompany], facts);
  assert.match(a, /9/);
  assert.match(a, /Nimbus Labs leads with 5/);
  assert.match(a, /You could ask next/);
  assert.doesNotMatch(a, /people_hired|_/);
});
ok("a year stays a year in a list of groups", () => {
  const byYear = block({ id: "E1", title: "People by graduation year", columns: ["yog", "pool_people"], rows: [{ yog: 2027, pool_people: 198 }, { yog: 2026, pool_people: 1 }], total: 2 });
  const a = composeAnswer("how many people per graduation year", "aggregate", [byYear]);
  assert.match(a, /\* 2027: 198 pool people/);
  assert.doesNotMatch(a, /2,027/);
  assert.match(a, /\* 2026: 1 pool person/);
});
ok("a list names the people", () => {
  const list = block({ id: "E1", title: "People hired in March", columns: ["uid", "name", "company"], rows: [{ uid: "u1", name: "Asha Verma", company: "Nimbus Labs" }, { uid: "u2", name: "Ravi Teja K", company: "Orbit Pay" }], total: 2, people: 2 });
  const a = composeAnswer("who got hired in march", "list", [list]);
  assert.match(a, /\*\*Asha Verma\*\*: Nimbus Labs/);
  assert.match(a, /2 people/);
});
ok("no data → says so plainly", () => {
  assert.match(composeAnswer("x", "aggregate", [block({ error: "failed" })]), /couldn't work this one out/);
});

// ── the answer written by code: people, not rows; under a code-written head, only what the head did not say (2026-12-27) ──
const hires = block({ id: "E3", title: "The people hired, latest first", tool: "sql", columns: ["uid", "name", "company", "hired_month"], rows: [
  { uid: "u1", name: "Zorvik Talmane", company: "Nimbus Labs", hired_month: "2026-12" },
  { uid: "u2", name: "Quillon Arde", company: "Orbit Pay", hired_month: "2026-11" },
  { uid: "u1", name: "Zorvik Talmane", company: "Orbit Pay", hired_month: "2026-09" },
], total: 3 });
ok("a list counts different people and names its rows for what they are", () => {
  assert.equal(peopleIn(hires.rows), 2, "a person hired twice is one person");
  assert.equal(peopleIn([{ name: "Mirel Okafu" }, { name: "mirel okafu " }, { name: "Tavi Brenn" }]), 2, "no uid: by name");
  assert.equal(peopleIn([{ company: "Nimbus Labs", n: 3 }]), undefined, "a table of groups has no people");
  const a = composeAnswer("who got placed", "list", [hires]);
  assert.match(a, /\(2 people, 3 placements\)/);
  assert.doesNotMatch(a, /\b3 people\b/);
  // the same columns on every line, a blank one left out, never another column in its place
  const mixed = block({ id: "E4", title: "The people hired", tool: "sql", columns: ["uid", "name", "company", "role", "track", "mentor", "hired_month"], rows: [
    { uid: "u1", name: "Zorvik Talmane", company: "Nimbus Labs", role: "Analyst", track: null, mentor: null, hired_month: "2026-12" },
    { uid: "u2", name: "Quillon Arde", company: "Orbit Pay", role: "Engineer", track: "Frontend", mentor: "Orrin", hired_month: "2026-11" },
  ], total: 2 });
  const m = composeAnswer("who got placed", "list", [mixed]);
  assert.match(m, /\*\*Zorvik Talmane\*\*: Nimbus Labs, Analyst, Dec 2026 \[E4\]/);
  assert.match(m, /\*\*Quillon Arde\*\*: Orbit Pay, Engineer, Frontend, Orrin, Nov 2026 \[E4\]/);
});
ok("under a code head: no other first line, and nothing the head printed is said again", () => {
  const sum = block({ id: "E1", title: "Placements", columns: ["placements", "people_hired", "companies", "pool_people", "placed_pct_of_pool"], rows: [{ placements: 3, people_hired: 2, companies: 2, pool_people: 40, placed_pct_of_pool: 5 }], total: 1 });
  const rounds = block({ id: "E2", title: "Where profiles were rejected", sql: "select drop_stage, count(*) from shares group by drop_stage", columns: ["round_of_rejection", "rejected_profiles", "people", "pct_of_rejections", "rejected_in_all"], rows: [
    { round_of_rejection: "Resume / profile screening", rejected_profiles: 12, people: 9, pct_of_rejections: 48, rejected_in_all: 25 },
    { round_of_rejection: "Technical round 1", rejected_profiles: 8, people: 7, pct_of_rejections: 32, rejected_in_all: 25 },
    { round_of_rejection: "HR round", rejected_profiles: 5, people: 5, pct_of_rejections: 20, rejected_in_all: 25 },
  ], total: 3 });
  const head = "**2** students hired so far (**3** placements at **2** companies) [E1]. Most were rejected at **résumé / profile screening**: **12** of **25** [E2]. **Zorvik Talmane** was hired 2 times [E3].";
  const a = composeAnswer("how many got placed and where are the rest rejected", "analysis", [sum, rounds, hires], [], head);
  assert.doesNotMatch(a, /Here is what the data shows/);
  assert.match(a, /\*\*Placements:\*\* 40 pool people, 5% placed out of pool \[E1\]/, "only the cells the head did not give; a share keeps its % sign");
  assert.doesNotMatch(a, /Resume \/ profile screening: 12/, "a group the head gave is not listed again");
  assert.match(a, /\* Technical round 1: 8 rejected profiles, 7 people, 32% of rejections \[E2\]/);
  assert.doesNotMatch(a, /25 rejected in all/, "a total the head gave is not said again, nor on every row");
  assert.match(a, /\*\*Quillon Arde\*\*: Orbit Pay/);
  assert.doesNotMatch(a, /\*\*Zorvik Talmane\*\*:/, "a person the head named is not listed again");
  assert.doesNotMatch(a, /\(2 people/, "the head gave the counts");
  // the share of a count the head printed from the same table is not said again; zeros after a row's first number are left out
  const stand = block({ id: "E5", title: "Profiles sent: where they stand now", columns: ["profiles", "people", "hired", "hired_pct", "rejected", "rejected_pct", "on_hold", "on_hold_pct"], rows: [{ profiles: 40, people: 31, hired: 2, hired_pct: 5, rejected: 9, rejected_pct: 22.5, on_hold: 0, on_hold_pct: 0 }], total: 1 });
  const sent = block({ id: "E6", title: "Companies we sent profiles to", sql: "select company, count(*) from shares group by company", columns: ["company", "profiles_sent", "hired", "rejected"], rows: [{ company: "Nimbus Labs", profiles_sent: 7, hired: 0, rejected: 0 }, { company: "Orbit Pay", profiles_sent: 4, hired: 0, rejected: 3 }], total: 2 });
  const s = composeAnswer("where do the profiles sent stand", "analysis", [stand, sent], [], "**40** profiles were sent: **2** hired and **9** rejected [E5].");
  assert.match(s, /\*\*Profiles sent: where they stand now:\*\* 31 people \[E5\]\./);
  assert.doesNotMatch(s, /5% hired|22\.5%/);
  assert.match(s, /\* Nimbus Labs: 7 profiles sent \[E6\]/);
  assert.match(s, /\* Orbit Pay: 4 profiles sent, 3 rejected \[E6\]/);
  assert.doesNotMatch(s, /\b0 hired/);
  // with no head, the zeros stay: the table is the whole answer
  assert.match(composeAnswer("where do the profiles sent go", "aggregate", [sent]), /\* Nimbus Labs: 7 profiles sent, 0 hired, 0 rejected \[E6\]/);
});
ok("a total on every row is said once; the rows left out are not counted; one of a thing is singular", () => {
  const many = block({ id: "E1", title: "Rejections by company", sql: "select company, count(*) from shares group by company", columns: ["company", "rejected", "rejected_in_all"], rows: Array.from({ length: 10 }, (_, i) => ({ company: `Firm ${i + 1}`, rejected: 10 - i, rejected_in_all: 55 })), total: 10 });
  const a = composeAnswer("rejections by company", "aggregate", [many]);
  assert.match(a, /\nIn all: 55 rejected in all \[E1\]\./);
  assert.match(a, /\* Firm 1: 10 rejected \[E1\]/);
  assert.match(a, /…and the rest in the table below/);
  assert.doesNotMatch(a, /\d+ more in the table/);
  const two = block({ id: "E1", title: "Placements by company", sql: "select company, count(*) from shares group by company", columns: ["company", "placements", "people"], rows: [{ company: "Nimbus Labs", placements: 2, people: 2 }, { company: "Orbit Pay", placements: 1, people: 1 }], total: 2 });
  assert.match(composeAnswer("placements by company", "aggregate", [two]), /\* Orbit Pay: 1 placement, 1 person \[E1\]/);
});
ok("a fact the head already gives is not added again", () => {
  const fact = { line: "**Hired:** Zorvik Talmane [E3].", said: (t: string) => t.includes("Zorvik Talmane") };
  const a = composeAnswer("who got hired", "list", [hires], [fact], "**Zorvik Talmane** and Quillon Arde were hired [E3].");
  assert.doesNotMatch(a, /\*\*Hired:\*\*/);
  assert.match(a, /^\*\*You could ask next\*\*/, "the head said it all: only the next questions follow");
});
ok("a rate is shown with the pair it really is", () => {
  const b = block({ id: "E1", title: "Placements", columns: ["placements", "people_hired", "pool_people", "placed_pct_of_pool"], rows: [{ placements: 25, people_hired: 24, pool_people: 500, placed_pct_of_pool: 4.8 }], total: 1 });
  assert.equal(rateOf(b), "Placed of pool: 4.8% (24 of 500) [E1].");
});

// ── plain words ──
ok("codes become plain words, links keep theirs", () => {
  assert.equal(plainCodes("12 are in_process and 3 no_show"), "12 are in company rounds and 3 did not attend");
  assert.equal(plainCodes("see [resume](https://files.example.com/a_b_c.pdf)"), "see [resume](https://files.example.com/a_b_c.pdf)");
  assert.equal(plainCodes("count_distinct uid"), "different user ID");
  // short forms keep their capitals (2026-12-27)
  assert.equal(plainCodes("the avg_role_pay_lpa is 9"), "the average role pay LPA is 9");
  assert.equal(plainCodes("ctc_min and crp_lines"), "CTC from (LPA) and CRP lines");
});
ok("a short form is explained once", () => {
  const e = new Explainer();
  const first = e.apply("8 people cleared TR1 in roles of 8 LPA+.");
  assert.match(first, /TR1 \(the company's first technical interview\)/);
  assert.match(first, /8 LPA\+ \(lakh rupees a year\)/);
  assert.equal(e.apply("Then TR1 again."), "Then TR1 again.");
  assert.equal(new Explainer().apply("TR1 (the first technical round) went well."), "TR1 (the first technical round) went well.");
  assert.equal(new Explainer().apply("Role pay (17-20 CTC) is good."), "Role pay (17-20 CTC) is good.");
});

ok("a later part does not explain a short form again", () => {
  const above = "LPA means lakhs per annum, the yearly pay of a role.";
  assert.equal(withoutRepeats("16 hires are in 8 LPA+ (lakh rupees a year) roles.", above), "16 hires are in 8 LPA+ roles.");
  assert.equal(withoutRepeats("Cleared TR1 (the company's first technical interview).", above), "Cleared TR1 (the company's first technical interview).");
});

// ── parts of one answer ──
ok("a part's evidence ids move past the parts before it", () => {
  assert.equal(shiftIds("9 hired [E1]; by company [E2, E3].", 4), "9 hired [E5]; by company [E6, E7].");
  assert.equal(shiftIds("[Open resume](https://x.example/E1)", 4), "[Open resume](https://x.example/E1)");
  assert.equal(shiftIds("[E1]", 0), "[E1]");
});
ok("a part as its heading", () => {
  assert.equal(headline("how many are in the pool"), "How many are in the pool?");
  assert.equal(headline("tell me about Nimbus Labs?"), "Tell me about Nimbus Labs");
});

console.log(`chat V1 selftest: ${n} checks passed`);
