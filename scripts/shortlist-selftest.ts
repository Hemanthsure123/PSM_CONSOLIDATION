/**
 * Self-test for PSM 1.15.0: the delivered shortlist read back from its tab by column name (pure; made-up rows).
 *   npx tsx scripts/shortlist-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { shortlistRows } from "@/lib/mobile/shortlist";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

const HEADER = ["Job ID", "Delivered At", "Mobile Number", "Rank", "Name", "Status", "Not Shortlisted Because", "Review Flags", "Source Tab", "Resume", "Domain Score", "Rank Score", "Meets Mandatory", "Resume Core Skills", "Signals", "GitHub Profile", "Internal Standing", "Mentor", "Priority"];
const row = (job: string, rank: string, name: string, status: string, extra: Partial<Record<string, string>> = {}) =>
  HEADER.map((h) => ({ "Job ID": job, "Delivered At": "1 Dec 2026, 16:05 IST", Rank: rank, Name: name, Status: status, ...extra })[h] ?? "");

test("this job's rows only: shortlisted by rank, then the others best first; fields by column name", () => {
  const values = [
    HEADER,
    row("job-b", "1", "Someone Else", "Shortlisted"),
    row("job-a", "2", "Bala Test", "Shortlisted", { "Domain Score": "71", "Meets Mandatory": "Yes", "Resume Core Skills": "Java, Spring Boot,  SQL", Signals: "• Built REST APIs\n• Internship at Example Labs", Resume: "see https://files.example.com/b.pdf", "Mobile Number": "9000000002" }),
    row("job-a", "1", "Asha Test", "Shortlisted", { "Review Flags": "• Second opinion disagrees", "GitHub Profile": "https://github.com/asha-test", Priority: "P1" }),
    row("job-a", "", "Chitra Test", "Not shortlisted", { "Not Shortlisted Because": "Mandatory skill not shown: Spring Boot", "Domain Score": "40" }),
    row("job-a", "", "Dev Test", "Not shortlisted", { "Domain Score": "55" }),
    row("job-a", "", "", "Shortlisted"),
  ];
  const r = shortlistRows(values, "job-a");
  assert.deepEqual(
    r.shortlisted.map((c) => c.name),
    ["Asha Test", "Bala Test"],
  );
  assert.deepEqual(
    r.others.map((c) => c.name),
    ["Dev Test", "Chitra Test"],
  );
  const bala = r.shortlisted[1];
  assert.equal(bala.domainScore, 71);
  assert.equal(bala.meetsMandatory, true);
  assert.deepEqual(bala.coreSkills, ["Java", "Spring Boot", "SQL"]);
  assert.deepEqual(bala.signals, ["Built REST APIs", "Internship at Example Labs"]);
  assert.equal(bala.resumeUrl, "https://files.example.com/b.pdf");
  assert.equal(bala.phone, "9000000002");
  assert.deepEqual(r.shortlisted[0].flags, ["Second opinion disagrees"]);
  assert.equal(r.shortlisted[0].githubUrl, "https://github.com/asha-test");
  assert.equal(r.shortlisted[0].priority, "P1");
  assert.equal(r.others[1].reason, "Mandatory skill not shown: Spring Boot");
  assert.equal(r.deliveredAt, "1 Dec 2026, 16:05 IST");
});

test("a tab without the key columns, or an empty one, gives nothing", () => {
  assert.deepEqual(shortlistRows([["Name", "Status"], ["Asha", "Shortlisted"]], "job-a"), { shortlisted: [], others: [], deliveredAt: "" });
  assert.deepEqual(shortlistRows([], "job-a"), { shortlisted: [], others: [], deliveredAt: "" });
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
console.log(`${passed} of ${tests.length} shortlist tests passed`);
