/**
 * Runs every scripts/*-selftest.ts (the server's unit tests: pure logic on made-up data) and fails when any fails.
 *   npm test                          all of them, a few at a time
 *   npm test -- pool shortlist        only those whose file name contains one of the words
 *   npm test -- --list                list them
 * Each test runs in its own Node process (node --import tsx) with a time limit (SELFTEST_TIMEOUT_MS, default 180 s).
 * CI (.github/workflows/ci.yml) runs this without .env.local, so a test must never need a secret, a database or the
 * network to pass: parts that do are skipped by the test itself when the secret isn't there.
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const DIR = join(ROOT, "scripts");
const TIMEOUT_MS = Number(process.env.SELFTEST_TIMEOUT_MS) || 180_000;
const WIDTH = Math.max(1, Math.min(Number(process.env.SELFTEST_CONCURRENCY) || availableParallelism() - 1, 8));
const TAIL_LINES = 20;
const MAX_KEEP = 64 * 1024;

interface Result {
  name: string;
  ok: boolean;
  ms: number;
  why: string;
  tail: string;
}

function run(file: string): Promise<Result> {
  const name = file.replace(/-selftest\.ts$/, "");
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(DIR, file)], {
      cwd: ROOT,
      env: { ...process.env, PSM_SELFTEST: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const keep = (b: Buffer) => {
      out += b.toString("utf8");
      if (out.length > MAX_KEEP) out = out.slice(-MAX_KEEP);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    const done = (code: number | null, error?: Error) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      const tail = out.trimEnd().split(/\r?\n/).slice(-TAIL_LINES).join("\n");
      const ok = !timedOut && !error && code === 0;
      const why = timedOut ? `timed out after ${Math.round(TIMEOUT_MS / 1000)} s` : error ? error.message : `exit ${code}`;
      resolve({ name, ok, ms, why, tail });
    };
    child.on("error", (e) => done(null, e));
    child.on("close", (code) => done(code));
  });
}

async function main() {
  const args = process.argv.slice(2);
  const words = args.filter((a) => !a.startsWith("--")).map((a) => a.toLowerCase());
  const all = readdirSync(DIR)
    .filter((f) => f.endsWith("-selftest.ts"))
    .sort();
  const files = words.length ? all.filter((f) => words.some((w) => f.toLowerCase().includes(w))) : all;
  if (args.includes("--list")) {
    console.log(files.join("\n"));
    return;
  }
  if (!files.length) {
    console.error(words.length ? `No self-test matches ${words.join(", ")}.` : "No self-tests found in scripts/.");
    process.exit(1);
  }

  console.log(`Running ${files.length} self-test${files.length === 1 ? "" : "s"}, ${WIDTH} at a time…`);
  const started = Date.now();
  const results: Result[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(WIDTH, files.length) }, async () => {
      while (next < files.length) {
        const r = await run(files[next++]);
        results.push(r);
        console.log(`${r.ok ? "✓" : "✗"} ${r.name} (${(r.ms / 1000).toFixed(1)} s)${r.ok ? "" : ` — ${r.why}`}`);
      }
    }),
  );

  const failed = results.filter((r) => !r.ok).sort((a, b) => a.name.localeCompare(b.name));
  for (const r of failed) console.log(`\n── ${r.name}: ${r.why} ──\n${r.tail || "(no output)"}`);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed (${secs} s)`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
