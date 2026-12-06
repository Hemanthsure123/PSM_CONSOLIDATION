/**
 * Self-test for the screening history (migration 027) and the ranking-policy changes of 2026-12-06,
 * pure parts only, made-up people: ledger rows and totals (screening-ledger-rows.ts), company
 * decisions → outcomes (screening-outcome-rules.ts), the accuracy metrics (screening-evals.ts), the
 * work-evidence bonus and best-résumé-first ordering (domain-scoring.ts).
 * Run: npx tsx scripts/screening-ledger-selftest.ts
 */
import { ledgerKeyOk, ledgerRows, ledgerTotals } from "../src/lib/screening-ledger-rows";
import { companyKey, outcomeFromBatch, outcomeFromShare } from "../src/lib/screening-outcome-rules";
import { computeScreeningEvals, groupedAuc, wilson, type EvalResultRow, type EvalRunRow } from "../src/lib/screening-evals";
import { EXPERIENCE_POINTS, PROJECTS_POINTS, comparePriority, evidenceBonus, priorityGroup, rankParts, shortlistBar } from "../src/lib/domain-scoring";
import { PINNED_CHAIN, chainFor, mainModel, pinPlan } from "../src/lib/domain-model-pin";
import { crossCheck, parseSelection } from "../src/lib/domain-crosscheck";
import type { DomainCandidateOutcome } from "../src/lib/types";
import type { InternalStanding } from "../src/lib/pool/types";

let passed = 0;
let failed = 0;
function ok(name: string, cond: boolean, detail?: unknown) {
  if (cond) passed++;
  else {
    failed++;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
  }
}
const near = (a: number | null | undefined, b: number, eps = 1e-9) => a !== null && a !== undefined && Math.abs(a - b) < eps;

// ── Ledger keys and rows ────────────────────────────────────────────────────
ok("key: web uuid", ledgerKeyOk("web:3f2a9c4e-1b2c-4d5e-8f90-123456789abc"));
ok("key: automation job", ledgerKeyOk("job:3f2a9c4e-1b2c-4d5e-8f90-123456789abc"));
ok("key: too short", !ledgerKeyOk("web:1"));
ok("key: spaces refused", !ledgerKeyOk("web: has spaces"));
ok("key: not a string", !ledgerKeyOk(42));

const cand = (id: string, o: Partial<DomainCandidateOutcome> = {}): DomainCandidateOutcome =>
  ({
    id,
    name: `${id} Demo`,
    phone: "",
    userId: "",
    resumeUrl: "",
    domainScore: 70,
    rankScore: 70,
    rank: 0,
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
    scoredBy: "gemini-2.5-flash",
    ...o,
  }) as unknown as DomainCandidateOutcome;

const outcomes = [
  cand("r1", { phone: "+91 90000 00001", userId: "U-Demo-01", rank: 1, rankScore: 91.456, domainScore: 88, shortlisted: true, hasDomainExperience: true, domainProofs: [{ source: "experience", quote: "x" }, { source: "project", quote: "y" }] as never }),
  cand("r2", { phone: "9000000002", rank: 2, rankScore: 80, shortlisted: true, githubStatus: "checked", githubScore: 64 } as never),
  cand("r3", { phone: "12345", rank: 0, shortlisted: true, outcomeReason: "Missing Kafka", meetsMandatory: false, mandatoryOverruled: ["Kafka (only outside projects / work)"], domainCapped: "skills list only", rawDomainScore: 81 }),
  cand("r1", { rank: 9 }), // a duplicate id is recorded once
];
const usageById = { r1: { calls: 2, failures: 1, requests: 1, cachedRequests: 0, inputTokens: 5000, cachedTokens: 0, outputTokens: 400, thinkingTokens: 100, inputCostUsd: 0.0015, outputCostUsd: 0.00125, costUsd: 0.00275, ms: 6400 } } as never;
const rows = ledgerRows(outcomes, {
  usageById,
  unscored: [
    { id: "f1", phone: "9000000009", status: "failed", reason: "Resume couldn't be read" },
    { id: "r2", status: "skipped", reason: "dup of a ranked row" },
    { id: "s1", userId: "u-demo-07", status: "skipped", reason: "Sent in Batch 1" },
  ],
});
ok("rows: ranked once each, then unscored not already present", rows.map((r) => r.candidate_key).join() === "r1,r2,r3,f1,s1", rows.map((r) => r.candidate_key));
ok("rows: phone normalised to 10 digits", rows[0].phone === "9000000001", rows[0].phone);
ok("rows: user id lower-cased", rows[0].uid === "u-demo-01", rows[0].uid);
ok("rows: a bad phone is dropped, not stored", rows[2].phone === null);
ok("rows: rank score rounded to 2 places", rows[0].rank_score === 91.46, rows[0].rank_score);
ok("rows: usage per candidate", rows[0].input_tokens === 5000 && rows[0].llm_failures === 1 && rows[0].screen_ms === 6400 && near(rows[0].input_cost_usd, 0.0015), rows[0]);
ok("rows: unranked can't be shortlisted (matches the table's check)", rows[2].shortlisted === false && rows[2].rank === null);
ok("rows: GitHub score only when checked", rows[1].github_score === 64 && rows[0].github_score === null);
ok("rows: detail keeps the proof kinds", JSON.stringify(rows[0].detail?.proofSources) === '["experience","project"]', rows[0].detail);
ok("rows: detail keeps the overruled must-have and the cap", (rows[2].detail?.mandatoryOverruled as string[])?.[0]?.startsWith("Kafka") && rows[2].detail?.capped === "skills list only", rows[2].detail);
ok("rows: no detail when there's nothing to say", rows[1].detail === null);
ok("rows: unscored keep their reason", rows[3].status === "failed" && rows[3].excluded_reason === "Resume couldn't be read" && rows[4].status === "skipped");
ok("rows: no names anywhere", !JSON.stringify(rows).includes("Demo\""), "name leaked");

const totalsFromRows = ledgerTotals(rows, null);
ok("totals: counts", totalsFromRows.candidates_total === 5 && totalsFromRows.screened === 3 && totalsFromRows.failed === 1 && totalsFromRows.shortlisted === 2, totalsFromRows);
ok("totals: mandatory counts only true", totalsFromRows.meets_mandatory === 2, totalsFromRows.meets_mandatory);
ok("totals: usage added up from rows", totalsFromRows.input_tokens === 5000 && totalsFromRows.llm_calls === 2);
const runUsage = { calls: 9, failures: 0, requests: 5, cachedRequests: 1, inputTokens: 12345, cachedTokens: 0, outputTokens: 999, thinkingTokens: 1, inputCostUsd: 0.01, outputCostUsd: 0.02, costUsd: 0.03 } as never;
const totalsFromRun = ledgerTotals(rows, runUsage);
ok("totals: the run's own usage wins when measured", totalsFromRun.input_tokens === 12345 && totalsFromRun.llm_calls === 9 && near(totalsFromRun.output_cost_usd, 0.02), totalsFromRun);

// ── Company decisions → outcomes ────────────────────────────────────────────
ok("company key ignores case, spaces and punctuation", companyKey("Acme Labs Pvt. Ltd") === companyKey("acme labs pvt ltd"));
const base = { batch: "Batch 1", phone: "9000000001", userId: "", screening: "unknown" as const, furthest: "", rejectedInInterview: false };
ok("batch: no phone or uid → nothing", outcomeFromBatch({ ...base, phone: "", userId: "" }) === null);
ok("batch: rejected at screening", JSON.stringify(outcomeFromBatch({ ...base, screening: "rejected", furthest: "Resume: Rejected" })) .includes('"passedScreening":false,"decision":"rejected"'));
ok("batch: passed, then rejected in TR2 → passed screening, rejected overall", (() => {
  const o = outcomeFromBatch({ ...base, screening: "passed", furthest: "TR2: Rejected", rejectedInInterview: true })!;
  return o.passedScreening === true && o.decision === "rejected";
})());
ok("batch: passed and still going → in process", outcomeFromBatch({ ...base, screening: "passed", furthest: "TR1: Cleared" })!.decision === "in_process");
ok("batch: offer → selected", outcomeFromBatch({ ...base, screening: "passed", furthest: "HR: Offered" })!.decision === "selected");
ok("batch: pending → awaiting, no pass yet", (() => {
  const o = outcomeFromBatch({ ...base, screening: "pending", furthest: "Resume: Received" })!;
  return o.decision === "awaiting" && o.passedScreening === null;
})());
ok("batch: everyone in a batch tab was sent", outcomeFromBatch(base)!.psmSelected === true && outcomeFromBatch(base)!.decision === "shared");
ok("batch: ref names the tab", outcomeFromBatch(base)!.ref === "Batch tab: Batch 1");

const share = (o: Partial<Parameters<typeof outcomeFromShare>[0]>) => outcomeFromShare({ phone: "9000000001", uid: "U-1X", rounds: [], status: null, outcome: "unknown", tab: "Shortlist", sheetId: "SHEET", ...o });
ok("share: status wins", share({ status: "rejected", rounds: [{ name: "Resume", value: "Rejected" }] }).decision === "rejected");
ok("share: rounds give the first filter", share({ rounds: [{ name: "Resume", value: "Shortlisted" }, { name: "TR1", value: "Rejected" }] }).passedScreening === true);
ok("share: selected counts as passed", share({ status: "selected" }).passedScreening === true);
ok("share: nothing written yet → shared", share({}).decision === "shared" && share({}).passedScreening === null);
ok("share: uid lower-cased", share({}).uid === "u-1x");
ok("share: malformed rounds don't throw", share({ rounds: "nope" }).decision === "shared");

// ── Accuracy metrics ────────────────────────────────────────────────────────
const [lo, hi] = wilson(5, 10);
ok("wilson 5/10 ≈ 0.24–0.76", near(lo, 0.2366, 1e-3) && near(hi, 0.7634, 1e-3), [lo, hi]);
ok("wilson n=0", wilson(0, 0).join() === "0,0");
ok("auc: perfect", groupedAuc([{ group: "a", score: 9, positive: true }, { group: "a", score: 1, positive: false }]).auc === 1);
ok("auc: ties count half", groupedAuc([{ group: "a", score: 5, positive: true }, { group: "a", score: 5, positive: false }]).auc === 0.5);
ok(
  "auc: only within a run (cross-run pairs ignored)",
  groupedAuc([
    { group: "a", score: 90, positive: false },
    { group: "b", score: 10, positive: true },
  ]).pairs === 0,
);
ok("auc: nulls skipped", groupedAuc([{ group: "a", score: null, positive: true }, { group: "a", score: 3, positive: false }]).auc === null);

const run = (id: string, o: Partial<EvalRunRow> = {}): EvalRunRow => ({
  id,
  source: "web",
  company: "Acme",
  role: "SDE",
  runName: "",
  batchNo: 1,
  runDay: "2026-12-01",
  runBy: "Test Mentor",
  screened: 10,
  shortlisted: 3,
  inputTokens: 10_000,
  outputTokens: 2_000,
  costUsd: 0.05,
  runMs: 120_000,
  internalFirst: false,
  ...o,
});
const res = (runId: string, rank: number | null, rankScore: number | null, o: Partial<EvalResultRow> = {}): EvalResultRow => ({
  runId,
  status: "screened",
  rank,
  rankScore,
  domainScore: rankScore,
  meetsMandatory: true,
  shortlisted: false,
  scoredBy: "gemini-2.5-flash",
  costUsd: 0.005,
  screenMs: 4000,
  psmSelected: null,
  passedScreening: null,
  decision: "unknown",
  ...o,
});
const runs = [run("A"), run("B", { costUsd: 0.15, screened: 10 }), run("C", { screened: 0, costUsd: 0 })];
const results: EvalResultRow[] = [
  // Run A: app shortlist a1 a2 a3; PSM sent a1, a2 and a4 (added by hand).
  res("A", 1, 90, { shortlisted: true, psmSelected: true, passedScreening: true, decision: "in_process" }),
  res("A", 2, 85, { shortlisted: true, psmSelected: true, passedScreening: false, decision: "rejected" }),
  res("A", 3, 80, { shortlisted: true }),
  res("A", 4, 60, { psmSelected: true, passedScreening: false, decision: "rejected", meetsMandatory: false }),
  res("A", 5, 50, { scoredBy: "mistral-medium" }),
  // Run B: no sends recorded — left out of agreement.
  res("B", 1, 88, { shortlisted: true }),
  res("B", 2, 70, { shortlisted: true }),
  // A result of an unknown run is ignored.
  res("Z", 1, 99, { shortlisted: true, psmSelected: true, passedScreening: true }),
];
const ev = computeScreeningEvals(runs, results);
const s = ev.summary;
ok("evals: totals", s.runs === 3 && s.screened === 20 && s.shortlisted === 9 && s.sent === 3 && s.decided === 3, s);
ok("evals: pass rate 1/3, too few to judge", near(s.passRate.value, 1 / 3) && s.passRate.verdict === "too few" && s.passRate.n === 3, s.passRate);
ok("evals: app picks 1/2, hand-added 0/1", near(s.passRateAppPicks.value, 0.5) && s.passRateHumanAdded.value === 0, [s.passRateAppPicks, s.passRateHumanAdded]);
ok("evals: precision 2/3 over runs with sends only", near(s.precision.value, 2 / 3) && s.precision.n === 3, s.precision);
ok("evals: recall 2/3", near(s.recall.value, 2 / 3) && s.recall.n === 3, s.recall);
ok("evals: AUC — the advanced send outranks both rejected ones", s.aucRankScore.value === 1 && s.aucRankScore.n === 2, s.aucRankScore);
ok("evals: calibration bands", s.calibration[0].decided === 1 && s.calibration[2].decided === 2 && s.calibration[2].passed === 1, s.calibration);
ok("evals: must-haves split", s.mandatoryPass.meets.n === 2 && s.mandatoryPass.misses.n === 1 && s.mandatoryPass.misses.value === 0);
ok("evals: fallback share 1/7 scored rows", near(s.fallbackShare.value, 1 / 7) && s.fallbackShare.target === "≤ 5%", s.fallbackShare);
ok("evals: cost per résumé over all runs", near(s.costPerResume.value, 0.2 / 20), s.costPerResume);
ok("evals: median time per résumé", s.msPerResume.value === 4000);
const ra = ev.runs.find((r) => r.id === "A")!;
ok("evals: per-run A", ra.sent === 3 && ra.sentShortlisted === 2 && ra.decided === 3 && ra.passed === 1 && ra.auc === 1, ra);
ok("evals: per-run C has no cost per résumé", ev.runs.find((r) => r.id === "C")!.costPerResume === null);
const big = computeScreeningEvals(
  [run("D")],
  Array.from({ length: 20 }, (_, i) => res("D", i + 1, 100 - i, { shortlisted: i < 10, psmSelected: true, passedScreening: i < 12, decision: i < 12 ? "in_process" : "rejected" })),
);
ok("evals: with 20 decided, a 60% pass rate is judged on target", big.summary.passRate.verdict === "good" && near(big.summary.passRate.value, 0.6), big.summary.passRate);
ok("evals: AUC 1.0 with enough pairs is on target", big.summary.aucRankScore.verdict === "good" && big.summary.aucRankScore.n === 96);
ok("evals: empty input", computeScreeningEvals([], []).summary.passRate.verdict === "no data");

// ── Work-evidence bonus and ranking policy ──────────────────────────────────
const proofs = (...kinds: string[]) => kinds.map((source) => ({ source, quote: "q" })) as never;
ok("evidence: relevant internship with a quoted proof", evidenceBonus({ hasDomainExperience: true, domainProofs: proofs("experience") }) === EXPERIENCE_POINTS);
ok("evidence: claimed experience without a proof from work gets nothing", evidenceBonus({ hasDomainExperience: true, domainProofs: proofs("skills") }) === 0);
ok("evidence: 2+ project proofs", evidenceBonus({ hasDomainExperience: false, domainProofs: proofs("project", "project") }) === PROJECTS_POINTS);
ok("evidence: both", evidenceBonus({ hasDomainExperience: true, domainProofs: proofs("experience", "project", "project") }) === EXPERIENCE_POINTS + PROJECTS_POINTS);
ok("evidence: none", evidenceBonus({ hasDomainExperience: false }) === 0);
const ranked = cand("x", { domainScore: 80, hasDomainExperience: true, domainProofs: proofs("experience", "project", "project") }) as never;
const parts = rankParts(ranked, false);
ok("rank parts include the evidence bonus in the total", parts.evidence === 9 && parts.total === 89, parts);

const assessed: InternalStanding = { tier: 2, label: "TR-2 cleared", product: "edge2" as never, score: 70, eligible: true, matchedBy: "phone", standings: [] };
const internalAvg: P = { domainScore: 48, internal: assessed };
const externalStrong: P = { domainScore: 82, internal: null };
const internalGood: P = { domainScore: 60, internal: assessed };
ok("policy: evidence floor — assessed-first bar is 55 too", shortlistBar(internalAvg, true) === 55);
ok("policy: best-résumé-first bar 55 for everyone", shortlistBar(internalAvg, false) === 55 && shortlistBar(externalStrong, false) === 55);
ok("policy: an average résumé is dropped under both policies (no priority 2)", priorityGroup(internalAvg, true) === null && priorityGroup(internalAvg, false) === null);
type P = { domainScore: number; internal: InternalStanding | null };
const byScore = (c: P) => c.domainScore;
ok("policy: assessed-first puts an assessed 60 above an external 82", comparePriority(internalGood, externalStrong, byScore, true) < 0);
ok("policy: best-résumé-first puts the external 82 first", comparePriority(internalGood, externalStrong, byScore, false) > 0);
ok("policy: best-résumé-first keeps under-the-bar people last", comparePriority(internalAvg, { domainScore: 56, internal: null }, byScore, false) > 0);
ok("policy: equal scores → internal standing breaks the tie", comparePriority({ domainScore: 70, internal: assessed }, { domainScore: 70, internal: null }, byScore, false) < 0);

// ── One model per run (fix 7) ───────────────────────────────────────────────
ok("main model: the preferred provider wins even when outnumbered", mainModel(["mistral/m", "mistral/m", "mistral/m", "gemini/g1"]) === "gemini/g1");
ok("main model: commonest model of that provider", mainModel(["gemini/g2", "gemini/g1", "gemini/g1", "openai/o"]) === "gemini/g1");
ok("main model: openai when no gemini", mainModel(["mistral/m", "openai/o"]) === "openai/o");
ok("main model: empty", mainModel(["", ""]) === "");
ok("chain: provider/model → provider:model", chainFor("gemini/gemini-3.6-flash") === "gemini:gemini-3.6-flash");
ok("chain: unknown provider refused", chainFor("evil/x") === "" && chainFor("gemini/a b") === "");
ok("pinned chain pattern", PINNED_CHAIN.test("openai:gpt-5.4-mini") && !PINNED_CHAIN.test("gemini:a,openai:b") && !PINNED_CHAIN.test("x:y"));
const scored = (id: string, s: number, by: string) => ({ id, domainScore: s, scoredBy: by });
const plan = pinPlan(
  [scored("a", 90, "gemini/g"), scored("b", 70, "gemini/g"), scored("c", 60, "mistral/m"), scored("d", 46, "openai/o"), scored("e", 30, "mistral/m"), scored("f", 82, "mistral/m")],
  55,
);
ok("pin plan: main and chain", plan.main === "gemini/g" && plan.chain === "gemini:g", plan);
ok("pin plan: fallback rows within 10 of the bar or above, strongest first", plan.targets.map((t) => t.id).join() === "f,c,d", plan.targets);
ok("pin plan: far below the bar left as is", plan.left === 1);
ok("pin plan: limit", pinPlan([scored("a", 90, "gemini/g"), scored("b", 80, "mistral/m"), scored("c", 70, "mistral/m")], 55, 1).targets.length === 1);
ok("pin plan: nothing to do when one model scored all", pinPlan([scored("a", 90, "gemini/g"), scored("b", 50, "gemini/g")], 55).targets.length === 0);

// ── Clear swaps and top-N share (fix 4) ─────────────────────────────────────
const xs = [
  cand("s1", { name: "Sana Demo", phone: "9000000101", rank: 1, domainScore: 90, rankScore: 95, shortlisted: true }),
  cand("s2", { name: "Ravi Demo", phone: "9000000102", rank: 2, domainScore: 85, rankScore: 88, shortlisted: true }),
  cand("s3", { name: "Tara Demo", phone: "9000000103", rank: 3, domainScore: 82, rankScore: 84, shortlisted: false }),
  cand("w1", { name: "Uday Demo", phone: "9000000104", rank: 0, domainScore: 48, outcomeReason: "Domain fit 48 is below the 55 bar" }),
  cand("w2", { name: "Vani Demo", phone: "9000000105", rank: 0, domainScore: 70, meetsMandatory: false, outcomeReason: "Missing must-have: Kafka" }),
  cand("m1", { name: "Wasim Demo", phone: "9000000106", rank: 4, domainScore: 66, rankScore: 66 }),
];
const xc = crossCheck(xs, parseSelection("9000000101\n9000000104\n9000000105\n9000000106"));
ok("swaps: both weak picks paired with the strongest left out", xc.swaps.map((s) => `${s.out.id}>${s.in.id}`).join() === "w1>s2,w2>s3", xc.swaps.map((s) => s.why));
ok("swaps: verdict counts them", xc.verdict.includes("2 clear swaps"), xc.verdict);
ok("swaps: reason texts carry no names or phones", !/Demo|9000000/.test([...xc.swaps.map((s) => s.why), ...xc.considerInstead.map((c) => c.why)].join(" ")), xc.considerInstead.map((c) => c.why));
ok("top-N share: the picks ranked #1 and #4 are inside the top 4", xc.inTopN === 2 && xc.matched === 4, [xc.inTopN, xc.matched]);
const clean = crossCheck(xs, parseSelection("9000000101\n9000000102"));
ok("no swaps for a strong list", clean.swaps.length === 0 && clean.inTopN === 2);

console.log(`screening-ledger selftest: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
