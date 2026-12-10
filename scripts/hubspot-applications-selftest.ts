/**
 * Self-test for the hourly HubSpot applications run's plan (PSM 1.20.0; pure, no network, no database).
 * Made-up deal ids, people and dates.
 *   npx tsx scripts/hubspot-applications-selftest.ts
 * Checks: which job deals are listed and in what order (this CRP month's, open ones, last month's, then
 * the history once), when each is due again, the pool matching (uid, then phone, then email), batching,
 * and that the run stores no phone or email and talks to HubSpot only through hubspotGet.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  chunks,
  crpMonths,
  DAILY_MS,
  dealDue,
  HOURLY_MS,
  hotDeals,
  matchPoolCandidate,
  phoneDigits,
  type PlanRequirement,
  type PlanScan,
  planJobScans,
  requirementOpen,
  tierOf,
} from "@/lib/hubspot/applications-plan";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

const NOW = Date.parse("2026-12-10T06:00:00Z"); // 11:30 IST, 10 Dec 2026
const H = 3_600_000;
const r = (dealId: string | null, o: Partial<PlanRequirement> = {}): PlanRequirement => ({
  dealId,
  crpMonth: "Dec",
  crpYear: 2026,
  finalStatus: "",
  stage: "",
  listedAt: new Date(NOW - 5 * 24 * H),
  ...o,
});
const scan = (hoursAgo: number | null, error: string | null = null): PlanScan => ({ lastScannedAt: hoursAgo === null ? null : new Date(NOW - hoursAgo * H), error });

test("CRP months in IST, January wraps to the previous year", () => {
  assert.deepEqual(crpMonths(NOW), { current: { year: 2026, month: 11 }, previous: { year: 2026, month: 10 } });
  assert.deepEqual(crpMonths(Date.parse("2027-01-01T00:00:00Z")).previous, { year: 2026, month: 11 }, "05:30 IST on 1 Jan 2027");
  assert.deepEqual(crpMonths(Date.parse("2026-12-31T19:00:00Z")).current, { year: 2027, month: 0 }, "00:30 IST on 1 Jan 2027");
});

test("tiers: this CRP month, open (75 days), last month, history", () => {
  assert.equal(tierOf(r("101"), NOW), "month");
  assert.equal(tierOf(r("102", { finalStatus: "Closed", stage: "Requirement Closed" }), NOW), "month", "this month's, whatever the status");
  assert.equal(tierOf(r("103", { crpMonth: "Oct" }), NOW), "open");
  assert.equal(tierOf(r("104", { crpMonth: "Sep", listedAt: new Date(NOW - 80 * 24 * H) }), NOW), "history", "open but listed more than 75 days ago");
  assert.equal(tierOf(r("105", { crpMonth: "Nov", finalStatus: "Closed" }), NOW), "previous");
  assert.equal(tierOf(r("106", { crpMonth: "Nov", stage: "Hold" }), NOW), "previous");
  assert.equal(tierOf(r("107", { crpMonth: "Aug", finalStatus: "Closed" }), NOW), "history");
  assert.equal(tierOf(r("108", { crpMonth: "Dec", crpYear: 2025, finalStatus: "Closed" }), NOW), "history", "December of another year");
  assert.equal(requirementOpen({ finalStatus: "Process in Progress", stage: "" }), true);
  assert.equal(requirementOpen({ finalStatus: "", stage: "Requirement Closed" }), false);
});

test("due: hourly for this month and open ones, daily for last month's, once for the history; failures retried", () => {
  assert.equal(HOURLY_MS < H, true, "an hourly run always finds them due");
  assert.equal(dealDue("month", undefined, NOW), true);
  assert.equal(dealDue("month", scan(0.5), NOW), false);
  assert.equal(dealDue("open", scan(0.9), NOW), true);
  assert.equal(dealDue("previous", scan(5), NOW), false);
  assert.equal(dealDue("previous", scan(DAILY_MS / H), NOW), true);
  assert.equal(dealDue("history", scan(null), NOW), true, "never listed");
  assert.equal(dealDue("history", scan(24 * 30), NOW), false, "listed once is enough");
  assert.equal(dealDue("history", scan(25, "HubSpot answered 500"), NOW), true, "a failed listing is tried again daily");
  assert.equal(dealDue("history", scan(2, "HubSpot answered 500"), NOW), false);
  assert.equal(dealDue("month", scan(0.9, "HubSpot answered 500"), NOW), true);
});

test("plan: most urgent first, never-listed first within a tier, oldest next; one entry per deal; capped", () => {
  const reqs = [
    r("201", { crpMonth: "Aug", finalStatus: "Closed" }), // history, never listed
    r("202"), // month, listed 2 h ago
    r("203"), // month, never listed
    r("204", { crpMonth: "Oct" }), // open, listed 3 h ago
    r("205", { crpMonth: "Nov", finalStatus: "Closed" }), // previous, listed 30 h ago
    r("206", { crpMonth: "Nov", finalStatus: "Closed" }), // previous, listed 1 h ago: not due
    r("202", { crpMonth: "Aug", finalStatus: "Closed" }), // the same deal on an old row: still "month"
    r(null),
    r("12"), // not a deal id
    r("207", { crpMonth: "Jul", finalStatus: "Closed" }), // history, listed once: not due
  ];
  const scans = new Map<string, PlanScan>([
    ["202", scan(2)],
    ["204", scan(3)],
    ["205", scan(30)],
    ["206", scan(1)],
    ["207", scan(500)],
  ]);
  const plan = planJobScans(reqs, scans, NOW, 50);
  assert.deepEqual(
    plan.map((p) => [p.dealId, p.tier]),
    [
      ["203", "month"],
      ["202", "month"],
      ["204", "open"],
      ["205", "previous"],
      ["201", "history"],
    ],
  );
  assert.deepEqual(planJobScans(reqs, scans, NOW, 2).map((p) => p.dealId), ["203", "202"]);
  assert.deepEqual(hotDeals(reqs, NOW).sort(), ["202", "203", "204", "205", "206"], "every tier but the history");
});

test("pool matching: User Id, then a 10-digit phone, then the email; nothing else", () => {
  const pool = {
    byUid: new Map([["aaaaaaaa-0000-4000-8000-000000000001", "AAAAAAAA-0000-4000-8000-000000000001"]]),
    byPhone: new Map([["9000000001", "uid-phone"]]),
    byEmail: new Map([["test.person@example.com", "uid-mail"]]),
  };
  assert.deepEqual(matchPoolCandidate({ userId: " AAAAAAAA-0000-4000-8000-000000000001 ", phone: "9000000001", email: null }, pool), {
    uid: "AAAAAAAA-0000-4000-8000-000000000001",
    by: "uid",
  });
  assert.deepEqual(matchPoolCandidate({ userId: "someone-else", phone: "+91 90000 00001", email: null }, pool), { uid: "uid-phone", by: "phone" });
  assert.deepEqual(matchPoolCandidate({ userId: null, phone: "12345", email: "Test.Person@Example.com " }, pool), { uid: "uid-mail", by: "email" });
  assert.equal(matchPoolCandidate({ userId: null, phone: null, email: null }, pool), null);
  assert.equal(phoneDigits("+91-9000000001"), "9000000001");
  assert.equal(phoneDigits("09000000001"), "9000000001");
});

test("batches: one statement per chunk", () => {
  assert.deepEqual(chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunks([], 50), []);
});

test("the run reads HubSpot only through hubspotGet and stores no phone or email", () => {
  const src = readFileSync(path.join(process.cwd(), "src/lib/hubspot/applications.ts"), "utf8");
  assert.ok(!/\bfetch\s*\(/.test(src), "no direct fetch");
  assert.ok(!/HUBSPOT_API_KEY/.test(src), "the key is read only in client.ts");
  for (const m of src.matchAll(/`([^`]*(?:insert into|update) app\.hubspot_[^`]*)`/g)) {
    assert.ok(!/\b(phone|email)\b/i.test(m[1]), `a statement writes a phone or email: ${m[1].slice(0, 80)}`);
  }
  assert.match(src, /PROPS = \["user_id", "job_id", "dealstage", "pipeline", "createdate", "email", "phone_number"\]/);
  assert.match(src, /REFRESH_PROPS = \["job_id", "dealstage", "pipeline", "createdate"\]/, "a refresh doesn't ask for the phone or email");
});

test("one \"applied\" push: HubSpot's pool_applied; the shares sync no longer pushes a new applications-tab row", () => {
  const read = (f: string) => readFileSync(path.join(process.cwd(), f), "utf8");
  const sync = read("src/lib/mobile/pool/shares-sync.ts");
  assert.match(sync, /if \(e\.type === "new" && isApplicationsTab\(e\.share\.tab\)\) continue;/, "a new applications-tab row makes no notice");
  const notify = read("src/lib/mobile/pool/notify.ts");
  assert.ok(!/Applied to \$\{/.test(notify), "pool_shared never says \"Applied to …\"");
  assert.match(notify, /if \(e\.kind !== "applied"\) shared\.push\(e\);/, "applications-tab rows are never a pool_shared push");
  for (const f of ["src/lib/mobile/pool/applications-sync.ts", "src/lib/mobile/pool/shares-sync.ts"]) {
    assert.ok(!/notifyApplied/.test(read(f)), `${f} sends no applied alert`);
  }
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
console.log(`${passed} of ${tests.length} HubSpot applications tests passed`);
