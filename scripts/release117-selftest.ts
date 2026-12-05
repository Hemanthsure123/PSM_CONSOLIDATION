/**
 * Self-test for PSM 1.17.0's pure rules: Gemini prices and the usage meter's token reading, the
 * suggestion rules (skills, years, track fit, the pool-data match), the recording reminder schedule and
 * the applied-alert age window. No network, no database. Made-up people only.
 *   npx tsx scripts/release117-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { geminiCost, geminiPrice, isProModel } from "@/lib/llm/pricing";
import { chatUsage, geminiUsage, istDay } from "@/lib/llm/usage";
import { alertable } from "@/lib/mobile/pool/applied-alerts";
import {
  aboveAverage,
  average,
  familyFit,
  familyOf,
  passOutYears,
  ruleMatch,
  skillsOf,
  textShows,
  trackFamily,
  yearFits,
} from "@/lib/mobile/pool/suggestion-rules";
import { reminderDueAt, reminderNow } from "@/lib/team/recording-requests";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);
const IST = (s: string) => Date.parse(`${s}+05:30`);

test("prices: 3.8 Flash doubles in 2027, 3.5 Flash and Pro cost more, unknown models are never free", () => {
  const dec = IST("2026-12-05T12:00:00");
  const jan = IST("2027-01-02T12:00:00");
  assert.deepEqual([geminiPrice("gemini-3.8-flash", dec).input, geminiPrice("gemini-3.8-flash", dec).output], [0.75, 3.75]);
  assert.deepEqual([geminiPrice("gemini-3.8-flash", jan).input, geminiPrice("gemini-3.8-flash", jan).output], [1.5, 7.5]);
  assert.equal(geminiPrice("gemini-3.5-flash").output, 9);
  assert.equal(geminiPrice("gemini-3.5-flash-lite").output, 2.5);
  assert.equal(geminiPrice("gemini-3.1-pro-preview").input, 2);
  assert.ok(geminiPrice("gemini-9-unknown").input > 0);
  assert.ok(isProModel("gemini-3.1-pro-preview") && isProModel("gemini-pro-latest") && !isProModel("gemini-3.8-flash"));
});

test("cost: thinking is billed as output, cached input at the cached rate, long Pro prompts at the long rate", () => {
  const dec = IST("2026-12-05T12:00:00");
  // The measured domain judgement: 2,321 in, ~420 answer + ~1,140 thinking on 3.8 Flash ≈ $0.0076.
  const c = geminiCost("gemini-3.8-flash", { input: 2321, cached: 0, output: 420, thinking: 1140 }, dec);
  assert.ok(Math.abs(c - 0.0076) < 0.0003, String(c));
  const cached = geminiCost("gemini-3.8-flash", { input: 1_000_000, cached: 1_000_000, output: 0, thinking: 0 }, dec);
  assert.ok(Math.abs(cached - 0.075) < 1e-9);
  const long = geminiCost("gemini-3.1-pro-preview", {
    input: 300_000,
    cached: 0,
    output: 0,
    thinking: 0,
  });
  assert.ok(Math.abs(long - 1.2) < 1e-9);
});

test("usage: Gemini and OpenAI-style token counts are read, thinking recovered from the total", () => {
  assert.deepEqual(
    geminiUsage({
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 50,
    }),
    { input: 100, cached: 0, output: 20, thinking: 50 },
  );
  assert.deepEqual(
    geminiUsage({
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      totalTokenCount: 190,
    }),
    { input: 100, cached: 0, output: 20, thinking: 70 },
  );
  assert.equal(geminiUsage(null), null);
  assert.deepEqual(
    chatUsage({
      prompt_tokens: 10,
      completion_tokens: 30,
      completion_tokens_details: { reasoning_tokens: 12 },
    }),
    { input: 10, cached: 0, output: 18, thinking: 12 },
  );
  assert.equal(istDay(Date.parse("2026-12-05T19:00:00Z")), "2026-12-06");
});

test("skills: CRPs cells and HubSpot lists become canonical skills", () => {
  assert.deepEqual(skillsOf("React js, Node js, PostgreSQL, DSA"), ["react", "node", "sql", "dsa"]);
  assert.deepEqual(skillsOf("GenAI, LLM, DSA, Python"), ["genai", "llm", "dsa", "python"]);
  assert.deepEqual(skillsOf(["MERN"]), ["react", "node", "mongodb", "express"]);
  assert.deepEqual(skillsOf("Automation Testing, Manual Testing"), ["testing"]);
  assert.ok(textShows("Built a REST API in Spring Boot and MySQL", "spring") && textShows("used MySQL", "sql"));
  assert.ok(!textShows("JavaScript developer", "java"));
});

test("years, families and track fit", () => {
  assert.deepEqual(passOutYears("2026, 2027"), [2026, 2027]);
  assert.deepEqual(passOutYears("2025-2027"), [2025, 2026, 2027]);
  assert.deepEqual(passOutYears(""), []);
  assert.ok(yearFits({ years: [] }, null) && yearFits({ years: [2026] }, 2026) && !yearFits({ years: [2026] }, 2027));
  assert.equal(familyOf("AI Engineer Intern", "Python, LLM"), "aiml");
  assert.equal(familyOf("SDE Intern", "React js, Node js"), "fullstack");
  assert.equal(familyOf("QA Intern", "Automation Testing"), "qa");
  assert.equal(trackFamily("fullstack"), "fullstack");
  assert.equal(familyFit("frontend", "fullstack"), 0.6);
  assert.equal(familyFit("aiml", "frontend"), 0);
  assert.equal(familyFit("backend", null), 0.5);
});

test("pool-data match: resume evidence counts fully, the track half, DSA from the competency", () => {
  const req = {
    key: "r1",
    role: "Full Stack Intern",
    must: ["react", "node", "dsa"],
    optional: [],
    years: [2026],
    family: "fullstack" as const,
  };
  const strong = {
    uid: "u1",
    yog: 2026,
    track: "fullstack",
    internalScore: 72,
    dsaCleared: true,
    stage: "",
    resumeText: "Built a React + Node.js app",
  };
  const m = ruleMatch(req, strong);
  assert.equal(m.pct, 100);
  assert.equal(m.missing.length, 0);
  const noResume = ruleMatch(req, {
    ...strong,
    resumeText: "",
    dsaCleared: false,
  });
  // react, node half each from the track, no DSA: (0.5+0.5)/3*0.7 + 1*0.3 = 53%
  assert.equal(noResume.pct, 53);
  assert.deepEqual(noResume.missing, ["DSA"]);
  const wrongTrack = ruleMatch(req, {
    ...strong,
    track: "aiml",
    resumeText: "",
  });
  assert.ok(wrongTrack.pct < 60, String(wrongTrack.pct));
});

test("above average only with a score above the mean", () => {
  assert.equal(average([40, 60, null]), 50);
  assert.equal(average([]), null);
  assert.ok(aboveAverage(51, 50) && !aboveAverage(50, 50) && !aboveAverage(null, 50));
});

test("recording reminders: 30 min after given, then 10:00 IST the next two days, never at night, at most 3", () => {
  const given = IST("2026-12-05T15:00:00");
  assert.equal(reminderDueAt(1, given, null, "call"), given + 30 * 60_000);
  assert.equal(reminderDueAt(1, given, null, "meet"), given);
  const first = IST("2026-12-05T15:30:00");
  assert.equal(reminderDueAt(2, given, first, "call"), IST("2026-12-06T10:00:00"));
  assert.ok(!reminderNow(IST("2026-12-05T15:10:00"), 0, given, null, "call"));
  assert.ok(reminderNow(IST("2026-12-05T15:31:00"), 0, given, null, "call"));
  // Given late at night: due 23:30, held until morning.
  const late = IST("2026-12-05T23:00:00");
  assert.ok(!reminderNow(IST("2026-12-05T23:40:00"), 0, late, null, "call"));
  assert.ok(reminderNow(IST("2026-12-06T08:45:00"), 0, late, null, "call"));
  assert.ok(!reminderNow(IST("2026-12-09T10:00:00"), 3, given, first, "call"));
});

test("applied alerts only for applications made in the last 72 hours", () => {
  const now = IST("2026-12-05T12:00:00");
  assert.ok(alertable(new Date(now - 3_600_000), new Date(now), now));
  assert.ok(!alertable(new Date(now - 80 * 3_600_000), new Date(now), now));
  assert.ok(alertable(null, new Date(now), now));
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
console.log(`${passed} of ${tests.length} 1.17.0 tests passed`);
