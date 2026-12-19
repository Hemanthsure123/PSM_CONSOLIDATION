/**
 * Self-test for the interview rounds (no network, no secrets; invented people only):
 *   npx tsx scripts/interview-rounds-selftest.ts
 * Interview times as the team types them, the transcript index and quote checks (rsa.py rules),
 * the uncovered-section rule, and the repair that always lets a report be built.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { interviewStart, isTicked, parseInterviewTime, TIME_OPTIONS } from "@/lib/interview-rounds/sheet";
import { indexTranscript, locate, snapQuote, guessCandidateSpeaker, transcriptOnly } from "@/lib/interview-rounds/scorecard/transcript";
import { check, type Evaluation } from "@/lib/interview-rounds/scorecard/check";
import { cleanWords, repair } from "@/lib/interview-rounds/scorecard/evaluate";
import { render } from "@/lib/interview-rounds/scorecard/render";
import { SDE_MENTOR } from "@/lib/interview-rounds/scorecard/tracks";
import { rejectionText, titleName } from "@/lib/interview-rounds/rejection";
import { clearedText } from "@/lib/interview-rounds/cleared-mail";

const now = new Date("2026-12-19T06:00:00Z"); // 11:30 IST
const iso = (d: Date | null) => d?.toISOString() ?? null;
assert.equal(iso(parseInterviewTime("19 Dec 2026 3:00 PM", now)), "2026-12-19T09:30:00.000Z");
assert.equal(iso(parseInterviewTime("19/12/2026 15:30", now)), "2026-12-19T10:00:00.000Z");
assert.equal(iso(parseInterviewTime("2026-12-20 10:00", now)), "2026-12-20T04:30:00.000Z");
assert.equal(iso(parseInterviewTime("20 Dec 11am", now)), "2026-12-20T05:30:00.000Z");
assert.equal(iso(parseInterviewTime("today 4 pm", now)), "2026-12-19T10:30:00.000Z");
// A date-time cell: 19 Dec 2026 15:00 IST as a serial number.
assert.equal(iso(parseInterviewTime(46375 + 15 / 24, now)), "2026-12-19T09:30:00.000Z");
assert.equal(parseInterviewTime(46375, now), null, "a date with no time");
assert.equal(parseInterviewTime("next week", now), null);
// The date picker + the time dropdown (and the older single column).
assert.equal(TIME_OPTIONS[0], "8:00 AM");
assert.equal(TIME_OPTIONS.at(-1), "9:00 PM");
assert.ok(TIME_OPTIONS.includes("12:15 PM") && TIME_OPTIONS.includes("3:45 PM"));
assert.equal(iso(interviewStart(46375, "3:30 PM", "", now) as Date), "2026-12-19T10:00:00.000Z");
assert.equal(iso(interviewStart(46375, 15.5 / 24, "", now) as Date), "2026-12-19T10:00:00.000Z", "a time cell");
assert.equal(iso(interviewStart(46375 + 12.75 / 24, "", "", now) as Date), "2026-12-19T07:15:00.000Z", "a date cell that holds a time");
assert.equal(iso(interviewStart("20 Dec 2026", "10:00 AM", "", now) as Date), "2026-12-20T04:30:00.000Z");
assert.equal(iso(interviewStart("", "", "19 Dec 2026 3:00 PM", now) as Date), "2026-12-19T09:30:00.000Z");
assert.equal(interviewStart("", "", "", now), "missing");
assert.equal(interviewStart(46375, "", "", now), "missing");
assert.equal(iso(interviewStart("", "3:30 PM", "", now) as Date), "2026-12-19T10:00:00.000Z", "blank date = today");
assert.equal(iso(interviewStart("", "15:30", "", now) as Date), "2026-12-19T10:00:00.000Z");
assert.equal(iso(interviewStart("", "4pm", "", now) as Date), "2026-12-19T10:30:00.000Z");
assert.equal(iso(interviewStart("", "4 p.m.", "", now) as Date), "2026-12-19T10:30:00.000Z");
assert.equal(iso(interviewStart("", 0.6875, "", now) as Date), "2026-12-19T11:00:00.000Z", "a typed time Sheets turned into a time value");
assert.equal(interviewStart(46375, "soon", "", now), "bad");
assert.ok(isTicked(true) && isTicked("TRUE") && !isTicked(false) && !isTicked(""));

const raw = `Notes
Quick notes
NxtWave || SDE Mentor || TR-1 || Asha Verma - Transcript
00:00:05
Ravi Panel: Hi Asha, can you write a function to reverse a linked list?
Asha Verma: Yes, I will use three pointers previous current and next and move them one by one.
Ravi Panel: Good. What is a primary key in SQL?
Asha Verma: A primary key uniquely identifies each row and it cannot be null.
00:05:10
Ravi Panel: Tell me about your project.
Asha Verma: I built a quiz app in React where students attempt timed tests and see their scores.
`;
const t = transcriptOnly(raw)!;
assert.ok(t.startsWith("NxtWave || SDE Mentor"), "transcript starts at the Transcript heading");
const idx = indexTranscript(t);
assert.equal(guessCandidateSpeaker(idx, "Asha Verma"), "Asha Verma");
const hit = locate("three pointers previous current … move them one by one", idx);
assert.ok(hit && hit.speakers.has("Asha Verma") && hit.time === "00:00:05");
assert.equal(locate("four pointers", idx), null);
const snapped = snapQuote("I will use the three pointers previous current and next", idx, (s) => s === "Asha Verma");
assert.ok(snapped && locate(snapped, idx) && snapped.includes("I will use three pointers previous current and next"));
assert.equal(snapQuote("Dijkstra uses a priority queue always", idx, () => true), null);

const item = (topic: string, rating: number, quote: string, asked_quote: string) => ({ topic, weight: 100, rating, asked: "Asked.", asked_quote, answered: "Answered.", quote });
const ev: Evaluation = {
  track: SDE_MENTOR.key,
  candidate: "Asha Verma",
  speaker: "Asha Verma",
  company: "NxtWave",
  round: "TR-1",
  role: "SDE Mentor",
  date: "19 Dec 2026",
  summary: "Asha explained the answers clearly.",
  groups: SDE_MENTOR.sections.map((s) => ({ name: s.name, weight: s.weight, items: [] })),
  select: [{ topic: "Linked list", text: "right approach." }],
  concerns: [],
  focus: ["Practise SQL joins."],
  verdict_text: "Asha can move to the next round.",
  links: { transcript: "https://docs.google.com/document/d/x/edit", recording: "" },
};
ev.groups[0].items.push(item("Linked list", 8, "three pointers previous current and next", "write a function to reverse a linked list"));
ev.groups[2].items.push(item("Primary key", 7.5, "uniquely identifies each row", "What is a primary key in SQL"));
ev.groups[3].items.push(item("Quiz app", 7, "I built a quiz app in React", "Tell me about your project"));
const res = check(structuredClone(ev), idx, { sections: SDE_MENTOR.sections, allowUncovered: true });
assert.deepEqual(res.errors, []);
// Covered: 30 + 15 + 15 = 60 → shares 50 / 25 / 25. Total = 8*.5 + 7.5*.25 + 7*.25 = 7.625.
assert.equal(res.ev.total, 7.63);
assert.equal(res.ev.final, 7.6);
assert.equal(res.ev.verdict, "SELECT");
assert.equal(res.ev.groups.filter((g) => g.covered === false).length, 2);
assert.match(render(res.ev).html, /Not covered in this round/);

// Repair: a slipped quote is snapped, an invented one is dropped, blocked words go, weights re-balance.
const bad = structuredClone(ev);
bad.groups[0].items = [
  { ...item("Linked list", 8.2, "I will use the three pointers previous current and next", "write a function to reverse a linked list"), weight: 70 },
  { ...item("Graphs", 6, "Dijkstra uses a priority queue always", "explain Dijkstra"), weight: 30 },
];
bad.summary = "She was confident and her answers were robust.";
bad.concerns = [{ topic: "Graphs", text: "weak." }];
const fixed = repair(bad, idx);
const after = check(fixed, idx, { sections: SDE_MENTOR.sections, allowUncovered: true });
assert.deepEqual(after.errors, []);
assert.equal(fixed.groups[0].items.length, 1);
assert.equal(fixed.groups[0].items[0].weight, 100);
assert.equal(fixed.groups[0].items[0].rating, 8);
assert.equal(fixed.concerns.length, 0);
assert.equal(fixed.summary, "Asha was confident and Asha's answers were strong.");
assert.equal(cleanWords("I asked her to explain.", "Asha"), "I asked Asha to explain.");

// The rejection mail: names in normal capitals, the approved text.
assert.equal(titleName("  ASHA   KIRAN "), "Asha Kiran");
assert.equal(titleName("R.MEENA"), "R.Meena");
assert.equal(titleName("p. ravi teja"), "P. Ravi Teja");
const mail = rejectionText("ASHA KIRAN");
assert.match(mail, /^Hi Asha Kiran,\n\nThank you for taking the NxtWave SDE Mentor assessment/);
assert.match(mail, /unable to move you forward to the interview rounds this time\./);
assert.match(mail, /Warm regards,\nNxtWave Hiring Team$/);
assert.equal(rejectionText("").split("\n")[0], "Hi there,");

const cleared = clearedText("RAVI teja");
assert.match(cleared, /^Hi Ravi Teja,\n\nCongratulations! You have cleared the NxtWave SDE Mentor assessment\./);
assert.match(cleared, /Technical Round 1 \(TR-1\)/);
assert.match(cleared, /All the best!\n\nWarm regards,\nNxtWave Hiring Team$/);

console.log("interview-rounds selftest: ok");
