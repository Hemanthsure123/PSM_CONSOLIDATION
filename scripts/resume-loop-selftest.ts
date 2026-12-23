/**
 * Self-test for the résumé refinement loop (no network, no secrets; invented people only):
 *   npx tsx scripts/resume-loop-selftest.ts
 * Who counts as not shortlisted (company / NxtWave screening), the "done properly" rule, the loop
 * status, the KPIs, and the document's wording and Docs API index math.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { CHECK, jobLabel, LOOP, pickLabel, tabTitle, VERIFIED, WHERE } from "@/lib/resume-loop/config";
import { type Application, detect, type DetectInput, isScreeningRejection, type Share } from "@/lib/resume-loop/detect";
import { type CandidateRow, emptyState, improvementWritten, kpis, loopStatus, PLACEHOLDER, rejectionRows } from "@/lib/resume-loop/model";
import { isOldLayout, migrationRequests, OVERVIEW, tabBlocks, writeRequests } from "@/lib/resume-loop/content";

const H = 3600_000;
const now = Date.parse("2026-12-21T10:00:00Z");
const from = Date.parse("2026-12-14T18:30:00Z"); // 15 Dec IST

// ── Labels ──
assert.equal(jobLabel("Acme Robotics", "Backend Intern", "10-12 LPA"), "Acme Robotics · Backend Intern · 10-12 LPA");
assert.equal(jobLabel("Acme", "SDE", ""), "Acme · SDE");
assert.ok(tabTitle("A Very Long Company Name Private Limited", "Senior Software Development Engineer").length <= 48);
assert.equal(pickLabel("Acme · SDE", true), "✓ Acme · SDE");
assert.equal(pickLabel("Acme · SDE", false), "○ Acme · SDE");

// ── Screening rejections ──
assert.ok(isScreeningRejection({ outcome: "rejected", stage: "Screening Round · Rejected" }));
assert.ok(isScreeningRejection({ outcome: "rejected", stage: "Resume Shortlisting · Rejected" }));
assert.ok(!isScreeningRejection({ outcome: "rejected", stage: "TR1 · Rejected" }), "a later round is not a résumé rejection");
assert.ok(!isScreeningRejection({ outcome: "selected", stage: "Screening Round · Selected" }));

// ── detect ──
const share = (uid: string, sheetId: string, outcome: string, stage: string, at: number, tab = "Sheet1", role = ""): Share => ({ uid, sheetId, tab, role, outcome, stage, at });
const base: DetectInput = {
  tasks: [
    { row: 3, day: "2026-12-15", jobId: "JOB-1", company: "Acme Robotics", techStack: "Node.js, SQL", internalSheetId: "int-1", jdUrl: null, doneBy: "Kasif", deliveredAt: now - 48 * H },
    { row: 4, day: "2026-12-16", jobId: "JOB-2", company: "Beta Labs", techStack: "Python", internalSheetId: "int-2", jdUrl: null, doneBy: "", deliveredAt: now - H },
    { row: 5, day: "2026-12-17", jobId: "JOB-3", company: "Gamma", techStack: "", internalSheetId: "int-3", jdUrl: null, doneBy: "", deliveredAt: now - 72 * H },
    { row: 6, day: "2026-12-18", jobId: "JOB-404", company: "Nowhere", techStack: "", internalSheetId: null, jdUrl: null, doneBy: "", deliveredAt: null },
  ],
  reqs: new Map([
    ["job-1", { jobId: "job-1", company: "Acme Robotics", role: "Backend Intern", ctc: "10-12", sheetId: "co-1", jdUrl: null, techStack: "Node.js" }],
    ["job-2", { jobId: "job-2", company: "Beta Labs", role: "Data Intern", ctc: "8", sheetId: "co-2", jdUrl: null, techStack: "Python" }],
    ["job-3", { jobId: "job-3", company: "Gamma", role: "SDE", ctc: "15", sheetId: null, jdUrl: null, techStack: "" }],
  ]),
  jobsBySheet: new Map(),
  sharesBySheet: new Map([
    [
      "co-1",
      [
        share("u-asha", "co-1", "rejected", "Screening Round · Rejected", now - 30 * H),
        share("u-ravi", "co-1", "in_process", "TR1 · Scheduled", now - 30 * H),
        share("u-old", "co-1", "rejected", "Screening Round · Rejected", from - 24 * H),
      ],
    ],
  ]),
  sheetReadAt: new Map([["co-1", now - H]]),
  applications: new Map<string, Application[]>([
    ["job-1", ["u-asha", "u-ravi", "u-old", "u-kiran", "u-meena"].map((uid) => ({ uid, jobId: "job-1", resumeUrl: `https://example.com/${uid}.pdf`, appliedAt: null }))],
    ["job-2", [{ uid: "u-kiran", jobId: "job-2", resumeUrl: null, appliedAt: null }]],
    ["job-3", [{ uid: "u-asha", jobId: "job-3", resumeUrl: null, appliedAt: null }]],
  ]),
  notes: new Map([["int-1", new Map([["9000000004", "Missing a mandatory skill"]])]]),
  phones: new Map([["u-kiran", "9000000004"]]),
  fromMs: from,
  now,
  jobOfTitle: () => "",
};
const d = detect(base);
const keys = d.rejections.map((r) => `${r.uid}:${r.where}`).sort();
assert.deepEqual(
  keys,
  [`u-asha:${WHERE.company}`, `u-asha:${WHERE.nxtwave}`, `u-kiran:${WHERE.nxtwave}`, `u-meena:${WHERE.nxtwave}`],
  "company rejection + not sent; no company sheet = every applicant counts; old rejection and in-process ignored",
);
assert.ok(d.sent.has("u-ravi|job-1") && d.sent.has("u-asha|job-1") && !d.sent.has("u-kiran|job-1"), "who is in the company sheet");
assert.equal(d.rejections.find((r) => r.uid === "u-kiran")?.note, "Missing a mandatory skill");
assert.equal(d.rejections.find((r) => r.uid === "u-asha" && r.where === WHERE.company)?.label, "Acme Robotics · Backend Intern · 10-12 LPA");
assert.equal(d.tasks[1].state, "waiting_delivery", "delivered 1 h ago: too early to call anyone not shortlisted");
assert.equal(d.tasks[2].state, "no_company_sheet");
assert.equal(d.tasks[2].nxtwave, 1);
assert.equal(d.tasks[3].state, "no_internal_sheet");
// The company sheet not read since a recent delivery: nobody is called "not sent" yet…
const recent = { ...base.tasks[0], deliveredAt: now - 10 * H };
const stale = detect({ ...base, tasks: [recent], sheetReadAt: new Map([["co-1", now - 12 * H]]) });
assert.equal(stale.tasks[0].state, "company_sheet_not_read");
assert.equal(stale.rejections.filter((r) => r.where === WHERE.nxtwave).length, 0);
// …but a sheet the sync never reads stops holding the task back after 24 h.
const never = detect({ ...base, sheetReadAt: new Map() });
assert.equal(never.tasks[0].state, "ok");
assert.equal(never.rejections.filter((r) => r.jobId === "job-1" && r.where === WHERE.nxtwave).length, 2);
// No delivery time: decided 2 days after the task date.
const undelivered = (day: string) => detect({ ...base, tasks: [{ ...base.tasks[0], day, deliveredAt: null }] });
assert.equal(undelivered("2026-12-21").tasks[0].state, "waiting_delivery", "task from today");
assert.equal(undelivered("2026-12-18").tasks[0].state, "ok", "task 3 days old");
assert.equal(undelivered("2026-12-18").rejections.filter((r) => r.where === WHERE.nxtwave).length, 2);
// A job missing from the CRPs master is counted from the task row.
const noReq = detect({
  ...base,
  tasks: [{ row: 7, day: "2026-12-16", jobId: "JOB-9", company: "Delta", techStack: "Java", internalSheetId: "int-9", jdUrl: null, doneBy: "", deliveredAt: now - 30 * H }],
  applications: new Map([["job-9", [{ uid: "u-ravi", jobId: "job-9", resumeUrl: null, appliedAt: null }]]]),
});
assert.equal(noReq.tasks[0].state, "no_requirement");
assert.equal(noReq.rejections[0]?.label, "Delta · Java");
// An internal sheet nobody can read.
assert.equal(detect({ ...base, unreadable: new Set(["int-1"]) }).tasks[0].state, "internal_unreadable");
// No company sheet: our final shortlist in the internal sheet says who was sent (by phone or email).
const job3Apps = ["u-asha", "u-kiran", "u-meena"].map((uid) => ({ uid, jobId: "job-3", resumeUrl: null, appliedAt: null }));
const withList = detect({
  ...base,
  tasks: [base.tasks[2]],
  applications: new Map([["job-3", job3Apps]]),
  emails: new Map([["u-meena", "meena@example.com"]]),
  picked: new Map([["int-3", new Set(["9000000004", "meena@example.com"])]]),
});
assert.deepEqual(withList.rejections.map((r) => r.uid), ["u-asha"], "only the applicant not on our final list");
assert.ok(withList.sent.has("u-kiran|job-3") && withList.sent.has("u-meena|job-3"));
assert.equal(withList.tasks[0].sent, 2);
// A final list in another internal sheet doesn't count.
assert.equal(detect({ ...base, tasks: [base.tasks[2]], applications: new Map([["job-3", job3Apps]]), picked: new Map([["int-1", new Set(["9000000004"])]]) }).rejections.length, 3);

// ── "Done properly" ──
const tab = (points: string[]) =>
  ["Acme · Backend Intern", "What your résumé showed", "Node.js: not in your résumé", "Improvement points for companies like Acme", ...points, "Before your next application", "One page, a text PDF"].join("\n");
assert.equal(improvementWritten(tab([PLACEHOLDER])), false, "the placeholder alone");
assert.equal(improvementWritten(tab(["a", "b", "c"])), false, "three one-word lines are not points");
assert.equal(
  improvementWritten(tab(["Build one REST API project in Node.js and deploy it", "Move SQL from the skills list into a project bullet", "Add GitHub links to both projects"])),
  true,
);
assert.equal(improvementWritten(tab(["Rewrite the two project sections so each bullet says what you built with Node.js, how it was tested, and what changed for the users, with a number where you can."])), true, "25+ words");
// The empty layout: the "Company · Role · CTC" line, then Kasif's points.
const emptyTab = (points: string[]) => ["Acme · Backend Intern · 10-12 LPA", ...points].join("\n");
assert.equal(improvementWritten(emptyTab([])), false, "the header alone");
assert.equal(improvementWritten(""), false, "an empty tab");
assert.equal(improvementWritten(emptyTab(["Build one REST API project in Node.js and deploy it", "Move SQL from the skills list into a project bullet", "Add GitHub links to both projects"])), true);
assert.equal(improvementWritten(emptyTab(["Add links", "Fix typos"])), false, "two short lines");

// ── Loop status ──
const cand = (over: Partial<CandidateRow> = {}): CandidateRow => ({ uid: "u-asha", name: "Asha Test", mentor: "M", shared: "", resumes: [], quality: "", ats: "", links: "", state: emptyState(), ...over });
const rej = (check: string, detectedAt = now - 10 * H) => ({ check, detectedAt });
assert.equal(loopStatus(cand(), []), LOOP.none);
assert.equal(loopStatus(cand(), [rej(CHECK.pending)]), LOOP.analysis);
assert.equal(loopStatus(cand({ shared: "Not shared" }), [rej(CHECK.ok)]), LOOP.share);
assert.equal(loopStatus(cand({ shared: "Shared on WhatsApp" }), [rej(CHECK.ok)]), LOOP.resume);
const url = "https://example.com/new.pdf";
assert.equal(loopStatus(cand({ shared: "Shared on WhatsApp", resumes: [{ url, verified: VERIFIED.none }] }), [rej(CHECK.ok)]), LOOP.verify);
const st = emptyState();
st.verifiedAt[url] = now - 5 * H;
assert.equal(loopStatus(cand({ shared: "Shared on WhatsApp", resumes: [{ url, verified: VERIFIED.yes }], state: st }), [rej(CHECK.ok)]), LOOP.closed);
assert.equal(loopStatus(cand({ shared: "Shared on WhatsApp", resumes: [{ url, verified: VERIFIED.yes }], state: st }), [rej(CHECK.ok), rej(CHECK.ok, now - H)]), LOOP.resume, "a newer rejection reopens the loop");

// ── KPIs ──
const s1 = emptyState();
s1.rej["u-asha|job-1"] = { jobId: "job-1", company: "Acme", role: "SDE", ctc: "10", label: "Acme · SDE · 10 LPA", where: WHERE.company, detectedAt: now - 60 * H, at: now - 70 * H, resumeUrl: null, note: "", check: CHECK.ok, doneAt: now - 40 * H };
s1.rej["u-asha|job-2"] = { jobId: "job-2", company: "Beta", role: "DA", ctc: "8", label: "Beta · DA · 8 LPA", where: WHERE.nxtwave, detectedAt: now - 50 * H, at: now - 50 * H, resumeUrl: null, note: "", check: CHECK.pending };
const a = cand({ state: s1, shared: "Not shared", ats: "Yes" });
const b = cand({ uid: "u-ravi", name: "Ravi Test" });
const rows = [...rejectionRows(a), ...rejectionRows(b)];
const k = kpis([a, b], rows, new Map([["u-asha", LOOP.analysis]]), now);
assert.equal(k.rejections, 2);
assert.equal(k.rejectedCandidates, 1);
assert.equal(k.analysed, 1);
assert.equal(k.analysedPct, 50);
assert.equal(k.medianHours, 20);
assert.equal(k.withinSlaPct, 100);
assert.equal(k.overdue, 1, "the pending one is 50 h old");
assert.equal(k.atsYes, 1);

// ── The document ──
const blocks = tabBlocks("Acme · Backend Intern · 10-12 LPA");
const text = blocks.map((x) => x.text).join("\n");
assert.equal(text, "Acme · Backend Intern · 10-12 LPA\n", "only the company, role and CTC");
assert.equal(blocks[0].style, "HEADING_1");
assert.equal(improvementWritten(text), false, "a fresh tab is not done");
assert.equal(isOldLayout(text), false);
// Docs index math: every range inside the inserted text.
const reqs = writeRequests(blocks, "t.1") as Record<string, { range?: { startIndex: number; endIndex: number } }>[];
const end = 1 + text.length + 1;
for (const r of reqs) {
  const range = Object.values(r)[0]?.range;
  if (range) assert.ok(range.startIndex >= 1 && range.endIndex <= end && range.startIndex < range.endIndex, JSON.stringify(r));
}
assert.ok(!reqs.some((r) => "createParagraphBullets" in r), "no bullets");
// A rewrite deletes the old body first.
assert.ok("deleteContentRange" in (writeRequests(blocks, "t.0", 300)[0] as Record<string, unknown>));

// ── Moving a first-layout document to the empty one ──
const oldTab = (points: string[]) =>
  ["Acme · Backend Intern", "16 Dec 2026", "Your profile was not shortlisted for this job.", "What your résumé showed", "Node.js: not in your résumé", "Improvement points for companies like Acme", ...points, "Before your next application", "One page, a text PDF"].join("\n");
const overviewText = "Résumé feedback\nFor Asha Test\nEach tab of this document is one job where your profile was not shortlisted.\nYour jobs\nAcme · Backend Intern";
const kasif = ["Build one REST API project in Node.js and deploy it", "Add GitHub links to both projects"];
const mig = migrationRequests(
  [
    { tabId: "t.0", title: OVERVIEW, text: overviewText, end: 400 },
    { tabId: "t.1", title: "Acme · Backend Intern", text: oldTab([PLACEHOLDER]), end: 900 },
    { tabId: "t.2", title: "Beta · SDE", text: oldTab(kasif), end: 900 },
    { tabId: "t.3", title: "Gone · Intern", text: oldTab([PLACEHOLDER]), end: 900 },
    { tabId: "t.4", title: "Delta · DA", text: emptyTab([]), end: 40 },
  ],
  new Map([
    ["t.1", "Acme · Backend Intern · 10-12 LPA"],
    ["t.2", "Beta · SDE · 8 LPA"],
    ["t.4", "Delta · DA"],
  ]),
);
const inserted = mig.requests.flatMap((r) => ("insertText" in r ? [(r as { insertText: { text: string; location: { tabId: string } } }).insertText] : []));
assert.deepEqual(
  inserted.map((x) => [x.location.tabId, x.text]),
  [
    ["t.1", "Acme · Backend Intern · 10-12 LPA\n"],
    ["t.2", `Beta · SDE · 8 LPA\n${kasif.join("\n")}\n`],
  ],
  "job tabs rewritten to their line, Kasif's points kept; a tab already empty is left alone",
);
const deleted = mig.requests.flatMap((r) => ("deleteTab" in r ? [(r as { deleteTab: { tabId: string } }).deleteTab.tabId] : []));
assert.deepEqual(deleted, ["t.0", "t.3"], "the Overview and a pre-filled tab of a job no longer in the loop are deleted");
assert.equal(mig.rewritten, 2);
assert.ok(mig.requests.findIndex((r) => "deleteTab" in r) > mig.requests.findIndex((r) => "insertText" in r), "rewrites first, deletes last");
// A document with only the Overview keeps that tab, emptied.
const only = migrationRequests([{ tabId: "t.0", title: OVERVIEW, text: overviewText, end: 400 }], new Map());
assert.equal(only.deleted, 0);
assert.ok(only.requests.length === 1 && "deleteContentRange" in only.requests[0]);
assert.equal(migrationRequests([{ tabId: "t.4", title: "Delta · DA", text: emptyTab(kasif), end: 90 }], new Map([["t.4", "Delta · DA"]])).requests.length, 0, "already moved: nothing to do");

console.log("resume-loop selftest: ok");
