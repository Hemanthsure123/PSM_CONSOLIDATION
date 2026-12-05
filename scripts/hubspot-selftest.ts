/**
 * Self-test for HubSpot (PSM 1.16.0): strictly read-only, and the key never leaves the one module
 * that uses it. No network, no database.
 *   npx tsx scripts/hubspot-selftest.ts
 * Fails when:
 *  - the client would send anything but a GET to an allowed read path of api.hubapi.com;
 *  - HUBSPOT_API_KEY is read anywhere in the code except src/lib/hubspot/client.ts, or api.hubapi.com
 *    is called from anywhere else, or a NEXT_PUBLIC_ variable would put it in the browser;
 *  - the Android app's source mentions HubSpot's key or host at all.
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { assertReadOnlyUrl, HubspotRequestRefused, maskToken } from "@/lib/hubspot/client";
import { checkboxValues, dealFacts } from "@/lib/hubspot/deals";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);
const ROOT = process.cwd();

test("only GETs of allowed read paths on api.hubapi.com are let through", () => {
  const ok = (u: string) => assertReadOnlyUrl(new URL(u));
  const refused = (u: string) => assert.throws(() => ok(u), HubspotRequestRefused, u);
  ok("https://api.hubapi.com/crm/v3/objects/deals/68721658723?properties=dealname,technologies_required&archived=false");
  ok("https://api.hubapi.com/crm/v4/objects/deals/68721658723/associations/deals?limit=500&after=abc");
  ok("https://api.hubapi.com/crm/v3/pipelines/deals/95211776");
  refused("https://api.hubapi.com/crm/v3/pipelines/deals/95211776/stages/123");
  refused("https://api.hubapi.com/crm/v3/pipelines/deals");
  refused("http://api.hubapi.com/crm/v3/objects/deals/68721658723");
  refused("https://evil.example.com/crm/v3/objects/deals/68721658723");
  refused("https://api.hubapi.com/crm/v3/objects/deals/search");
  refused("https://api.hubapi.com/crm/v3/objects/deals/batch/read");
  refused("https://api.hubapi.com/crm/v3/objects/deals/batch/update");
  refused("https://api.hubapi.com/crm/v3/objects/deals");
  refused("https://api.hubapi.com/crm/v3/objects/contacts/123456");
  refused("https://api.hubapi.com/crm/v3/properties/deals");
  refused("https://api.hubapi.com/crm/v3/objects/deals/68721658723/associations/contacts/1/deal_to_contact");
  refused("https://api.hubapi.com/crm/v3/objects/deals/68721658723?hapikey=x");
  refused("https://user:pw@api.hubapi.com/crm/v3/objects/deals/68721658723");
});

test("the client can't send anything but GET (no method parameter, one fetch, redirects refused)", () => {
  const src = readFileSync(path.join(ROOT, "src/lib/hubspot/client.ts"), "utf8");
  assert.equal((src.match(/fetch\(/g) ?? []).length, 1, "exactly one fetch call");
  assert.match(src, /const method = "GET" as const;/);
  assert.ok(!/method:\s*["'](POST|PUT|PATCH|DELETE)/i.test(src));
  assert.match(src, /redirect: "error"/);
  assert.ok(!/export async function hubspotGet[^(]*\([^)]*method/.test(src), "no method argument");
});

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name === "build" || name === ".git" || name === ".gradle") continue;
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs|cjs|kt|kts|json|yaml|yml|xml|properties)$/.test(name)) out.push(p);
  }
  return out;
}

test("HUBSPOT_API_KEY is read only in src/lib/hubspot/client.ts; api.hubapi.com is called only from there", () => {
  const files = [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "workers")), path.join(ROOT, "next.config.mjs")].filter(existsSync);
  const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");
  const keyUsers = files.filter((f) => readFileSync(f, "utf8").includes("HUBSPOT_API_KEY")).map(rel);
  assert.deepEqual(keyUsers, ["src/lib/hubspot/client.ts"]);
  const hostUsers = files.filter((f) => readFileSync(f, "utf8").includes("api.hubapi.com")).map(rel);
  assert.deepEqual(hostUsers, ["src/lib/hubspot/client.ts"]);
  const publicVars = files.filter((f) => /NEXT_PUBLIC_[A-Z_]*HUBSPOT/.test(readFileSync(f, "utf8"))).map(rel);
  assert.deepEqual(publicVars, []);
  // The browser can't import it: the client is server-only.
  assert.match(readFileSync(path.join(ROOT, "src/lib/hubspot/client.ts"), "utf8"), /^import "server-only";/);
});

test("the Android app never mentions HubSpot's key or API host", () => {
  const app = path.join(ROOT, "..", "psm-android");
  if (!existsSync(app)) return; // not on this machine
  const hits = walk(app)
    .filter((f) => !/[\\/]docs[\\/]/.test(f))
    .filter((f) => /HUBSPOT_API_KEY|api\.hubapi\.com|pat-na1-/i.test(readFileSync(f, "utf8")));
  assert.deepEqual(hits, []);
});

test("the token is masked out of any text", () => {
  const before = process.env.HUBSPOT_API_KEY;
  process.env.HUBSPOT_API_KEY = "pat-na1-00000000-test-token";
  try {
    assert.equal(maskToken("refused pat-na1-00000000-test-token here"), "refused *** here");
  } finally {
    if (before === undefined) delete process.env.HUBSPOT_API_KEY;
    else process.env.HUBSPOT_API_KEY = before;
  }
});

test("deal facts: remarks, shortlisting remarks and technologies, as HubSpot sends them", () => {
  const f = dealFacts({
    dealname: "Acme - SDE",
    jd_link: "https://jobs.example.com/acme",
    nurturing_team_remarks: "  Strong DSA\r\n\r\n\r\nBangalore  ",
    profiling___shortlisting_remarks: "Only 2026 batch; must have built a RAG app",
    technologies_required: "Python;LLM; RAG;python;",
    optional_technologies_required: "Agentic AI",
    other_technologies_required: "LangGraph\nCrewAI",
  });
  assert.equal(f.jdUrl, "https://jobs.example.com/acme");
  assert.equal(f.remarks, "Strong DSA\n\nBangalore");
  assert.equal(f.shortlistingRemarks, "Only 2026 batch; must have built a RAG app");
  assert.deepEqual(f.mandatoryTech, ["Python", "LLM", "RAG"]);
  assert.deepEqual(f.optionalTech, ["Agentic AI"]);
  assert.equal(f.otherTech, "LangGraph, CrewAI");
  assert.deepEqual(checkboxValues(""), []);
  const empty = dealFacts({});
  assert.equal(empty.shortlistingRemarks, null);
  assert.deepEqual(empty.mandatoryTech, []);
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
console.log(`${passed} of ${tests.length} HubSpot tests passed`);
