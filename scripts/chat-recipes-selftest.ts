/**
 * Self-test for "Ask the pool" recipes and answer rules (pure parts only: no network, no database, no AI key):
 *   npx tsx scripts/chat-recipes-selftest.ts
 * The same kind of question gets the same plan whatever the wording (rejected most often, why hired vs rejected, a chart of the
 * last answer, transcripts that are not loaded), and the rules worked out from the data (rates on 5+, sizes, small gaps).
 * Every person and company here is made up.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { asksMentorOutcome, asksMonthTrace, mentorOutcomePlan } from "../src/lib/chat/recipes";
import { complaintPart } from "../src/lib/chat/intents";
import { asksDrill, asksMentorSplit, asksRejectedMost, asksVisual, drillCompanyPlan, mentorSplitPlan, asksWhyOutcome, MIN_BASE, recipeFacts, recipeHead, recipePlan, rejectedMostPlan, thresholdOf, TRANSCRIPT_REPLY, transcriptPlan, visualPlan, whyOutcomePlan } from "../src/lib/chat/recipes";
import { asksImprove, asksProductCompare, asksRejectedAll, asksWhoIs, asksWhySelected, asksWhySent, GENDER_REPLY, mentorIn, nameTokens } from "../src/lib/chat/recipes";
import { asksDriver, asksMissingSkills, asksToolOutcome } from "../src/lib/chat/recipes";
import { asksNotSent, asksPlacements, asksSendQuality, asksWhyScreening, improvePlan, whyScreeningPlan } from "../src/lib/chat/recipes";
import { asksResumeLinks, PRODUCTS_REPLY, termPlan } from "../src/lib/chat/intents";
import { Explainer } from "../src/lib/chat/plain";
import { guardSql } from "../src/lib/chat/sql-guard";
import { verifyAnswer } from "../src/lib/chat/verify";
import { answerRules } from "../src/lib/chat/rules";
import { buildIndex, resolve, resolveCompanyName } from "../src/lib/chat/resolver";
import type { EvidenceBlock } from "../src/lib/chat/evidence";

let n = 0;
const ok = (name: string, fn: () => void) => {
  fn();
  n++;
  if (process.env.VERBOSE) console.log(`ok ${name}`);
};
const none = { people: [], companies: [], ambiguousPeople: [] };
const block = (id: string, columns: string[], rows: Array<Record<string, unknown>>): EvidenceBlock => ({ id, title: id, describe: "", sql: "", tool: "sql", columns, rows, total: rows.length, truncated: false });

// ── rejected most often ──
ok("every wording of 'rejected the most' is the same recipe", () => {
  for (const q of [
    "give me the student who got rejected 90% of the opportunities & why",
    "which students were rejected in at least 90% of their applications and why",
    "students with a 90%+ rejection rate, and the reason",
    "who gets rejected the most? give reasons",
    "candidates who keep getting rejected",
  ])
    assert.ok(asksRejectedMost(q), q);
});
ok("companies, rounds and counts are not 'who gets rejected the most'", () => {
  for (const q of ["which company rejected the most people", "at which round do most rejections happen", "how many students got rejected", "which 3 companies rejected the most at TR1", "where do our people get rejected the most", "why do some of our people get placed while others keep getting rejected"]) assert.ok(!asksRejectedMost(q), q);
});
ok("the share asked for, else 90", () => {
  assert.equal(thresholdOf("rejected in 80% of chances"), 80);
  assert.equal(thresholdOf("rejected 95 percent of the time"), 95);
  assert.equal(thresholdOf("who gets rejected the most"), 90);
  assert.equal(thresholdOf("rejected in 10% of chances"), 50);
});
ok("the plan counts company decisions, 5 or more, and says so first", () => {
  const p = rejectedMostPlan("give me the student who got rejected 90% of the opportunities & why", none)!;
  assert.equal(p.intent, "analysis");
  assert.match(p.assume ?? "", /company decisions/);
  assert.match(p.assume ?? "", new RegExp(`at least ${MIN_BASE}`));
  assert.ok(!/\.\s+\S/.test((p.assume ?? "").replace(/\.$/, "")), "one sentence, so the answer itself is in the first two");
  assert.equal(p.calls.length, 5, "summary, people, rounds, compared with the hired, our reviews");
  assert.ok(p.calls.every((c) => c.tool === "sql"));
  assert.match(p.calls[1].sql ?? "", />= 5 and .* >= 90/);
  assert.ok(p.notes?.some((x) => /did not write down/.test(x)));
});
ok("without why: no reasons blocks; with resumes: their latest links", () => {
  assert.equal(rejectedMostPlan("which students get rejected the most", none)!.calls.length, 3);
  const p = rejectedMostPlan("students rejected in 90% of opportunities, why, and their resumes", none)!;
  assert.match(p.calls[p.calls.length - 1].sql ?? "", /resume_url/);
});
ok("one company or one person named: not this recipe", () => {
  assert.equal(rejectedMostPlan("who gets rejected the most at Nimbus Labs", { ...none, companies: ["Nimbus Labs"] }), null);
  assert.equal(rejectedMostPlan("who got rejected the most this month", none), null);
});

// ── why hired vs rejected ──
ok("why some get selected and others rejected = compare", () => {
  assert.equal(asksWhyOutcome("can you anlsyse why some students get selected & other get rejected"), "compare");
  assert.equal(asksWhyOutcome("what is the difference between students who got hired and those who got rejected"), "compare");
  assert.equal(asksWhyOutcome("why do some of our people get placed while others keep getting rejected"), "compare");
});
ok("why our assessed people are rejected = rejected", () => {
  assert.equal(asksWhyOutcome("why we are rejecting our assesed candidates why, just tell me exact reason may be with an example...?"), "rejected");
  assert.equal(asksWhyOutcome("what is the exact reason our assessed students get rejected? give an example"), "rejected");
});
ok("interviews and shortlisting: other plans; one company, a pay floor or a month: the same plan over those rows", () => {
  assert.equal(asksWhyOutcome("why are our people getting rejected in interviews"), null);
  assert.equal(asksWhyOutcome("Why are our candidates not getting shortlisted? What are the main resume rejection reasons?"), null);
  // 2026-12-26: "8 LPA+" was not filtered in the app; one company, a pay floor or a month now scope every block of the plan
  const sqlOf = (c: unknown) => String((c as { sql?: string }).sql);
  const co = whyOutcomePlan("why are candidates getting rejected at Orbit Pay", { ...none, companies: ["Orbit Pay"] })!;
  assert.ok(co.calls.every((c) => !/\bfrom shares\b(?! where company = 'Orbit Pay')/.test(sqlOf(c))), "every block over Orbit Pay's rows");
  const pay = whyOutcomePlan("why are our people rejected for 8 lpa roles", none)!;
  assert.match(sqlOf(pay.calls[0]), /from shares where ctc_min >= 8\) mshares/);
  assert.equal(whyOutcomePlan("Why are our people not getting selected for 8 LPA+ companies?", none)?.recipe, "why-outcome");
  assert.match(sqlOf(whyOutcomePlan("why were our people rejected this month", none)!.calls[0]), /shared_month = '\d{4}-\d{2}'/);
  assert.equal(whyOutcomePlan("why were our people rejected today", none), null);
});
ok("the compare plan: what happened to the profiles, sizes, tracks, rounds, one example of each", () => {
  const p = whyOutcomePlan("can you anlsyse why some students get selected & other get rejected", none)!;
  // 2026-12-27: the profile baseline comes first; our pre-send reviews are gone (they say why WE did not send someone, and
  // were read as why companies rejected people)
  assert.deepEqual(p.meta?.blocks, ["base", "groups", "track", "stages", "example"]);
  assert.equal(p.calls.length, 5);
  assert.match(p.assume ?? "", /people, not profiles/);
  assert.match(p.calls[4].sql ?? "", /union all/);
  assert.ok(p.calls.every((c) => !/\bfrom (?:reviews|\(select \* from reviews)/.test(String(c.sql))), "no review reasons in a why-rejected answer");
  assert.match(String(p.calls[0].sql), /count\(\*\) filter \(where status in \('closed', 'on_hold'\)\) as closed_or_on_hold/);
  // every rejection, also of people hired elsewhere (143 stood for 147 at résumé screening)
  assert.doesNotMatch(String(p.calls[3].sql), /uid not in/);
  assert.match(String(p.calls[3].sql), /sum\(count\(\*\)\) over \(\) as all_rejections/);
  assert.ok(p.notes?.some((x) => /example/.test(x)));
});
ok("why-outcome head: the profiles first, said also when no one was hired; one company by name and round; a pay floor", () => {
  const sqlOf = (c: unknown) => String((c as { sql?: string }).sql);
  const BASE = ["profiles_sent", "people_sent", "companies", "hired_profiles", "hired_people", "hired_pct", "rejected", "rejected_at_resume_screening", "resume_share_of_rejections_pct", "closed_or_on_hold", "closed_or_on_hold_pct", "in_company_rounds", "sent_no_reply_yet", "no_shows"];
  const STAGES = ["round_of_rejection", "rejections", "people", "pct_of_rejections", "all_rejections"];
  // one company, nobody hired: the first line still says what happened, by round; the must-haves are OUR check
  const zp = whyOutcomePlan("why does Quillon Labs reject our people?", { ...none, companies: ["Quillon Labs"] })!;
  assert.deepEqual(zp.meta?.blocks, ["base", "groups", "stages", "names", "skills", "missing", "brief", "example"]);
  assert.match(sqlOf(zp.calls[4]), /from skill_match where company = 'Quillon Labs' and resume_on_file group by name/);
  const zb = [
    block("E1", BASE, [{ profiles_sent: 12, people_sent: 12, companies: 1, hired_profiles: 0, hired_people: 0, hired_pct: 0, rejected: 9, rejected_at_resume_screening: 6, resume_share_of_rejections_pct: 66.7, closed_or_on_hold: 0, closed_or_on_hold_pct: 0, in_company_rounds: 3, sent_no_reply_yet: 0, no_shows: 0 }]),
    block("E2", ["outcome", "people"], [{ outcome: "rejected, not hired yet", people: 9 }, { outcome: "no company decision yet", people: 3 }]),
    block("E3", STAGES, [{ round_of_rejection: "Resume / profile screening", rejections: 6, people: 6, pct_of_rejections: 66.7, all_rejections: 9 }, { round_of_rejection: "Online assessment", rejections: 3, people: 3, pct_of_rejections: 33.3, all_rejections: 9 }]),
    block("E4", ["name", "role", "status", "round_of_rejection"], [{ name: "Zorvik Talmane", role: "SDET", status: "rejected", round_of_rejection: "Online assessment" }]),
    block("E5", ["people_checked", "people_with_every_must_have", "of_them_hired", "hired_without_every_must_have"], [{ people_checked: 11, people_with_every_must_have: 4, of_them_hired: 0, hired_without_every_must_have: 0 }]),
    block("E6", ["role", "skill", "rejected_at_resume_screening_missing_it", "rejected_at_resume_screening_checked"], [{ role: "Software Intern (SDET)|| 24 Oct 2026 || JD-2", skill: "java", rejected_at_resume_screening_missing_it: 4, rejected_at_resume_screening_checked: 5 }]),
  ];
  const zh = String(recipeHead(zp, zb));
  assert.match(zh, /^We sent \*\*12\*\* profiles to Quillon Labs \(12 people\): none has been hired yet; \*\*9\*\* were rejected \(6 at résumé \/ profile screening, 3 at the online assessment\) \[E1\] \[E3\]\. Of the rest, \*\*3\*\* are in the company's rounds now \[E1\]\. Quillon Labs did not write down why it rejected anyone\./);
  assert.match(zh, /By our own résumé check \(not Quillon Labs' reason\), \*\*4\*\* of the 11 people we sent with a readable résumé show every must-have skill of their role in it \[E5\]\./);
  assert.match(zh, /Java \(Software Intern \(SDET\)\) missing in 4 of 5 \[E6\]\./);
  assert.doesNotMatch(zh, /\b12 (?:profiles )?(?:were )?rejected/);
  assert.ok(verifyAnswer(zh, zb, "why does Quillon Labs reject our people").ok);
  // a pay floor: profiles, people, hires as a share of the profiles, rejections with the résumé share, closed or on hold
  const pp = whyOutcomePlan("why are we not getting selected for 8 LPA plus roles?", none)!;
  assert.equal(pp.meta?.floor, 8);
  const pb = [
    block("E1", BASE, [{ profiles_sent: 600, people_sent: 150, companies: 40, hired_profiles: 9, hired_people: 8, hired_pct: 1.5, rejected: 200, rejected_at_resume_screening: 90, resume_share_of_rejections_pct: 45, closed_or_on_hold: 330, closed_or_on_hold_pct: 55, in_company_rounds: 5, sent_no_reply_yet: 50, no_shows: 6 }]),
    block("E2", ["outcome", "people"], [{ outcome: "hired at least once", people: 8 }, { outcome: "rejected, not hired yet", people: 70 }]),
    block("E3", ["track", "people_with_a_decision", "hired", "hired_pct"], []),
    block("E4", STAGES, [{ round_of_rejection: "Resume / profile screening", rejections: 90, people: 60, pct_of_rejections: 45, all_rejections: 200 }, { round_of_rejection: "Technical round 1", rejections: 50, people: 40, pct_of_rejections: 25, all_rejections: 200 }]),
  ];
  const ph = String(recipeHead(pp, pb));
  assert.match(ph, /^We sent \*\*600\*\* profiles \(150 people\) to roles paying 8 LPA or more, at 40 companies: \*\*9\*\* were hired \(1\.5% of the profiles, 8 people\), \*\*200\*\* were rejected \(90 of them at résumé screening, 45%\), and \*\*330\*\* \(55%\) ended with the role closed or on hold \[E1\]\./);
  assert.match(ph, /The rejections by round: résumé \/ profile screening 90 of 200 \(45%\), Technical round 1 50 of 200 \(25%\) \[E4\]\. The companies did not write down why they rejected anyone\./);
  assert.ok(verifyAnswer(ph, pb, "why are we not getting selected for 8 LPA plus roles").ok);
  // "at the same company": only the companies that did both, and whose score was higher there
  const sp = whyOutcomePlan("why do some students get selected and others rejected at the same company?", none)!;
  assert.equal(sp.meta?.same, true);
  assert.deepEqual(sp.meta?.blocks, ["base", "mixed", "mixedStages", "mixedCompanies", "groups", "track", "stages", "example"]);
  assert.ok(!/\.\s+\S/.test((sp.assume ?? "").replace(/\.$/, "")), "one sentence");
  const sb = [
    pb[0],
    block("E2", ["companies_that_both_hired_and_rejected", "hired_profiles_there", "rejected_profiles_there", "companies_where_the_hired_scored_higher", "companies_where_the_hired_scored_lower", "companies_with_no_score_gap"], [{ companies_that_both_hired_and_rejected: 10, hired_profiles_there: 15, rejected_profiles_there: 70, companies_where_the_hired_scored_higher: 4, companies_where_the_hired_scored_lower: 6, companies_with_no_score_gap: 0 }]),
    block("E3", ["round_of_rejection", "rejections", "pct_of_rejections", "all_rejections"], [{ round_of_rejection: "Technical round 1", rejections: 30, pct_of_rejections: 42.9, all_rejections: 70 }, { round_of_rejection: "Resume / profile screening", rejections: 20, pct_of_rejections: 28.6, all_rejections: 70 }]),
  ];
  const sh = String(recipeHead(sp, sb));
  assert.match(sh, /^At \*\*10\*\* companies that both hired and rejected our people \(15 hired and 70 rejected profiles there\), the people hired had the higher average internal score at \*\*4\*\* of them and the lower at \*\*6\*\* \[E2\], so our internal score does not explain who a company picks\./);
  assert.match(sh, /At those companies most rejections came at Technical round 1 \(30 of 70, 42\.9%\), then résumé \/ profile screening \(20 of 70, 28\.6%\) \[E3\]\. The companies did not write down why they rejected anyone\./);
  assert.ok(verifyAnswer(sh, sb, "same company").ok);
  for (const q of ["why are some hired and others dropped by the same client?", "at one company some of ours got offers and some got rejected, why?", "same role, some selected some rejected: what is different?"]) assert.equal(whyOutcomePlan(q, none)?.meta?.same, true, q);
});

// ── a chart of the last answer ──
ok("asking for a chart, in many words", () => {
  for (const q of ["show visualisation", "can you show it as a chart", "make a graph of this", "visualize it", "chart please", "show me a bar chart"]) assert.ok(asksVisual(q), q);
  for (const q of ["show me the companies", "how many charts", "which visual design roles are open"]) assert.ok(!asksVisual(q), q);
});
ok("after one company: that company's charts; with nothing before: no recipe", () => {
  assert.equal(visualPlan("show visualisation", false, undefined), null);
  const p = visualPlan("show visualisation", true, { people: [], companies: ["Nimbus Labs"] })!;
  assert.equal(p.calls.length, 2);
  assert.ok(p.calls.every((c) => c.filters?.some((f) => f.field === "company" && f.value === "Nimbus Labs")));
  assert.deepEqual(p.calls.map((c) => c.group_by?.[0]), ["status", "drop_stage"]);
});
ok("after several companies: one bar per company; after rounds: rounds first", () => {
  const p = visualPlan("chart please", true, { people: [], companies: [], listedCompanies: ["Nimbus Labs", "Orbit Pay", "Quill AI"] })!;
  assert.deepEqual(p.calls[0].group_by, ["company"]);
  const r = visualPlan("make a graph of this", true, { people: [], companies: [] }, "where do our people get rejected, round wise")!;
  assert.deepEqual(r.calls[0].group_by, ["drop_stage"]);
});

// ── drill-down of one company ──
ok("'split them by round and result' after one company: where those people stand, rounds, interviews", () => {
  const st = { people: [], companies: ["Nimbus Labs"] };
  for (const q of ["split them by round and result", "break it down by stage", "and by status?", "can you split that by result"]) assert.ok(asksDrill(q), q);
  for (const q of ["split them", "split that by mentor", "break it down by month"]) assert.equal(asksDrill(q), false, q);
  const p = drillCompanyPlan("split them by round and result", none, true, st)!;
  assert.equal(p.recipe, "drill-company");
  assert.equal(p.exact, true);
  assert.deepEqual(p.calls.map((c) => c.entity), ["shares", "shares", "interviews"]);
  assert.ok(p.calls.every((c) => c.filters?.some((f) => f.field === "company" && f.value === "Nimbus Labs")));
  assert.ok(p.calls[0].measures?.some((m) => m.as === "in_rounds_now"));
  assert.equal(drillCompanyPlan("split them by round and result", none, false, st), null);
  assert.equal(drillCompanyPlan("split them by round and result", none, true, { people: [], companies: [] }), null);
  assert.equal(drillCompanyPlan("split Orbit Pay by round", { people: [], companies: ["Orbit Pay"] }, true, st), null);
  assert.equal(recipePlan("split them by round and result", none, true, st)?.recipe, "drill-company");
  const head = recipeHead(p, [block("E1", ["people_sent", "in_rounds_now", "hired", "rejected"], [{ people_sent: 9, in_rounds_now: 7, hired: 0, rejected: 1 }])]);
  assert.equal(head, "We sent 9 people to Nimbus Labs: 7 in rounds now, 0 hired and 1 rejected [E1].");
});

// ── each mentor's people ──
ok("each mentor's people: one fixed table, '(not recorded)' last", () => {
  for (const q of ["show each mentor's people: how many sent, in rounds and hired", "mentor wise how many people got hired", "compare the mentors on people placed"]) assert.ok(asksMentorSplit(q), q);
  for (const q of ["How many calls did mentors log in December 2026?", "which mentor logged the most activity", "How many people does Asha mentor?"]) assert.equal(asksMentorSplit(q), false, q);
  const p = mentorSplitPlan("mentor wise how many people got hired", none)!;
  assert.equal(p.recipe, "mentor-split");
  assert.match(String(p.calls[0].sql), /count\(distinct uid\) as people_sent/);
  assert.match(String(p.calls[0].sql), /'\(not recorded\)' then 1/);
  assert.equal(mentorSplitPlan("each mentor's people sent to Nimbus Labs", { people: [], companies: ["Nimbus Labs"] }), null);
  assert.equal(mentorSplitPlan("mentor wise hires this month", none), null);
  // the pool first, then sent with its profiles, then hired; the whole pool in one line under the table (2026-12-26)
  assert.match(String(p.calls[1].sql), /^select \(select count\(\*\) from people\) as pool_people, count\(distinct uid\) as people_sent, count\(\*\) as profiles_sent/);
  const head =
    recipeHead(p, [
      block("E1", ["mentor", "pool_people", "people_sent", "profiles_sent", "in_rounds_now", "hired"], [{ mentor: "Orrin", pool_people: 10, people_sent: 6, profiles_sent: 20, in_rounds_now: 2, hired: 1 }, { mentor: "(not recorded)", pool_people: 30, people_sent: 9, profiles_sent: 25, in_rounds_now: 0, hired: 2 }]),
      block("E2", ["pool_people", "people_sent", "profiles_sent", "hired", "in_rounds_now"], [{ pool_people: 40, people_sent: 15, profiles_sent: 45, hired: 3, in_rounds_now: 2 }]),
    ]) ?? "";
  assert.match(head, /- Orrin: 10 in the pool, 6 sent \(20 profiles\), 1 hired, 2 in rounds now \[E1\]/);
  assert.match(head, /- No mentor recorded: 30 in the pool, 9 sent \(25 profiles\), 2 hired, 0 in rounds now/);
  assert.match(head, /\nIn all: \*\*40\*\* students in the pool, \*\*15\*\* sent \(\*\*45\*\* profiles\), \*\*3\*\* hired and 2 in rounds now \[E2\]\.$/);
});
ok("rejections by mentor: the named mentor with the most first, with its base; no mentor recorded last (2026-12-26)", () => {
  for (const q of ["which mentor's students get rejected most at profile screening?", "Which mentors supported the people who were rejected at the same companies?", "mentor wise rejections", "which mentor's students didn't clear TR1 the most?", "rejections by mentor at the assignment round"]) assert.ok(asksMentorOutcome(q), q);
  for (const q of ["which mentor has the most hires?", "mentor wise students, profiles sent and hires", "how many of Orrin's students were rejected?", "which mentor's students got placed and which got rejected?"]) assert.equal(asksMentorOutcome(q), false, q);
  assert.equal(asksMentorSplit("which mentor's students get rejected most at profile screening?"), false, "not the whole table");
  const p = mentorOutcomePlan("which mentor's students get rejected most at profile screening?", none)!;
  assert.equal(recipePlan("which mentor's students get rejected most at profile screening?", none, false, undefined, "", ["Orrin", "Ilsa"])?.recipe, "mentor-outcome");
  assert.match(String(p.calls[0].sql), /count\(\*\) filter \(where status = 'rejected' and drop_stage = 'Resume \/ profile screening'\) as rejected_profiles/);
  assert.match(String(p.calls[0].sql), /group by 1 order by bool_or\(mentor is null\), 4 desc, 1$/);
  assert.match(String(p.calls[2].sql), /having count\(mentor\) >= 2/);
  assert.equal(mentorOutcomePlan("which mentor's students get rejected most?", none, "Orrin"), null, "one mentor named: not this table");
  for (const c of p.calls) assert.ok(guardSql(String(c.sql)).ok, String(c.title));
  const rows = [
    { mentor: "Orrin", people_sent: 50, profiles_sent: 200, rejected_profiles: 30, people_rejected: 18, rejected_pct_of_profiles_sent: 15 },
    { mentor: "Ilsa", people_sent: 20, profiles_sent: 100, rejected_profiles: 20, people_rejected: 9, rejected_pct_of_profiles_sent: 20 },
    { mentor: null, people_sent: 100, profiles_sent: 400, rejected_profiles: 60, people_rejected: 30, rejected_pct_of_profiles_sent: 15 },
  ];
  const head = String(
    recipeHead(p, [
      block("E1", Object.keys(rows[0]), rows),
      block("E2", ["rejected_profiles", "people_rejected", "companies_rejecting", "rejected_with_no_mentor_recorded", "profiles_sent", "people_sent"], [{ rejected_profiles: 110, people_rejected: 57, companies_rejecting: 30, rejected_with_no_mentor_recorded: 60, profiles_sent: 700, people_sent: 170 }]),
      block("E3", ["company", "rejected_profiles", "mentors", "with_no_mentor_recorded", "by_mentor"], [{ company: "Quillon", rejected_profiles: 12, mentors: 2, with_no_mentor_recorded: 3, by_mentor: "Orrin 5, Ilsa 4" }]),
    ]),
  );
  assert.match(head, /^\*\*Orrin\*\*'s students have the most rejections at résumé \/ profile screening: \*\*30\*\* profiles \(18 people\), \*\*15%\*\* of the 200 profiles sent for them \[E1\]\.\nAs a share of the profiles sent, \*\*Ilsa\*\* is highest: \*\*20%\*\* \(20 of 100\) \[E1\]\./, "the blank group's 60 never leads");
  assert.match(head, /- No mentor recorded: \*\*60\*\* of 400 profiles sent \(15%\); people: 30 of 100 sent; missing data, not a mentor \[E1\]/);
  assert.match(head, /- Quillon: \*\*12\*\* \(Orrin 5, Ilsa 4; 3 with no mentor recorded\) \[E3\]/);
  // "whose students failed the assignment most" asks it without the word mentor; the round said in plain words (2026-12-26 probes)
  assert.ok(asksMentorOutcome("whose students failed the assignment most"));
  const asg = mentorOutcomePlan("whose students failed the assignment most", none)!;
  assert.equal(asg.meta?.round, "the assignment");
  // one company named: its name once, no "by 1 company"; "1 profile", not "1 profiles"
  const one = mentorOutcomePlan("which mentor's students got rejected by Quillon", { people: [], companies: ["Quillon"] })!;
  const oneHead = String(
    recipeHead(one, [
      block("E1", Object.keys(rows[0]), [{ mentor: "Ilsa", people_sent: 1, profiles_sent: 1, rejected_profiles: 1, people_rejected: 1, rejected_pct_of_profiles_sent: 100 }]),
      block("E2", ["rejected_profiles", "people_rejected", "companies_rejecting", "rejected_with_no_mentor_recorded", "profiles_sent", "people_sent"], [{ rejected_profiles: 1, people_rejected: 1, companies_rejecting: 1, rejected_with_no_mentor_recorded: 0, profiles_sent: 1, people_sent: 1 }]),
    ]),
  );
  assert.match(oneHead, /^\*\*1\*\* profile of \*\*1\*\* person was rejected by Quillon \[E2\]\./);
  assert.match(oneHead, /- Ilsa: \*\*1\*\* of 1 profile sent \(100%\)/);
});

// ── transcripts ──
ok("transcripts are not loaded, never 'none exist'", () => {
  const p = transcriptPlan("can you show interview transcript for any comapny")!;
  assert.equal(p.intent, "not_in_data");
  assert.equal(p.reply, TRANSCRIPT_REPLY);
  assert.match(TRANSCRIPT_REPLY, /not connected/);
  assert.doesNotMatch(TRANSCRIPT_REPLY, /no (?:interview )?transcripts? (?:were |are )?found/i);
  assert.ok((p.clarify?.options?.length ?? 0) >= 2);
  assert.ok(transcriptPlan("do we have the recording of the TR1"));
  assert.equal(transcriptPlan("who cleared TR1"), null);
  // what was asked inside an interview lives only in transcripts / panel notes
  const content = transcriptPlan("what did the Nimbus Labs panel focus on in TR1")!;
  assert.equal(content.intent, "not_in_data");
  assert.match(content.reply ?? "", /not loaded/);
  assert.ok(transcriptPlan("what questions were asked in the Orbit Pay HR round"));
  assert.equal(transcriptPlan("What should Asha Rao focus on today?"), null);
  assert.equal(transcriptPlan("which interviews are waiting for a result"), null);
});
ok("recipes run in order", () => {
  assert.equal(recipePlan("share the transcript of the last interview", none, false)?.intent, "not_in_data");
  assert.equal(recipePlan("how many people are in the pool", none, false), null);
});

ok("the first sentence is written by code, with its base", () => {
  const e1 = block("E1", ["people_with_5_or_more_company_decisions", "rejected_in_90_pct_or_more_of_them", "rejected_in_every_decision", "fewest_decisions_counted", "share_asked_pct", "highest_rejected_pct_of_all_profiles_sent"], [
    { people_with_5_or_more_company_decisions: 22, rejected_in_90_pct_or_more_of_them: 20, rejected_in_every_decision: 20, fewest_decisions_counted: 5, share_asked_pct: 90, highest_rejected_pct_of_all_profiles_sent: 67 },
  ]);
  const head = recipeHead({ recipe: "rejected-most" }, [e1])!;
  assert.match(head, /^20 of the 22 people with at least 5 company decisions were rejected in 90% or more of them, all of them in every one \[E1\]\./);
  assert.match(head, /the highest is 67%/);
  const none0 = recipeHead({ recipe: "rejected-most" }, [block("E1", e1.columns, [{ ...e1.rows[0], rejected_in_90_pct_or_more_of_them: 0, rejected_in_every_decision: 0 }])])!;
  assert.match(none0, /^None of the 22 people/);
  const w = recipeHead({ recipe: "why-outcome" }, [block("E1", ["outcome", "people"], [{ outcome: "rejected, not hired yet", people: 142 }, { outcome: "no company decision yet", people: 97 }, { outcome: "hired at least once", people: 24 }])]);
  assert.equal(w, "24 people were hired at least once, and 142 were rejected and not hired yet [E1].");
  assert.equal(recipeHead({}, [e1]), null);
});

ok("initials written apart or together are one company", () => {
  const ix = buildIndex({ people: [], companies: ["B.K. Nimbus", "Orbit Pay"] });
  assert.deepEqual(resolve(ix, "can you show funnel for BK Nimbus").companies, ["B.K. Nimbus"]);
  assert.deepEqual(resolve(ix, "how is b.k. nimbus going").companies, ["B.K. Nimbus"]);
  assert.equal(resolveCompanyName(ix, "BK Nimbus"), "B.K. Nimbus");
  assert.deepEqual(resolve(ix, "is there a b test for orbit pay").companies, ["Orbit Pay"]);
});

ok("a company written with its spaces moved, a complaint's companies, and where their month's rows come from (2026-12-26)", () => {
  const ix = buildIndex({ people: [], companies: ["Quill360", "ZenEngage", "Brellis AI", "Stan"] });
  assert.deepEqual(resolve(ix, "quill 360, zen engage are wrong data").companies.sort(), ["Quill360", "ZenEngage"]);
  assert.deepEqual(resolve(ix, "how is brellisai doing").companies, ["Brellis AI"]);
  assert.deepEqual(resolve(ix, "how many profiles went to the stand up team").companies, [], "short names never match a squashed pair");
  const cp = complaintPart("again it is showing wrong data, i guess, quill 360, zen engage are wrong data, go with only december data, and also let me know interviews in progress");
  assert.equal(cp?.rest, "go with only december data, and also let me know interviews in progress");
  assert.match(cp?.complaint ?? "", /quill 360, zen engage are wrong data,$/);
  assert.equal(complaintPart("how many placements so far"), null);
  // an outcome said about a person is not a complaint (2026-12-27): "didn't get selected / the offer / through TR1"
  for (const q of ["zorvik didnt get selected i think..?", "quillon didn't get the offer right?", "i think orrin didnt get shortlisted at brellis?", "varek didn't get placed yet, true?", "zorvik didnt get through tr1 at brellis?"]) assert.equal(complaintPart(q), null, q);
  // real complaints still are, and the ask after them is kept
  assert.equal(complaintPart("i didn't get it, how many were sent to brellis?")?.rest, "how many were sent to brellis?");
  assert.equal(complaintPart("didn't get your point, which companies hired most in december?")?.rest, "which companies hired most in december?");
  // the doubted companies' month: their interviews dated that month, then the profiles first seen that month
  assert.ok(asksMonthTrace("Why are Quill360 and ZenEngage in the December 2026 data?", ["Quill360", "ZenEngage"]));
  assert.ok(asksMonthTrace("is zen engage data for october correct? cross check", ["ZenEngage"]));
  assert.ok(!asksMonthTrace("why are ZenEngage rejections high in december", ["ZenEngage"]), "a why about outcomes is not a data check");
  assert.ok(!asksMonthTrace("Why are Quill360 and ZenEngage in the data?", ["Quill360", "ZenEngage"]), "no month, nothing to trace");
  const p = recipePlan("Why are Quill360 and ZenEngage in the December 2026 data?", { ...none, companies: ["Quill360", "ZenEngage"] } as never, false)!;
  assert.equal(p.recipe, "month-trace");
  assert.match(String(p.calls[0].sql), /count\(\*\) filter \(where interview_month = '2026-12'\) as interviews_dated_in_month/);
  assert.match(String(p.calls[2].sql), /from shares where shared_month = '2026-12' and company in \('Quill360', 'ZenEngage'\) group by company/);
  for (const c of p.calls) assert.ok(guardSql(String(c.sql)).ok, String(c.title));
  const head = String(
    recipeHead(p, [
      block("E1", ["interviews_dated_in_month", "interviews_with_no_date", "interview_rows_in_all"], [{ interviews_dated_in_month: 0, interviews_with_no_date: 20, interview_rows_in_all: 25 }]),
      block("E2", ["company", "interview_rows", "dated_in_month", "with_no_date", "first_month", "last_month"], [{ company: "Quill360", interview_rows: 5, dated_in_month: 0, with_no_date: 0, first_month: "2026-08", last_month: "2026-09" }]),
      block("E3", ["company", "profiles", "send_dates_estimated", "first_seen_on", "last_seen_on", "hired", "rejected", "role_closed"], [{ company: "ZenEngage", profiles: 3, send_dates_estimated: 0, first_seen_on: "2026-12-02", last_seen_on: "2026-12-18", hired: 0, rejected: 0, role_closed: 3 }]),
    ]),
  );
  assert.match(head, /^\*\*Quill360\*\* and \*\*ZenEngage\*\* have \*\*0\*\* interview rounds or tests dated in December 2026 \[E1\]\.\n\*\*20\*\* of their 25 interview rows have no date recorded/);
  assert.match(head, /- ZenEngage: 3 profiles, first seen 2 Dec 2026 to 18 Dec 2026; now 3 with the role closed \[E3\]/);
  assert.match(head, /Quill360 5 \(dated from August 2026 to September 2026\)/, "months in words; no '0 with no date'");
});

ok("the example of a why answer is added when the writer leaves it out", () => {
  const ex = { id: "E5", title: "One example of each", rows: [{ example_of: "hired", name: "Asha Rao", track: "fullstack", profiles_sent: 6, rejected: 2, hired_at: "Nimbus Labs" }, { example_of: "rejected, not hired yet", name: "Ravi Kiran", track: null, profiles_sent: 14, rejected: 9, hired_at: null }] };
  const [f] = recipeFacts({ recipe: "why-outcome" }, [ex]);
  assert.match(f.line, /\*\*Asha Rao\*\*, fullstack track: hired at Nimbus Labs after 6 profiles sent \[E5\]/);
  assert.match(f.line, /\*\*Ravi Kiran\*\*: rejected 9 times in 14 profiles sent, not hired yet/);
  assert.ok(f.said("…for example Ravi Kiran was…"));
  assert.ok(!f.said("no names here"));
  assert.equal(recipeFacts({ recipe: "rejected-most" }, [ex]).length, 0);
});

// ── answer rules worked out from the data ──
ok("a rate on fewer than 5 is given as counts", () => {
  const b = block("E2", ["track", "people_with_a_decision", "hired", "hired_pct"], [
    { track: "fullstack", people_with_a_decision: 36, hired: 3, hired_pct: 8.3 },
    { track: "devops", people_with_a_decision: 3, hired: 1, hired_pct: 33.3 },
  ]);
  const notes = answerRules([b], "hired share by track");
  assert.ok(notes.some((x) => /devops \(3\)/.test(x) && /fewer than 5/.test(x)), notes.join(" | "));
  assert.ok(!notes.some((x) => /fullstack \(36\)/.test(x)));
  // only that row, and the other rows are said to be big enough
  assert.ok(notes.some((x) => /^Only devops \(3\) has fewer than 5 people with a decision \[E2\]: too few for a percentage/.test(x) && /every other track has 5 or more/.test(x)), notes.join(" | "));
  // facts, not orders: "give the counts … Do not say this about any other row" was copied into answers (2026-12-26)
  assert.ok(!notes.some((x) => /\b(?:give|say|do not|never)\b/i.test(x)), notes.join(" | "));
});
ok("groups compared with their sizes; a small gap is called small", () => {
  const b = block("E1", ["outcome", "people", "avg_internal_score", "avg_profiles_sent"], [
    { outcome: "hired at least once", people: 24, avg_internal_score: 71.6, avg_profiles_sent: 4.9 },
    { outcome: "rejected, not hired yet", people: 142, avg_internal_score: 69.9, avg_profiles_sent: 5.9 },
  ]);
  const notes = answerRules([b], "compare hired and rejected");
  assert.ok(notes.some((x) => /hired at least once 24 people/.test(x)));
  assert.ok(notes.some((x) => /avg internal score is about the same/.test(x)), notes.join(" | "));
  assert.ok(!notes.some((x) => /avg profiles sent is about the same/.test(x)), "4.9 vs 5.9 is not small");
  // the small-gap line is a fact, not an order ("still give both numbers … never present it as the reason" was copied, 2026-12-26)
  assert.ok(!notes.some((x) => /about the same/.test(x) && /\b(?:give|say|do not|never)\b/i.test(x)), notes.join(" | "));
});
ok("no 'about the same' next to a group under 5; that group is named as too small (2026-12-26)", () => {
  // a 1-person group: its 24-point gap was once called small, from a rule worked out on the other groups
  const b = block("E1", ["outcome", "people", "avg_internal_score"], [
    { outcome: "hired at least once", people: 1, avg_internal_score: 46 },
    { outcome: "rejected, not hired yet", people: 30, avg_internal_score: 70.4 },
    { outcome: "no company decision yet", people: 12, avg_internal_score: 69.8 },
  ]);
  const notes = answerRules([b], "why are people rejected at Quillon");
  assert.ok(!notes.some((x) => /about the same/.test(x)), notes.join(" | "));
  assert.ok(notes.some((x) => /^Only hired at least once \(1\) has fewer than 5 people \[E1\]: too few for its averages to be compared/.test(x)), notes.join(" | "));
  // every group big enough: the small gap is said, as a fact about this column only
  const big = block("E2", ["outcome", "people", "avg_internal_score"], [b.rows[1], b.rows[2]]);
  assert.ok(answerRules([big], "compare them").some((x) => /^The avg internal score is about the same in every group \[E2\] \(rejected, not hired yet 70\.4 vs no company decision yet 69\.8\): a gap that small explains little on its own/.test(x)));
});
ok("a why question asks for several kinds of evidence (unless a recipe already does)", () => {
  const a = block("E1", ["round", "rejections"], [{ round: "TR1", rejections: 9 }, { round: "HR", rejections: 2 }]);
  const b = block("E2", ["reason", "people"], [{ reason: "skills not shown", people: 7 }, { reason: "marks", people: 2 }]);
  assert.ok(answerRules([a, b], "why are people rejected").some((x) => /kinds of evidence/.test(x)));
  assert.ok(!answerRules([a, b], "why are people rejected", true).some((x) => /kinds of evidence/.test(x)));
  assert.equal(answerRules([a, b], "how many rejections by round").length, 0);
});

// ── products, why sent / selected, what we can do (2026-12-26) ──
const mentors = ["Tanvi", "Orrin", "Ilsa"];
const recipeOf = (q: string, r: Record<string, unknown> = {}) => recipePlan(q, { ...none, ...r } as never, false, undefined, "", mentors)?.recipe ?? null;
ok("product questions about one person are who-is, with the name taken from the question", () => {
  assert.equal(asksWhoIs("Is Corvin Ashby an Edge candidate?", none)?.name, "Corvin Ashby");
  assert.equal(asksWhoIs("Corvin Ashby: edge or academy?", none)?.name, "Corvin Ashby");
  assert.equal(asksWhoIs("Which product is Mirela Quent Doshi from?", none)?.name, "Mirela Quent Doshi");
  assert.equal(asksWhoIs("Is Pell Varo an assessed Academy student?", none)?.name, "Pell Varo");
  assert.equal(asksWhoIs("Who is Pell Varo?", { people: [{ uid: "u-1", name: "Pell Varo" }], companies: [] } as never)?.uid, "u-1");
  // 2026-12-27: one shared word is not the person: "Quent Arvo" is searched by name, not read as the pool's "Arvo Tallis";
  // a typo in the pool person's own name still is that person
  const other = asksWhoIs("Is Quent Arvo an assessed Academy student?", { people: [{ uid: "u-9", name: "Arvo Tallis" }], companies: [] } as never);
  assert.equal(other?.uid, undefined);
  assert.equal(other?.name, "Quent Arvo");
  assert.equal(asksWhoIs("Is Zorvik Talmne an Edge candidate?", { people: [{ uid: "u-2", name: "Zorvik Talmane" }], companies: [] } as never)?.uid, "u-2");
  assert.deepEqual(nameTokens("Divya K. Rao's"), ["divya", "rao"]);
});
ok("not a name: product comparisons, 'who is our top performer', the mentor of someone", () => {
  for (const q of ["Is Academy doing better than Edge?", "Which product has the most hires?", "who is our top performer", "How many Edge 2.0 candidates do we have?"]) assert.equal(asksWhoIs(q, none), null, q);
  assert.equal(asksWhoIs("who is the mentor of Pell Varo", { people: [{ uid: "u-1", name: "Pell Varo" }], companies: [] } as never), null);
});
ok("who-is reads every product's records; a pool person also gets the person overview", () => {
  const p = recipePlan("Is Corvin Ashby an Edge candidate?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "who-is");
  assert.match(String(p.calls[0].sql), /from all_candidates where name ~\* '\\mcorvin' and name ~\* '\\mashby'/);
  assert.ok(guardSql(String(p.calls[0].sql)).ok);
  const q = recipePlan("Who is Pell Varo?", { ...none, people: [{ uid: "u-1", name: "Pell Varo" }] } as never, false, undefined, "", mentors)!;
  // 2026-12-27: a pool person also gets track, mentor, profiles by where they stand and the latest internal round (SQL)
  assert.equal(q.calls[1].tool, "sql");
  assert.match(String(q.calls[1].sql), /from people p .*from shares where uid = p\.uid.*from internal_rounds where uid = p\.uid.*where p\.uid = 'u-1'/);
  assert.ok(guardSql(String(q.calls[1].sql)).ok, guardSql(String(q.calls[1].sql)).error);
  assert.equal(q.calls[2].tool, "person");
  assert.ok(!q.notes?.some((x) => /summarise where their profiles stand/.test(x)));
});
ok("who-is for an Academy assessed person: no Edge record, our score and stage with its mark, and the sends from SQL", () => {
  const plan = { recipe: "who-is", standalone: "Which product Pell Varo is from" };
  const head = String(
    recipeHead(plan, [
      block("E1", ["name", "product", "also_in", "internal_stage", "internal_score"], [{ name: "Pell Varo", product: "Academy assessed", also_in: null, internal_stage: "Academy · Bucket B TR-2 cleared", internal_score: 91 }]),
      block("E2", ["track", "mentor", "profiles_sent", "companies_sent_to", "hired", "rejected", "in_company_rounds", "rounds_not_started", "role_on_hold", "role_closed", "did_not_attend", "other_status", "latest_internal_bucket", "latest_internal_round", "latest_internal_round_mark"], [
        { track: "backend", mentor: "Orrin", profiles_sent: 9, companies_sent_to: 7, hired: 0, rejected: 5, in_company_rounds: 0, rounds_not_started: 1, role_on_hold: 2, role_closed: 1, did_not_attend: 0, other_status: 0, latest_internal_bucket: "B", latest_internal_round: 2, latest_internal_round_mark: 84 },
      ]),
    ]),
  );
  // a DSA level is not a mock round: its stage is said without a round mark
  const dsa = String(
    recipeHead(plan, [
      block("E1", ["name", "product", "also_in", "internal_stage", "internal_score"], [{ name: "Pell Varo", product: "Academy assessed", also_in: null, internal_stage: "DSA L3", internal_score: 86 }]),
      block("E2", ["profiles_sent", "companies_sent_to", "hired", "rejected", "latest_internal_bucket", "latest_internal_round", "latest_internal_round_mark"], [{ profiles_sent: 2, companies_sent_to: 2, hired: 1, rejected: 1, latest_internal_bucket: "A", latest_internal_round: 2, latest_internal_round_mark: 14 }]),
    ]),
  );
  assert.match(dsa, /their latest internal stage \(our own assessment, not a company interview\) is DSA L3 \[E1, E2\]\. We have sent \*\*2\*\* profiles of theirs to \*\*2\*\* companies, hired \*\*1\*\* time: 1 rejected \[E2\]\./);
  assert.doesNotMatch(dsa, /mark of 14/);
  assert.match(head, /^\*\*Pell Varo\*\* is an \*\*Academy assessed\*\* student: in the Academy assessed pool, with no Edge 2\.0 or Edge 1\.0 record \[E1\]\./);
  assert.match(head, /internal score \(our own Academy score, out of 100\) is \*\*91\*\*; their latest internal stage \(our own assessment, not a company interview\) is Bucket B TR-2 cleared, with a mark of 84 in that round \[E1, E2\]/);
  assert.match(head, /We have sent \*\*9\*\* profiles of theirs to \*\*7\*\* companies, with no hire yet: 5 rejected; 1 sent, rounds not started yet; 2 role on hold; 1 role closed before a result \[E2\]\./);
  // an Edge record beside the pool one is said, never "no Edge record"
  const also = String(recipeHead(plan, [block("E1", ["name", "product", "also_in"], [{ name: "Pell Varo", product: "Academy assessed", also_in: "Edge 2.0" }])]));
  assert.match(also, /\(also has an Edge 2\.0 record\)/);
  assert.doesNotMatch(also, /no Edge/);
});
ok("who-is first line: the product in words, or nobody found", () => {
  const plan = { recipe: "who-is", standalone: "Which product Corvin Ashby is from" };
  assert.equal(recipeHead(plan, [block("E1", ["name", "product", "also_in"], [{ name: "Corvin Ashby", product: "Edge 2.0", also_in: null }])]), "**Corvin Ashby** is an **Edge 2.0** candidate [E1]. Company-by-company results are kept only for Academy assessed people, so their company rounds are not in this chat.");
  assert.equal(
    recipeHead(plan, [block("E1", ["name", "product", "also_in", "internal_stage", "internal_score"], [{ name: "Corvin Ashby", product: "Edge 2.0", also_in: null, internal_stage: "Edge 2.0 · TR-2 cleared", internal_score: 88 }])]),
    "**Corvin Ashby** is an **Edge 2.0** candidate [E1]. Their own internal stage (our assessment, not a company interview): Edge 2.0 · TR-2 cleared; internal score 88 [E1]. Company-by-company results are kept only for Academy assessed people, so their company rounds are not in this chat.",
  );
  assert.match(String(recipeHead(plan, [block("E1", ["name", "product"], [{ name: "Corvin Ashby", product: "Academy non-assessed" }])])), /Academy marks but are not in the Academy assessed pool/);
  assert.match(String(recipeHead(plan, [block("E1", ["name", "product"], [])])), /couldn't find anyone called "Corvin Ashby"/);
});
ok("Academy next to Edge is product-compare; one company filters it", () => {
  for (const q of ["Why are Academy placements so low compared to Edge?", "academy vs edge, why do edge students get placed more?", "How many profiles did we share from each product?", "At which round do Academy profiles drop more than Edge profiles?"]) assert.ok(asksProductCompare(q), q);
  assert.equal(recipeOf("Why are Academy placements so low compared to Edge?"), "product-compare");
  const p = recipePlan("At Brellis, how did Academy profiles do compared with Edge profiles?", { ...none, companies: ["Brellis"] } as never, false, undefined, "", mentors)!;
  assert.ok(p.calls.every((c) => /company in \('Brellis'\)/.test(String(c.sql))));
  assert.ok(p.calls.every((c) => guardSql(String(c.sql)).ok), p.calls.map((c) => guardSql(String(c.sql)).error).join(" | "));
});
ok("product-compare first line: one product per line, rates only on 5+ decisions", () => {
  const head = recipeHead({ recipe: "product-compare", standalone: "profiles we sent by product" }, [
    block("E1", ["product", "profiles", "hired", "company_decisions", "hired_pct_of_decisions"], [
      { product: "Academy assessed", profiles: 120, hired: 6, company_decisions: 40, hired_pct_of_decisions: 15 },
      { product: "Edge 2.0", profiles: 9, hired: 1, company_decisions: 3, hired_pct_of_decisions: 33.3 },
      { product: "Not matched to a product", profiles: 50, hired: 2, company_decisions: 9, hired_pct_of_decisions: 22.2 },
    ]),
  ])!;
  assert.match(head, /- Academy assessed: 6 hired of 120 profiles \(15% of 40 company decisions\) \[E1\]/);
  assert.match(head, /- Edge 2\.0: 1 hired of 9 profiles \(1 of 3 company decisions\) \[E1\]/);
  // the unmatched rows keep their hires, with no rate to compare (2026-12-27)
  assert.match(head, /- Not matched to a product \(sheet rows we could not tie to a product\): 2 hired of 50 profiles \[E1\]/);
  assert.match(head, /Companies never recorded why they hired or rejected anyone/);
});
// Edge and Academy as families, External apart, the premise checked first with each direction from SQL (2026-12-27)
const PRODUCT_COLS = ["product", "profiles", "hired", "rejected", "candidate_left", "no_result_yet", "company_decisions", "hired_pct_of_decisions", "hired_pct_of_profiles"];
const PRODUCT_ROWS = [
  { product: "Academy assessed", profiles: 400, hired: 12, rejected: 150, candidate_left: 8, no_result_yet: 230, company_decisions: 162, hired_pct_of_decisions: 7.4, hired_pct_of_profiles: 3 },
  { product: "Academy non-assessed", profiles: 300, hired: 3, rejected: 90, candidate_left: 5, no_result_yet: 202, company_decisions: 93, hired_pct_of_decisions: 3.2, hired_pct_of_profiles: 1 },
  { product: "Edge 2.0", profiles: 800, hired: 16, rejected: 300, candidate_left: 20, no_result_yet: 464, company_decisions: 316, hired_pct_of_decisions: 5.1, hired_pct_of_profiles: 2 },
  { product: "Edge 1.0", profiles: 500, hired: 20, rejected: 160, candidate_left: 10, no_result_yet: 310, company_decisions: 180, hired_pct_of_decisions: 11.1, hired_pct_of_profiles: 4 },
  { product: "External", profiles: 60, hired: 1, rejected: 20, candidate_left: 1, no_result_yet: 38, company_decisions: 21, hired_pct_of_decisions: 4.8, hired_pct_of_profiles: 1.7 },
  { product: "Not matched to a product", profiles: 900, hired: 7, rejected: 200, candidate_left: 30, no_result_yet: 663, company_decisions: 207, hired_pct_of_decisions: 3.4, hired_pct_of_profiles: 0.8 },
];
const FAMILY_COLS = ["family", "profiles", "hired", "rejected", "no_result_yet", "hired_pct_of_profiles"];
const FAMILY_ROWS = [
  { family: "Academy (assessed + non-assessed)", profiles: 700, hired: 15, rejected: 240, no_result_yet: 432, hired_pct_of_profiles: 2.1 },
  { family: "Edge (2.0 + 1.0)", profiles: 1300, hired: 36, rejected: 460, no_result_yet: 774, hired_pct_of_profiles: 2.8 },
  { family: "External", profiles: 60, hired: 1, rejected: 20, no_result_yet: 38, hired_pct_of_profiles: 1.7 },
  { family: "Not matched to a product", profiles: 900, hired: 7, rejected: 200, no_result_yet: 663, hired_pct_of_profiles: 0.8 },
  { family: "All products", profiles: 2960, hired: 59, rejected: 920, no_result_yet: 1907, hired_pct_of_profiles: 2 },
];
const ROUND_COLS = ["product", "round", "reached", "cleared", "rejected", "cleared_pct", "rejected_pct"];
const ROUND_ROWS = [
  { product: "Academy assessed", round: "Resume / profile screening", reached: 100, cleared: 30, rejected: 70, cleared_pct: 30, rejected_pct: 70 },
  { product: "Edge 2.0", round: "Resume / profile screening", reached: 200, cleared: 80, rejected: 120, cleared_pct: 40, rejected_pct: 60 },
  { product: "Edge 1.0", round: "Resume / profile screening", reached: 100, cleared: 50, rejected: 50, cleared_pct: 50, rejected_pct: 50 },
  { product: "Edge (2.0 + 1.0)", round: "Resume / profile screening", reached: 300, cleared: 130, rejected: 170, cleared_pct: 43.3, rejected_pct: 56.7 },
];
ok("product-compare: External apart, Edge and Academy each as one, per-profile rates and round shares from SQL", () => {
  const why = recipePlan("why do edge students get placed more than academy students?", none as never, false, undefined, "", mentors)!;
  assert.equal(why.recipe, "product-compare");
  assert.deepEqual(why.meta?.blocks, ["products", "rounds", "companies", "family", "premise"]);
  assert.ok(why.calls.every((c) => guardSql(String(c.sql)).ok), why.calls.map((c) => guardSql(String(c.sql)).error).join(" | "));
  assert.match(String(why.calls[0].sql), /or product = 'External' then product else 'Not matched to a product' end as product/);
  assert.match(String(why.calls[0].sql), /round\(100\.0 \* sum\(hired\) \/ nullif\(sum\(profiles\), 0\), 1\) as hired_pct_of_profiles/);
  assert.match(String(why.calls[1].sql), /as rejected_pct/);
  assert.match(String(why.calls[1].sql), /union all select 'Edge \(2\.0 \+ 1\.0\)' as product/);
  assert.match(String(why.calls[3].sql), /select 'Edge \(2\.0 \+ 1\.0\)' as family, 1 as o, .* where kind = 'shared' and product in \('Edge 2\.0', 'Edge 1\.0'\)/);
  assert.match(String(why.calls[4].sql), /as academy_rate_higher_than_edge_2, .* as academy_rate_higher_than_edge_1/);
  assert.doesNotMatch(why.notes!.join(" "), /fewer profiles sent/, "the cause is said by code, only where it is true");
  const blocks = [block("E1", PRODUCT_COLS, PRODUCT_ROWS), block("E2", ROUND_COLS, ROUND_ROWS), block("E3", ["company"], []), block("E4", FAMILY_COLS, FAMILY_ROWS), block("E5", ["academy_rate_higher_than_edge_2", "academy_rate_higher_than_edge_1"], [{ academy_rate_higher_than_edge_2: true, academy_rate_higher_than_edge_1: false }])];
  const head = String(recipeHead(why, blocks));
  assert.match(head, /^Edge \(2\.0 \+ 1\.0\) profiles were hired \*\*36\*\* times and Academy \(assessed \+ non-assessed\) profiles \*\*15\*\* times \[E4\]\. Per profile sent, Academy assessed was hired at \*\*3%\*\*, against Edge 2\.0 2% and Edge 1\.0 4% \[E1\]\./);
  assert.match(head, /Against Edge 2\.0, Academy assessed is hired more often per profile, so its fewer hires there come from fewer profiles sent: Academy assessed 400, Edge 2\.0 800 \[E1\]\./);
  assert.match(head, /Against Edge 1\.0, Academy assessed is hired less often per profile too, so the gap there is not only how many profiles we sent \[E1\]\./);
  assert.match(head, /\n\nCompanies never recorded why they hired or rejected anyone/);
  assert.match(head, /- External: 1 hired of 60 profiles/);
  assert.match(head, /Each family together: Academy \(assessed \+ non-assessed\) 15 hired of 700 profiles; Edge \(2\.0 \+ 1\.0\) 36 hired of 1,300 profiles \[E4\]\./);
  assert.ok(verifyAnswer(head, blocks, "why do edge students get placed more than academy students?").ok, JSON.stringify(verifyAnswer(head, blocks)));
  // "how many academy students got placed vs edge": the hires by product, the families, the people
  const many = recipePlan("how many academy students got placed vs edge students", none as never, false, undefined, "", mentors)!;
  assert.deepEqual(many.meta?.blocks, ["products", "family", "people"]);
  const mb = [block("E1", PRODUCT_COLS, PRODUCT_ROWS), block("E2", FAMILY_COLS, FAMILY_ROWS), block("E3", ["assessed_pool_people_hired", "assessed_pool_hired_rows"], [{ assessed_pool_people_hired: 11, assessed_pool_hired_rows: 12 }])];
  const mh = String(recipeHead(many, mb));
  assert.match(mh, /^By hired profiles \(rows in the company sheets, not people\): Academy assessed \*\*12\*\*, Academy non-assessed \*\*3\*\*, Edge 2\.0 \*\*16\*\*, Edge 1\.0 \*\*20\*\* \[E1\]\. Each family together: .* \[E2\]\. From our assessed pool, \*\*11\*\* different people were hired \[E3\]\./);
  assert.match(mh, /- Not matched to a product \(sheet rows we could not tie to a product\): 7 hired of 900 profiles/);
  assert.ok(verifyAnswer(mh, mb, "how many academy students got placed vs edge students").ok, JSON.stringify(verifyAnswer(mh, mb)));
  // one round: Academy assessed's share there first, each Edge product's and both together, all from SQL
  const at = recipePlan("at résumé screening, how do academy assessed profiles do compared to edge?", none as never, false, undefined, "", mentors)!;
  assert.deepEqual(at.meta?.blocks, ["products", "rounds"]);
  const ah = String(recipeHead(at, [block("E1", PRODUCT_COLS, PRODUCT_ROWS), block("E2", ROUND_COLS, ROUND_ROWS)]));
  assert.match(ah, /^At résumé \/ profile screening, \*\*30%\*\* of the Academy assessed profiles that reached it cleared it \(30 of 100\) \[E2\]\. Edge profiles cleared it at 40% \(Edge 2\.0\), 50% \(Edge 1\.0\), 43\.3% for the two Edge products together \[E2\]\./);
  assert.match(ah, /- Edge \(2\.0 \+ 1\.0\): 300 reached, 130 cleared \(43\.3%\), 170 rejected \(56\.7%\) \[E2\]/);
  assert.ok(verifyAnswer(ah, [block("E1", PRODUCT_COLS, PRODUCT_ROWS), block("E2", ROUND_COLS, ROUND_ROWS)], "at résumé screening, how do academy assessed profiles do compared to edge?").ok);
});
ok("why we sent: needs one company; never 'why didn't we send'", () => {
  assert.ok(asksWhySent("Why did we send these people to Brellis?"));
  assert.ok(asksWhySent("what made us send Pell Varo to Brellis?"));
  assert.ok(!asksWhySent("Why didn't we send applicants' profiles?"));
  assert.equal(recipeOf("Why did we send these people to Brellis?", { companies: ["Brellis"] }), "why-sent");
  assert.equal(recipeOf("Why did we send these people?"), null);
  const p = recipePlan("what made us send Pell Varo to Brellis?", { ...none, people: [{ uid: "u-1", name: "Pell Varo" }], companies: ["Brellis"] } as never, false, undefined, "", mentors)!;
  assert.ok(p.calls.every((c) => guardSql(String(c.sql)).ok), p.calls.map((c) => guardSql(String(c.sql)).error).join(" | "));
});
ok("why-sent first line: the tool's score, every score when checked twice, or not recorded", () => {
  const plan = { recipe: "why-sent", standalone: "Why we sent Pell Varo to Brellis" };
  assert.equal(recipeHead(plan, [block("E1", ["name", "fit_score", "meets_must_haves", "must_haves_missing"], [{ name: "Pell Varo", fit_score: 81, meets_must_haves: false, must_haves_missing: "Kafka" }])]), "Our screening tool gave **Pell Varo** a fit score of 81 for Brellis: not every must-have skill found (missing: Kafka) [E1].");
  assert.match(String(recipeHead(plan, [block("E1", ["name", "fit_score", "meets_must_haves"], [{ name: "Pell Varo", fit_score: 90, meets_must_haves: true }, { name: "Pell Varo", fit_score: 70, meets_must_haves: false }])])), /2 times for Brellis: fit scores of 90 and 70, with every must-have skill found in 1 of them/);
  // sent before the tool checked them: the score came later, so it was not why
  const late = String(recipeHead(plan, [block("E1", ["name", "screened_on", "fit_score", "meets_must_haves"], [{ name: "Pell Varo", screened_on: "2026-12-15", fit_score: 95, meets_must_haves: true }]), block("E2", ["name", "shared_on", "status"], [{ name: "Pell Varo", shared_on: "2026-09-25", status: "rejected" }])]));
  assert.match(late, /^We sent \*\*Pell Varo\*\* to Brellis on 25 Sept? 2026, before our screening tool checked them \(15 Dec 2026\), so the tool was not the reason for sending; that reason is not recorded \[E2\]\. /);
  assert.match(String(recipeHead(plan, [block("E1", ["name"], [])])), /no score for \*\*Pell Varo\*\* at Brellis/);
  // never sent there either: no claim of a send (2026-12-26 review)
  assert.match(String(recipeHead(plan, [block("E1", ["name"], []), block("E2", ["name", "shared_on", "status"], [])])), /^We have no record of sending \*\*Pell Varo\*\* to Brellis/);
  const all = { recipe: "why-sent", standalone: "Why we sent these people to Brellis" };
  const head = recipeHead(all, [
    block("E1", ["people_screened", "met_every_must_have", "avg_fit_score", "sent_to_the_company", "people_we_sent", "sent_never_checked_by_the_tool", "sent_before_the_tool_checked_them"], [{ people_screened: 30, met_every_must_have: 12, avg_fit_score: 58, sent_to_the_company: 2, people_we_sent: 3, sent_never_checked_by_the_tool: 1, sent_before_the_tool_checked_them: 1 }]),
    block("E2", ["name", "fit_score"], [{ name: "A", fit_score: 70 }, { name: "B", fit_score: null }, { name: "C", fit_score: null }]),
  ])!;
  assert.match(head, /checked 30 people for Brellis \[E1\]\. Of them, 12 met every must-have skill, and the average fit score was 58 \[E1\]/);
  assert.match(head, /We sent 3 people to Brellis; 1 was never checked by our tool and 1 was sent before it checked them, so why those were sent is not recorded \[E1\]/);
  assert.doesNotMatch(head, /out of 100/);
});
ok("what the hired have in common: everyone hired next to everyone rejected and never hired, by code (2026-12-27)", () => {
  const p = recipePlan("What do hired candidates have that rejected candidates don't?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "why-selected");
  // the whole pool on both sides: comparing with only the people rejected at the hiring companies was an unfair base
  assert.match(String(p.calls[1].sql), /'rejected, never hired'/);
  assert.match(String(p.calls[1].sql), /80 as high_score_from/);
  assert.doesNotMatch(String(p.calls[1].sql), /company in \(/);
  assert.ok(!/\.\s+\S/.test((p.assume ?? "").replace(/\.$/, "")), "one sentence");
  const g = block("E2", ["outcome", "people", "avg_internal_score", "high_score_from", "score_80_plus_pct", "avg_profiles_sent", "job_eligible_pct", "dsa_offline_cleared_pct"], [
    { outcome: "hired at least once", people: 12, avg_internal_score: 72.5, high_score_from: 80, score_80_plus_pct: 40, avg_profiles_sent: 4.2, job_eligible_pct: 90, dsa_offline_cleared_pct: 30 },
    { outcome: "rejected, never hired", people: 80, avg_internal_score: 60.1, high_score_from: 80, score_80_plus_pct: 20, avg_profiles_sent: 5.5, job_eligible_pct: 70, dsa_offline_cleared_pct: 10 },
  ]);
  const sk = block("E3", ["skill", "hired_checked", "hired_found_pct", "rejected_checked", "rejected_found_pct", "all_skills_hired_found_pct", "all_skills_rejected_found_pct"], [
    { skill: "python", hired_checked: 10, hired_found_pct: 90, rejected_checked: 60, rejected_found_pct: 85, all_skills_hired_found_pct: 88.5, all_skills_rejected_found_pct: 80.2 },
  ]);
  const hired = block("E1", ["name", "company", "role"], [{ name: "Zorvik Talmane", company: "Quillon Labs", role: "Backend Intern" }]);
  const head = recipeHead(p, [hired, g, sk])!;
  assert.equal(
    head,
    "**12** people from the pool were hired at least once [E2].\n\nNext to the **80** people rejected and never hired: average internal score **72.5** for the hired against 60.1; 40% of the hired had a score of 80 or more, against 20%; on average 4.2 profiles sent for the hired against 5.5 [E2]. The job's must-have skills were found in 88.5% of the hired profiles' résumé checks and 80.2% of the rejected ones' (our word match) [E3].",
  );
  assert.ok(verifyAnswer(head, [hired, g, sk]).ok, JSON.stringify(verifyAnswer(head, [hired, g, sk])));
  // forty hires or more: the count still comes from the comparison block, so the head stays
  const many = block("E1", ["name", "company", "role"], Array.from({ length: 40 }, (_, i) => ({ name: `Person ${i}`, company: "Quillon Labs", role: "Intern" })));
  assert.match(recipeHead(p, [many, g, sk])!, /^\*\*12\*\* people from the pool were hired at least once \[E2\]\./);
  // one company that hired no one: said plainly, not left to the writer
  const pc = recipePlan("what did quillon labs's hired people have in common", { ...none, companies: ["Quillon Labs"] } as never, false, undefined, "", mentors)!;
  assert.equal(pc.recipe, "why-selected");
  assert.equal(recipeHead(pc, [block("E1", ["name", "company", "role"], []), block("E2", g.columns, []), block("E3", sk.columns, [])]), "Quillon Labs has not hired anyone from our pool yet [E1].");
});
ok("what the hired have in common; what we can do; rejected every profile", () => {
  for (const q of ["What did the people who got selected have in common?", "What do hired people's résumés show that rejected people's résumés don't?", "Who did Brellis select from our pool, and what did they have in common?"]) assert.ok(asksWhySelected(q), q);
  assert.ok(!asksWhySelected("Why do some get selected and others rejected?"), "the comparison recipe answers that");
  for (const q of ["What should we do this month to get more Academy students selected?", "how can we increase selections for academy students", "What should Tanvi's people work on to get selected?"]) assert.ok(asksImprove(q), q);
  assert.ok(asksRejectedAll("Which company rejected every Academy profile we sent, with 5 or more sent?"));
  assert.equal(recipeOf("Which company rejected every Academy profile we sent, with 4 or more sent?"), "rejected-all");
  const p = recipePlan("What should Tanvi's people work on to get selected?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "improve-chances");
  // the open roles are everyone's; every other block is the mentor's people (2026-12-27)
  const roles = p.meta?.blocks as string[];
  assert.ok(p.calls.every((c, i) => roles[i] === "open" || /mentor = 'Tanvi'/.test(String(c.sql))), p.calls.map((c) => String(c.sql)).join("\n"));
  for (const plan of [p, recipePlan("What did the people who got selected have in common?", none, false, undefined, "", mentors)!, recipePlan("Which company rejected every Academy profile we sent, with 5 or more sent?", none, false, undefined, "", mentors)!])
    assert.ok(plan.calls.every((c) => guardSql(String(c.sql)).ok), plan.calls.map((c) => guardSql(String(c.sql)).error).join(" | "));
});
ok("what to do for more placements: where things stand first, by code (2026-12-27, n059)", () => {
  const p = recipePlan("what should we do this month to get more placements?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "improve-chances");
  assert.deepEqual((p.meta?.blocks as string[]).slice(0, 4), ["now", "open", "unsent", "rounds"]);
  assert.match(String(p.calls[0].sql), /hired_month = '\d{4}-\d{2}' \) as hires_in_month|hired_month = '\d{4}-\d{2}'\) as hires_in_month/);
  // 2026-12-27: each job once (jobsOnce), so a job listed twice is one open role and counts as sent when any line records a profile
  assert.match(String(p.calls[1].sql), /academy_sent = 0 and profiles_in_sheet = 0\) as open_roles_with_no_profile_sent/);
  assert.match(String(p.calls[1].sql), /group by role_key/);
  for (const c of p.calls) assert.ok(guardSql(String(c.sql)).ok, String(c.sql));
  assert.ok(!/[.!?]["')\]]*\s+\S/.test(String(p.assume).replace(/[.!?]["')\]]*\s*$/, "")), String(p.assume));
  const fixture = [
    block("E1", ["profiles_sent", "hired_profiles", "hires_in_month", "in_company_rounds", "in_process", "awaiting", "on_hold"], [{ profiles_sent: 900, hired_profiles: 20, hires_in_month: 1, in_company_rounds: 12, in_process: 9, awaiting: 3, on_hold: 150 }]),
    block("E2", ["open_roles", "openings_in_open_roles", "open_roles_with_no_profile_sent"], [{ open_roles: 40, openings_in_open_roles: 120, open_roles_with_no_profile_sent: 11 }]),
    block("E3", ["unsent_matches", "people"], [{ unsent_matches: 90, people: 30 }]),
    block("E4", ["round_of_rejection", "rejections", "people"], [{ round_of_rejection: "Resume / profile screening", rejections: 100, people: 60 }, { round_of_rejection: "Technical round 1", rejections: 50, people: 40 }]),
  ];
  const meta = { ...p.meta, month: "Quillmonth 2031", current: true };
  const head = recipeHead({ ...p, meta }, fixture)!;
  assert.equal(
    head,
    "**Quillmonth 2031 so far: 1 hire** [E1]. Right now **12** profiles are in company rounds (9 in process, 3 awaiting a result) and 150 are on hold [E1]. The CRPs master has **40** open roles (120 openings), 11 of them with no profile sent yet [E2]. Our job matching has **90** unsent matches of pool people to open roles (30 people) [E3]. Most rejections of our people happen at résumé / profile screening (100 rejections, 60 people), then technical round 1 (50) [E4].",
  );
  assert.ok(verifyAnswer(head, fixture).ok, JSON.stringify(verifyAnswer(head, fixture)));
  // a month that is over is said as it ended, without "so far"
  assert.match(recipeHead({ ...p, meta: { ...meta, current: false } }, fixture)!, /^\*\*Quillmonth 2031: 1 hire\*\* \[E1\]\./);
  // 2026-12-27: a month name one or two months ahead is the coming month (no record yet), not that month of this year
  const coming = improvePlan("how do we get more hires in January", none, "", "2026-12-20")!;
  assert.equal(coming.meta?.month, "", "January asked in December: no month filter");
  assert.match(String(coming.assume), /January 2027 has not started/);
  assert.doesNotMatch(String((coming.calls[0] as { sql?: string }).sql), /hires_in_month/);
  const past = improvePlan("how can we improve placements in November", none, "", "2026-12-20")!;
  assert.equal(past.meta?.month, "November 2026");
  assert.equal(past.meta?.current, false);
  assert.equal(improvePlan("what to do to get more placements in December", none, "", "2026-12-20")!.meta?.current, true);
  // no month asked: every hire out of every profile sent
  const all = recipePlan("What to do to get more placements?", none, false, undefined, "", mentors)!;
  assert.match(recipeHead(all, fixture)!, /^So far \*\*20\*\* of the 900 profiles we sent were hired \[E1\]\./);
});
ok("are we sending the right profiles: our sends, not the tool's picks, answered by code (2026-12-27, n060 / r09)", () => {
  for (const q of ["are we sending the right profiles? how do we check and fix it?", "Are we sending right profiles, are we sending correctly, if it is wrong , how to fix the issue?", "is the quality of our profiles good enough?"]) {
    const p = recipePlan(q, none, false, undefined, "", mentors);
    assert.equal(p?.recipe, "send-quality", q);
  }
  // the tool named: its own picks
  assert.equal(recipePlan("is our screening tool picking the right profiles?", none, false, undefined, "", mentors)?.recipe, "tool-outcome");
  assert.ok(!asksToolOutcome("are we sending the right profiles?"));
  const p = recipePlan("are we sending the right profiles? how do we check and fix it?", none, false, undefined, "", mentors)!;
  for (const c of p.calls) assert.ok(guardSql(String(c.sql)).ok, String(c.sql));
  assert.deepEqual(p.meta?.blocks, ["products", "base", "skills", "tool", "reviews"]);
  const fixture = [
    block("E1", ["product", "reached", "cleared", "rejected", "decided", "pass_pct"], [
      { product: "Academy assessed", reached: 300, cleared: 100, rejected: 150, decided: 250, pass_pct: 40 },
      { product: "Edge 2.0", reached: 500, cleared: 240, rejected: 160, decided: 400, pass_pct: 60 },
    ]),
    block("E2", ["rejected_at_resume_screening", "people_rejected_there", "companies_that_rejected_there", "rejected_profiles_all_rounds", "resume_share_of_rejections_pct"], [{ rejected_at_resume_screening: 150, people_rejected_there: 70, companies_that_rejected_there: 30, rejected_profiles_all_rounds: 400, resume_share_of_rejections_pct: 37.5 }]),
    block("E3", ["profiles", "profiles_checked", "profiles_missing_a_must_have", "must_haves_found_pct"], [
      { profiles: "rejected at résumé screening", profiles_checked: 140, profiles_missing_a_must_have: 35, must_haves_found_pct: 80 },
      { profiles: "got past résumé screening", profiles_checked: 200, profiles_missing_a_must_have: 48, must_haves_found_pct: 82 },
    ]),
    block("E4", ["sent_profiles_scored_by_our_tool", "scored_before_sending", "tool_first_run", "sent_since_its_first_run"], [{ sent_profiles_scored_by_our_tool: 30, scored_before_sending: 12, tool_first_run: "2031-03-04", sent_since_its_first_run: 44 }]),
    block("E5", ["reviews", "sent_after_review", "held_back_by_review", "top_reason_held_back", "top_reason_count"], [{ reviews: 1000, sent_after_review: 100, held_back_by_review: 900, top_reason_held_back: "JD skills not shown in projects or work", top_reason_count: 400 }]),
  ];
  const head = recipeHead(p, fixture)!;
  assert.equal(
    head,
    [
      "**Not as well as Edge's**: at the companies' résumé / profile screening, Academy assessed profiles clear 40% of the time (100 of 250 decided), against 60% for Edge 2.0 (240 of 400) [E1]. That round turns down **150** of all 400 rejected profiles (37.5%), before any interview [E2]. The companies did not write down why.",
      `By our word match, 35 of the 140 profiles rejected there miss at least one must-have skill of their job in the résumé, against 48 of the 200 that got past it: about the same share, so the must-have words alone do not explain it [E3]. Our screening tool, running since 4 Mar 2031, has scored **30** of the profiles we sent (a person for a company), 12 of them before we sent them; 44 profiles were sent after its first run [E4]. Our own reviews passed 100 applications and held back **900**; the most common reason: "JD skills not shown in projects or work" (400) [E5].`,
    ].join("\n\n"),
  );
  assert.ok(verifyAnswer(head, fixture).ok, JSON.stringify(verifyAnswer(head, fixture)));
  // never "the tool checked every profile"
  assert.doesNotMatch(head, /tool (?:has )?(?:checked|scored|screened) (?:all|every|each)/);
});
ok("rejected every profile: no floor unless asked, the totals from SQL, 'before any interview' only when true (2026-12-27)", () => {
  const p = recipePlan("companies where every profile we sent got rejected", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "rejected-all");
  assert.equal(p.meta?.floor, 0);
  assert.match(String(p.calls[0].sql), /having count\(\*\) >= 1 and count\(\*\) = count\(\*\) filter \(where status = 'rejected'\)/);
  assert.match(String(p.calls[0].sql), /count\(\*\) over \(\) as companies_that_rejected_every_profile, sum\(count\(\*\)\) over \(\) as profiles_at_these_companies/);
  assert.ok(p.calls.every((c) => guardSql(String(c.sql)).ok), p.calls.map((c) => guardSql(String(c.sql)).error).join(" | "));
  assert.equal(recipePlan("Which company rejected every Academy profile we sent, with 5 or more sent?", none, false, undefined, "", mentors)!.meta?.floor, 5);
  const cols = ["company", "profiles_sent", "people", "all_rejected_before_any_interview", "companies_that_rejected_every_profile", "profiles_at_these_companies"];
  const blocks = [
    block("E1", cols, [
      { company: "Quillon", profiles_sent: 6, people: 6, all_rejected_before_any_interview: true, companies_that_rejected_every_profile: 3, profiles_at_these_companies: 11 },
      { company: "Zentro", profiles_sent: 4, people: 3, all_rejected_before_any_interview: false, companies_that_rejected_every_profile: 3, profiles_at_these_companies: 11 },
      { company: "Brellis", profiles_sent: 1, people: 1, all_rejected_before_any_interview: true, companies_that_rejected_every_profile: 3, profiles_at_these_companies: 11 },
    ]),
    block("E2", ["company", "round_of_rejection", "rejections"], []),
    block("E3", ["companies_with_no_hire_nothing_active_some_rejected", "profiles_sent_to_them"], [{ companies_with_no_hire_nothing_active_some_rejected: 7, profiles_sent_to_them: 30 }]),
  ];
  const head = String(recipeHead(p, blocks));
  assert.match(head, /^\*\*3\*\* companies rejected every profile we sent: \*\*11\*\* profiles in all \[E1\]\.\n\nThe largest: \*\*Quillon\*\* 6, Zentro 4, Brellis 1 \[E1\]\.\n\nCounting every company with no hire and no one still in its process, \*\*7\*\* have at least one rejection \[E3\]\./);
  assert.match(head, /- Quillon: 6 profiles, 6 people; all rejected before any interview \(at résumé screening or a test\) \[E1\]\n- Zentro: 4 profiles, 3 people \[E1\]/);
  assert.doesNotMatch(head, /or more sent/);
  assert.ok(verifyAnswer(head, blocks, "companies where every profile we sent got rejected").ok, JSON.stringify(verifyAnswer(head, blocks)));
  assert.equal(recipeHead(p, [block("E1", cols, [])]), "No company rejected every profile we sent [E1].");
});
ok("stage loss: which round loses the most profiles, the pool first, then every product; why and Edge go elsewhere (2026-12-27)", () => {
  const route = (q: string, cos: string[] = []) => recipePlan(q, { ...none, companies: cos } as never, false, undefined, "", mentors)?.recipe;
  for (const q of ["which stage do we lose most people at Quillon?", "where are our profiles getting rejected most?", "drop-off by stage for Quillon", "which step do most profiles fail at?", "which round has the most rejections?", "where did they get rejected at Quillon?"])
    assert.equal(route(q, /Quillon/.test(q) ? ["Quillon"] : []), "stage-loss", q);
  // the résumé STAGE named, "what happened / how did we do" there: this table, never the résumé links (2026-12-27)
  for (const q of ["what happened at Quillon's résumé stage?", "how did our profiles do at the CV screening round for Quillon", "how are we doing at the profile screening stage"]) {
    assert.equal(route(q, /Quillon/.test(q) ? ["Quillon"] : []), "stage-loss", q);
    assert.ok(!asksResumeLinks(q), q);
  }
  assert.ok(asksResumeLinks("send me Quillon's resumes") && asksResumeLinks("resume links of people we sent to Quillon"), "a file asked for stays a file");
  for (const q of ["why do we lose most people at Quillon?", "where do we lose Edge profiles?", "which stage is the Quillon process at?", "where do Academy profiles drop compared to Edge?", "where do people drop in HubSpot applications?", "who did Quillon reject and in which round?", "what should we prepare students for at Quillon, based on where they were rejected?"])
    assert.notEqual(route(q, /Quillon/.test(q) ? ["Quillon"] : []), "stage-loss", q);
  const p = recipePlan("which stage do we lose most people at Quillon?", { ...none, companies: ["Quillon"] } as never, false, undefined, "", mentors)!;
  assert.deepEqual(p.meta?.blocks, ["stages", "rounds", "total"]);
  assert.match(String(p.calls[0].sql), /sum\(count\(\*\)\) over \(\) as rejected_in_all/);
  assert.match(String(p.calls[2].sql), /from product_funnel where kind = 'shared' and company = 'Quillon'/);
  assert.ok(p.calls.every((c) => guardSql(String(c.sql)).ok), p.calls.map((c) => guardSql(String(c.sql)).error).join(" | "));
  // a month cuts the pool only: the company sheets keep no send month for the other products
  const m = recipePlan("Where do we lose our candidates in December 2026?", none, false, undefined, "", mentors)!;
  assert.deepEqual(m.meta?.blocks, ["stages"]);
  assert.match(String(m.calls[0].sql), /shared_month = '2026-12'/);
  const stageCols = ["round_of_rejection", "rejected_profiles", "people", "pct_of_rejections", "rejected_in_all", "profiles_sent"];
  const blocks = [
    block("E1", stageCols, [
      { round_of_rejection: "Resume / profile screening", rejected_profiles: 7, people: 7, pct_of_rejections: 58.3, rejected_in_all: 12, profiles_sent: 19 },
      { round_of_rejection: "Online assessment", rejected_profiles: 3, people: 3, pct_of_rejections: 25, rejected_in_all: 12, profiles_sent: 19 },
      { round_of_rejection: "Round not recorded", rejected_profiles: 2, people: 2, pct_of_rejections: 16.7, rejected_in_all: 12, profiles_sent: 19 },
    ]),
    block("E2", ["round", "rejected", "reached", "cleared", "rejected_pct_of_reached"], [
      { round: "Resume / profile screening", rejected: 41, reached: 90, cleared: 40, rejected_pct_of_reached: 45.6 },
      { round: "Technical round 1", rejected: 9, reached: 30, cleared: 18, rejected_pct_of_reached: 30 },
    ]),
    block("E3", ["profiles_in_company_sheets", "rejected_in_all_products", "hired", "candidate_dropped_out", "no_final_result_yet"], [{ profiles_in_company_sheets: 120, rejected_in_all_products: 64, hired: 3, candidate_dropped_out: 5, no_final_result_yet: 48 }]),
  ];
  const head = String(recipeHead(p, blocks));
  assert.match(head, /^At \*\*Quillon\*\*, we lose the most assessed-pool profiles at \*\*résumé \/ profile screening\*\*: \*\*7\*\* of the \*\*12\*\* rejected, or 58\.3% \(\*\*19\*\* sent\) \[E1\]\.\n\nNext: online assessment \*\*3\*\* \[E1\]\.\n\n\*\*2\*\* more were rejected at a round not recorded in the sheet \[E1\]\./);
  assert.match(head, /Counting every product in Quillon's sheets \(Academy, Edge and the rest\), \*\*64\*\* profiles were rejected in all \[E3\]\.\n\nFor every product, round by round: résumé \/ profile screening \*\*41\*\*, technical round 1 \*\*9\*\* \[E2\]\./);
  assert.match(head, /did not write down why/);
  assert.ok(verifyAnswer(head, blocks, "which stage do we lose most people at Quillon?").ok, JSON.stringify(verifyAnswer(head, blocks)));
  assert.match(String(recipeHead(p, [block("E1", stageCols, [])])), /^None of the assessed-pool profiles we sent to \*\*Quillon\*\* is recorded as rejected \[E1\]\./);
  const one = [block("E1", stageCols, [{ round_of_rejection: "Resume / profile screening", rejected_profiles: 6, people: 6, pct_of_rejections: 100, rejected_in_all: 6, profiles_sent: 8 }])];
  const oneHead = String(recipeHead(p, one));
  assert.match(oneHead, /^At \*\*Quillon\*\*, all \*\*6\*\* rejected assessed-pool profiles were rejected at \*\*résumé \/ profile screening\*\* \(\*\*8\*\* sent\) \[E1\]\./);
  assert.ok(verifyAnswer(oneHead, one, "where did they get rejected at Quillon?").ok, JSON.stringify(verifyAnswer(oneHead, one)));
});
ok("a mentor named in a why question narrows the plan to their people", () => {
  assert.equal(mentorIn("Why are Tanvi's students getting rejected?", mentors), "Tanvi");
  assert.equal(mentorIn("Tanvi and Orrin's people", mentors), "");
  const p = recipePlan("Why are Tanvi's students getting rejected?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "why-outcome");
  assert.ok(/mentor = 'Tanvi'/.test(String(p.calls[0].sql)));
  // 2026-12-27: the profiles of Tanvi's people come first (the baseline block), then the rounds
  const base = block("E1", ["profiles_sent", "people_sent", "companies", "hired_profiles", "hired_people", "hired_pct", "rejected", "rejected_at_resume_screening", "resume_share_of_rejections_pct", "closed_or_on_hold", "closed_or_on_hold_pct", "in_company_rounds", "sent_no_reply_yet", "no_shows"], [{ profiles_sent: 30, people_sent: 11, companies: 9, hired_profiles: 2, hired_people: 2, hired_pct: 6.7, rejected: 12, rejected_at_resume_screening: 5, resume_share_of_rejections_pct: 41.7, closed_or_on_hold: 14, closed_or_on_hold_pct: 46.7, in_company_rounds: 1, sent_no_reply_yet: 1, no_shows: 0 }]);
  const groups = block("E2", ["outcome", "people"], [{ outcome: "hired at least once", people: 2 }, { outcome: "rejected, not hired yet", people: 9 }]);
  const mh = String(recipeHead(p, [base, groups]));
  assert.match(mh, /^We sent \*\*30\*\* profiles \(11 people\) to 9 companies for Tanvi's people: \*\*2\*\* were hired \(6\.7% of the profiles, 2 people\), \*\*12\*\* were rejected \(5 of them at résumé screening, 41\.7%\), and \*\*14\*\* \(46\.7%\) ended with the role closed or on hold \[E1\]\./);
  assert.ok(verifyAnswer(mh, [base, groups], "Why are Tanvi's students getting rejected?").ok);
});
ok("skills questions are not 'who gets rejected the most'", () => {
  assert.ok(!asksRejectedMost("Which must-have skill is most often missing from the résumés of people rejected at the résumé stage?"));
});
ok("gender is never guessed", () => {
  const p = recipePlan("Which girls in the pool got hired?", none, false, undefined, "", mentors)!;
  assert.equal(p.intent, "not_in_data");
  assert.equal(p.reply, GENDER_REPLY);
  assert.equal(p.calls.length, 0);
});
ok("terms: words after 'mean', and the four products", () => {
  assert.match(String(termPlan("What does 'on hold' mean for a profile?")?.reply), /on hold = the company paused the role/);
  assert.equal(termPlan("What is the difference between an Academy assessed and a non-assessed candidate?")?.reply, PRODUCTS_REPLY);
  assert.equal(termPlan("What is the difference between Academy and Edge hire rates?"), null);
});
ok("our own TR rounds are not explained as the company's", () => {
  assert.doesNotMatch(new Explainer().apply("Their internal stage is Edge 2.0 · TR-2 cleared."), /company's/);
  assert.doesNotMatch(new Explainer().apply("Which other candidates have cleared the TR-2 round in Bucket A?"), /company's/);
  assert.match(new Explainer().apply("Two people cleared TR-2 at the company."), /TR-2 \(the company's second technical interview\)/);
});
ok("a short 'which companies' list is named in full", () => {
  const b = block("E1", ["company", "people_hired"], [{ company: "Brellis", people_hired: 4 }, { company: "Quorra", people_hired: 2 }, { company: "Tamsin", people_hired: 1 }]);
  assert.ok(answerRules([b], "Which companies hired Academy students?").some((x) => /Name every company in \[E1\] \(3 rows\)/.test(x)));
  assert.ok(!answerRules([b], "Which companies hired Academy students?", true).some((x) => /Name every/.test(x)));
});

ok("the résumé of our latest hire is a link, not 'what hired people share'", () => {
  for (const q of ["Share the résumé of our latest Academy hire", "send the resume of our latest hire"]) {
    assert.ok(asksResumeLinks(q), q);
    assert.ok(!asksWhySelected(q), q);
    const p = recipePlan(q, none, false, undefined, "", mentors)!;
    assert.equal(p.recipe, "hired-resume", q);
    assert.match(String(p.calls[0].sql), /status = 'selected'.* limit 1$/);
    for (const c of p.calls) assert.ok(guardSql(String(c.sql)).ok, String(c.sql));
  }
  assert.ok(!asksResumeLinks("Which must-have skill is most often missing from the résumés of people rejected at the résumé stage?"));
  assert.ok(asksWhySelected("What do hired résumés show that rejected ones don't?"));
  const p = recipePlan("Share the résumé of our latest Academy hire", none, false, undefined, "", mentors)!;
  const head = recipeHead(p, [block("E1", ["name", "company", "role", "hired_on", "hired_month"], [{ name: "Pell Varo", company: "Brellis", role: "Business Analyst", hired_on: "2026-12-23", hired_month: "2026-12" }]), block("E2", ["name", "resume_url"], [{ name: "Pell Varo", resume_url: "https://example.com/r.pdf" }])]);
  assert.equal(head, "Our latest hire is **Pell Varo**: hired at **Brellis** (Business Analyst) on 23 Dec 2026 [E1].");
});
ok("missing must-have skills: one pass, the stage and the mentor kept", () => {
  const p = recipePlan("Which must-have skill is most often missing from the résumés of people rejected at the résumé stage?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "missing-skills");
  assert.equal(p.calls.filter((c) => /from skill_match/.test(String(c.sql))).length, 1);
  assert.match(String(p.calls[0].sql), /drop_stage = 'Resume \/ profile screening'/);
  for (const c of p.calls) assert.ok(guardSql(String(c.sql)).ok, String(c.sql));
  const m = recipePlan("Tanvi's people rejected at the résumé stage: which must-have skills were missing from their résumés?", none, false, undefined, "", mentors)!;
  assert.equal(m.recipe, "missing-skills");
  assert.match(String(m.calls[0].sql), /mentor = 'Tanvi'/);
  assert.equal(recipeHead(p, [block("E1", ["skill", "rejected_profiles_missing_it", "rejected_profiles_checked", "missing_pct"], [{ skill: "kotlin", rejected_profiles_missing_it: 9, rejected_profiles_checked: 12, missing_pct: 75 }])]), "**kotlin** is the must-have skill most often missing: from 9 of 12 rejected profiles checked for it [E1].");
  assert.ok(!asksMissingSkills("do the profiles rejected by Brellis have the must-have skills in their resumes?"));
  // 2026-12-27 (n063): "rejected résumés" are the ones turned down at résumé screening; how many of them miss a must-have
  // comes from the same pass and opens the answer, next to the rejected profiles' count
  const rr = recipePlan("most common must-have skills missing in rejected résumés", none, false, undefined, "", mentors)!;
  assert.equal(rr.recipe, "missing-skills");
  assert.match(String(rr.calls[0].sql), /drop_stage = 'Resume \/ profile screening'/);
  assert.match(String(rr.calls[0].sql), /as profiles_missing_a_must_have/);
  assert.equal(rr.calls.filter((c) => /from skill_match/.test(String(c.sql))).length, 1);
  assert.ok(guardSql(String(rr.calls[0].sql)).ok, guardSql(String(rr.calls[0].sql)).error);
  const sk = block("E1", ["skill", "rejected_profiles_missing_it", "rejected_profiles_checked", "missing_pct", "profiles_checked", "profiles_missing_a_must_have"], [
    { skill: "kotlin", rejected_profiles_missing_it: 9, rejected_profiles_checked: 12, missing_pct: 75, profiles_checked: 118, profiles_missing_a_must_have: 31 },
    { skill: "golang", rejected_profiles_missing_it: 4, rejected_profiles_checked: 20, missing_pct: 20, profiles_checked: 118, profiles_missing_a_must_have: 31 },
  ]);
  const tot = block("E2", ["rejected_profiles", "people", "companies"], [{ rejected_profiles: 120, people: 64, companies: 25 }]);
  const rh = recipeHead(rr, [sk, tot])!;
  assert.equal(rh, "Of the **120** profiles rejected at résumé screening (64 people, 25 companies) [E2], **31** miss at least one must-have skill of their job in the résumé, by our word match over the 118 with a résumé on file [E1]. Most often missing: kotlin (9 of 12 checked), golang (4 of 20 checked) [E1].");
  assert.ok(verifyAnswer(rh, [sk, tot]).ok, JSON.stringify(verifyAnswer(rh, [sk, tot])));
  for (const q of ["which must-haves are missing from resumes that got rejected?", "skills missing in the CVs which were rejected"]) assert.match(String(recipePlan(q, none, false, undefined, "", mentors)?.calls[0].sql), /drop_stage = 'Resume \/ profile screening'/, q);
});
ok("the screening tool's shortlist next to what companies did", () => {
  const p = recipePlan("Of the people our screening tool shortlisted, how many did the company select?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "tool-outcome");
  for (const c of p.calls) assert.ok(guardSql(String(c.sql)).ok, String(c.sql));
  assert.ok(!asksToolOutcome("Who built a tool that turns meeting recordings into timelines?"));
  const head = recipeHead(p, [block("E1", ["tool_said", "people", "checks", "sent", "hired", "rejected", "no_result_yet", "sent_before_the_tool_checked"], [{ tool_said: "shortlisted by the tool", people: 40, checks: 48, sent: 6, hired: 1, rejected: 2, no_result_yet: 3, sent_before_the_tool_checked: 0 }, { tool_said: "screened, not shortlisted", people: 90, checks: 90, sent: 4, hired: 0, rejected: 4, no_result_yet: 0, sent_before_the_tool_checked: 5 }])]);
  // people (not person-company pairs), and only sends made after the tool's check (2026-12-26 review)
  assert.equal(head, "Our screening tool shortlisted 40 people (48 checks across companies); after it checked them, we sent 6 of those to that company: 1 hired, 2 rejected, 3 with no result yet [E1]. Of the 90 people it checked but did not shortlist, we sent 4 after the check: 0 hired, 4 rejected, 0 with no result yet [E1]. 5 more had been sent before the tool checked them, so those results say nothing about the tool.");
  assert.match(String(p.calls[0].sql), /s\.shared_on >= t\.first_checked/);
  // 2026-12-27: "(263 times across companies)" was flagged as a wrong count of the "tool" near it; "checks" binds the number
  const two = block("E1", ["tool_said", "people", "checks", "sent", "hired", "rejected", "no_result_yet", "sent_before_the_tool_checked"], [{ tool_said: "shortlisted by the tool", people: 150, checks: 260, sent: 13, hired: 0, rejected: 1, no_result_yet: 12, sent_before_the_tool_checked: 8 }, { tool_said: "screened, not shortlisted", people: 250, checks: 690, sent: 6, hired: 0, rejected: 1, no_result_yet: 5, sent_before_the_tool_checked: 12 }]);
  const th = recipeHead(p, [two])!;
  assert.ok(verifyAnswer(th, [two]).ok, JSON.stringify(verifyAnswer(th, [two])));
});
ok("does X go with getting hired: one thing we hold, grouped, small groups flagged", () => {
  const p = recipePlan("Does a higher internal score mean a better chance of getting hired?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "driver");
  for (const c of p.calls) assert.ok(guardSql(String(c.sql)).ok, String(c.sql));
  assert.match(String(asksDriver("Do job eligible people get hired more often?")?.title), /job eligibility/);
  assert.equal(asksDriver("Does a higher fit score mean a better chance of getting hired?"), null);
  assert.equal(asksDriver("what does internal score mean and how many people got hired?"), null);
  // 2026-12-27 (n066): everyone in the pool, in the team's bands, with the share over the people we sent next to it
  assert.match(String(p.calls[0].sql), /'scoring 80 or more'/);
  assert.match(String(p.calls[0].sql), /'scoring 60 to 69'/);
  assert.match(String(p.calls[0].sql), /from people p left join/);
  assert.match(String(p.calls[0].sql), /hired_pct_of_sent/);
  const cols = ["internal_score_band", "people", "people_sent", "hired", "hired_pct_of_people", "hired_pct_of_sent"];
  const rows = [
    { internal_score_band: "scoring 80 or more", people: 50, people_sent: 40, hired: 10, hired_pct_of_people: 20, hired_pct_of_sent: 25 },
    { internal_score_band: "scoring 70 to 79", people: 30, people_sent: 20, hired: 3, hired_pct_of_people: 10, hired_pct_of_sent: 15 },
    { internal_score_band: "scoring 60 to 69", people: 40, people_sent: 25, hired: 2, hired_pct_of_people: 5, hired_pct_of_sent: 8 },
    { internal_score_band: "scoring below 60", people: 200, people_sent: 80, hired: 4, hired_pct_of_people: 2, hired_pct_of_sent: 5 },
    { internal_score_band: "score not recorded", people: 9, people_sent: 1, hired: 0, hired_pct_of_people: 0, hired_pct_of_sent: 0 },
  ];
  const head = recipeHead(p, [block("E1", cols, rows)])!;
  assert.equal(
    head,
    "**Yes**: **20%** of the people scoring 80 or more were hired (10 of 50), against **2%** of the people scoring below 60 (4 of 200) [E1]. In between: 10% of the people scoring 70 to 79 (3 of 30) and 5% of the people scoring 60 to 69 (2 of 40) [E1]. Counting only the people we sent to a company: 25% of those scoring 80 or more were hired (10 of 40), against 5% of those scoring below 60 (4 of 80) [E1].",
  );
  assert.ok(verifyAnswer(head, [block("E1", cols, rows)]).ok);
  // a band in between doing as well as the top: "partly", and the share does not rise step by step
  const bumpy = rows.map((r) => (r.internal_score_band === "scoring 60 to 69" ? { ...r, hired: 9, hired_pct_of_people: 22.5 } : r));
  assert.match(recipeHead(p, [block("E1", cols, bumpy)])!, /^\*\*Partly\*\*: .+, so the share does not rise step by step \[E1\]\./);
  // the other way round, and never a "no" when the top does better
  const flipped = rows.map((r) => (r.internal_score_band === "scoring below 60" ? { ...r, hired: 60, hired_pct_of_people: 30 } : r));
  assert.match(recipeHead(p, [block("E1", cols, flipped)])!, /^\*\*No, the other way round\*\*/);
  // one company: its decisions are the base (most of the pool never applied there)
  const pc = recipePlan("Does a higher internal score mean a better chance of getting hired at Quillon Labs?", { ...none, companies: ["Quillon Labs"] } as never, false, undefined, "", mentors)!;
  assert.equal(pc.recipe, "driver");
  assert.match(String(pc.calls[0].sql), /people_with_a_decision/);
  const one = recipeHead(pc, [block("E1", ["internal_score_band", "people_with_a_decision", "hired", "hired_pct"], [{ internal_score_band: "scoring 80 or more", people_with_a_decision: 20, hired: 5, hired_pct: 25 }, { internal_score_band: "scoring below 60", people_with_a_decision: 3, hired: 0, hired_pct: 0 }])]);
  assert.equal(one, "**Hired share by internal score** (people with at least one company decision; hired at least once):\n- scoring 80 or more: 5 of 20 hired (25%) [E1]\n- scoring below 60: 0 of 3 hired (too few to compare) [E1]");
  // a blank track is no track
  const tp = recipePlan("Does the track affect the chance of getting hired?", none, false, undefined, "", mentors)!;
  assert.equal(tp.recipe, "driver");
  assert.match(String(tp.calls[0].sql), /p\.track is not null/);
  assert.doesNotMatch(String(tp.calls[0].sql), /'not recorded'/);
});
ok("Academy vs Edge: the rounds where Academy drops more, by code", () => {
  const p = recipePlan("At which round do Academy profiles drop more than Edge profiles?", none, false, undefined, "", mentors)!;
  assert.equal(p.recipe, "product-compare");
  const e1 = block("E1", ["product", "profiles", "hired", "rejected", "candidate_left", "no_result_yet", "company_decisions", "hired_pct_of_decisions"], [{ product: "Academy assessed", profiles: 100, hired: 5, rejected: 45, company_decisions: 50, hired_pct_of_decisions: 10 }]);
  // the fixture plays the SQL: both shares are columns (2026-12-27: the head no longer works them out)
  const r = (product: string, round: string, reached: number, cleared: number, rejected: number) => ({ product, round, reached, cleared, rejected, cleared_pct: Math.round((1000 * cleared) / reached) / 10, rejected_pct: Math.round((1000 * rejected) / reached) / 10 });
  const e2 = block("E2", ["product", "round", "reached", "cleared", "rejected", "cleared_pct", "rejected_pct"], [r("Academy assessed", "Resume / profile screening", 100, 30, 60), r("Edge 2.0", "Resume / profile screening", 200, 90, 100), r("Edge 1.0", "Resume / profile screening", 100, 50, 40), r("Academy assessed", "Online assessment", 40, 30, 10), r("Edge 2.0", "Online assessment", 50, 20, 30), r("Edge 1.0", "Online assessment", 60, 30, 20)]);
  const head = String(recipeHead(p, [e1, e2]));
  assert.match(head, /- Resume \/ profile screening: Academy assessed 30% \(30 of 100\) vs Edge 2\.0 45% \(90 of 200\), Edge 1\.0 50% \(50 of 100\) \[E2\]/);
  assert.match(head, /clears more than every Edge product at online assessment: 75% \(30 of 40\)/);
  assert.match(head, /The round with the most Academy assessed rejections is resume \/ profile screening: 60 rejected there \[E2\]/);
  assert.doesNotMatch(head, /\b70\b|\b20\+/);
  // one round asked: that round only; "how many from each product": the counts only
  const rp = recipePlan("Résumé-stage rejection rate by product: Academy vs Edge", none, false, undefined, "", mentors)!;
  assert.equal(rp.recipe, "product-compare");
  assert.equal(rp.calls.length, 2);
  const rh = String(recipeHead(rp, [e1, e2]));
  assert.match(rh, /^At résumé \/ profile screening, \*\*30%\*\* of the Academy assessed profiles that reached it cleared it \(30 of 100\) \[E2\]\./);
  assert.match(rh, /\n\n\*\*Resume \/ profile screening, by product\*\* \(profiles that reached it\):\n- Academy assessed: 100 reached, 30 cleared \(30%\), 60 rejected \(60%\) \[E2\]/);
  assert.doesNotMatch(rh, /Profiles we sent/);
  const cp = recipePlan("How many profiles did we share from each product: Academy assessed, Academy non-assessed, Edge 2.0 and Edge 1.0?", none, false, undefined, "", mentors)!;
  assert.equal(cp.calls.length, 1);
  assert.match(String(recipeHead(cp, [e1])), /^\*\*Profiles we sent, by product\*\*/);
  const fp = recipePlan("For Brellis, how many Academy and Edge profiles were shared, and how many cleared the first round?", { ...none, companies: ["Brellis"] }, false, undefined, "", mentors)!;
  const fh = String(recipeHead(fp, [e1, e2]));
  assert.match(fh, /^\*\*Profiles we sent to Brellis, by product\*\*/);
  assert.match(fh, /\*\*Resume \/ profile screening \(the first round\), by product\*\*/);
});

// ── the reading under the answer: one sentence for every recipe (2026-12-26) ──
ok("every recipe's 'How I counted' is one sentence, in every variant (month, pay, rate, zero, ranking mode)", () => {
  // two or three sentences here used to push the answer itself out of the first two sentences a reader sees
  const cases: Array<[string, string, string[]?]> = [
    ["who gets rejected the most? give reasons", "rejected-most"],
    ["can you anlsyse why some students get selected & other get rejected", "why-outcome"],
    ["why we are rejecting our assesed candidates why, just tell me exact reason may be with an example...?", "why-outcome"],
    ["why do some students get selected and others rejected at the same company?", "why-outcome"],
    ["why does Brellis reject our people?", "why-outcome", ["Brellis"]],
    ["Why are our people not getting selected for 8 LPA+ companies?", "why-outcome"],
    ["Why are Academy placements so low compared to Edge?", "product-compare"],
    ["How many profiles did we share from each product: Academy assessed, Academy non-assessed, Edge 2.0 and Edge 1.0?", "product-compare"],
    ["Résumé-stage rejection rate by product: Academy vs Edge", "product-compare"],
    ["Academy vs Edge for December 2026 CRPs: how many profiles did each product send?", "product-compare"],
    ["Academy vs Edge hires for roles paying 8 LPA or more", "product-compare"],
    ["How many people do we have in each product?", "product-compare"],
    ["How many Edge profiles were hired in December 2026 CRPs?", "product-hires"],
    ["Does interview prep help people clear TR1?", "prep-effect"],
    ["Why did we send these people to Brellis?", "why-sent", ["Brellis"]],
    ["What did the people who got selected have in common?", "why-selected"],
    ["What should Tanvi's people work on to get selected?", "improve-chances"],
    ["Which must-have skill is most often missing from the résumés of people rejected at the résumé stage?", "missing-skills"],
    ["Of the people our screening tool shortlisted, how many did the company select?", "tool-outcome"],
    ["For the December 2026 sends, how many went out before our screening tool checked them, and of the ones it said were missing must-haves, how many got rejected at résumé stage?", "tool-outcome"],
    ["Does a higher internal score mean a better chance of getting hired?", "driver"],
    ["How many applications did we get in December 2026?", "applications"],
    ["How many applications did each December 2026 CRP get?", "applications"],
    ["December 2026 funnel end to end", "month-funnel"],
    ["In December 2026, how many profiles did we send and what happened to them, adding up to 100%?", "month-funnel"],
    ["December 2026: how many companies, how many applied, how many we sent, stage wise adding to 100%", "month-funnel"],
    ["Which companies did we send the most profiles to in December 2026?", "sent-by-company"],
    ["December 2026 sends by company, fewest first", "sent-by-company"],
    ["Sort the December 2026 companies by applications, fewest first", "applications"],
    ["How many placements so far?", "placements"],
    ["What is our placement rate in December 2026?", "placements"],
    ["Which track has the most placements?", "placements"],
    ["Which mentor has the best selection rate?", "placements"],
    ["Placements in November 2026 vs December 2026", "placements"],
    ["Which mentor's students get rejected most at profile screening?", "mentor-outcome"],
    ["Why is Brellis in the December 2026 data?", "month-trace", ["Brellis"]],
    ["top 10 candidates overall", "ranking"],
    ["who is closest to an offer right now?", "ranking"],
    ["candidates with the highest company clear rate", "ranking"],
    ["candidates with the highest screening rate", "ranking"],
    ["best candidates on both company clear rate and our screening rate", "ranking"],
    ["who cleared the most company rounds?", "ranking"],
    ["who was sent the most but never selected?", "ranking"],
    ["eligible people never sent to any company", "ranking"],
    ["top 10 candidates by fit score", "ranking"],
    ["Which companies did we onboard in December 2026?", "onboarded"],
    ["Which December 2026 roles have no profile sent?", "onboarded"],
    ["Which December 2026 companies pay 10 LPA or more?", "onboarded"],
    ["How many December 2026 roles are open, on hold and closed?", "onboarded"],
    ["Total openings in December 2026", "onboarded"],
    ["List the December 2026 companies with their roles and openings", "onboarded"],
    ["List the December 2026 roles and their pay", "onboarded"],
    ["Which companies are hiring for Python in December 2026?", "skills-demand"],
    ["Which skills are most in demand in December 2026 roles?", "skills-demand"],
    ["Which companies rejected the most of our profiles at résumé screening in December 2026?", "screening-by-company"],
    ["Which companies rejected zero of our profiles at résumé screening?", "screening-by-company"],
    ["Which companies reject the most of our profiles at résumé screening?", "screening-by-company"],
    ["Brellis: who applied but was not sent, and were they weaker?", "not-sent", ["Brellis"]],
    ["Why did we send only 1 profile to Brellis?", "not-sent", ["Brellis"]],
    ["How many profiles did we send to Brellis?", "sent-to-company", ["Brellis"]],
    ["How many profiles did we send to Brellis and what happened to each?", "sent-to-company", ["Brellis"]],
    ["Show me the Brellis funnel", "company-funnel", ["Brellis"]],
    ["What happened to everyone who applied to Brellis?", "company-funnel", ["Brellis"]],
    ["Which open roles have the most applicants but no profile sent yet?", "applications"],
    ["How many assessed people applied at least once?", "applications"],
    ["Which products have active applications?", "applications"],
    ["Which company got the most applications in December 2026, and how many did we send them?", "applications"],
    ["Of the people our job-matching tool found for Brellis, how many applied?", "matches-applied", ["Brellis"]],
    ["What does Brellis need, and who matches?", "company-need", ["Brellis"]],
    ["Why are our profiles rejected at résumé screening?", "why-screening"],
    ["Which stage do we lose most people at Brellis?", "stage-loss", ["Brellis"]],
    ["Where do we lose our candidates in December 2026?", "stage-loss"],
    ["Companies where every profile we sent got rejected", "rejected-all"],
    // 2026-12-26: the rounds recipe, in its three modes
    ["which rounds do our candidates clear least often?", "rounds"],
    ["what should mentors focus on to improve TR1 results?", "rounds"],
    ["how many people cleared TR1 in december 2026?", "rounds"],
    ["how many people cleared the HR round at Brellis?", "rounds", ["Brellis"]],
  ];
  for (const [q, recipe, cos] of cases) {
    const p = recipePlan(q, { ...none, companies: cos ?? [] } as never, false, undefined, "", mentors);
    assert.equal(p?.recipe, recipe, q);
    assert.ok(p?.assume, `${q}: says how it counted`);
    assert.ok(!/[.!?]["')\]]*\s+\S/.test(p.assume.replace(/[.!?]["')\]]*\s*$/, "")), `${q}: one sentence: ${p.assume}`);
  }
});

// ── the same why / send questions in other words (2026-12-27 probes) ──
ok("why and send questions said other ways reach their recipes", () => {
  // rejections without the word "reject", and whose rejections said as "them", "anyone" or the noun alone
  assert.equal(asksWhyOutcome("why didn't anyone get hired at Brellis"), "rejected");
  assert.equal(asksWhyOutcome("why is Brellis not selecting our profiles"), "rejected");
  assert.equal(asksWhyOutcome("reasons for rejections at Brellis"), "rejected");
  assert.equal(asksWhyOutcome("why did they reject them"), "rejected");
  assert.equal(asksWhyOutcome("why are rejections high in technical round 1"), null, "one round: the round plans");
  // the hiring company's choice, not ours
  assert.ok(asksWhySelected("why did Brellis select those candidates"));
  assert.ok(asksWhySelected("who did Brellis hire from our pool and why"));
  assert.ok(!asksWhySelected("why did we select them for Brellis"), "our own pick");
  assert.ok(!asksPlacements("what is common among the students who got placed"), "what the hired share: why-selected");
  // the company's résumé screening said as shortlisting
  assert.ok(!asksWhySent("why does Brellis reject our profiles at shortlisting"));
  assert.ok(asksWhyScreening("why does Brellis reject our profiles at shortlisting"));
  assert.ok(asksWhyScreening("what is causing resume shortlisting rejections in December"));
  assert.ok(asksWhyScreening("why do our resumes not get shortlisted by companies"));
  assert.ok(!asksWhyScreening("why did our screening tool reject them"), "the tool: its own recipe");
  // our sends' quality, the tool's picks, the missing words
  assert.ok(asksSendQuality("are our profiles good enough for the companies"));
  assert.ok(asksSendQuality("is the quality of the profiles we send good"));
  assert.ok(!asksSendQuality("is our pool good enough for 8 LPA roles"), "no send named");
  assert.ok(asksToolOutcome("how did the profiles our screening tool picked do?"));
  assert.ok(asksToolOutcome("how well does our tool's shortlist do at companies"));
  assert.ok(asksMissingSkills("which required skills do rejected CVs not mention"));
  // a month these counts can't be cut by is said in the reading (one sentence), not left to look like that month's numbers
  for (const [q, recipe] of [["are the profiles we shared in November good enough?", "send-quality"], ["what is causing resume shortlisting rejections in December", "why-screening"]]) {
    const pm = recipePlan(q, none, false)!;
    assert.equal(pm.recipe, recipe, q);
    assert.match(String(pm.assume), /\(over every month: these counts can't be cut to (?:November|December) \d{4}\)/, q);
    assert.ok(!/[.!?]["')\]]*\s+\S/.test(String(pm.assume).replace(/[.!?]["')\]]*\s*$/, "")), `${q}: one sentence`);
  }
  // the people who applied and were never sent
  for (const q of ["why didn't we send more profiles to Brellis", "who applied to Brellis but was not sent", "were the people we didn't send to Brellis weak?", "how many pool people applied to Brellis and were not sent", "did our tool check the people not sent to Brellis"])
    assert.ok(asksNotSent(q), q);
  assert.ok(!asksNotSent("how many profiles did we send to Brellis"));
  // a company's screening on a handful of profiles: the numbers, never a conclusion drawn from them
  const ws = whyScreeningPlan("why does Brellis reject our profiles at shortlisting", { ...none, companies: ["Brellis"] })!;
  const few = [
    block("E1", ["rejected_at_resume_screening", "people_rejected_there", "companies_that_rejected_there", "rejected_profiles_all_rounds", "resume_share_of_rejections_pct"], [{ rejected_at_resume_screening: 3, people_rejected_there: 3, companies_that_rejected_there: 1, rejected_profiles_all_rounds: 5, resume_share_of_rejections_pct: 60 }]),
    block("E2", ["product", "reached", "cleared", "rejected", "decided", "pass_pct"], []),
    block("E3", ["profiles", "profiles_checked", "profiles_missing_a_must_have", "must_haves_found_pct"], [{ profiles: "rejected at résumé screening", profiles_checked: 3, profiles_missing_a_must_have: 0, must_haves_found_pct: 100 }, { profiles: "got past résumé screening", profiles_checked: 3, profiles_missing_a_must_have: 0, must_haves_found_pct: 100 }]),
    block("E4", ["profiles", "profile_count", "people", "avg_internal_score", "job_eligible_pct"], [{ profiles: "rejected at résumé screening", profile_count: 3, people: 3, avg_internal_score: 70, job_eligible_pct: 100 }, { profiles: "got past résumé screening", profile_count: 3, people: 3, avg_internal_score: 62.7, job_eligible_pct: 100 }]),
    block("E5", ["skill", "rejected_profiles_missing_it", "rejected_profiles_checked"], []),
  ];
  const fh = recipeHead(ws, few)!;
  assert.match(fh, /against 0 of the 3 that got past it, too few profiles to read anything into \[E3\]/);
  assert.match(fh, /against 62\.7 for the ones that got past it, too few profiles to read anything into \[E4\]/);
  assert.doesNotMatch(fh, /explain/);
  assert.ok(verifyAnswer(fh, few).ok, JSON.stringify(verifyAnswer(fh, few)));
});

console.log(`chat recipes selftest: ${n} checks passed`);
