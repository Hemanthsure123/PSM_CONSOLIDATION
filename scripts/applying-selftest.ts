/**
 * Self-test for "actively applying" (1.14.0; from HubSpot only since 1.20.0) — the pure rule, no database.
 * Made-up companies, people and HubSpot deal ids.
 *   npx tsx scripts/applying-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import {
  ACTIVE_SHARE,
  type ApplyingFacts,
  type ApplyingRequirement,
  applyingOf,
  type CandidateApplications,
  collegeLimited,
  dealObservable,
  monthCompanies,
  monthKeys,
  monthRequirements,
  passOutYears,
  requirementOfApplication,
} from "@/lib/mobile/pool/applying-model";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

/** A requirement; its job deal is "d-" + the job id unless given. */
const req = (o: Partial<ApplyingRequirement> & Pick<ApplyingRequirement, "company" | "jobId">): ApplyingRequirement => ({
  dealId: `d-${o.jobId.toLowerCase()}`,
  crpMonth: "Nov",
  crpYear: 2026,
  passOut: "2026, 2027",
  requested: "Academy Assessed Pool",
  ...o,
});

const facts = (reqs: ApplyingRequirement[], observableDeals: string[]): ApplyingFacts => ({ year: 2026, month: 10, requirements: reqs, observableDeals: new Set(observableDeals) });

const applied = (deals: string[], jobIds: string[] = []): CandidateApplications => ({ deals: new Set(deals), jobIds: new Set(jobIds) });

test("pass-out years and college limits", () => {
  assert.deepEqual(passOutYears("2026, 2027"), [2026, 2027]);
  assert.deepEqual(passOutYears("2025-2027 batch"), [2025, 2026, 2027]);
  assert.deepEqual(passOutYears(""), []);
  assert.deepEqual(passOutYears("Any"), []);
  assert.equal(collegeLimited("Company-Specified Colleges Only"), true);
  assert.equal(collegeLimited("Yes but with Tier1 College Criteria"), true);
  assert.equal(collegeLimited("Prioritize Female Candidates"), false);
  assert.equal(collegeLimited("Yes, Entire academy pool"), false);
});

test("this month only: CRP month and year", () => {
  const all = [
    req({ company: "Acme", jobId: "A" }),
    req({ company: "Old", jobId: "O", crpMonth: "Oct" }),
    req({ company: "Next year", jobId: "N", crpMonth: "Nov", crpYear: 2027 }),
    req({ company: "Typed", jobId: "T", crpMonth: "Nov'26", crpYear: null }),
  ];
  assert.deepEqual(monthRequirements(all, 2026, 10).map((r) => r.company), ["Acme", "Typed"]);
});

test("HubSpot shows a deal's applications only when listed, without an error, with at least one application", () => {
  const at = new Date("2026-12-09T05:00:00Z");
  assert.equal(dealObservable({ lastScannedAt: at, error: null, applications: 12 }), true);
  assert.equal(dealObservable({ lastScannedAt: null, error: null, applications: 0 }), false, "never listed");
  assert.equal(dealObservable({ lastScannedAt: at, error: "HubSpot answered 500", applications: 12 }), false, "the last listing failed");
  assert.equal(dealObservable({ lastScannedAt: at, error: null, applications: 0 }), false, "no applications: HubSpot may not track that job");
  assert.equal(dealObservable(undefined), false);
});

test("≥ 50% of the companies they could apply to → actively applying; companies HubSpot doesn't show aren't counted", () => {
  assert.equal(ACTIVE_SHARE, 0.5);
  const reqs = [
    req({ company: "Acme", jobId: "A1" }),
    req({ company: "Acme", jobId: "A2" }), // a second role of the same company: one company
    req({ company: "Globex", jobId: "G" }),
    req({ company: "Initech", jobId: "I" }),
    req({ company: "Hooli", jobId: "H" }), // its deal isn't shown by HubSpot: left out
  ];
  const f = facts(reqs, ["d-a1", "d-a2", "d-g", "d-i"]);
  const third = applyingOf(2026, applied(["d-a2"]), f);
  assert.deepEqual([third.status, third.applied, third.companies, third.percent, third.unknownCompanies], ["inactive", 1, 3, 33, 1]);
  const two = applyingOf(2026, applied(["d-a1", "d-g"]), f);
  assert.deepEqual([two.status, two.applied, two.companies, two.percent], ["active", 2, 3, 67]);
  assert.deepEqual(two.appliedTo, ["Acme", "Globex"]);
  assert.equal(two.month, "2026-11");
  assert.equal(two.monthLabel, "November 2026");
  assert.equal(two.source, "hubspot");
});

test("an application on another deal with the company's job id counts; so does one on a deal HubSpot doesn't show yet", () => {
  const reqs = [req({ company: "Acme", jobId: "A" }), req({ company: "Globex", jobId: "G" })];
  const f = facts(reqs, ["d-a", "d-g"]);
  const byJob = applyingOf(2026, applied(["d-elsewhere"], ["a"]), f);
  assert.deepEqual([byJob.applied, byJob.companies, byJob.status], [1, 2, "active"], "the job id matches Acme");
  // Nothing observable, but their own application makes the company visible.
  const own = applyingOf(2026, applied(["d-a"]), facts(reqs, []));
  assert.deepEqual([own.applied, own.companies, own.status, own.unknownCompanies], [1, 1, "active", 1]);
  const none = applyingOf(2026, applied([]), facts(reqs, []));
  assert.deepEqual([none.status, none.companies, none.percent, none.unknownCompanies], ["unknown", 0, null, 2]);
  // A requirement without a deal can only be seen through a candidate's application with its job id.
  const noDeal = facts([req({ company: "Acme", jobId: "A", dealId: null })], []);
  assert.deepEqual([applyingOf(2026, applied([]), noDeal).status, applyingOf(2026, applied([], ["a"]), noDeal).status], ["unknown", "active"]);
});

test("only companies they could apply to: year of passing, college lists; but an application always counts", () => {
  const reqs = [
    req({ company: "Acme", jobId: "A", passOut: "2027" }), // a 2026 candidate can't apply
    req({ company: "Globex", jobId: "G", passOut: "2026" }),
    req({ company: "Initech", jobId: "I", requested: "Company-Specified Colleges Only" }),
    req({ company: "Hooli", jobId: "H", passOut: "" }), // any year
  ];
  const f = facts(reqs, ["d-a", "d-g", "d-i", "d-h"]);
  const r = applyingOf(2026, applied(["d-g"]), f);
  assert.deepEqual([r.companies, r.applied, r.status], [2, 1, "active"], "Globex and Hooli count; 1 of 2 = 50%");
  const anyway = applyingOf(2026, applied(["d-g", "d-i"]), f);
  assert.deepEqual([anyway.companies, anyway.applied], [3, 2], "applying to a college-limited company counts");
  const unknownYear = applyingOf(null, applied([]), f);
  assert.deepEqual([unknownYear.companies, unknownYear.status], [3, "inactive"], "no year of passing: every year-limited company counts");
});

test("the month's deals and job ids (what applications are read against)", () => {
  const reqs = [req({ company: "Acme", jobId: "A1" }), req({ company: "Acme", jobId: "A2", dealId: "d-a1" }), req({ company: "Old", jobId: "O", crpMonth: "Oct" })];
  const f = facts(reqs, []);
  assert.deepEqual(monthKeys(f, monthCompanies(f)), { deals: ["d-a1"], jobIds: ["a1", "a2"] });
});

test("an application's requirement: its deal's (same job id first, else the newest row), else by job id", () => {
  const rows = [
    { jobId: "JOB-1", dealId: "d1", rowIndex: 10, company: "Acme" },
    { jobId: "JOB-2", dealId: "d1", rowIndex: 20, company: "Acme (batch 2)" },
    { jobId: "JOB-3", dealId: null, rowIndex: 5, company: "Globex" },
  ];
  assert.equal(requirementOfApplication({ jobDealId: "d1", jobId: "job-1" }, rows)?.company, "Acme");
  assert.equal(requirementOfApplication({ jobDealId: "d1", jobId: null }, rows)?.company, "Acme (batch 2)");
  assert.equal(requirementOfApplication({ jobDealId: "d9", jobId: "JOB-3" }, rows)?.company, "Globex");
  assert.equal(requirementOfApplication({ jobDealId: "d9", jobId: "nope" }, rows), null);
});

for (const [name, fn] of tests) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`✗ ${name}\n  ${(e as Error).stack ?? (e as Error).message}`);
    process.exitCode = 1;
  }
}
console.log(`${passed} of ${tests.length} applying tests passed`);
