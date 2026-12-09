/**
 * Self-test for PSM 1.19.0's pure rules: admins' copies of mentors' notifications (which kinds, the copy's
 * fields and dedupe key) and assigning a pool mentor from the app (the dropdown option written, the row
 * found by UID, the column letter). No network, no database. Made-up people only.
 *   npx tsx scripts/release119-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { COPYABLE, inboxText, mentorCopy, type PushRequest } from "@/lib/mobile/push";
import { columnLetter0, mentorCellValue, rowOfUid } from "@/lib/mobile/pool/mentor-assign";
import type { RosterUser } from "@/lib/mobile/roster";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

const person = (name: string, aliases: string[] = []): RosterUser => ({
  email: `${name.toLowerCase()}@example.com`,
  name,
  aliases,
  role: "member",
  active: true,
  leadEmail: null,
});

test("copies: everything a mentor gets except broadcasts admins already get, tests and copies", () => {
  for (const k of ["assignment", "reminder", "prep_assigned", "pool_status", "task_digest", "interview_checkin", "escalation"] as const) assert.ok(COPYABLE(k), k);
  for (const k of ["mentor_copy", "test", "app_update", "task_unassigned", "admin_notice", "team_account", "ai_budget"] as const) assert.ok(!COPYABLE(k), k);
});

test("copies: keep the original's fields, add origType / for / title / body, prefix the dedupe key", () => {
  const p: PushRequest = {
    email: "mentor@example.com",
    kind: "prep_reminder",
    data: { prepId: "abc123", candidate: "Test Person", company: "Acme Labs", round: "TR1" },
    dedupeKey: "prep:half:abc123",
    taskId: "t1",
  };
  const text = inboxText(p.kind, p.data);
  const c = mentorCopy(p, text, "admin@example.com", "Rakesh");
  assert.equal(c.email, "admin@example.com");
  assert.equal(c.kind, "mentor_copy");
  assert.equal(c.data.prepId, "abc123");
  assert.equal(c.data.origType, "prep_reminder");
  assert.equal(c.data.for, "Rakesh");
  assert.equal(c.data.title, text.title);
  assert.equal(c.dedupeKey, "copy:admin@example.com:prep:half:abc123");
  assert.equal(c.taskId, "t1");
  // The inbox row shows the original's line.
  assert.equal(inboxText(c.kind, c.data).title, text.title);
});

test("copies: no dedupe key when the original has none; long bodies are clipped", () => {
  const p: PushRequest = { email: "m@example.com", kind: "feedback", data: { from: "Test", body: "x".repeat(2000), title: "Feedback" } };
  const c = mentorCopy(p, inboxText(p.kind, p.data), "a@example.com", "Gaurav");
  assert.equal(c.dedupeKey, undefined);
  assert.ok(c.data.body.length <= 600);
});

test("mentor cell: the dropdown's own spelling (trailing space kept), else the roster name", () => {
  const options = ["Gaurav ", "Rakesh", "Kasif", "Faraaz", "Hemanth"];
  assert.equal(mentorCellValue(person("Gaurav"), options), "Gaurav ");
  assert.equal(mentorCellValue(person("Rakesh"), options), "Rakesh");
  assert.equal(mentorCellValue(person("Faraaz Khan", ["Faraaz"]), options), "Faraaz");
  assert.equal(mentorCellValue(person("Newperson"), options), "Newperson");
  assert.equal(mentorCellValue(person("Kasif"), null), "Kasif");
});

test("mentor cell: the row is found by UID below the header; column letters", () => {
  const table = [["banner"], ["UID", "Name", "MENTOR"], ["U000001", "A", ""], ["U000002", "B", "Rakesh"]];
  assert.equal(rowOfUid(table, 1, 0, "U000002"), 3);
  assert.equal(rowOfUid(table, 1, 0, "UID"), -1);
  assert.equal(rowOfUid(table, 1, 0, "U999999"), -1);
  assert.equal(columnLetter0(0), "A");
  assert.equal(columnLetter0(25), "Z");
  assert.equal(columnLetter0(26), "AA");
  assert.equal(columnLetter0(72), "BU");
});

for (const [name, fn] of tests) {
  try {
    fn();
    passed++;
  } catch (err) {
    console.error(`✗ ${name}\n`, err);
    process.exit(1);
  }
}
console.log(`release 1.19.0 self-test: ${passed}/${tests.length} passed`);
