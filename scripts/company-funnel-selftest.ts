/**
 * Self-test for PSM 1.19.0's hiring funnels (pure parts only: no network, no database):
 *   npx tsx scripts/company-funnel-selftest.ts
 * Source labels and the classification priority, each round's outcome and how a row ended, unused round
 * columns, counting a company sheet (de-duplication, applications tabs, tabs that aren't counted),
 * counting an internal sheet's applicants (once per person and job across tabs), lining tabs' rounds up,
 * and the company page's answer (roles, applied, closed requirements, notes, coverage). Every person here
 * is made up ("Test Person", phones 90000000xx).
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import {
  buildApplicantCounts,
  buildFunnelTabs,
  candidateLeft,
  cellState,
  classifySource,
  combineLabels,
  companyFunnelDto,
  type FunnelInput,
  type FunnelTab,
  mergeSteps,
  parseApplicantCounts,
  parseFunnelCounts,
  parseSourceLabel,
  roleKey,
  roundPlan,
  rowOutcome,
  SOURCE_KEYS,
  type SourceIndex,
  sourceIndex,
  stepKey,
  type StoredFunnelTab,
  titleLabel,
} from "@/lib/mobile/pool/funnel";
import { type SheetTab, type TabInfo, tabColumns } from "@/lib/mobile/pool/shares";

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`✗ ${name}\n  ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

const P = (n: number) => `90000000${String(n).padStart(2, "0")}`;
const UID_POOL = "aaaaaaaa-0000-4000-8000-000000000001";
const tab = (title: string, gid: number, rows: unknown[][], hidden = false): SheetTab => ({ info: { title, gid, hidden, rowCount: 1000, columnCount: 26 } as TabInfo, rows });

// Pool: 01, 02 (and UID_POOL); Academy marks: 03, 04; Edge 2.0: 05, 07; Edge 1.0: 06, 07; nobody: 08+.
const IDX: SourceIndex = sourceIndex({
  pool: [
    { uid: "uid-p1", phone: P(1), email: "test.person1@example.com" },
    { uid: UID_POOL, phone: P(2), email: null },
  ],
  marks: [{ phone: P(3) }, { phone: P(4), userId: "user-m4" }],
  edge2: [{ phone: P(5) }, { phone: P(7) }],
  edge1: [{ phone: P(6), userId: "user-e6" }, { phone: P(7) }],
});
const who = (phone: number | null, extra: { email?: string; userId?: string } = {}) => ({ phones: phone === null ? [] : [P(phone)], email: extra.email ?? null, userId: extra.userId ?? null });

// ── Labels ──────────────────────────────────────────────────────────────────

test("labels: the words seen in the sheets", () => {
  const L = (s: string) => parseSourceLabel(s);
  assert.deepEqual(L("ACADEMY SMART"), { academy: "any", edge: null, external: null });
  assert.deepEqual(L("Assessed Academy"), { academy: "assessed", edge: null, external: null });
  assert.deepEqual(L("Non Assessed Academy"), { academy: "non_assessed", edge: null, external: null });
  assert.deepEqual(L("ACADEMY EDGE"), { academy: "any", edge: null, external: null }, "an Academy plan, not Edge");
  assert.deepEqual(L("CCBP_ACADEMY_EDGE"), { academy: "any", edge: null, external: null });
  assert.deepEqual(L("CCBP_ACADEMY_GENIUS_CAREER_PLUS"), { academy: "any", edge: null, external: null });
  assert.deepEqual(L("NXTWAVE_EDGE"), { academy: null, edge: "any", external: null });
  assert.deepEqual(L("EDGE 2.0"), { academy: null, edge: "2.0", external: null });
  assert.deepEqual(L("Edge 2.o"), { academy: null, edge: "2.0", external: null });
  assert.deepEqual(L("EDGE 1.0"), { academy: null, edge: "1.0", external: null });
  assert.deepEqual(L("EDGE"), { academy: null, edge: "any", external: null });
  assert.deepEqual(L("TR1_CLEARED_EDGE_COLLEGE"), { academy: null, edge: "2.0", external: null });
  assert.deepEqual(L("TR1_CLEARED_EDGE_COLLEGE_AND_ACADEMY"), { academy: "any", edge: "2.0", external: null });
  assert.deepEqual(L("EXTERNAL"), { academy: null, edge: null, external: "strong" });
  assert.deepEqual(L("External-"), { academy: null, edge: null, external: "strong" });
  assert.deepEqual(L("NIAT"), { academy: null, edge: null, external: "strong" }, "NIAT counts as external");
  assert.deepEqual(L("NXTWAVE_EXTERNAL_JOB_PORTAL"), { academy: null, edge: null, external: "weak" });
  for (const blank of ["", "#N/A", "ASSESSMENT CLEARED", "TR2 CLEARED", "Test Person"]) assert.equal(L(blank), null, blank);
});

test("labels: Product and Stage together; tab titles only when they name one source", () => {
  assert.deepEqual(combineLabels(parseSourceLabel("ACADEMY SMART"), parseSourceLabel("Non Assessed Academy")), { academy: "non_assessed", edge: null, external: null });
  assert.deepEqual(combineLabels(parseSourceLabel("EDGE"), parseSourceLabel("EDGE 2.0")), { academy: null, edge: "2.0", external: null });
  assert.equal(combineLabels(null, parseSourceLabel("ASSESSMENT CLEARED")), null);
  assert.deepEqual(titleLabel("Edge Applied"), { academy: null, edge: "any", external: null });
  assert.deepEqual(titleLabel("External Applicants"), { academy: null, edge: null, external: "strong" });
  assert.equal(titleLabel("JD-1"), null);
  assert.equal(titleLabel("Academy + Edge"), null, "two sources: not a label");
});

// ── Classification priority ─────────────────────────────────────────────────

test("classify: pool first (phone, email or User Id), whatever the label says", () => {
  assert.equal(classifySource(who(1), parseSourceLabel("EXTERNAL"), IDX), "academy_assessed");
  assert.equal(classifySource(who(null, { email: "TEST.PERSON1@example.com" }), null, IDX), "academy_assessed");
  assert.equal(classifySource(who(99, { userId: UID_POOL.toUpperCase() }), null, IDX), "academy_assessed");
});

test("classify: Academy labels, the sheet's assessed / non-assessed word wins over marks", () => {
  assert.equal(classifySource(who(3), parseSourceLabel("ACADEMY"), IDX), "academy_non_assessed", "default: marks don't make assessed");
  assert.equal(classifySource(who(3), parseSourceLabel("ACADEMY"), IDX, true), "academy_assessed", "switch on: plain label + marks");
  assert.equal(classifySource(who(3), parseSourceLabel("Non Assessed Academy"), IDX), "academy_non_assessed");
  assert.equal(classifySource(who(9), parseSourceLabel("Assessed Academy"), IDX), "academy_assessed");
  assert.equal(classifySource(who(9), parseSourceLabel("ACADEMY GENIUS"), IDX), "academy_non_assessed");
  assert.equal(classifySource(who(5), parseSourceLabel("CCBP_ACADEMY_SMART"), IDX), "academy_non_assessed", "Academy label beats an Edge record");
});

test("classify: marks, then External label, then Edge records, then weak / Edge labels", () => {
  assert.equal(classifySource(who(4), null, IDX), "academy_non_assessed");
  assert.equal(classifySource(who(null, { userId: "USER-M4" }), null, IDX), "academy_non_assessed", "marks by user id");
  assert.equal(classifySource(who(4), null, IDX, true), "academy_assessed");
  assert.equal(classifySource(who(4), parseSourceLabel("EDGE 2.0"), IDX), "academy_non_assessed", "marks come before an Edge label");
  assert.equal(classifySource(who(5), parseSourceLabel("External"), IDX), "external", "External label beats an Edge record");
  assert.equal(classifySource(who(5), null, IDX), "edge2");
  assert.equal(classifySource(who(6), null, IDX), "edge1");
  assert.equal(classifySource(who(null, { userId: "user-e6" }), null, IDX), "edge1");
  assert.equal(classifySource(who(7), null, IDX), "edge2", "both records: Edge 2.0");
  assert.equal(classifySource(who(6), parseSourceLabel("EDGE 2.0"), IDX), "edge1", "the record's version beats the label's");
  assert.equal(classifySource(who(5), parseSourceLabel("NXTWAVE_EXTERNAL_JOB_PORTAL"), IDX), "edge2", "the portal channel is a weak hint");
  assert.equal(classifySource(who(9), parseSourceLabel("NXTWAVE_EXTERNAL_JOB_PORTAL"), IDX), "external");
  assert.equal(classifySource(who(9), parseSourceLabel("EDGE 2.0"), IDX), "edge2");
  assert.equal(classifySource(who(9), parseSourceLabel("Edge 1.0"), IDX), "edge1");
  assert.equal(classifySource(who(9), parseSourceLabel("NXTWAVE_EDGE"), IDX), "edge");
  assert.equal(classifySource(who(9), parseSourceLabel("TR1_CLEARED_EDGE_COLLEGE_AND_ACADEMY"), IDX), "edge2", "both words, no marks: the Edge part");
  assert.equal(classifySource(who(3), parseSourceLabel("TR1_CLEARED_EDGE_COLLEGE_AND_ACADEMY"), IDX), "academy_non_assessed", "both words, marks: Academy (non-assessed by default)");
  assert.equal(classifySource(who(9), null, IDX), "unknown");
  assert.equal(classifySource(who(null), null, IDX), "unknown");
});

// ── Round outcomes ──────────────────────────────────────────────────────────

test("cells: cellSignal's rules, plus candidates who left", () => {
  assert.equal(cellState(""), "blank");
  assert.equal(cellState("Selected"), "cleared");
  assert.equal(cellState("Shortlisted"), "cleared");
  assert.equal(cellState("Rejected"), "rejected");
  assert.equal(cellState("Requirement Closed"), "rejected");
  assert.equal(cellState("No Show"), "no_show");
  assert.equal(cellState("Candidate backed out"), "no_show");
  assert.equal(cellState("Not interested"), "no_show");
  assert.equal(cellState("Client not interested"), "rejected", "the company said no");
  assert.equal(cellState("On Hold"), "on_hold");
  assert.equal(cellState("Completed & Waiting for Results"), "pending");
  assert.equal(cellState("Yet to Schedule"), "pending");
  assert.equal(cellState("12 Dec 4 PM"), "pending", "unreadable: the round is on");
  assert.ok(candidateLeft("Withdrew") && !candidateLeft("Rejected by panel"));
});

// Sheet order puts Resume Shortlisted last; the process order puts it first. HR Round is never filled.
const HEAD = ["Product", "Full Name", "Mobile Number", "Email Id", "Resume", "TR Round 1", "TR Round 2", "HR Round", "Resume Shortlisted", "Final Status"];
const COLS = tabColumns([HEAD])!;

test("plan: rounds in process order, unused columns dropped, last column kept for the rules", () => {
  const rows = [HEAD, ["", "Test Person", P(9), "", "", "Selected", "", "", "Yes", ""]];
  const plan = roundPlan(COLS, rows.slice(1));
  assert.deepEqual(plan.columns.map((c) => c.name), ["TR Round 1", "TR Round 2", "HR Round", "Resume Shortlisted"]);
  assert.deepEqual(plan.used.map((c) => c.name), ["Resume Shortlisted", "TR Round 1"]);
  assert.equal(plan.lastRoundName, "HR Round");
});

test("rows: each step and how the row ended", () => {
  const all = [
    ["", "", P(10), "", "", "x", "x", "x", "x", ""], // makes every round "used"
  ];
  const plan = roundPlan(COLS, all);
  assert.deepEqual(plan.used.map((c) => c.name), ["Resume Shortlisted", "TR Round 1", "TR Round 2", "HR Round"]);
  const row = (tr1: string, tr2: string, hr: string, resume: string, fin = "") => ["", "Test Person", P(11), "", "", tr1, tr2, hr, resume, fin];
  const o = (r: unknown[]) => rowOutcome(plan, r, String(r[9]));

  let x = o(row("Rejected", "", "", "Shortlisted"));
  assert.deepEqual(x.states, ["cleared", "rejected", "blank", "blank"]);
  assert.equal(x.final, "rejected");

  x = o(row("", "Selected", "", "Yes"));
  assert.deepEqual(x.states, ["cleared", "cleared", "cleared", "pending"], "TR1 passed (blank before a filled round); next after a cleared round is pending");
  assert.equal(x.final, "in_process", "Selected in TR2 isn't the offer: HR is the last round");

  x = o(row("Selected", "Selected", "Selected", "Yes"));
  assert.equal(x.final, "hired", "Selected in the last round");
  assert.deepEqual(x.states, ["cleared", "cleared", "cleared", "cleared"]);

  x = o(row("", "", "", "Shortlisted", "Rejected"));
  assert.deepEqual(x.states, ["cleared", "rejected", "blank", "blank"], "rejected at the round after the last cleared one");

  x = o(row("No Show", "", "", ""));
  assert.deepEqual(x.states, ["cleared", "no_show", "blank", "blank"]);
  assert.equal(x.final, "dropped");

  x = o(row("Selected", "Candidate backed out", "", "Yes"));
  assert.deepEqual(x.states, ["cleared", "cleared", "no_show", "blank"]);
  assert.equal(x.final, "dropped", "a cell the shared rules can't read still ends it");

  x = o(row("Completed & Waiting for Results", "", "", "Yes"));
  assert.deepEqual(x.states, ["cleared", "pending", "blank", "blank"]);
  assert.equal(x.final, "in_process");

  x = o(row("Completed & Waiting for Results", "", "", "Yes", "Rejected"));
  assert.deepEqual(x.states, ["cleared", "rejected", "blank", "blank"], "the final status ends a pending round");

  x = o(row("On Hold", "", "", "Yes"));
  assert.deepEqual(x.states, ["cleared", "on_hold", "blank", "blank"]);
  assert.equal(x.final, "in_process");

  x = o(row("Selected", "", "", "Yes", "On Hold"));
  assert.deepEqual(x.states, ["cleared", "cleared", "on_hold", "blank"]);

  x = o(row("", "", "", "", "Hired"));
  assert.deepEqual(x.states, ["cleared", "cleared", "cleared", "cleared"], "hired with nothing filled in: every round passed");
  assert.equal(x.final, "hired");

  x = o(row("", "", "", ""));
  assert.deepEqual(x.states, ["blank", "blank", "blank", "blank"]);
  assert.equal(x.final, "in_process");
  assert.equal(x.acted, false);

  x = o(row("", "", "", "", "Rejected"));
  assert.deepEqual(x.states, ["blank", "blank", "blank", "blank"], "rejected with no round filled: no round is blamed");
  assert.equal(x.final, "rejected");

  x = o(row("Selected", "Requirement Closed", "", "Yes"));
  assert.deepEqual(x.states, ["cleared", "cleared", "rejected", "blank"]);
  assert.equal(x.final, "rejected");

  x = o(row("Selected", "", "", "Yes", "Not interested"));
  assert.equal(x.final, "dropped");
  x = o(row("Selected", "", "", "Yes", "Client not interested"));
  assert.equal(x.final, "rejected");
});

// ── A company sheet ─────────────────────────────────────────────────────────

const JD_HEAD = ["Product", "Stage", "Full Name", "Mobile Number", "Email Id", "Resume", "Screening Round", "TR Round 1", "HR Round", "Final Status"];
const jdRows: unknown[][] = [
  JD_HEAD,
  ["ACADEMY SMART", "Assessed Academy", "Test Person 1", P(1), "", "", "Selected", "Selected", "Selected", "Hired"], // pool
  ["ACADEMY", "Non Assessed Academy", "Test Person 3", P(3), "", "", "Selected", "Rejected", "", ""], // marks, but the sheet says non-assessed
  ["ACADEMY", "", "Test Person 9", P(9), "", "", "Rejected", "", "", ""], // Academy, no marks
  ["EDGE 2.0", "TR1 CLEARED", "Test Person 5", P(5), "", "", "Selected", "", "", ""], // pending at TR1
  ["External", "", "Test Person 12", P(12), "", "", "No Show", "", "", ""],
  ["", "", "Test Person 13", P(13), "", "", "", "", "", ""], // unknown, nothing filled in
  ["EDGE 2.0", "TR1 CLEARED", "Test Person 5", P(5), "", "", "Selected", "Selected", "", ""], // the same person again, further along
  ["", "", "No Phone", "", "", "", "Selected", "", "", ""], // names nobody: skipped
];
const appliedRows: unknown[][] = [
  ["Applied Datetime", "User Id", "Job Id", "Product", "Name", "Phone Number", "Email", "Resume Link"],
  ["2026-11-20 10:00:00", "user-x", "JOB-A", "CCBP_ACADEMY_SMART", "Test Person 14", P(14), "", ""],
  ["2026-11-20 10:05:00", "user-y", "JOB-A", "NXTWAVE_EDGE", "Test Person 15", P(15), "", ""],
  ["2026-11-20 10:06:00", UID_POOL, "JOB-A", "", "Test Person 2", P(2), "", ""],
];
const toolRows: unknown[][] = [
  ["Rank", "Name", "Status", "Not Shortlisted Because", "Mobile Number", "Resume"],
  ["1", "Test Person 16", "Shortlisted", "", P(16), ""],
];

test("company sheet: counts by source, one row per person, tabs that aren't counted", () => {
  const tabs = [tab("JD-1", 0, jdRows), tab("Applied Users", 11, appliedRows), tab("tool_working", 12, toolRows), tab("Old copy", 13, jdRows, true)];
  const out = buildFunnelTabs({ roles: ["SDE Intern"] }, tabs, IDX);
  assert.deepEqual(out.map((t) => t.tab), ["JD-1", "Applied Users"], "hidden tabs and our shortlisting output aren't counted");
  const jd = out[0];
  assert.equal(jd.kind, "shared");
  assert.equal(jd.role, "JD-1", "two counted tabs: role = tab title");
  assert.deepEqual(jd.rounds, ["Screening Round", "TR Round 1", "HR Round"]);
  assert.equal(jd.rowsSeen, 7, "rows naming someone, before de-duplication");
  assert.equal(jd.gid, 0);
  const c = jd.counts;
  assert.deepEqual(Object.keys(c).sort(), ["academy_assessed", "academy_non_assessed", "edge2", "external", "unknown"]);
  assert.equal(c.academy_assessed!.rows, 1);
  assert.deepEqual(c.academy_assessed!.final, { hired: 1, rejected: 0, dropped: 0, in_process: 0 });
  assert.deepEqual(c.academy_assessed!.rounds, [[1, 1, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0]]);
  // Non-assessed: P3 (rejected at TR1) and P9 (rejected at screening).
  assert.equal(c.academy_non_assessed!.rows, 2);
  assert.deepEqual(c.academy_non_assessed!.rounds, [[2, 1, 1, 0, 0, 0], [1, 0, 1, 0, 0, 0], [0, 0, 0, 0, 0, 0]]);
  assert.deepEqual(c.academy_non_assessed!.final, { hired: 0, rejected: 2, dropped: 0, in_process: 0 });
  // Edge 2.0: P5 once, the further row kept (cleared TR1 → pending at HR).
  assert.equal(c.edge2!.rows, 1);
  assert.deepEqual(c.edge2!.rounds, [[1, 1, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0], [1, 0, 0, 0, 0, 1]]);
  assert.deepEqual(c.external!.rounds[0], [1, 0, 0, 1, 0, 0]);
  assert.equal(c.external!.final.dropped, 1);
  assert.equal(c.unknown!.rows, 1);
  assert.equal(c.unknown!.acted, 0);
  assert.equal(c.unknown!.final.in_process, 1, "shared, nothing filled in: still in process");
  // The company sheet's applications tab: applicants; untouched rows aren't in the rounds.
  const ap = out[1];
  assert.equal(ap.kind, "applied");
  assert.equal(ap.counts.academy_non_assessed!.rows, 1);
  assert.equal(ap.counts.edge!.rows, 1);
  assert.equal(ap.counts.academy_assessed!.rows, 1, "pool by User Id");
  assert.equal(ap.counts.edge!.final.in_process, 0, "not acted on: not in the final counts");
  // Nothing about a person is in the counts.
  const json = JSON.stringify(out);
  assert.ok(!json.includes("9000000") && !json.includes("Test Person") && !json.includes("example.com"));
});

test("company sheet: one counted tab takes the master's role", () => {
  const out = buildFunnelTabs({ roles: ["SDE Intern"] }, [tab("JD-1", 0, jdRows)], IDX);
  assert.equal(out[0].role, "SDE Intern");
});

// ── An internal sheet ───────────────────────────────────────────────────────

test("internal sheet: once per person and job across tabs; forms by title; labels from Product or the tab", () => {
  const portalHead = ["Applied Datetime", "User Id", "Job Id", "Product", "Name", "Phone Number", "Email", "Resume Link"];
  const portal = [
    portalHead,
    ["2026-11-20 10:00:00", "user-a", "JOB-A", "CCBP_ACADEMY_SMART", "Test Person 20", P(20), "", ""],
    ["2026-11-20 10:01:00", "user-b", "JOB-A", "NXTWAVE_EDGE", "Test Person 5", P(5), "", ""],
    ["2026-11-20 10:02:00", "user-c", "JOB-B", "EXTERNAL", "Test Person 21", P(21), "", ""],
    ["2026-11-20 10:03:00", "user-a", "JOB-B", "CCBP_ACADEMY_SMART", "Test Person 20", P(20), "", ""], // same person, other job: counts
  ];
  const shortlist = [portalHead, portal[1], portal[2]]; // a copy: counted already
  const form = [
    ["Timestamp", "Your Name", "Mobile Number 👉 Enter a 10-digit mobile", "Mail ID"],
    ["11/20/2026 10:00:00", "Test Person 22", P(22), ""], // no job (two job ids, title names neither): ""
    ["11/20/2026 10:01:00", "Test Person 5", P(5), ""], // already counted for JOB-A: skipped
  ];
  const tabs = [tab("Edge Applied", 3, form), tab("Applied Users", 1, portal), tab("Need to Shortlist", 2, shortlist)];
  const out = buildApplicantCounts({ jobIds: ["job-a", "JOB-B"], jobs: [] }, tabs, IDX);
  const get = (t: string, j: string) => out.find((x) => x.tab === t && x.jobId === j);
  assert.deepEqual(get("Applied Users", "job-a")!.counts, { academy_non_assessed: 1, edge2: 1 });
  assert.deepEqual(get("Applied Users", "job-b")!.counts, { external: 1, academy_non_assessed: 1 });
  assert.deepEqual(get("Need to Shortlist", "job-a")!.counts, {}, "a copy adds nobody");
  assert.equal(get("Need to Shortlist", "job-a")!.rowsSeen, 2);
  assert.deepEqual(get("Edge Applied", "")!.counts, { edge: 1 }, "the tab title labels its rows");
  assert.equal(get("Edge Applied", "")!.rowsSeen, 2);
  const one = buildApplicantCounts({ jobIds: ["job-a"] }, [tab("Edge Applied", 3, form)], IDX);
  assert.deepEqual(one.map((x) => [x.jobId, x.counts]), [["job-a", { edge: 1, edge2: 1 }]], "one job: form rows are that job's");
  assert.ok(!JSON.stringify(out).includes("9000000"));
});

// ── Lining tabs up ──────────────────────────────────────────────────────────

test("steps: by label when tabs share labels, else by position", () => {
  assert.equal(stepKey("TR Round 1"), "tr 1");
  assert.equal(stepKey("TR1"), "tr 1");
  assert.equal(stepKey("Screening Round"), "screening");
  let m = mergeSteps([{ rounds: ["Screening Round", "TR Round 1", "TR Round 2"] }, { rounds: ["Assignment Round", "TR1", "TR 2", "HR Round"] }]);
  assert.equal(m.byPosition, false);
  assert.deepEqual(m.labels, ["Screening Round", "Assignment Round", "TR Round 1", "TR Round 2", "HR Round"]);
  assert.deepEqual(m.map, [[0, 2, 3], [1, 2, 3, 4]]);
  m = mergeSteps([{ rounds: ["Screening Round", "TR Round 1"] }, { rounds: ["Assignment", "Interview"] }]);
  assert.equal(m.byPosition, true);
  assert.deepEqual(m.labels, ["Round 1", "Round 2"]);
  assert.deepEqual(m.map, [[0, 1], [0, 1]]);
  m = mergeSteps([{ rounds: ["Screening Round"] }, { rounds: [] }]);
  assert.deepEqual(m.labels, ["Screening Round"]);
});

// ── The company page's answer ───────────────────────────────────────────────

const tuple = (r: number, c = 0, rj = 0, ns = 0, oh = 0, p = 0) => [r, c, rj, ns, oh, p] as [number, number, number, number, number, number];
const fin = (h = 0, r = 0, d = 0, i = 0) => ({ hired: h, rejected: r, dropped: d, in_process: i });
const AT = new Date("2026-12-09T05:00:00Z");
const stored = (t: FunnelTab, at = AT): StoredFunnelTab => ({ tab: t.tab, gid: t.gid, role: t.role, kind: t.kind, rounds: t.rounds, counts: t.counts, computedAt: at });

const TAB_A: FunnelTab = {
  tab: "SDE Intern",
  gid: 0,
  role: "SDE Intern",
  kind: "shared",
  rounds: ["Screening Round", "TR Round 1"],
  counts: {
    academy_assessed: { rows: 4, acted: 4, rounds: [tuple(4, 3, 1), tuple(3, 1, 1, 1)], final: fin(1, 2, 1, 0) },
    edge2: { rows: 3, acted: 2, rounds: [tuple(2, 1, 0, 0, 0, 1), tuple(1, 0, 0, 0, 0, 1)], final: fin(0, 0, 0, 3) },
  },
  rowsSeen: 7,
};
const TAB_B: FunnelTab = {
  tab: "Data Analyst",
  gid: 7,
  role: "Data Analyst",
  kind: "shared",
  rounds: ["Screening", "TR1", "HR Round"],
  counts: {
    academy_assessed: { rows: 2, acted: 2, rounds: [tuple(2, 2), tuple(2, 1, 0, 0, 0, 1), tuple(1, 1)], final: fin(1, 0, 0, 1) },
    unknown: { rows: 1, acted: 0, rounds: [tuple(0), tuple(0), tuple(0)], final: fin(0, 0, 0, 1) },
  },
  rowsSeen: 3,
};
const baseInput = (over: Partial<FunnelInput> = {}): FunnelInput => ({
  companyId: "1SHEETAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  company: "Acme Robotics",
  companySheetId: "1SHEETAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  tabs: [stored(TAB_A), stored(TAB_B, new Date("2026-12-09T06:00:00Z"))],
  requirements: [
    { key: "req-a", role: "SDE Intern", crpMonth: "Nov", jobId: "JOB-A", internalSheetId: "1INTERNALA", state: "open" },
    { key: "req-b", role: "Data Analyst", crpMonth: "Nov", jobId: "JOB-B", internalSheetId: "1INTERNALB", state: "closed" },
  ],
  applicants: [
    { sheetId: "1INTERNALA", tab: "Applied Users", jobId: "job-a", counts: { academy_assessed: 10, edge2: 20, external: 5 }, computedAt: AT },
    { sheetId: "1INTERNALA", tab: "Form", jobId: "", counts: { unknown: 2 }, computedAt: AT },
    { sheetId: "1INTERNALB", tab: "Applied Users", jobId: "job-b", counts: { academy_assessed: 3 }, computedAt: AT },
    { sheetId: "1INTERNALB", tab: "Applied Users", jobId: "job-other", counts: { edge1: 9 }, computedAt: AT },
  ],
  internalLinks: new Map([
    ["1INTERNALA", ["req-a"]],
    ["1INTERNALB", ["req-b", "req-elsewhere"]],
  ]),
  role: null,
  ...over,
});

test("answer: all roles lined up by label, applied from the internal sheets, closed requirement", () => {
  const d = companyFunnelDto(baseInput())!;
  assert.equal(d.role, null);
  assert.deepEqual(d.roles, [
    { key: "g0", label: "SDE Intern" },
    { key: "g7", label: "Data Analyst" },
  ]);
  assert.deepEqual(d.sources.map((s) => s.key), ["academy_assessed", "edge2", "external", "unknown"], "fixed order, only those with rows");
  assert.deepEqual(d.sources[0], { key: "academy_assessed", label: "Academy assessed" });
  assert.deepEqual(Object.keys(d.views).sort(), ["academy_assessed", "academy_non_assessed", "all", "edge", "edge1", "edge2", "external", "unknown"], "every key, always");
  assert.deepEqual(
    d.views.edge1,
    {
      applied: 0,
      shared: 0,
      rounds: ["Screening Round", "TR Round 1", "HR Round"].map((label) => ({ label, reached: 0, cleared: 0, rejected: 0, noShow: 0, onHold: 0, pending: 0 })),
      final: { hired: 0, rejected: 0, dropped: 0, inProcess: 0 },
    },
    "a source without anyone: zeros (applied known: 0)",
  );
  assert.deepEqual(d.views.all.rounds.map((r) => r.label), ["Screening Round", "TR Round 1", "HR Round"]);
  // Applied: JOB-A's 35 + the form rows (the internal sheet is req-a's alone) + JOB-B's 3 (its sheet is shared with another company: no stray jobs).
  assert.equal(d.views.all.applied, 35 + 2 + 3);
  assert.equal(d.views.academy_assessed!.applied, 13);
  assert.equal(d.views.external!.applied, 5);
  assert.equal(d.views.external!.shared, 0);
  assert.equal(d.views.all.shared, 4 + 3 + 2 + 1);
  assert.deepEqual(d.views.academy_assessed!.rounds[0], { label: "Screening Round", reached: 6, cleared: 5, rejected: 1, noShow: 0, onHold: 0, pending: 0 });
  assert.deepEqual(d.views.academy_assessed!.rounds[2], { label: "HR Round", reached: 1, cleared: 1, rejected: 0, noShow: 0, onHold: 0, pending: 0 });
  // Data Analyst's requirement is closed: its in-process people count as rejected.
  assert.deepEqual(d.views.academy_assessed!.final, { hired: 2, rejected: 3, dropped: 1, inProcess: 0 });
  assert.deepEqual(d.views.unknown!.final, { hired: 0, rejected: 1, dropped: 0, inProcess: 0 });
  assert.deepEqual(d.views.all.final, { hired: 2, rejected: 4, dropped: 1, inProcess: 3 });
  assert.equal(d.asOf, "2026-12-09T06:00:00.000Z");
  assert.deepEqual(d.coverage, {
    sheets: 3,
    sheetsRead: 3,
    appliedKnown: true,
    unknownSource: 1 + 2,
    notes: [
      "Applied counts come from the internal sheet (each person once per role).",
      "3 people couldn't be matched to a source (no Product cell and not in our records).",
      "The requirement is closed: 2 people still open in the sheet are counted as rejected.",
      "All roles adds the roles up: someone shared for two roles counts twice.",
    ],
  });
  assert.ok(!JSON.stringify(d).includes("job-"), "job ids aren't in the answer");
});

test("answer: one role, unknown role, no applied data, unmapped role, job id mismatch", () => {
  const a = companyFunnelDto(baseInput({ role: "g0" }))!;
  assert.equal(a.role, "g0");
  assert.deepEqual(a.views.all.rounds.map((r) => r.label), ["Screening Round", "TR Round 1"]);
  assert.equal(a.views.all.applied, 37, "JOB-A + the sheet's form rows");
  assert.equal(a.views.all.shared, 7);
  assert.deepEqual(a.views.edge2!.final, { hired: 0, rejected: 0, dropped: 0, inProcess: 3 }, "open requirement: still in process");
  assert.equal(a.roles.length, 2, "every role is listed for the picker");

  assert.equal(companyFunnelDto(baseInput({ role: "g99" })), null);

  const none = companyFunnelDto(baseInput({ applicants: [] }))!;
  assert.equal(none.views.all.applied, null);
  assert.equal(none.views.academy_assessed!.applied, null);
  assert.equal(none.coverage.appliedKnown, false);
  assert.equal(none.coverage.sheetsRead, 1);
  assert.ok(none.coverage.notes.includes("The internal sheet hasn't been counted yet, or the server can't open it: applied is unknown."));

  const unmapped = companyFunnelDto(baseInput({ tabs: [stored({ ...TAB_A, tab: "Batch 3", role: "Batch 3" })], role: "g0" }))!;
  assert.equal(unmapped.views.all.applied, null);
  assert.ok(unmapped.coverage.notes[0].startsWith("Applied counts can't be split by role here"));

  const mismatch = companyFunnelDto(
    baseInput({ requirements: [{ key: "req-a", role: "SDE Intern", crpMonth: "Nov", jobId: "JOB-TYPO", internalSheetId: "1INTERNALB", state: "open" }], tabs: [stored(TAB_A)] }),
  )!;
  assert.equal(mismatch.views.all.applied, null, "rows, but not for this job id: unknown, not zero");
  assert.ok(mismatch.coverage.notes.includes("The internal sheet's Job Id doesn't match the CRPs sheet: applied is unknown."));
});

test("answer: applied from the company sheet's applications tab; no company sheet; position mode note", () => {
  const appliedTab: FunnelTab = {
    tab: "Applied Users",
    gid: 3,
    role: "Applied Users",
    kind: "applied",
    rounds: [],
    counts: { academy_non_assessed: { rows: 12, acted: 2, rounds: [], final: fin(0, 1, 0, 1) }, edge2: { rows: 8, acted: 0, rounds: [], final: fin() } },
    rowsSeen: 20,
  };
  const d = companyFunnelDto(baseInput({ tabs: [stored(TAB_A), stored(appliedTab)], applicants: [], requirements: [] }))!;
  assert.equal(d.views.all.applied, 20);
  assert.equal(d.views.academy_non_assessed!.applied, 12);
  assert.equal(d.views.academy_non_assessed!.shared, 2, "acted applicants count as shared");
  assert.equal(d.views.academy_assessed!.applied, 0, "applied known: a source with none is 0");
  assert.ok(d.coverage.notes.includes("Applied counts come from the company sheet's applications tab (no internal sheet was read)."));

  const bare = companyFunnelDto(baseInput({ companySheetId: null, tabs: [], applicants: [], requirements: [] }))!;
  const empty = { applied: null, shared: 0, rounds: [], final: { hired: 0, rejected: 0, dropped: 0, inProcess: 0 } };
  assert.deepEqual(bare.views, Object.fromEntries(["all", ...SOURCE_KEYS].map((k) => [k, empty])));
  assert.deepEqual(bare.sources, []);
  assert.equal(bare.asOf, null);
  assert.equal(bare.coverage.sheets, 0);

  const odd: FunnelTab = { ...TAB_B, rounds: ["Assignment", "Interview", "Offer Call"] };
  const p = companyFunnelDto(baseInput({ tabs: [stored(TAB_A), stored(odd)] }))!;
  assert.deepEqual(p.views.all.rounds.map((r) => r.label), ["Round 1", "Round 2", "Round 3"]);
  assert.ok(p.coverage.notes.includes("The roles use different rounds, so rounds are lined up by position (Round 1, Round 2 …)."));
});

test("stored counts are read defensively; role keys are URL-safe", () => {
  const c = parseFunnelCounts({ edge2: { rows: 3, acted: 9, rounds: [[3, 1, "x", -1]], final: { hired: 1, bogus: 4 } }, bogus: { rows: 1 }, unknown: "x" }, 2);
  assert.deepEqual(c, { edge2: { rows: 3, acted: 3, rounds: [[3, 1, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]], final: { hired: 1, rejected: 0, dropped: 0, in_process: 0 } } });
  assert.deepEqual(parseFunnelCounts(null, 1), {});
  assert.deepEqual(parseApplicantCounts({ edge1: 4, nope: 3, external: -2, unknown: "2" }), { edge1: 4, unknown: 2 });
  assert.equal(roleKey({ gid: 12, tab: "JD-1" }), "g12");
  assert.match(roleKey({ gid: null, tab: "JD / 1 ✓" }), /^t[0-9a-f]{12}$/);
  assert.equal(SOURCE_KEYS.length, 7);
});

console.log(process.exitCode ? `company-funnel selftest: FAILED (${passed} passed)` : `${passed} company-funnel tests passed`);
