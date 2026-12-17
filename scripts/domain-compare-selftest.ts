/**
 * Domain shortlisting, stage 2 (side-by-side comparison), the shortlist without a count, and the coverage check: offline
 * self-test on made-up people (no model, no network).
 *   npx tsx scripts/domain-compare-selftest.ts
 */
import assert from "node:assert/strict";
import { DIGEST_MAX, GOOD_FROM, GROUP_SIZE, STRONG_FROM, bandOf, comparePool, dealGroups, digestOf, finalGroups, isContender, needsThird, settle, type GroupAsk, type Reading } from "@/lib/domain-compare";
import { coverageOf } from "@/lib/domain-coverage";
import { rankCandidates, rankedOutcomes, type RankOptions } from "@/lib/domain-ranking";
import { GH_MAX_BONUS, GH_UNKNOWN_BONUS, githubPoints } from "@/lib/domain-scoring";
import { parseMandatory } from "@/lib/mandatory-items";
import type { DomainCandidate } from "@/lib/types";

let passed = 0;
const tests: [string, () => void | Promise<void>][] = [];
const test = (name: string, fn: () => void | Promise<void>) => void tests.push([name, fn]);

const person = (id: string, domainScore: number, o: Partial<DomainCandidate> = {}) =>
  ({
    id,
    name: id,
    resumeUrl: "",
    domainScore,
    meetsMandatory: true,
    digest: `Built project ${id}`,
    coreSkills: [],
    evidence: "",
    githubStatus: "no-link",
    githubProfile: "",
    githubRepos: [],
    githubScore: 0,
    githubTopRepos: [],
    githubTechs: [],
    githubNote: "",
    leetcodeSolved: 0,
    codeforcesSolved: 0,
    githubCommits2y: 0,
    internal: null,
    scoredBy: "gemini/a",
    ...o,
  }) as unknown as DomainCandidate;
const read = (score: number) => ({ score, readings: 2, spread: 1, why: "", gap: "no deployed work", scoredBy: "gemini/a" });
const OPTS: RankOptions = {
  gates: { mandatoryActive: false, requireExperience: false, minLeetcode: 0, minCommits: 0, checkPresentation: false, minPresentation: 0 } as RankOptions["gates"],
  useGithub: false,
  checkPresentation: false,
  useDsa: false,
  internalFirst: false,
};
const reading = (id: string, group: string, score: number): Reading => ({ id, group, score, why: "", gap: "", scoredBy: "gemini/a" });

test("who is compared: everyone readable, whatever the first fit; text aimed at AI isn't", () => {
  assert.ok(isContender(person("a", 5)));
  assert.ok(!isContender(person("c", 95, { injection: true })));
  assert.ok(!isContender(person("d", 95, { digest: " " })));
});

test("digest: no contact details, never over the limit, the last project survives", () => {
  const text = `asha@example.com +91 90000 00000 https://example.com/asha\n${Array.from({ length: 60 }, (_, i) => `• Project ${i} ${"detail ".repeat(20)}`).join("\n")}\n• LASTPROJECT trained a model`;
  const d = digestOf(text);
  assert.ok(d.length <= DIGEST_MAX && !/example\.com|90000/.test(d));
  assert.match(d, /LASTPROJECT/);
});

test("dealing: everyone exactly once, the strongest are spread, rounds differ", () => {
  const ids = Array.from({ length: 50 }, (_, i) => `p${i}`);
  const one = dealGroups(ids, 1);
  assert.deepEqual(one.flat().sort(), [...ids].sort());
  assert.ok(one.every((g) => g.length <= GROUP_SIZE && g.filter((id) => Number(id.slice(1)) < one.length).length === 1));
  assert.notDeepEqual(one, dealGroups(ids, 2));
  assert.deepEqual(one, dealGroups(ids, 1));
});

test("settle: a mild group is shifted back", () => {
  // The same six people: group M gives everyone 12 more than groups A and B do.
  const ids = ["a", "b", "c", "d", "e", "f"];
  const level = [90, 80, 70, 65, 60, 50];
  const rs = ids.flatMap((id, i) => [reading(id, "M", level[i] + 12), reading(id, i % 2 ? "A" : "B", level[i])]);
  rs.push(reading("only-mild", "M", 72));
  const s = settle(rs);
  assert.ok(s.get("only-mild")!.score < 70, `read only in the mild group: ${s.get("only-mild")!.score}`);
  assert.ok(s.get("a")!.score > s.get("b")!.score && s.get("e")!.score > s.get("f")!.score);
});

test("settle: one careless reading of three can't sink anyone", () => {
  const s = settle([reading("x", "1", 85), reading("x", "2", 20), reading("x", "3", 83)]);
  assert.ok(s.get("x")!.score > 75);
});

test("settle: a strict backup model doesn't shrink the shortlist: the scale stays the main model's", () => {
  // Twelve people worth 70. Gemini reads all of them once; a backup model that gives 12 less reads them twice.
  const ids = Array.from({ length: 12 }, (_, i) => `p${i}`);
  const by = (m: string, g: string, score: number) => ids.map((id) => ({ ...reading(id, g, score), scoredBy: m }));
  const s = settle([...by("gemini/a", "1", 70), ...by("openai/b", "2", 58), ...by("openai/b", "3", 58)]);
  assert.ok([...s.values()].every((x) => Math.abs(x.score - 70) < 2), String(s.get("p0")!.score));
});

test("settle: a run read only by the strict backup model is lifted to the main model's scale", () => {
  const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
  const s = settle(["1", "2"].flatMap((g) => ids.map((id) => ({ ...reading(id, g, 58), scoredBy: "openai/b" }))));
  assert.equal(s.get("p0")!.score, 68);
});

test("a third reading when two disagree", () => {
  const s = settle([reading("x", "1", 85), reading("x", "2", 50), reading("y", "1", 80), reading("y", "2", 79)]);
  assert.deepEqual(needsThird(s), ["x"]);
});

const answer = (truth: (id: string) => number) => async (g: GroupAsk) => ({ ok: true as const, readings: g.people.map((p) => reading(p.id, g.group, truth(p.id))) });

test("whole stage: a strong person with a poor first reading comes out strong", async () => {
  const pool = Array.from({ length: 30 }, (_, i) => person(`p${i}`, 95 - i));
  pool.push(person("hidden", 18));
  const { scores, unread } = await comparePool(pool, { ask: answer((id) => (id === "hidden" ? 88 : 60)), retryMs: 0 });
  assert.equal(unread.length, 0);
  assert.equal([...scores.entries()].sort((a, b) => b[1].score - a[1].score)[0][0], "hidden");
  assert.equal(bandOf(scores.get("hidden")!.score), "strong");
  assert.ok([...scores.values()].every((s) => s.readings >= 2));
});

test("far from the role in both first looks: read once, not twice", async () => {
  const pool = [...Array.from({ length: 8 }, (_, i) => person(`p${i}`, 80 - i)), person("far", 10)];
  const { scores } = await comparePool(pool, { ask: answer((id) => (id === "far" ? 15 : 70)), retryMs: 0 });
  assert.equal(scores.get("far")!.readings, 1);
  assert.equal(scores.get("p0")!.readings, 2);
});

test("the final round orders the strongest: neighbours are read together, and the better one goes first", async () => {
  const scores = new Map(Array.from({ length: 20 }, (_, i) => [`p${i}`, { ...read(95 - i), readings: 2 }] as const));
  const groups = finalGroups(scores);
  assert.equal(groups.flat().length, 20);
  assert.ok(groups.length === 3 && groups[0].includes("p0") && groups[0].includes("p1") && !groups[0].includes("p19"));
  assert.deepEqual(finalGroups(new Map([["a", read(90)], ["b", read(60)]])), []);
  // The first rounds can't tell these ten apart; side by side, "best" is clearly the one to call first.
  const pool = Array.from({ length: 10 }, (_, i) => person(i === 7 ? "best" : `p${i}`, 90));
  const ask = async (g: GroupAsk) => ({ ok: true as const, readings: g.people.map((p) => reading(p.id, g.group, g.group.startsWith("r4") && p.id === "best" ? 92 : 80)) });
  const r = await comparePool(pool, { ask, retryMs: 0 });
  assert.equal([...r.scores.entries()].sort((a, b) => b[1].score - a[1].score)[0][0], "best");
});

test("a person the model skipped is read on their own", async () => {
  const pool = Array.from({ length: 9 }, (_, i) => person(`p${i}`, 80 - i));
  const ask = async (g: GroupAsk) => ({ ok: true as const, readings: g.people.filter((p) => p.id !== "p3" || g.people.length === 1).map((p) => reading(p.id, g.group, 70)) });
  const { scores, unread } = await comparePool(pool, { ask, retryMs: 0 });
  assert.ok(scores.has("p3") && !unread.length);
});

test("a group no model answers is split; people who still can't be read are named", async () => {
  const pool = Array.from({ length: 8 }, (_, i) => person(`p${i}`, 80 - i));
  const big = await comparePool(pool, { ask: async (g) => (g.people.length > 4 ? { ok: false, error: "too long" } : answer(() => 70)(g)), retryMs: 0 });
  assert.equal(big.unread.length, 0);
  const none = await comparePool(pool, { ask: async () => ({ ok: false, error: "busy" }), retryMs: 0 });
  assert.equal(none.unread.length, 8);
});

test("no count: forty strong people are forty people on the shortlist", () => {
  const pool = Array.from({ length: 40 }, (_, i) => person(`s${i}`, 70, { compared: read(STRONG_FROM + (i % 20)) }));
  pool.push(person("possible", 95, { compared: read(GOOD_FROM - 5) }), person("no", 95, { compared: read(30) }));
  const r = rankCandidates(pool, OPTS);
  assert.equal(r.ranked.length, 40);
  const out = rankedOutcomes(r, OPTS);
  const possible = out.find((o) => o.id === "possible")!;
  assert.ok(!possible.shortlisted && possible.band === "possible" && possible.rank === 41 && /next to the rest of the pool/.test(possible.outcomeReason));
  assert.equal(out.find((o) => o.id === "no")!.rank, 0);
});

test("the compared score decides: a low first reading drops nobody, GitHub can't lift a weaker band over a stronger one", () => {
  const pool = [person("low-first", 45, { compared: read(90) }), person("high-first", 99, { compared: read(66) })];
  assert.deepEqual(rankCandidates(pool, OPTS).ranked.map((c) => c.id), ["low-first", "high-first"]);
});

test("GitHub: a missing link costs half of a small bonus, not twenty points", () => {
  assert.equal(GH_MAX_BONUS, 8);
  assert.equal(githubPoints(person("a", 80), true), GH_UNKNOWN_BONUS);
});

test("coverage: says what could hide a strong person, and who was held back", () => {
  const pool = [person("a", 80, { compared: read(85) }), person("b", 70, { compared: read(70) }), person("trick", 95, { injection: true })];
  const out = rankedOutcomes(rankCandidates(pool, OPTS), OPTS);
  const c = coverageOf(out, { unscored: 2, useGithub: false });
  assert.ok(!c.complete && /2 résumés of 5 could not be read/.test(c.checks[0].text));
  assert.deepEqual(c.heldBack.map((h) => h.id), ["trick"]);
  const clean = coverageOf(out.filter((o) => o.id !== "trick"), { unscored: 0, useGithub: false });
  assert.ok(clean.complete, JSON.stringify(clean));
});

test("must-haves: a comma list is several items, a choice is one, vague items are none", () => {
  const items = (t: string) => parseMandatory(t).map((i) => i.label);
  assert.deepEqual(items("React, JavaScript"), ["React", "JavaScript"]);
  assert.deepEqual(items("Must have: Express.js, NestJS or Gin"), ["Express.js, NestJS or Gin"]);
  assert.equal(items("AWS, Azure, GCP (at least one)").length, 1);
  assert.deepEqual(items("Python; Good projects; 6 months experience"), ["Python"]);
});

void (async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
    } catch (e) {
      console.error(`FAIL  ${name}\n      ${e instanceof Error ? e.message : e}`);
      process.exitCode = 1;
    }
  }
  console.log(process.exitCode ? `${passed} of ${tests.length} passed` : `All ${passed} comparison / shortlist / coverage self-tests passed.`);
})();
