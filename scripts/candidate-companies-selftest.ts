/**
 * Self-test for PSM 1.15.0: a candidate's companies in three lists (active, the last 10 applied to,
 * every other one), merged per company and linked to their drives. Pure; made-up companies only.
 *   npx tsx scripts/candidate-companies-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { candidateCompanies, type CandidateApplicationLike, type CandidateInterviewLike } from "@/lib/mobile/pool/candidate-companies";
import type { ShareDto } from "@/lib/mobile/pool/shares";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

const SHEET = (n: number) => `https://docs.google.com/spreadsheets/d/${String(n).repeat(30).slice(0, 30)}/edit#gid=0`;
const share = (company: string, status: ShareDto["status"], updatedAt: string, kind: ShareDto["kind"] = "shared", sheet = 1, stage = ""): ShareDto => ({
  id: `${company}-${kind}`,
  company,
  role: "SDE Intern",
  tab: kind === "applied" ? "Applied Users" : "Batch 1",
  sheetUrl: SHEET(sheet),
  sharedOn: updatedAt.slice(0, 10),
  rounds: [],
  finalStatus: "",
  stage: stage || status,
  outcome: "unknown",
  status,
  kind,
  companyStatus: "",
  updatedAt,
});
const app = (company: string, day: string): CandidateApplicationLike => ({ company, role: "Intern", appliedAt: `${day}T10:00:00.000Z`, seenAt: null });
const iv = (company: string, round: string, day: string | null, state: string): CandidateInterviewLike => ({ prepId: `${company}-${round}`, company, round, day, time: "4:00 PM", state });
const NOW = new Date("2026-12-01T06:00:00Z");
const companies = [
  { id: "1".repeat(30), names: ["Acme Labs"], sheetId: "1".repeat(30) },
  { id: "req:abc", names: ["Beta Co"], sheetId: null },
  { id: "iv:delta-systems", names: ["Delta Systems"], sheetId: null },
];

test("active: a round next or a result awaited, or an interview still to come (soonest first)", () => {
  const r = candidateCompanies(
    {
      shares: [share("Acme Labs", "awaiting", "2026-11-25T06:00:00.000Z"), share("Gamma", "rejected", "2026-11-20T06:00:00.000Z", "shared", 2)],
      applications: [],
      interviews: [iv("Delta Systems Pvt Ltd", "HR", "2026-12-04", "scheduled"), iv("Beta Co", "TR 1", "2026-12-02", "scheduled")],
      companies,
    },
    NOW,
  );
  assert.deepEqual(
    r.active.map((e) => e.company),
    ["Beta Co", "Delta Systems Pvt Ltd", "Acme Labs"],
  );
  assert.equal(r.active[0].companyId, "req:abc");
  assert.equal(r.active[1].companyId, "iv:delta-systems");
  assert.equal(r.active[2].companyId, "1".repeat(30));
  assert.equal(r.active[0].stage, "TR 1 on 2 Dec");
  assert.equal(r.active[0].interview?.upcoming, true);
  assert.deepEqual(
    r.others.map((e) => [e.company, e.status, e.companyId]),
    [["Gamma", "rejected", null]],
  );
});

test("one entry per company: the sheet row, the applications and the interview merge", () => {
  const r = candidateCompanies(
    {
      shares: [share("ACME LABS", "applied", "2026-11-10T06:00:00.000Z", "applied"), share("Acme Labs", "shared", "2026-11-12T06:00:00.000Z")],
      applications: [app("Acme Labs Pvt Ltd", "2026-11-09"), app("Acme Labs", "2026-11-11")],
      interviews: [iv("Acme Labs", "TR 1", "2026-11-28", "completed")],
      companies,
    },
    NOW,
  );
  const all = [...r.active, ...r.recentApplications, ...r.others];
  const acme = all.filter((e) => e.key === "acme labs");
  assert.ok(acme.length >= 1);
  const e = acme[0];
  assert.deepEqual([...e.sources].sort(), ["application", "applied", "interview", "shared"]);
  assert.equal(e.appliedAt, "2026-11-11T10:00:00.000Z");
  // The interview (28 Nov) is newer than the sheet's change (12 Nov): result awaited.
  assert.equal(e.status, "awaiting");
  assert.equal(r.active.length, 1);
});

test("an older interview doesn't override a newer sheet result; an undated one never does", () => {
  const r = candidateCompanies(
    {
      shares: [share("Acme Labs", "rejected", "2026-11-29T06:00:00.000Z"), share("Beta Co", "rejected", "2026-11-29T06:00:00.000Z", "shared", 3)],
      applications: [],
      interviews: [iv("Acme Labs", "TR 1", "2026-11-25", "completed"), iv("Beta Co", "TR 2", null, "completed")],
      companies,
    },
    NOW,
  );
  assert.equal(r.active.length, 0);
  assert.deepEqual(
    r.others.map((e) => e.status),
    ["rejected", "rejected"],
  );
});

test("the last 10 applications, newest first; the rest go to others", () => {
  const apps = Array.from({ length: 13 }, (_, i) => app(`Company ${String.fromCharCode(65 + i)}`, `2026-11-${String(10 + i).padStart(2, "0")}`));
  const r = candidateCompanies({ shares: [], applications: apps, interviews: [], companies }, NOW);
  assert.equal(r.recentApplications.length, 10);
  assert.equal(r.recentApplications[0].company, "Company M");
  assert.equal(r.recentApplications[9].company, "Company D");
  assert.deepEqual(
    r.others.map((e) => e.company),
    ["Company C", "Company B", "Company A"],
  );
  assert.equal(r.recentApplications[0].status, "applied");
  assert.equal(r.recentApplications[0].stage, "Applied");
});

test("an active company the candidate applied to recently is in both lists; nothing is in others twice", () => {
  const r = candidateCompanies(
    { shares: [share("Acme Labs", "in_process", "2026-11-25T06:00:00.000Z")], applications: [app("Acme Labs", "2026-11-20"), app("Zeta", "2026-11-21")], interviews: [], companies },
    NOW,
  );
  assert.deepEqual(
    r.active.map((e) => e.company),
    ["Acme Labs"],
  );
  assert.deepEqual(
    r.recentApplications.map((e) => e.company),
    ["Zeta", "Acme Labs"],
  );
  assert.equal(r.others.length, 0);
});

test("nothing known: three empty lists", () => {
  assert.deepEqual(candidateCompanies({ shares: [], applications: [], interviews: [], companies: [] }, NOW), { active: [], recentApplications: [], others: [] });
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
console.log(`${passed} of ${tests.length} candidate companies tests passed`);
