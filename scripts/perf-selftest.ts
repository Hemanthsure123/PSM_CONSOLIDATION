/**
 * Self-test for the performance helpers (no network, no database; made-up data only):
 *   npm test -- perf
 * The bounded TTL cache (expiry, size bound, single-flight, failures not kept, clear during a load),
 * the mobile API's ETag / 304 answers and Cache-Control (private, no-cache vs private, no-store),
 * the no-store default of withUser / publicRoute, the access check running before any 304, and the
 * one-pass plan of the tentative-start import (the batched replacement of a per-row loop).
 */
import "./server-only-shim";
import assert from "node:assert/strict";

// withUser / publicRoute need "a database" to be configured before they look at the request. This one is
// never reached: every request below is refused (or answered) before a query.
process.env.DATABASE_URL = "postgresql://selftest:selftest@127.0.0.1:9/selftest";
process.env.MOBILE_JWT_SECRET = "perf-selftest-secret-that-is-long-enough-0123456789";

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
  } catch (e) {
    console.error(`✗ ${name}\n  ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

async function main() {
  const { ttlCache } = await import("@/lib/ttl-cache");
  const { cachedJson, etagMatches, strongEtag, withDefaultNoStore, CACHE_PRIVATE_NO_STORE, CACHE_PRIVATE_REVALIDATE } = await import(
    "@/lib/mobile/http-cache"
  );
  const { publicRoute, withUser } = await import("@/lib/mobile/http");
  const { planStartImport } = await import("@/lib/mobile/pool/companies");

  // ── TTL cache ──────────────────────────────────────────────────────────────
  await test("a value is loaded once and reused until it expires", async () => {
    let t = 1_000;
    let loads = 0;
    const c = ttlCache<number>("selftest-ttl", { ttlMs: 100, now: () => t });
    const load = async () => ++loads;
    assert.equal(await c.get("k", load), 1);
    t += 99;
    assert.equal(await c.get("k", load), 1);
    t += 1;
    assert.equal(await c.get("k", load), 2, "expired after ttlMs");
    assert.equal(loads, 2);
  });

  await test("the cache never holds more than max keys (least recently used dropped first)", async () => {
    const c = ttlCache<string>("selftest-lru", { ttlMs: 60_000, max: 2 });
    let loads = 0;
    const load = (v: string) => async () => (loads++, v);
    await c.get("a", load("a"));
    await c.get("b", load("b"));
    await c.get("a", load("a")); // a is now the most recent
    await c.get("c", load("c")); // drops b
    assert.equal(c.size, 2);
    assert.equal(loads, 3);
    await c.get("a", load("a"));
    assert.equal(loads, 3, "a was kept");
    await c.get("b", load("b"));
    assert.equal(loads, 4, "b was dropped");
  });

  await test("callers asking at the same time share one load", async () => {
    const c = ttlCache<number>("selftest-flight", { ttlMs: 60_000 });
    let loads = 0;
    const load = async () => {
      loads++;
      await tick();
      return 7;
    };
    const [x, y, z] = await Promise.all([c.get("k", load), c.get("k", load), c.get("k", load)]);
    assert.deepEqual([x, y, z, loads], [7, 7, 7, 1]);
  });

  await test("a failed load is not kept (a throw before the first await too)", async () => {
    const c = ttlCache<number>("selftest-fail", { ttlMs: 60_000 });
    await assert.rejects(
      c.get("k", async () => {
        throw new Error("down");
      }),
      /down/,
    );
    await tick();
    assert.equal(c.size, 0);
    await assert.rejects(
      c.get("k", () => {
        throw new Error("sync");
      }),
      /sync/,
    );
    await tick();
    assert.equal(await c.get("k", async () => 3), 3, "the next caller loads again");
  });

  await test("clear() during a load: that load's callers get it, it isn't stored back", async () => {
    const c = ttlCache<string>("selftest-clear", { ttlMs: 60_000 });
    let release!: (v: string) => void;
    const first = c.get("k", () => new Promise<string>((r) => (release = r)));
    c.clear(); // a write happened while the old value was being read
    release("before the write");
    assert.equal(await first, "before the write");
    assert.equal(await c.get("k", async () => "after the write"), "after the write");
  });

  // ── ETags and Cache-Control ───────────────────────────────────────────────
  await test("strong ETags: quoted, stable, different for different bytes", () => {
    const a = strongEtag('{"a":1}');
    assert.match(a, /^"[0-9a-f]{32}"$/);
    assert.equal(strongEtag('{"a":1}'), a);
    assert.notEqual(strongEtag('{"a":2}'), a);
  });

  await test("If-None-Match: exact, weak (W/), lists and *", () => {
    const e = '"abc"';
    assert.equal(etagMatches('"abc"', e), true);
    assert.equal(etagMatches('W/"abc"', e), true);
    assert.equal(etagMatches('"x", "abc"', e), true);
    assert.equal(etagMatches("*", e), true);
    assert.equal(etagMatches('"abd"', e), false);
    assert.equal(etagMatches(null, e), false);
    assert.equal(etagMatches("", e), false);
  });

  const get = (headers: Record<string, string> = {}, method = "GET") => new Request("http://selftest.local/api/mobile/v1/x", { method, headers });

  await test("200 with an ETag, then 304 with no body for the same answer", async () => {
    const body = { items: [{ id: "t1", company: "Acme Labs" }] };
    const first = cachedJson(get(), body);
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag")!;
    assert.match(etag, /^"[0-9a-f]{32}"$/);
    assert.equal(first.headers.get("cache-control"), CACHE_PRIVATE_REVALIDATE);
    assert.equal(first.headers.get("content-type"), "application/json");
    assert.deepEqual(await first.json(), body);

    const again = cachedJson(get({ "if-none-match": etag }), body);
    assert.equal(again.status, 304);
    assert.equal(await again.text(), "");
    assert.equal(again.headers.get("etag"), etag);
    assert.equal(again.headers.get("cache-control"), CACHE_PRIVATE_REVALIDATE);

    const changed = cachedJson(get({ "if-none-match": etag }), { items: [] });
    assert.equal(changed.status, 200);
  });

  await test("candidate data: private, no-store (still revalidates)", async () => {
    const r = cachedJson(get(), { name: "Test Person" }, { pii: true });
    assert.equal(r.headers.get("cache-control"), CACHE_PRIVATE_NO_STORE);
    const again = cachedJson(get({ "if-none-match": r.headers.get("etag")! }), { name: "Test Person" }, { pii: true });
    assert.equal(again.status, 304);
    assert.equal(again.headers.get("cache-control"), CACHE_PRIVATE_NO_STORE);
  });

  await test("a given ETag is used as is; only GET / HEAD with 200 ever answer 304", async () => {
    const tagged = cachedJson(get({ "if-none-match": '"v1"' }), { at: Date.now() }, { etag: '"v1"' });
    assert.equal(tagged.status, 304, "the read time isn't part of a given ETag");
    assert.equal(cachedJson(get({ "if-none-match": '"v1"' }, "HEAD"), {}, { etag: '"v1"' }).status, 304);
    assert.equal(cachedJson(get({ "if-none-match": "*" }, "POST"), { ok: true }).status, 200);
    assert.equal(cachedJson(get({ "if-none-match": "*" }), { ok: true }, { status: 201 }).status, 201);
  });

  await test("the default: private, no-store unless the answer chose its own", async () => {
    const plain = withDefaultNoStore(new Response("{}"));
    assert.equal(plain.headers.get("cache-control"), CACHE_PRIVATE_NO_STORE);
    const own = withDefaultNoStore(new Response("{}", { headers: { "Cache-Control": CACHE_PRIVATE_REVALIDATE } }));
    assert.equal(own.headers.get("cache-control"), CACHE_PRIVATE_REVALIDATE);
    // Response.redirect's headers can't be changed: the answer is copied.
    const moved = withDefaultNoStore(Response.redirect("http://selftest.local/elsewhere", 302));
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.get("location"), "http://selftest.local/elsewhere");
    assert.equal(moved.headers.get("cache-control"), CACHE_PRIVATE_NO_STORE);
  });

  // ── Access first, then 304 ────────────────────────────────────────────────
  await test("withUser refuses a missing or bad token before any 304, with no-store", async () => {
    let called = 0;
    const GET = withUser(async (req) => {
      called++;
      return cachedJson(req, { secret: true });
    });
    const params = { params: {} };
    const none = await GET(get({ "if-none-match": "*" }), params);
    assert.equal(none.status, 401);
    assert.equal(none.headers.get("etag"), null);
    assert.equal(none.headers.get("cache-control"), CACHE_PRIVATE_NO_STORE);
    const bad = await GET(get({ "if-none-match": "*", authorization: "Bearer not-a-token" }), params);
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get("cache-control"), CACHE_PRIVATE_NO_STORE);
    assert.equal(called, 0, "the handler never ran");
  });

  await test("publicRoute answers (tokens) are private, no-store unless they chose otherwise", async () => {
    const token = publicRoute(async () => Response.json({ accessToken: "made-up" }));
    assert.equal((await token(get(), { params: {} })).headers.get("cache-control"), CACHE_PRIVATE_NO_STORE);
    const own = publicRoute(async () => new Response("x", { headers: { "Cache-Control": "public, max-age=60" } }));
    assert.equal((await own(get(), { params: {} })).headers.get("cache-control"), "public, max-age=60");
  });

  // ── Tentative-start import: one pass over the file, then one write ─────────
  await test("start import plan: duplicates, unknown, invalid, unchanged and applied", () => {
    const key = (n: number) => n.toString(16).padStart(24, "0");
    const req = (n: number) => ({ key: key(n), job_id: `JOB-${n}`, company: `Company ${n}`, role: "SDE", crp_month: "December" });
    const requirements = new Map([1, 2, 3, 4].map((n) => [key(n), req(n)]));
    const stored = new Map([
      [key(2), "2026-12-20"],
      [key(3), "2026-12-01"],
    ]);
    const today = new Date("2026-12-10T00:00:00Z");
    const { result, writes } = planStartImport(
      [
        { row: 2, ref: key(1), day: "2026-12-15" }, // new → applied
        { row: 3, ref: key(2), day: "2026-12-20" }, // same as stored → unchanged
        { row: 4, ref: key(3), day: "2026-12-05" }, // moved → applied
        { row: 5, ref: key(9), day: "2026-12-05" }, // not a requirement → unknown
        { row: 6, ref: "not-a-key", day: "2026-12-05" }, // not a key → unknown
        { row: 7, ref: key(4), day: "2031-01-01" }, // too far → invalid
        { row: 8, ref: key(1), day: "2026-12-16" }, // twice → invalid, the first row wins
      ],
      requirements,
      stored,
      { empty: 2, invalid: [{ row: 9, reason: "Not a date" }] },
      today,
    );
    assert.equal(result.applied, 2);
    assert.equal(result.unchanged, 3, "2 empty cells + 1 same date");
    assert.equal(result.unknown, 2);
    assert.deepEqual(
      result.invalid.map((i) => i.row),
      [7, 8, 9],
      "sorted by row",
    );
    assert.match(result.invalid[0].reason, /more than two years away/);
    assert.match(result.invalid[1].reason, /twice/);
    assert.deepEqual(
      writes.map((w) => [w.req.key, w.day, w.was]),
      [
        [key(1), "2026-12-15", null],
        [key(3), "2026-12-05", "2026-12-01"],
      ],
    );
  });

  await test("start import plan: at most 200 problems are listed", () => {
    const invalid = Array.from({ length: 250 }, (_, i) => ({ row: 250 - i, reason: "Not a date" }));
    const { result } = planStartImport([], new Map(), new Map(), { empty: 0, invalid });
    assert.equal(result.invalid.length, 200);
    assert.equal(result.invalid[0].row, 1);
  });

  console.log(`perf selftest: ${passed} passed${process.exitCode ? ", some failed" : ""}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
