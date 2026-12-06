/**
 * Self-test for the 2026-12-06 Domain shortlisting additions (pure parts, made-up people only):
 * earlier-batch learning (domain-batches.ts), the best-of-available checks (domain-crosscheck.ts),
 * past interviews (past-interviews-text.ts), run usage (llm/run-usage.ts) and list prices
 * (llm/pricing.ts). Run: npx tsx scripts/domain-batches-selftest.ts
 */
import {
  batchCounts,
  batchPeople,
  classifyCell,
  composeLessons,
  detectBatchColumns,
  learningSignals,
  readDecisions,
  sentBefore,
  sentIndex,
  sentLabel,
  separatingSignals,
  LESSONS_MAX,
} from "../src/lib/domain-batches";
import { crossCheck, findCandidate, parseSelection, secondLook } from "../src/lib/domain-crosscheck";
import { interviewLine, interviewsShort, interviewsText, mergeInterviews, personKeys, type PastInterview } from "../src/lib/past-interviews-text";
import { ZERO_RUN_USAGE, addUsage, callUsage, formatDuration, formatTokens, formatUsd, readCallUsage } from "../src/lib/llm/run-usage";
import { chatPrice, costSplit } from "../src/lib/llm/pricing";
import type { DomainCandidateOutcome } from "../src/lib/types";

let passed = 0;
let failed = 0;
function ok(name: string, cond: boolean, detail?: unknown) {
  if (cond) passed++;
  else {
    failed++;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
  }
}

// ── Decisions ───────────────────────────────────────────────────────────────
const cells: [string, string][] = [
  ["Selected", "advanced"],
  ["Shortlisted", "advanced"],
  ["Not Selected", "rejected"],
  ["Rejected", "rejected"],
  ["not shortlisted", "rejected"],
  ["No Show", "rejected"],
  ["Did not attend", "rejected"],
  ["Yet to Schedule", "pending"],
  ["Completed & Waiting for Results", "pending"],
  ["On Hold", "pending"],
  ["Received", "pending"],
  ["TR1 Scheduled", "advanced"],
  ["Interview scheduled for 12 Dec", "advanced"],
  ["Yes", "advanced"],
  ["No", "rejected"],
  ["", "unknown"],
  ["-", "unknown"],
  ["Attended", "unknown"],
  ["Assignment completed", "unknown"],
];
for (const [v, want] of cells) ok(`cell "${v}" → ${want}`, classifyCell(v) === want, classifyCell(v));

const d1 = readDecisions([
  { column: "Screening Round", value: "Selected" },
  { column: "TR Round 1", value: "Rejected" },
  { column: "TR Round 2", value: "" },
]);
ok("selected at screening, rejected in TR1: passed screening, interview rejection", d1.screening === "passed" && d1.rejectedInInterview && d1.furthest === "TR Round 1: Rejected", d1);
const d2 = readDecisions([{ column: "Resume Screening", value: "Not shortlisted" }]);
ok("rejected at screening", d2.screening === "rejected" && !d2.rejectedInInterview, d2);
const d3 = readDecisions([{ column: "Screening Round", value: "Yet to schedule" }]);
ok("no decision yet", d3.screening === "pending", d3);
const d4 = readDecisions([{ column: "Status", value: "" }]);
ok("nothing recorded", d4.screening === "unknown" && d4.furthest === "", d4);
const d5 = readDecisions([
  { column: "Screening Round", value: "Rejected" },
  { column: "TR Round 1", value: "Selected" },
]);
ok("nothing after a rejection counts", d5.screening === "rejected", d5);

const headers = ["S.No", "Full Name", "Mobile Number", "Resume Link", "Stage", "Product", "Screening Round", "TR Round 1", "TR Round 1 Date", "TR-1 Recording", "Company Feedback", "Internal Remarks", "Assessment Report"];
const cols = detectBatchColumns(headers);
ok("decision columns: the company's rounds only, in order", cols.decisionColumns.join("|") === "Screening Round|TR Round 1", cols.decisionColumns);
ok("feedback column: the company's, not internal", cols.feedbackColumn === "Company Feedback", cols.feedbackColumn);
ok("name / phone / resume detected", Boolean(cols.nameColumn && cols.phoneColumn && cols.resumeColumn), cols);

const row = (name: string, phone: string, screening: string, tr1 = "", feedback = ""): Record<string, string> => ({
  "Full Name": name,
  "Mobile Number": phone,
  "Resume Link": `https://drive.example/${name.replace(/\s+/g, "")}`,
  "Screening Round": screening,
  "TR Round 1": tr1,
  "Company Feedback": feedback,
});
const people = batchPeople(
  "Batch 1",
  [
    row("Aarav Test", "+91 90000 00001", "Selected", "Selected"),
    row("Bhavna Test", "9000000002", "Selected", "Rejected", "Weak system design"),
    row("Chirag Test", "9000000003", "Rejected", "", "No backend internship"),
    row("Divya Test", "9000000004", "Not Shortlisted"),
    row("Eshan Test", "9000000005", ""),
    { "Full Name": "", "Mobile Number": "" },
  ],
  cols,
);
ok("rows without name and phone are skipped", people.length === 5, people.length);
const counts = batchCounts(people);
ok("counts", counts.sent === 5 && counts.passed === 2 && counts.rejected === 2 && counts.unknown === 1 && counts.rejectedInInterview === 1, counts);

const index = sentIndex(people);
ok("sent before: by phone in any format", sentBefore(index, { phone: "919000000001", name: "Someone Else" })?.name === "Aarav Test");
ok("sent before: by full name when no phone", sentBefore(index, { phone: "", name: "divya  TEST" })?.name === "Divya Test");
ok("sent before: a first name alone never matches", sentBefore(index, { phone: "", name: "Divya" }) === null);
ok("not sent", sentBefore(index, { phone: "9111111111", name: "New Person" }) === null);
ok("sent label", sentLabel(people[2]) === "Batch 1 — company rejected the resume (Screening Round: Rejected)", sentLabel(people[2]));

// ── Signals and lessons ─────────────────────────────────────────────────────
const passedTexts = [
  "Backend Intern at Acme (Jun 2025 - Aug 2025): built REST APIs with Node.js and PostgreSQL, cut latency 40%. github.com/aarav-x",
  "Software Engineering Intern, built FastAPI services; deployed on onrender.com; github.com/bhav-x",
];
const rejectedTexts = [
  "Project: To-do app in React. Certificate in Python.",
  "Project: Portfolio site with HTML/CSS. leetcode.com/u/someone",
  "Project: weather app using React",
];
const signals = learningSignals(passedTexts, rejectedTexts, ["Node.js", "React"]);
const get = (s: string) => signals.find((x) => x.signal === s)!;
ok("internship counted", get("An internship").passed === 2 && get("An internship").rejected === 0, get("An internship"));
ok("tech counted as a word", get("React in projects / experience").rejected === 2 && get("Node.js in projects / experience").passed === 1, signals.slice(-2));
const sep = separatingSignals(signals);
ok("internship separates the groups, strongest first", sep[0].signal === "An internship" && sep[0].lift === 1, sep.slice(0, 2));
ok("a signal more common among the rejected is kept with a negative lift", sep.some((s) => s.signal.startsWith("React") && s.lift < 0), sep.map((s) => s.signal));
const lessons = composeLessons({
  batches: ["Batch 1"],
  counts,
  separating: sep,
  feedback: ["No backend internship", "No backend internship", "ok"],
  model: { mustHave: ["a backend internship"], preferred: ["deployed APIs"], redFlags: ["only front-end tutorials"], summary: "Backend proof matters." },
});
ok("lessons: counts line first", lessons.startsWith("Earlier batches (Batch 1): 5 sent — the company took 2 forward at resume screening and rejected 2"), lessons.split("\n")[0]);
ok("lessons: feedback deduplicated, short ones dropped", (lessons.match(/No backend internship/g) ?? []).length === 1 && !lessons.includes('"ok"'), lessons);
ok("lessons: the model's reading", lessons.includes("It rejected profiles with: only front-end tutorials."), lessons);
ok("lessons are bounded", composeLessons({ batches: ["B"], counts, separating: [], feedback: Array.from({ length: 50 }, (_, i) => `feedback ${i} ${"x".repeat(150)}`), model: null }).length <= LESSONS_MAX);

// ── Cross-check ─────────────────────────────────────────────────────────────
const cand = (name: string, phone: string, rank: number, score: number, o: Partial<DomainCandidateOutcome> = {}): DomainCandidateOutcome =>
  ({
    id: name,
    name,
    phone,
    userId: "",
    resumeUrl: `https://drive.example/${name}`,
    domainScore: score,
    rankScore: score,
    rank,
    shortlisted: false,
    outcomeReason: "",
    meetsMandatory: true,
    coreSkills: [],
    evidence: "",
    hasDomainExperience: false,
    experience: "",
    presentationScore: 0,
    presentationNotes: "",
    githubStatus: "off",
    githubScore: 0,
    githubMatches: 0,
    githubTechs: [],
    githubTopRepos: [],
    githubNote: "",
    signals: [],
    ...o,
  }) as unknown as DomainCandidateOutcome;
const pool = [
  cand("Asha Demo", "9000000011", 1, 88, { shortlisted: true, signals: ["Strong backend internship"] }),
  cand("Bala Demo", "9000000012", 2, 84, { shortlisted: true }),
  cand("Chetan Demo", "9000000013", 3, 81, { shortlisted: false, outcomeReason: "Below the top 2" }),
  cand("Dev Demo", "9000000014", 4, 70, { outcomeReason: "Below the top 2" }),
  cand("Esha Demo", "9000000015", 0, 74, { domainCapped: "skills list only", rawDomainScore: 80, rankScore: undefined, outcomeReason: "Fit lowered" }),
  cand("Farah Demo", "9000000016", 0, 50, { meetsMandatory: false, mandatoryOverruled: ["Kafka"], outcomeReason: "Missing Kafka" }),
];
const second = secondLook(pool);
ok("second look: near the cut, capped high score, overruled must-have", second.map((s) => s.candidate.name).join() === "Chetan Demo,Esha Demo,Farah Demo", second.map((s) => s.candidate.name));
ok("second look: Dev is 14 below the cut, not near it", !second.some((s) => s.candidate.name === "Dev Demo"));
ok("second look: the reason names the evidence check", second.find((s) => s.candidate.name === "Esha Demo")!.reason.includes("rated the fit 80"), second[1]);

const tokens = parseSelection("+91 90000 00011\nDev Demo\n9000000011\n9999999999, nobody here");
ok("selection parsed, duplicates dropped", tokens.length === 4 && tokens[0].keys[0] === "p:9000000011", tokens);
ok("find by name", findCandidate(pool, tokens[1])?.name === "Dev Demo");
const check = crossCheck(pool, tokens);
ok("picks matched / unmatched", check.picks.filter((p) => p.candidate).length === 2 && check.unmatched.length === 2, check.unmatched);
ok("a pick outside the shortlist carries its reason", check.picks[1].concerns[0] === "Not in the run's shortlist: Below the top 2", check.picks[1].concerns);
ok(
  "consider instead: the unpicked shortlist and everyone above the weakest pick",
  check.considerInstead.map((c) => c.candidate.name).join() === "Bala Demo,Chetan Demo",
  check.considerInstead.map((c) => c.candidate.name),
);
ok("overlap and verdict", check.overlap === 1 && check.verdict.startsWith("1 of the 4 picks are in the run's shortlist of 2"), check.verdict);
ok("a perfect pick has nothing to consider", crossCheck(pool, parseSelection("9000000011\n9000000012")).considerInstead.length === 0);

// ── Past interviews ─────────────────────────────────────────────────────────
ok("person keys", personKeys("+91-90000 00021", "ABC-123").join() === "p:9000000021,u:abc-123", personKeys("+91-90000 00021", "ABC-123"));
const share: PastInterview = {
  company: "Calix Demo",
  role: "Business Analyst",
  rounds: [
    { name: "Screening Round", value: "Selected" },
    { name: "TR Round 1", value: "Rejected" },
  ],
  outcome: "rejected",
  at: "2026-11-12",
  source: "company sheet",
};
const hub: PastInterview = { company: "Calix Demo", role: "Business Analyst", rounds: [{ name: "", value: "TR 1 Rejected" }], outcome: "TR 1 Rejected", at: "2026-11-10", source: "HubSpot" };
const older: PastInterview = { company: "Other Co", role: "", rounds: [], outcome: "in_process", at: "2026-10-01", source: "company sheet" };
const merged = mergeInterviews([[hub, older], [share]]);
ok("merged: one per company + role, the company sheet wins, newest first", merged.length === 2 && merged[0].source === "company sheet" && merged[1].company === "Other Co", merged);
ok("line", interviewLine(share) === "Calix Demo — Business Analyst (2026-11-12): Screening Round Selected → TR Round 1 Rejected", interviewLine(share));
ok("line without rounds says the outcome", interviewLine(older) === "Other Co (2026-10-01): In process", interviewLine(older));
ok("HubSpot line is marked", interviewLine(hub).endsWith("TR 1 Rejected (HubSpot)"), interviewLine(hub));
ok("text and short", interviewsText(merged).split("\n").length === 2 && interviewsShort(merged) === "2 companies · last: Calix Demo TR Round 1 Rejected", interviewsShort(merged));
ok("text is capped", interviewsText(Array.from({ length: 10 }, () => older), 3).endsWith("+7 more"));

// ── Usage and prices ────────────────────────────────────────────────────────
const tally = { calls: 1, failures: 0, inputTokens: 10_000, cachedTokens: 0, outputTokens: 800, thinkingTokens: 200, inputCostUsd: 0.0075, outputCostUsd: 0.00375, models: ["gemini/gemini-3.6-flash"] };
const u = callUsage(tally, 1234.4);
ok("call usage", u.costUsd === 0.01125 && u.ms === 1234, u);
const run = addUsage(addUsage(ZERO_RUN_USAGE, u), readCallUsage({ calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, ms: 50 }));
ok("run usage adds requests and counts cache answers", run.requests === 2 && run.cachedRequests === 1 && run.inputTokens === 10_000 && run.ms === 1284, run);
ok("malformed usage is null", readCallUsage("x") === null && addUsage(run, null) === run);
ok("formatting", formatUsd(0.00123) === "$0.0012" && formatUsd(0.5) === "$0.500" && formatUsd(3.456) === "$3.46" && formatTokens(12_400) === "12k" && formatTokens(1_320_000) === "1.32M" && formatDuration(252_000) === "4 min 12 s", [formatUsd(0.00123), formatTokens(12_400), formatDuration(252_000)]);
const mini = costSplit("openai", "gpt-5.4-mini", { input: 1_000_000, cached: 0, output: 100_000, thinking: 0 });
ok("OpenAI list price split", Math.abs(mini.input - 0.75) < 1e-9 && Math.abs(mini.output - 0.45) < 1e-9, mini);
ok("Mistral price", chatPrice("ministral-8b-latest").input === 0.15);
const flash = costSplit("gemini", "gemini-3.6-flash", { input: 1_000_000, cached: 200_000, output: 0, thinking: 100_000 }, Date.UTC(2026, 11, 6));
ok("Gemini split: cached input cheaper, thinking billed as output", Math.abs(flash.input - (0.8 * 0.75 + 0.2 * 0.075)) < 1e-9 && Math.abs(flash.output - 0.375) < 1e-9, flash);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
