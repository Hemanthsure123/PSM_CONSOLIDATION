/**
 * Self-test for PSM 1.15.0 engagement pushes and call summaries (pure parts; no database, no sheet):
 *   npx tsx scripts/engagement-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { applyingNudgeText, daySummaryText } from "@/lib/mobile/engagement";
import { isShortPrep, SHORT_PREP_SEC } from "@/lib/team/prep-calls";
import { summaryEntries } from "@/lib/team/sheetlog";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

test("a prep is short when calls were made and add up to less than 10 minutes", () => {
  assert.equal(SHORT_PREP_SEC, 600);
  assert.equal(isShortPrep(1, 599), true);
  assert.equal(isShortPrep(2, 600), false);
  assert.equal(isShortPrep(0, 0), false, "no call yet is not a short prep");
});

test("day summary: my numbers, the team's for leads, nothing on an empty day", () => {
  const none = { calls: 0, callSec: 0, prepsGiven: 0, shortPreps: 0 };
  assert.equal(daySummaryText(none, null), null);
  assert.equal(daySummaryText(none, none), null);
  assert.deepEqual(daySummaryText({ calls: 3, callSec: 3 * 1500, prepsGiven: 2, shortPreps: 1 }, null), {
    title: "Your day in numbers",
    body: "3 calls · 75 min · 2 preps given · 1 under 10 min",
  });
  assert.deepEqual(daySummaryText(none, { calls: 1, callSec: 300, prepsGiven: 0, shortPreps: 1 }), {
    title: "The team's day",
    body: "Team: 1 call · 5 min · 1 under 10 min",
  });
  const both = daySummaryText({ calls: 1, callSec: 1800, prepsGiven: 1, shortPreps: 0 }, { calls: 9, callSec: 9 * 1200, prepsGiven: 6, shortPreps: 2 })!;
  assert.equal(both.body, "1 call · 30 min · 1 prep given\nTeam: 9 calls · 180 min · 6 preps given · 2 under 10 min");
});

test("applying nudge: only with candidates not applying", () => {
  assert.equal(applyingNudgeText(0, "December 2026"), null);
  assert.deepEqual(applyingNudgeText(1, "December 2026"), {
    title: "1 candidate not actively applying",
    body: "December 2026: applied to less than half of this month's companies they could apply to. Tap to see who and nudge them.",
  });
  assert.equal(applyingNudgeText(12, "December 2026")!.title, "12 candidates not actively applying");
});

test("call summaries are read back from the sheet cell by tag", () => {
  const cell = [
    "[1 Dec 2026, 4:05 PM · Phone call · 6 m 10 s · Asha] #c1a2b3c4d\nCovered DSA basics.\nNext: practise trees",
    "[30 Nov 2026, 11:00 AM · Google Meet · 32 m 00 s · Ravi (Prep)] #m0f0e0d0c\nWalked through projects.",
    "a block without a tag",
  ].join("\n\n— — —\n\n");
  const m = summaryEntries(cell);
  assert.equal(m.size, 2);
  assert.equal(m.get("c1a2b3c4d"), "Covered DSA basics.\nNext: practise trees");
  assert.equal(m.get("m0f0e0d0c"), "Walked through projects.");
  assert.equal(summaryEntries("").size, 0);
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
console.log(`${passed} of ${tests.length} engagement tests passed`);
