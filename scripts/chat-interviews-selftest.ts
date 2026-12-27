/**
 * Self-test for the "Ask the pool" interview, round and person answers of 2026-12-26 (pure parts only: no network, no database,
 * no AI key):
 *   npx tsx scripts/chat-interviews-selftest.ts
 * What went wrong in the app: the rounds "in progress" were read from stale sheet rows, a schedule that names the sheet's rounds
 * differently made extra cleared rounds, no plan answered "which rounds do we clear least" or "how many cleared TR1 in
 * December", person answers had no summary line, and a wrong guess ("i guess X is not hired") was answered "Yes".
 * Every person and company here is made up.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { buildFacts, type FactSchedule, type FactShare } from "../src/lib/chat/facts";
import { verifyAnswer } from "../src/lib/chat/verify";
import type { EvidenceBlock } from "../src/lib/chat/evidence";
import { fastPath, interviewAsk, personClaim } from "../src/lib/chat/router";
import { asksRounds, personWhyPlan, recipeHead, recipePlan, roundsPlan } from "../src/lib/chat/recipes";
import { buildIndex, findPeople, type Resolution } from "../src/lib/chat/resolver";
import { personQueries, undatedQuery } from "../src/lib/chat/tools";
import { AnswerGate } from "../src/lib/chat/gate";

let n = 0;
const ok = (name: string, fn: () => void) => {
  fn();
  n++;
  if (process.env.VERBOSE) console.log(`ok ${name}`);
};
const TODAY = "2026-12-26";
const block = (id: string, columns: string[], rows: Array<Record<string, unknown>>, o: Partial<EvidenceBlock> = {}): EvidenceBlock => ({ id, title: id, describe: "", sql: "", tool: "sql", columns, rows, total: rows.length, truncated: false, ...o });

// ── the number check: openings and roles under their other names ──
ok("a number next to positions / vacancies is an openings count; next to JDs a roles count", () => {
  const roles = block("E1", ["open_roles", "openings_in_open_roles", "companies_hiring_now"], [{ open_roles: 35, openings_in_open_roles: 190, companies_hiring_now: 21 }]);
  assert.equal(verifyAnswer("There are 35 available positions right now [E1].", [roles]).misbound.length, 1, "35 is the roles count, not openings");
  assert.deepEqual(verifyAnswer("There are 190 available positions right now [E1].", [roles]).misbound, []);
  assert.deepEqual(verifyAnswer("There are 35 open JDs right now [E1].", [roles]).misbound, []);
  assert.equal(verifyAnswer("190 vacancies are open in 35 roles [E1].", [roles]).misbound.length, 0);
});

// ── schedule rows under other round names (fix 17) ──
const share = (o: Partial<FactShare>): FactShare => ({ id: 1, uid: "u1", sheetId: "s1", tab: "SDE", company: "Brellis", role: "SDE", status: "selected", rounds: [], changedAt: 0, outcomeOn: null, ...o });
const slot = (o: Partial<FactSchedule>): FactSchedule => ({ uid: "u1", company: "Brellis", jobId: "", round: "TR1", entryDay: "2026-09-01", day: "2026-09-22", time: "10:00 AM", state: "completed", prep: "done", prepBy: "Orrin", ...o });
ok("a schedule that names the sheet's rounds differently adds no cleared rounds once the sheet has decided them", () => {
  const rounds = [
    { name: "TR Round 1", value: "Selected" },
    { name: "TR Round 2", value: "Selected" },
    { name: "Managerial Round", value: "Selected" },
    { name: "HR Round", value: "Selected" },
  ];
  const sched = [slot({ round: "Offline drive", day: "2026-09-22" }), slot({ round: "TR3", day: "2026-09-25" }), slot({ round: "TR4", day: "2026-09-29" })];
  const f = buildFacts({ shares: [share({ rounds })], requirements: [], schedule: sched, today: TODAY }).interviews;
  assert.deepEqual(
    f.map((r) => [r.round, r.result, r.on]),
    [
      ["Technical round 1", "cleared", "2026-09-22"],
      ["Technical round 2", "cleared", "2026-09-25"],
      ["Managerial round", "cleared", "2026-09-29"],
      ["HR round", "cleared", null],
    ],
    "4 cleared rounds, the schedule's days given to the sheet's rounds in order",
  );
  // the sheet has nothing decided yet: the schedule's round is a real one and stays
  const open = buildFacts({ shares: [share({ status: "in_process", rounds: [] })], requirements: [], schedule: [slot({ round: "Offline drive" })], today: TODAY }).interviews;
  assert.deepEqual(open.map((r) => r.round), ["Offline drive"]);
  // a later round the sheet has not reached yet still counts
  const next = buildFacts({ shares: [share({ status: "in_process", rounds: [{ name: "TR Round 1", value: "Selected" }] })], requirements: [], schedule: [slot({ round: "TR2", day: "2026-12-20" })], today: TODAY }).interviews;
  assert.deepEqual(next.map((r) => [r.round, r.result]), [["Technical round 1", "cleared"], ["Technical round 2", "result_awaited"]]);
});

// ── attendance, a hired person's final written as a time, a later round after a rejection (2026-12-27) ──
ok("drive attendance is not a round: the same rounds and the same TR1 day for a hired and a rejected person", () => {
  const drive = slot({ round: "Offline drive", day: "2026-11-23" });
  const hired = buildFacts({
    shares: [share({ rounds: [{ name: "Offline Drive Status", value: "Attended" }, { name: "TR Round 1", value: "Selected" }, { name: "HR Round", value: "Selected" }] })],
    requirements: [], schedule: [drive], today: TODAY,
  }).interviews;
  assert.deepEqual(hired.map((r) => [r.round, r.result, r.on]), [["Technical round 1", "cleared", "2026-11-23"], ["HR round", "cleared", null]], "2 cleared rounds, not 3");
  const lost = buildFacts({
    shares: [share({ status: "rejected", rounds: [{ name: "Offline Drive Status", value: "Attended" }, { name: "TR Round 1", value: "Selected" }, { name: "HR Round", value: "Rejected" }] })],
    requirements: [], schedule: [drive], today: TODAY,
  }).interviews;
  assert.deepEqual(lost.map((r) => [r.round, r.result, r.on]), [["Technical round 1", "cleared", "2026-11-23"], ["HR round", "rejected", null]]);
  // "Interview status: Done" next to the TR1 result is the same interview, not a second one
  const done = buildFacts({ shares: [share({ rounds: [{ name: "Interview status", value: "Done" }, { name: "TR Round 1", value: "Selected" }] })], requirements: [], schedule: [], today: TODAY }).interviews;
  assert.deepEqual(done.map((r) => r.round), ["Technical round 1"]);
  // a decision written in a status column still counts
  const said = buildFacts({ shares: [share({ status: "rejected", rounds: [{ name: "Assessment Status", value: "Rejected" }] })], requirements: [], schedule: [], today: TODAY }).interviews;
  assert.deepEqual(said.map((r) => [r.round, r.result]), [["Online assessment", "rejected"]]);
});
ok("a hired person's last round written as a time counts as cleared, on the day the schedule gives it under another name", () => {
  const rounds = [{ name: "Assignment Round", value: "Selected" }, { name: "TR Round 1", value: "Selected" }, { name: "Final Round", value: "today 7PM" }];
  const sched = [slot({ round: "TR1", day: "2026-08-13", state: "selected" }), slot({ round: "TR2", day: "2026-08-18", state: "selected" })];
  const f = buildFacts({ shares: [share({ rounds })], requirements: [], schedule: sched, today: TODAY }).interviews;
  assert.deepEqual(
    f.map((r) => [r.round, r.result, r.on]),
    [["Assignment", "cleared", null], ["Technical round 1", "cleared", "2026-08-13"], ["Final round", "cleared", "2026-08-18"]],
    "the final is kept and the schedule's TR2 is that final, not one more round",
  );
  // no schedule row: the final still counts, undated
  const bare = buildFacts({ shares: [share({ rounds })], requirements: [], schedule: [], today: TODAY }).interviews;
  assert.deepEqual(bare.map((r) => [r.round, r.result]), [["Assignment", "cleared"], ["Technical round 1", "cleared"], ["Final round", "cleared"]]);
  // not hired: a time is not a result
  const open = buildFacts({ shares: [share({ status: "in_process", rounds })], requirements: [], schedule: [], today: TODAY }).interviews;
  assert.deepEqual(open.map((r) => r.round), ["Assignment", "Technical round 1"]);
  // a cell that says nothing ("Yes - Available") is never a round, hired or not
  const avail = buildFacts({ shares: [share({ rounds: [{ name: "TR Round 1", value: "Selected" }, { name: "Final Round", value: "Yes - Available" }] })], requirements: [], schedule: [], today: TODAY }).interviews;
  assert.deepEqual(avail.map((r) => r.round), ["Technical round 1"]);
});
ok("a rejection typed after an earlier one is a copy, unless the schedule dates that round", () => {
  const rounds = [{ name: "TR Round 1", value: "Selected" }, { name: "Assignment Round", value: "Rejected" }, { name: "TR Round 2", value: "Rejected" }];
  const held = buildFacts({ shares: [share({ status: "rejected", rounds })], requirements: [], schedule: [slot({ round: "TR2", day: "2026-10-06", state: "scheduled" })], today: TODAY });
  assert.deepEqual(held.interviews.map((r) => [r.round, r.result, r.on]), [["Assignment", "rejected", null], ["Technical round 1", "cleared", null], ["Technical round 2", "rejected", "2026-10-06"]]);
  assert.deepEqual(held.dropStage, [[1, "Technical round 2"]], "it ended at TR2");
  const copy = buildFacts({ shares: [share({ status: "rejected", rounds })], requirements: [], schedule: [], today: TODAY });
  assert.deepEqual(copy.interviews.map((r) => r.round), ["Assignment", "Technical round 1"], "no schedule row: the TR2 cell is a copy");
});

// ── routing: open rounds, a period's schedule, one person (fixes 16 and 20) ──
const none: Resolution = { people: [], ambiguousPeople: [], companies: [] };
const one: Resolution = { people: [{ uid: "u1", name: "Zorvik Talmane", score: 2, matched: ["zorvik", "talmane"], exact: true } as Resolution["people"][number]], ambiguousPeople: [], companies: [] };
const T = "2026-12-27";
ok("the open interview rounds, the waiting ones and the due ones get the code-written plan", () => {
  assert.equal(interviewAsk("who is waiting for company results?", T)?.focus, "awaiting");
  assert.equal(interviewAsk("which candidates are waiting for company interview results", T)?.focus, "awaiting");
  // the company's answer still to come, in other words: waiting, not the whole pipeline
  assert.equal(interviewAsk("which interviews are pending a company decision?", T)?.focus, "awaiting");
  assert.equal(interviewAsk("results awaited from companies", T)?.focus, "awaiting");
  assert.equal(interviewAsk("any interviews where the company decision is pending?", T)?.focus, "awaiting");
  assert.equal(interviewAsk("which interviews are pending?", T)?.focus, "pipeline");
  assert.deepEqual(interviewAsk("which candidates have an interview due but no date fixed?", T), { focus: "upcoming", count: false, from: undefined, to: undefined, ask: "due" });
  assert.equal(interviewAsk("which interviews don't have a date yet", T)?.ask, "due");
  assert.equal(interviewAsk("who is waiting for results", T), null, "no company and no interview: could be our own exams");
  const p = fastPath("which interviews are in progress and what should we do for them?", none, T)!;
  assert.equal(p.recipe, "interview-pipeline");
  assert.equal(p.meta?.ask, "pipeline");
  assert.equal(p.calls[0].tool, "interviews");
  assert.equal(fastPath("who is waiting for company results?", none, T)?.meta?.ask, "awaiting");
  assert.equal(fastPath("which candidates have an interview due but no date fixed?", none, T)?.meta?.ask, "due");
  // a month typed loosely still gives the pipeline that month's dated rounds
  const m = fastPath("go with only decemeber data, and also let me know interviews in progress", none, T)!;
  assert.equal(m.recipe, "interview-pipeline");
  assert.deepEqual([(m.calls[0] as { from?: string }).from, (m.calls[0] as { to?: string }).to, m.meta?.during], ["2026-12-01", "2026-12-31", "in December 2026"]);
  const s = fastPath("how many interviews are scheduled this week?", none, T)!;
  assert.equal(s.recipe, "interview-schedule");
  assert.equal(s.meta?.during, "this week (21-27 December 2026)");
  assert.ok(s.assume && !/\.\s+\S/.test(s.assume.replace(/\.$/, "")), "one sentence");
});
ok("one person's record: guesses, yes/no, counts and before-the-hire go to the person plan", () => {
  assert.equal(personClaim("i guess zorvik is not hired...?"), "not-hired");
  // typed without the apostrophe, with "get" (2026-12-27)
  assert.equal(personClaim("zorvik didnt get selected i think..?"), "not-hired");
  assert.equal(personClaim("quillon did not get the offer right?"), "not-hired");
  assert.equal(personClaim("zorvik got placed right?"), "hired");
  assert.equal(personClaim("Zorvik Talmane was hired at Brellis"), "hired");
  assert.equal(personClaim("is Zorvik hired?"), "");
  assert.equal(personClaim("why was zorvik not hired"), "");
  const y = fastPath("is Zorvik Talmane hired?", one, T)!;
  assert.equal(y.recipe, "person");
  assert.equal(y.meta?.yesno, true);
  assert.ok(y.calls.some((c) => c.tool === "sql" && /status = 'selected'/.test(String((c as { sql?: string }).sql))), "who else that company hired");
  assert.equal(fastPath("i guess zorvik is not hired...?", one, T)?.meta?.claim, "not-hired");
  const b = fastPath("how many interviews did Zorvik Talmane clear before getting hired?", one, T)!;
  assert.deepEqual([b.recipe, b.meta?.focus, b.meta?.before], ["person", "interviews", true]);
  const w = fastPath("which companies has Zorvik Talmane been sent to and what happened?", one, T)!;
  assert.deepEqual([w.recipe, w.meta?.focus], ["person", "record"]);
  assert.equal(w.calls.length, 1, "no hire question: no extra block");
  // "where does X stand with all the companies?": the person's record, not the planner ("all the" read as a list) (2026-12-27)
  assert.deepEqual([fastPath("where does Zorvik Talmane stand with all the companies?", one, T)?.recipe, fastPath("where does Zorvik Talmane stand with all the companies?", one, T)?.meta?.focus], ["person", "record"]);
  assert.equal(fastPath("zorvik didnt get selected i think..?", one, T)?.meta?.claim, "not-hired");
  // where their profiles stand reads the record only; "tell me about" keeps everything (efficiency: at most 10 blocks)
  assert.equal(y.meta?.focus, "record");
  assert.ok(personQueries("u1", "record").length + 1 <= 10);
  assert.equal(fastPath("tell me about Zorvik Talmane", one, T)?.meta?.focus, "overview");
  assert.equal(fastPath("tell me about Zorvik Talmane's status with companies", one, T)?.meta?.focus, "overview");
  assert.equal(fastPath("Zorvik Talmane update", one, T)?.meta?.focus, "overview");
});
ok("a long name one letter off names the one person only in a question about their outcome", () => {
  const idx = buildIndex({ people: [{ uid: "u1", name: "Zorvikandar Talmane" }, { uid: "u2", name: "Ratesh Quillon" }], companies: ["Brellis"] });
  assert.deepEqual(findPeople(idx, "i guess zorvikander is not hired...?").people.map((p) => p.uid), ["u1"]);
  assert.deepEqual(findPeople(idx, "zorvikander and the data team").people, [], "no outcome word: a near word never names anyone on its own");
  assert.deepEqual(findPeople(idx, "which candidates have high selection rates").people, []);
});

// ── the code-written first lines, checked by the number check ──
const head = (recipe: string, meta: Record<string, unknown>, blocks: EvidenceBlock[]) => recipeHead({ recipe, meta }, blocks) ?? "";
const OPEN_COLS = ["open_interview_rounds", "people_in_open_rounds", "companies_with_open_rounds", "with_a_date_coming_up", "people_with_a_date_coming_up", "companies_with_a_date_coming_up", "due_no_date_yet", "people_due_no_date_yet", "companies_due_no_date_yet", "waiting_for_the_result", "people_waiting_for_the_result", "companies_waiting_for_the_result", "paused_by_the_company"];
const openRow = (o: number[]) => Object.fromEntries(OPEN_COLS.map((c, i) => [c, o[i]]));
const listCols = ["name", "uid", "company", "role", "round", "result", "interview_on", "interview_time", "last_update_on", "prep", "mentor"];
ok("open rounds: counted first, then each round with what to do; zero is said as a number", () => {
  const open = block("E1", OPEN_COLS, [openRow([3, 3, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0])], { tool: "interviews" });
  const list = block("E2", listCols, [
    { name: "Zorvik Talmane", uid: "u1", company: "Brellis", role: "SDE", round: "Technical round 1", result: "result_awaited", interview_on: "2026-12-20", interview_time: null, last_update_on: "2026-12-19", prep: "done", mentor: "Orrin" },
    { name: "Quillon Arvane", uid: "u2", company: "Vantor", role: "QA", round: "Technical round 2", result: "to_be_scheduled", interview_on: null, interview_time: null, last_update_on: "2026-12-10", prep: "no_response", mentor: "Orrin" },
    { name: "Kestra Valen", uid: "u3", company: "Brellis", role: "SDE", round: "HR round", result: "upcoming", interview_on: "2026-12-29", interview_time: "11:00 AM", last_update_on: "2026-12-22", prep: "pending", mentor: "Orrin" },
  ], { tool: "interviews" });
  const h = head("interview-pipeline", { ask: "pipeline" }, [open, list]);
  assert.match(h, /^\*\*3\*\* company interview rounds are in progress now, for \*\*3\*\* people at \*\*2\*\* companies: \*\*1\*\* with a date coming up, \*\*1\*\* waiting for the company's result and \*\*1\*\* due with no date fixed yet \[E1\]\./);
  assert.match(h, /Do: chase Brellis for the result/);
  assert.match(h, /Do: reach Quillon Arvane first/);
  assert.match(h, /HR round at Brellis on 29 Dec 2026 at 11:00 AM\. Do: give the prep/);
  assert.ok(verifyAnswer(h, [open, list]).ok, JSON.stringify(verifyAnswer(h, [open, list])));
  const zero = head("interview-pipeline", { ask: "pipeline" }, [block("E1", OPEN_COLS, [openRow([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])])]);
  assert.match(zero, /^\*\*0\*\* company interview rounds are in progress now/);
  assert.doesNotMatch(zero, /no interviews? (are |is )?in progress/i);
  const waiting = block("E2", ["name", "uid", "company", "round", "interview_on", "last_update_on", "mentor"], [{ name: "Zorvik Talmane", uid: "u1", company: "Brellis", round: "Technical round 1", interview_on: "2026-12-20", last_update_on: "2026-12-19", mentor: "Orrin" }]);
  const w = head("interview-pipeline", { ask: "awaiting" }, [open, waiting]);
  assert.match(w, /^\*\*1\*\* person is waiting for a company's result, on \*\*1\*\* company interview round at \*\*1\*\* company \[E1\]\./);
  assert.ok(verifyAnswer(w, [open, waiting]).ok);
});
ok("a week's schedule: the dated rounds, who, and what is open after it; the day range is a date, not a count", () => {
  const cols = ["rounds_in_the_period", "people_in_the_period", "companies_in_the_period", "cleared_in_the_period", "rejected_in_the_period", "waiting_for_a_result_in_the_period", "still_to_come_in_the_period", "with_a_date_after_the_period", "due_no_date_yet"];
  const c = block("E1", cols, [Object.fromEntries(cols.map((k, i) => [k, [2, 1, 1, 1, 1, 0, 0, 0, 4][i]]))], { tool: "interviews" });
  const l = block("E2", ["name", "uid", "company", "round", "interview_on", "interview_time", "result", "prep", "mentor"], [
    { name: "Kestra Valen", uid: "u3", company: "Vantor", round: "Technical round 1", interview_on: "2026-12-21", interview_time: "4:00 PM", result: "cleared", prep: "done", mentor: "Orrin" },
    { name: "Kestra Valen", uid: "u3", company: "Vantor", round: "Technical round 2", interview_on: "2026-12-21", interview_time: "6:00 PM", result: "rejected", prep: "done", mentor: "Orrin" },
  ], { tool: "interviews" });
  const h = head("interview-schedule", { during: "this week (21-27 December 2026)" }, [c, l]);
  assert.match(h, /^\*\*2\*\* company interview rounds are dated this week \(21-27 December 2026\), for \*\*1\*\* person at \*\*1\*\* company: \*\*1\*\* cleared and \*\*1\*\* rejected \[E1\]\./);
  assert.match(h, /\*\*0\*\* more have a date after that, and \*\*4\*\* are due with no date fixed yet/);
  assert.ok(verifyAnswer(h, [c, l]).ok, JSON.stringify(verifyAnswer(h, [c, l])));
});
ok("rounds held in a period: only those that took place lead; every dated round is said after, cancelled ones never called held", () => {
  const cols = ["rounds_in_the_period", "people_in_the_period", "companies_in_the_period", "held_in_the_period", "people_held_in_the_period", "companies_held_in_the_period", "held_no_result_recorded_in_the_period", "cleared_in_the_period", "rejected_in_the_period", "waiting_for_a_result_in_the_period", "still_to_come_in_the_period", "with_a_date_after_the_period", "due_no_date_yet"];
  const c = block("E1", cols, [Object.fromEntries(cols.map((k, i) => [k, [8, 5, 4, 6, 4, 3, 1, 2, 2, 1, 0, 0, 3][i]]))], { tool: "interviews" });
  const h = head("interview-schedule", { during: "in November 2026", held: true }, [c]);
  // cleared + rejected + waiting + no result recorded = the held count, so no gap is left unexplained
  assert.match(h, /^\*\*6\*\* company interview rounds were held in November 2026, for \*\*4\*\* people at \*\*3\*\* companies: \*\*2\*\* cleared, \*\*2\*\* rejected, \*\*1\*\* waiting for a result and \*\*1\*\* with no result recorded \[E1\]\./);
  assert.match(h, /8 rounds in all are dated in that period, counting those cancelled, not attended or still to come \[E1\]/);
  assert.ok(verifyAnswer(h, [c]).ok, JSON.stringify(verifyAnswer(h, [c])));
  // without the held flag the same block keeps the dated-rounds head
  assert.match(head("interview-schedule", { during: "in November 2026" }, [c]), /^\*\*8\*\* company interview rounds are dated in November 2026/);
  // every dated round held: no second count; none dated: the first line only
  const one = block("E1", cols, [Object.fromEntries(cols.map((k, i) => [k, [1, 1, 1, 1, 1, 1, 0, 1, 0, 0, 0, 0, 0][i]]))], { tool: "interviews" });
  const o = head("interview-schedule", { during: "last week", held: true }, [one]);
  assert.match(o, /^\*\*1\*\* company interview round was held last week, for \*\*1\*\* person at \*\*1\*\* company: \*\*1\*\* cleared \[E1\]\.\n\nA round counts as held when it took place, whatever came of it; none dated in that period was cancelled, missed or still to come \[E1\]\.$/);
  const none = block("E1", cols, [Object.fromEntries(cols.map((k) => [k, 0]))], { tool: "interviews" });
  assert.equal(head("interview-schedule", { during: "yesterday", held: true }, [none]), "**0** company interview rounds were held yesterday [E1].");
});
const REC = ["profiles_sent", "companies", "hired", "companies_that_hired_them", "rejected", "in_company_rounds", "sent_no_reply_yet", "on_hold", "on_hold_companies", "closed_before_a_result", "no_show"];
const SHARE_COLS = ["company", "role", "status", "drop_stage", "shared_on", "last_update_on", "outcome_on", "hired_month", "ctc_min", "ctc_max"];
ok("a person not hired: never 'Yes' to a wrong guess; the record and each company by outcome and stage", () => {
  const rec = block("E1", REC, [Object.fromEntries(REC.map((k, i) => [k, [5, 4, 0, 0, 3, 0, 1, 1, 1, 0, 0][i]]))], { tool: "person" });
  const st = block("E2", ["status", "profiles", "companies"], [{ status: "rejected", profiles: 3, companies: 2 }, { status: "on_hold", profiles: 1, companies: 1 }, { status: "shared", profiles: 1, companies: 1 }], { tool: "person" });
  const by = block("E3", ["status", "drop_stage", "company", "profiles", "first_sent_on", "last_sheet_update"], [
    { status: "rejected", drop_stage: "Technical round 1", company: "Brellis", profiles: 1, first_sent_on: "2026-10-01", last_sheet_update: "2026-12-01" },
    { status: "rejected", drop_stage: "Assignment", company: "Quillon Labs", profiles: 2, first_sent_on: "2026-11-02", last_sheet_update: "2026-11-20" },
    { status: "on_hold", drop_stage: null, company: "Vantor", profiles: 1, first_sent_on: "2026-09-01", last_sheet_update: "2026-09-10" },
    { status: "shared", drop_stage: null, company: "Kestrel Works", profiles: 1, first_sent_on: "2026-08-20", last_sheet_update: "2026-08-20" },
  ], { tool: "person" });
  const sh = block("E4", SHARE_COLS, [{ company: "Brellis", role: "SDE", status: "rejected", drop_stage: "Technical round 1", shared_on: "2026-10-01", last_update_on: "2026-12-01", outcome_on: null, hired_month: null, ctc_min: 6, ctc_max: 8 }], { tool: "person" });
  const blocks = [rec, st, by, sh];
  const h = head("person", { name: "Zorvik Talmane", focus: "overview", claim: "hired", yesno: false }, blocks);
  assert.match(h, /^Actually, \*\*Zorvik Talmane\*\* has not been hired yet \[E4\]\./);
  assert.match(h, /We sent \*\*5\*\* profiles for them to \*\*4\*\* companies \[E1\]\./);
  assert.match(h, /- Rejected: at the assignment: Quillon Labs \(2 profiles\); in Technical round 1: Brellis \[E3\]\./, "in the order of a company's process");
  assert.match(h, /Shared, no reply yet: Kestrel Works \(sent 20 Aug 2026, no update since\)/);
  assert.ok(verifyAnswer(h, blocks).ok, JSON.stringify(verifyAnswer(h, blocks)));
  assert.match(head("person", { name: "Zorvik Talmane", focus: "overview", claim: "", yesno: true }, blocks), /^No: \*\*Zorvik Talmane\*\* has not been hired yet/);
  // their status: the rounds counted by code, so the writer has no count to make ("all 4 rejected" with 2 cleared)
  const rcCols = ["interview_rounds_cleared", "interview_rounds_rejected", "companies_with_a_cleared_round", "cleared_at_the_company_that_hired_them", "open_interview_rounds", "tests_and_assignments_cleared", "tests_and_assignments_rejected"];
  const rounds = block("E5", rcCols, [Object.fromEntries(rcCols.map((k, i) => [k, [2, 4, 1, 0, 1, 2, 3][i]]))], { tool: "person" });
  const r = head("person", { name: "Zorvik Talmane", focus: "record", claim: "", yesno: false }, [...blocks, rounds]);
  assert.match(r, /In company interview rounds they cleared \*\*2\*\*, were rejected in \*\*4\*\* and have \*\*1\*\* still open; online tests and assignments: \*\*2\*\* cleared and \*\*3\*\* rejected \[E5\]\./);
  assert.ok(verifyAnswer(r, [...blocks, rounds]).ok, JSON.stringify(verifyAnswer(r, [...blocks, rounds])));
  const onlyTests = block("E5", rcCols, [Object.fromEntries(rcCols.map((k, i) => [k, [0, 0, 0, 0, 0, 1, 2][i]]))], { tool: "person" });
  assert.match(head("person", { name: "Zorvik Talmane", focus: "record", claim: "", yesno: false }, [...blocks, onlyTests]), /\nOnline tests and assignments: \*\*1\*\* cleared and \*\*2\*\* rejected \[E5\]\./);
  // no "rejected in 0": a round count of zero is left out
  const noRejection = block("E5", rcCols, [Object.fromEntries(rcCols.map((k, i) => [k, [1, 0, 1, 1, 0, 1, 0][i]]))], { tool: "person" });
  const z = head("person", { name: "Zorvik Talmane", focus: "record", claim: "", yesno: false }, [...blocks, noRejection]);
  assert.match(z, /In company interview rounds they cleared \*\*1\*\* \(none ended in a rejection\); online tests and assignments: \*\*1\*\* cleared \[E5\]\./);
  assert.doesNotMatch(z, /\*\*0\*\*/);
});
ok("a person hired: a wrong guess is corrected first, with who else that company hired; their rounds counted apart", () => {
  const rec = block("E1", REC, [Object.fromEntries(REC.map((k, i) => [k, [2, 2, 1, 1, 1, 0, 0, 0, 0, 0, 0][i]]))], { tool: "person" });
  const sh = block("E2", SHARE_COLS, [
    { company: "Brellis", role: "Support Engineer", status: "selected", drop_stage: null, shared_on: "2026-09-01", last_update_on: "2026-10-02", outcome_on: null, hired_month: "2026-10", ctc_min: 7.2, ctc_max: 7.2 },
    { company: "Vantor", role: "Analyst", status: "rejected", drop_stage: "Online assessment", shared_on: "2026-09-03", last_update_on: "2026-09-20", outcome_on: null, hired_month: null, ctc_min: 8, ctc_max: 10 },
  ], { tool: "person" });
  const same = block("E3", ["company", "people_hired_there", "names"], [{ company: "Brellis", people_hired_there: 2, names: "Quillon Arvane, Zorvik Talmane" }]);
  const h = head("person", { name: "Zorvik Talmane", focus: "overview", claim: "not-hired", yesno: false }, [rec, sh, same]);
  assert.match(h, /^Actually, \*\*Zorvik Talmane\*\* was hired at \*\*Brellis\*\* as Support Engineer \(7\.2 LPA\); the hire is recorded in Oct 2026/);
  assert.match(h, /one of the \*\*2\*\* people Brellis hired from our profiles \(with Quillon Arvane\) \[E3\]/);
  assert.doesNotMatch(h, /^Yes/);
  assert.ok(verifyAnswer(h, [rec, sh, same]).ok, JSON.stringify(verifyAnswer(h, [rec, sh, same])));
  const rc = ["interview_rounds_cleared", "interview_rounds_rejected", "companies_with_a_cleared_round", "cleared_at_the_company_that_hired_them", "open_interview_rounds", "tests_and_assignments_cleared"];
  const rounds = block("E4", rc, [Object.fromEntries(rc.map((k, i) => [k, [3, 1, 2, 2, 0, 1][i]]))], { tool: "person" });
  const ivs = block("E5", ["company", "round", "round_type", "result", "interview_on", "interview_time", "prep", "share_status"], [
    { company: "Vantor", round: "Technical round 1", round_type: "interview", result: "cleared", interview_on: "2026-12-21", interview_time: null, prep: "done", share_status: "rejected" },
    { company: "Brellis", round: "Culture fit round", round_type: "interview", result: "cleared", interview_on: "2026-09-18", interview_time: null, prep: "done", share_status: "selected" },
    { company: "Brellis", round: "Technical round 1", round_type: "interview", result: "cleared", interview_on: "2026-09-07", interview_time: null, prep: "done", share_status: "selected" },
  ], { tool: "person" });
  const b = head("person", { name: "Zorvik Talmane", focus: "interviews", claim: "", yesno: false, before: true }, [rounds, ivs, rec, sh]);
  assert.match(b, /^Before getting hired at \*\*Brellis\*\*, \*\*Zorvik Talmane\*\* cleared \*\*2\*\* company interview rounds there; counting every company, they cleared \*\*3\*\* \[E4\]\./);
  assert.match(b, /- Brellis: Technical round 1 on 7 Sep 2026, cleared \[E5\]\.\n- Brellis: Culture fit round/, "in the order they happened");
  assert.ok(verifyAnswer(b, [rounds, ivs, rec, sh]).ok, JSON.stringify(verifyAnswer(b, [rounds, ivs, rec, sh])));
  // the online tests' and assignments' rejections are said next to their clears (2026-12-27)
  const rc2 = [...rc, "tests_and_assignments_rejected"];
  const rounds2 = block("E4", rc2, [Object.fromEntries(rc2.map((k, i) => [k, [3, 0, 1, 3, 0, 1, 2][i]]))], { tool: "person" });
  const t2 = head("person", { name: "Zorvik Talmane", focus: "interviews", claim: "", yesno: false }, [rounds2, ivs, rec, sh]);
  assert.match(t2, /None of their company interview rounds ended in a rejection; online tests and assignments are counted apart \(\*\*1\*\* cleared and \*\*2\*\* rejected\) \[E4\]\./);
  assert.ok(verifyAnswer(t2, [rounds2, ivs, rec, sh]).ok, JSON.stringify(verifyAnswer(t2, [rounds2, ivs, rec, sh])));
});

// ── rounds (fix 18) and one person's rejection (fix 34) ──
ok("round questions: which clear least, a named round's results, a round's clears in a period", () => {
  assert.equal(asksRounds("which rounds do our candidates clear least often?"), "rank");
  assert.equal(asksRounds("which round is the hardest to clear?"), "rank");
  assert.equal(asksRounds("how do we improve our interview results?"), "rank");
  assert.equal(asksRounds("what should mentors focus on to improve TR1 results?"), "named");
  assert.equal(asksRounds("how do our candidates perform in the HR round?"), "named");
  assert.equal(asksRounds("how many people cleared TR1 in december?"), "count");
  assert.equal(asksRounds("how many were rejected in the assignment last month"), "count");
  assert.equal(asksRounds("where do our candidates get rejected most?"), "", "the stage-loss recipe's");
  assert.equal(asksRounds("why do people fail TR1?"), "");
  assert.equal(asksRounds("how many people cleared our internal mock round 1"), "");
  assert.equal(asksRounds("what should our candidates prepare for the Brellis TR1"), "", "the prep guides' question");
  assert.equal(asksRounds("what is TR1 and how many people cleared it"), "", "what a round is comes first");
  assert.equal(asksRounds("How many shares were rejected at Technical round 1?"), "", "profiles by the sheet's round of rejection");
  assert.equal(asksRounds("what is the TR1 clear rate at Brellis?"), "named", "a rate asked: not what the round is");
  assert.equal(asksRounds("what is TR1?"), "");
  // one company named: its own rounds, with no list of companies and no "at every company"
  const atOne = roundsPlan("what is the TR1 clear rate at Brellis?", { ...none, companies: ["Brellis"] }, "", T)!;
  assert.equal(atOne.calls.length, 4);
  assert.match(String(atOne.assume), /^How I counted: Technical round 1 at Brellis, /);
  assert.doesNotMatch(String(atOne.assume), /every company/);
  const tot = block("E1", ["decided", "cleared", "rejected", "clear_pct", "people", "companies"], [{ decided: 13, cleared: 4, rejected: 9, clear_pct: 30.8, people: 13, companies: 1 }]);
  assert.match(head("rounds", atOne.meta ?? {}, [tot]), /\(\*\*30\.8%\*\* cleared\), for \*\*13\*\* people \[E1\]\./);
  const p = roundsPlan("how many people cleared TR1 in december?", none, "", T)!;
  assert.deepEqual([p.recipe, p.calls.length], ["rounds", 3]);
  assert.match(String((p.calls[0] as { sql?: string }).sql), /round = 'Technical round 1' and interview_month = '2026-12'/);
  assert.equal(recipePlan("which rounds do our candidates clear least often?", none, false)?.recipe, "rounds");
  assert.equal(recipePlan("where do academy assessed candidates get rejected most, and what can we do about it?", none, false)?.recipe, "stage-loss");
  const r = block("E1", ["round", "kind", "decided", "cleared", "rejected", "clear_pct", "people"], [
    { round: "Assignment", kind: "assignment", decided: 20, cleared: 5, rejected: 15, clear_pct: 25, people: 18 },
    { round: "Technical round 1", kind: "interview", decided: 30, cleared: 12, rejected: 18, clear_pct: 40, people: 25 },
  ]);
  // the plan's own title holds the 10 the head says ("fewer than 10 results")
  const few = block("E2", ["round", "decided"], [{ round: "Telephonic round", decided: 2 }], { title: "Company rounds with fewer than 10 results (left out of the order)" });
  const h = head("rounds", { mode: "rank", most: false, blocks: ["rounds", "few"] }, [r, few]);
  // 2026-12-27: the people behind the top round's results are said too
  assert.match(h, /^The assignment is the round our candidates clear least often: \*\*5\*\* of \*\*20\*\* with a result were cleared \(\*\*25%\*\*\), for 18 people \[E1\]\./);
  assert.match(h, /Then Technical round 1 \*\*40%\*\* \(12 of 30\) \[E1\]\./);
  assert.match(h, /Left out, with fewer than 10 results: the telephonic round \(2\) \[E2\]\./);
  assert.ok(verifyAnswer(h, [r, few]).ok, JSON.stringify(verifyAnswer(h, [r, few])));
  // a left-out round with its clears gets its rate too (v-n064: "TR2 25%, 1 of 4")
  const fewRates = block("E2", ["round", "decided", "cleared", "rejected", "clear_pct"], [{ round: "Technical round 2", decided: 4, cleared: 1, rejected: 3, clear_pct: 25 }], { title: "Company rounds with fewer than 10 results (left out of the order)" });
  const h2 = head("rounds", { mode: "rank", most: false, blocks: ["rounds", "few"] }, [r, fewRates]);
  assert.match(h2, /Left out, with fewer than 10 results: Technical round 2 \*\*25%\*\* \(1 of 4\) \[E2\]\./);
  assert.ok(verifyAnswer(h2, [r, fewRates]).ok, JSON.stringify(verifyAnswer(h2, [r, fewRates])));
});
// 2026-12-27: "got thru TR1" found no plan, a track's students got everyone's rounds, and "the most online tests" ranked every
// company round
ok("rounds in other words: cleared said otherwise, one track's people, the most of one round", () => {
  assert.equal(asksRounds("how many ppl got thru TR1 in october?"), "count");
  assert.equal(asksRounds("how many made it past the assignment in november?"), "count");
  assert.equal(asksRounds("how many people qualified the online assessment?"), "count");
  assert.equal(asksRounds("how many people are going through TR1 now?"), "", "taking a round is not clearing it");
  const thru = roundsPlan("how many ppl got thru TR1 in october?", none, "", T)!;
  assert.equal(thru.meta?.res, "cleared");
  assert.match(String((thru.calls[0] as { sql?: string }).sql), /round = 'Technical round 1' and interview_month = '2026-10'/);
  // the track's people only, by "track" or a word for people; "backend roles" is a kind of role, not a track
  const ai = roundsPlan("which round do our AI/ML track students clear the least?", none, "", T)!;
  assert.equal(ai.meta?.words, "in the AI/ML track");
  assert.match(String((ai.calls[0] as { sql?: string }).sql), /where round is not null and track = 'aiml' group by round/);
  assert.match(String(ai.assume), /in the AI\/ML track\.$/);
  assert.match(String((roundsPlan("how many backend candidates cleared TR1 in december?", none, "", T)!.calls[0] as { sql?: string }).sql), /and track = 'backend'/);
  assert.doesNotMatch(String((roundsPlan("which rounds do we clear least often for backend roles?", none, "", T)!.calls[0] as { sql?: string }).sql), /track =/);
  // the most of one round: that round alone at every company, its own words, and a cut of 2 named in the block title
  const oa = recipePlan("who has cleared the most company online tests?", none, false)!;
  assert.deepEqual([oa.recipe, oa.meta?.mode, oa.meta?.round, oa.meta?.many], ["ranking", "rounds", "Online assessment", 2]);
  assert.match(String((oa.calls[0] as { sql?: string }).sql), /from interviews where true and round = 'Online assessment' group by uid\)/);
  assert.match(String((oa.calls[1] as { title?: string }).title), /with the people who cleared 2 or more online assessments$/);
  const all = recipePlan("which candidates clear the most company rounds?", none, false)!;
  assert.deepEqual([all.meta?.round, all.meta?.many], ["", 5]);
  assert.match(String((all.calls[0] as { sql?: string }).sql), /from interviews where true group by uid\)/);
  // "going by company results, not internal scores" ranks by company results; "for 10 lpa+ roles" keeps the profiles and rounds
  // to roles paying that much, said in the one-sentence "How I ranked"
  const pay = recipePlan("for 10 lpa+ roles who are our strongest ppl going by company results, not internal scores?", none, false)!;
  assert.deepEqual([pay.recipe, pay.meta?.mode, pay.meta?.pay], ["ranking", "company-results", "in roles paying 10 LPA or more"]);
  assert.match(String((pay.calls[0] as { sql?: string }).sql), /from shares y where true and ctc_min >= 10\) x group by x\.uid\)/);
  assert.match(String((pay.calls[0] as { sql?: string }).sql), /from interviews where true and ctc_min >= 10 group by uid\)/);
  assert.match(String(pay.assume), /internal score is not used; only the profiles and company rounds in roles paying 10 LPA or more count\.$/);
  assert.equal(recipePlan("dont go by internal scores, who are our strongest people by company outcomes?", none, false)?.meta?.mode, "company-results");
  assert.equal(recipePlan("top 10 by internal score", none, false)?.meta?.mode, "internal");
  const cols = ["name", "track", "company_rounds_cleared", "company_rounds_rejected", "company_rounds_decided", "company_clear_pct", "hired", "profiles_sent", "pos", "in_the_top", "rows_shown", "more_tied_left_out", "hired_in_this_list", "top_asked"];
  const list = block("E1", cols, [
    { name: "Quillon Varek", track: "backend", company_rounds_cleared: 4, company_rounds_rejected: 0, company_rounds_decided: 4, company_clear_pct: 100, hired: 0, profiles_sent: 16, pos: 1, in_the_top: 2, rows_shown: 2, more_tied_left_out: 0, hired_in_this_list: 1, top_asked: 10 },
    { name: "Orrin Talmane", track: null, company_rounds_cleared: 1, company_rounds_rejected: 2, company_rounds_decided: 3, company_clear_pct: 33.3, hired: 1, profiles_sent: 9, pos: 2, in_the_top: 2, rows_shown: 2, more_tied_left_out: 0, hired_in_this_list: 1, top_asked: 10 },
  ]);
  const cover = block("E2", ["people_in_scope", "people_sent_to_a_company", "people_hired", "hires_in_all", "people_hired_more_than_once", "people_with_a_round_cleared", "people_scored_by_our_tool", "company_rounds_cleared_in_all", "company_rounds_rejected_in_all", "people_with_2_or_more_rounds_cleared"], [
    { people_in_scope: 60, people_sent_to_a_company: 40, people_hired: 7, hires_in_all: 7, people_hired_more_than_once: 0, people_with_a_round_cleared: 2, people_scored_by_our_tool: 0, company_rounds_cleared_in_all: 5, company_rounds_rejected_in_all: 2, people_with_2_or_more_rounds_cleared: 1 },
  ], { title: String((oa.calls[1] as { title?: string }).title) });
  const h = head("ranking", oa.meta ?? {}, [list, cover]);
  assert.match(h, /^\*\*Quillon Varek\*\* cleared the most online assessments: \*\*4\*\*, with 0 rejected \[E1\]\.\nIn all, \*\*5\*\* online assessments have been cleared \(by \*\*2\*\* people\) and \*\*2\*\* rejected; \*\*1\*\* person has cleared 2 or more \[E2\]\./);
  assert.match(h, /- \*\*Quillon Varek\*\* \(Backend\): 4 online assessments cleared, 0 rejected; no hire yet; 16 profiles sent\n- \*\*Orrin Talmane\*\*: 1 online assessment cleared, 2 rejected; hired 1 time; 9 profiles sent/);
  assert.ok(verifyAnswer(h, [list, cover]).ok, JSON.stringify(verifyAnswer(h, [list, cover])));
});
ok("rounds with no round named, round by round, who cleared: 2026-12-27 probes", () => {
  // "how many rounds were cleared in december": every company round dated then; "5 or more rounds" stays the ranking's
  assert.equal(asksRounds("how many rounds were cleared in december?"), "count");
  assert.equal(asksRounds("how many people have cleared 5 or more rounds?"), "");
  const dec = roundsPlan("how many rounds were cleared in december?", none, "", T)!;
  assert.deepEqual([dec.meta?.round, dec.meta?.res], ["", "cleared"]);
  assert.match(String((dec.calls[0] as { sql?: string }).sql), /from interviews where round is not null and interview_month = '2026-12'$/);
  assert.match(String(dec.assume), /^How I counted: every company round with a result \(interviews, online tests and assignments\) at every company, by the date/);
  const cb = block("E1", ["people_who_cleared_it", "clears", "rounds_of_it_dated", "decided", "cleared", "rejected", "clear_pct", "people_with_it"], [{ people_who_cleared_it: 6, clears: 7, rounds_of_it_dated: 20, decided: 15, cleared: 7, rejected: 8, clear_pct: 46.7, people_with_it: 12 }]);
  const lb = block("E2", ["name", "uid", "company", "round", "interview_on", "result"], [{ name: "Quillon Varek", uid: "u1", company: "Brellis", round: "Technical round 1", interview_on: "2026-12-03", result: "cleared" }]);
  const dh = head("rounds", dec.meta ?? {}, [cb, lb, block("E3", ["cleared_with_no_date", "people"], [{ cleared_with_no_date: 0, people: 0 }])]);
  assert.match(dh, /^\*\*6\*\* people cleared a company round in December 2026 \(\*\*7\*\* clears\) \[E1\]\.\n\n\*\*20\*\* company rounds are dated in December 2026: \*\*7\*\* cleared and \*\*8\*\* rejected; the rest have no result yet or ended another way \[E1\]\./);
  assert.match(dh, /- \*\*Quillon Varek\*\*: Brellis, Technical round 1 on 3 Dec 2026 \[E2\]\./);
  assert.ok(verifyAnswer(dh, [cb, lb], "how many rounds were cleared in december?").ok, JSON.stringify(verifyAnswer(dh, [cb, lb])));
  // "round-wise pass rate for the backend track": every round's clear rate, that track only
  const rw = roundsPlan("round-wise pass rate for the backend track", none, "", T)!;
  assert.equal(rw.meta?.mode, "rank");
  assert.match(String((rw.calls[0] as { sql?: string }).sql), /and track = 'backend' group by round/);
  // "who qualified the assignment round in november": the count, with the names
  assert.equal(asksRounds("who qualified the assignment round in november?"), "count");
  // the track asked is said on the line of every round of it too
  const tr = roundsPlan("how many TR1 rejections in the aiml track?", none, "", T)!;
  const th = head("rounds", tr.meta ?? {}, [block("E1", ["people_rejected_in_it", "rejections", "rounds_of_it", "decided", "cleared", "rejected", "clear_pct", "people_with_it"], [{ people_rejected_in_it: 4, rejections: 5, rounds_of_it: 12, decided: 9, cleared: 4, rejected: 5, clear_pct: 44.4, people_with_it: 9 }]), block("E2", ["name"], [])]);
  assert.match(th, /\n\n\*\*12\*\* rounds of Technical round 1 in the AI\/ML track: \*\*4\*\* cleared and \*\*5\*\* rejected;/);
});
ok("why was X rejected at a company: that profile's stage first, the company's reason said as not recorded", () => {
  const r: Resolution = { ...one, companies: ["Brellis"] };
  const p = personWhyPlan("why was Zorvik Talmane rejected at Brellis?", r)!;
  assert.equal(p.recipe, "person-why");
  assert.equal(personWhyPlan("why was Zorvik Talmane sent to Brellis?", r), null);
  assert.equal(personWhyPlan("why was Zorvik Talmane rejected?", none), null);
  assert.equal(personWhyPlan("Why are Zorvik's students getting rejected?", one), null, "a mentor's group, not one person");
  assert.equal(personWhyPlan("why didn't Zorvik Talmane clear Brellis's TR1?", r)?.recipe, "person-why");
  const blocks = [
    block("E1", ["company", "role", "status", "drop_stage", "shared_on", "last_update_on", "ctc_min", "ctc_max", "profiles_there"], [{ company: "Brellis", role: "SDE", status: "rejected", drop_stage: "Assignment", shared_on: "2026-12-18", last_update_on: "2026-12-22", ctc_min: 8, ctc_max: 12, profiles_there: 1 }]),
    block("E2", ["company", "round", "round_type", "result", "interview_on"], []),
    block("E3", ["company", "role", "must_haves_checked", "found_in_resume", "not_found"], [{ company: "Brellis", role: "SDE", must_haves_checked: 5, found_in_resume: 5, not_found: null }]),
    block("E4", ["company", "role", "screened_on", "fit_score", "meets_must_haves", "must_haves_missing", "shortlisted_by_tool"], []),
    block("E5", ["name", "track", "internal_score", "pool_standing"], [{ name: "Zorvik Talmane", track: "backend", internal_score: 91, pool_standing: "top" }]),
    block("E6", ["profiles_sent", "rejected", "rejected_at_assignments", "rejected_at_resume_screening", "rejected_at_online_assessments", "rejected_in_technical_rounds", "hired"], [{ profiles_sent: 6, rejected: 3, rejected_at_assignments: 2, rejected_at_resume_screening: 1, rejected_at_online_assessments: 0, rejected_in_technical_rounds: 0, hired: 0 }]),
    block("E7", ["company", "role", "result", "reason", "period_to"], [{ company: "Brellis", role: "SDE", result: "Result awaited", reason: null, period_to: "2026-12-15" }]),
  ];
  const h = head("person-why", p.meta ?? {}, blocks);
  assert.match(h, /^Brellis did not write down why, so the company's reason is not recorded\. We sent \*\*1\*\* profile of theirs to Brellis \(SDE\), on 18 Dec 2026, and it was rejected at the assignment \[E1\]\./);
  assert.match(h, /\*\*5\*\* of the \*\*5\*\* must-have skills/);
  assert.match(h, /Our screening tool did not score them for Brellis/);
  assert.match(h, /written before the result, so it is out of date there/);
  assert.ok(verifyAnswer(h, blocks).ok, JSON.stringify(verifyAnswer(h, blocks)));
});
ok("rounds with no date: only the result asked for counts as maybe-in-the-period", () => {
  assert.match(undatedQuery("2026-12-01", "2026-12-31", [], ["cleared"]).title, /\(cleared only\)/);
  assert.doesNotMatch(undatedQuery("2026-12-01", "2026-12-31", []).title, /only\)/);
});
ok("under a full code-written head: a sentence of it said again goes, and the suggested questions stay", () => {
  const head = "Brellis did not write down why, so the company's reason is not recorded. We sent **1** profile of theirs to Brellis, and it was rejected at the assignment [E1].";
  const b = block("E1", ["company", "status", "profiles_there"], [{ company: "Brellis", status: "rejected", profiles_there: 1 }]);
  const g = new AnswerGate([b], "why was Zorvik Talmane rejected at Brellis?", false, "", undefined, { head });
  const shown = g.push("Brellis did not write down why, so the company's reason is not recorded [E1].\n\n**You could ask next**\n- Who else was rejected at Brellis?\n") + g.end();
  assert.doesNotMatch(shown, /did not write down why/, "the head's own sentence, word for word");
  assert.match(shown, /You could ask next\*\*\n- Who else was rejected at Brellis\?/);
  // with no head, questions alone are still no answer
  const plain = new AnswerGate([b], "why was Zorvik Talmane rejected at Brellis?");
  assert.doesNotMatch(plain.push("**You could ask next**\n- Who else was rejected at Brellis?\n") + plain.end(), /Who else/);
});

console.log(`chat interviews selftest: ${n} checks passed`);
