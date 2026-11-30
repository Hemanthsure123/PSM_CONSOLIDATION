/**
 * Self-test for 1.14.0 "actively applying" (pure rule; no database). Made-up companies and people.
 *   npx tsx scripts/applying-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { type ApplyingFacts, type ApplyingRequirement, applyingOf, collegeLimited, monthRequirements, passOutYears } from "@/lib/mobile/pool/applying-model";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

const req = (o: Partial<ApplyingRequirement> & Pick<ApplyingRequirement, "company" | "jobId">): ApplyingRequirement => ({
  sheetId: null,
  crpMonth: "Nov",
  crpYear: 2026,
  passOut: "2026, 2027",
  requested: "Academy Assessed Pool",
  ...o,
});

const facts = (reqs: ApplyingRequirement[], observable: string[], sheets: string[] = []): ApplyingFacts => ({
  year: 2026,
  month: 10,
  requirements: reqs,
  observableJobs: new Set(observable),
  observableSheets: new Set(sheets),
});

const applied = (jobs: string[], sheets: string[] = []) => ({ jobIds: new Set(jobs), sheets: new Set(sheets) });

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
  const all = [req({ company: "Acme", jobId: "A" }), req({ company: "Old", jobId: "O", crpMonth: "Oct" }), req({ company: "Next year", jobId: "N", crpMonth: "Nov", crpYear: 2027 }), req({ company: "Typed", jobId: "T", crpMonth: "Nov'26", crpYear: null })];
  assert.deepEqual(monthRequirements(all, 2026, 10).map((r) => r.company), ["Acme", "Typed"]);
});

test("≥ 50% of the companies they could apply to → actively applying; companies we can't see aren't counted", () => {
  const reqs = [
    req({ company: "Acme", jobId: "A1" }),
    req({ company: "Acme", jobId: "A2" }), // a second role of the same company: one company
    req({ company: "Globex", jobId: "G" }),
    req({ company: "Initech", jobId: "I" }),
    req({ company: "Hooli", jobId: "H" }), // applications unreadable: left out
  ];
  const f = facts(reqs, ["a1", "a2", "g", "i"]);
  const half = applyingOf(2026, applied(["a2"]), f);
  assert.deepEqual([half.status, half.applied, half.companies, half.percent, half.unknownCompanies], ["inactive", 1, 3, 33, 1]);
  const two = applyingOf(2026, applied(["a1", "g"]), f);
  assert.deepEqual([two.status, two.applied, two.companies, two.percent], ["active", 2, 3, 67]);
  assert.deepEqual(two.appliedTo, ["Acme", "Globex"]);
  assert.equal(two.month, "2026-11");
  assert.equal(two.monthLabel, "November 2026");
});

test("only companies they could apply to: year of passing, college lists; but an application always counts", () => {
  const reqs = [
    req({ company: "Acme", jobId: "A", passOut: "2027" }), // a 2026 candidate can't apply
    req({ company: "Globex", jobId: "G", passOut: "2026" }),
    req({ company: "Initech", jobId: "I", requested: "Company-Specified Colleges Only" }),
    req({ company: "Hooli", jobId: "H", passOut: "" }), // any year
  ];
  const f = facts(reqs, ["a", "g", "i", "h"]);
  const r = applyingOf(2026, applied(["g"]), f);
  assert.deepEqual([r.companies, r.applied, r.status], [2, 1, "active"], "Globex and Hooli count; 1 of 2 = 50%");
  const anyway = applyingOf(2026, applied(["g", "i"]), f);
  assert.deepEqual([anyway.companies, anyway.applied], [3, 2], "applying to a college-limited company counts");
  const unknownYear = applyingOf(null, applied([]), f);
  assert.deepEqual([unknownYear.companies, unknownYear.status], [3, "inactive"], "no year of passing: every year-limited company counts");
});

test("applications tab in the company sheet counts as applying; nothing countable → unknown", () => {
  const reqs = [req({ company: "Acme", jobId: "A", sheetId: "sheetA" }), req({ company: "Globex", jobId: "G", sheetId: "sheetG" })];
  const f = facts(reqs, [], ["sheetA", "sheetG"]);
  const r = applyingOf(2026, applied([], ["sheetA"]), f);
  assert.deepEqual([r.applied, r.companies, r.status], [1, 2, "active"]);
  const none = applyingOf(2026, applied([]), facts(reqs, []));
  assert.deepEqual([none.status, none.companies, none.percent, none.unknownCompanies], ["unknown", 0, null, 2]);
  // Something we couldn't otherwise see becomes visible through their own application.
  const own = applyingOf(2026, applied(["a"]), facts(reqs, []));
  assert.deepEqual([own.applied, own.companies, own.status, own.unknownCompanies], [1, 1, "active", 1]);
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
