/**
 * Golden-set regression gate for Domain screening (eval fix "golden set + regression gate", 2026-12-07).
 * Runs the production pipeline — screenDomainCandidate, then the production ranking (src/lib/domain-ranking.ts) — on a
 * frozen, labelled set of résumés and gates the result against the accepted baseline (src/lib/evals/golden-metrics.ts,
 * thresholds in evals/golden-thresholds.json). Run it before any change to the prompt, the model or the ranking ships.
 *
 *   npx tsx scripts/eval-golden.ts --check                      verify the set (files, checksums, labels); no model calls
 *   npx tsx scripts/eval-golden.ts --limit 6 --label smoke      a few résumés
 *   npx tsx scripts/eval-golden.ts --label "what changed"       full run, gated against the accepted baseline
 *   npx tsx scripts/eval-golden.ts --label x --accept           … and accept it as the new baseline when it passes
 *   npx tsx scripts/eval-golden.ts --compare <runA> <runB>      gate two stored runs; no model calls
 * Options: --set <dir> (GOLDEN_SET_DIR; default ../psm-evals/golden) · --chain provider:model (default: the judge chain's
 * first model, pinned so every résumé is scored by one model) · --concurrency 4 · --max-usd 3 (stop starting résumés
 * past this spend) · --paid (use the paid key; free keys by default, ask the user first). A free key allows few calls
 * a day on the stronger models: finish a cut-off run the next day with --resume <run>.
 *
 * Since 17 Dec 2026 the shortlist is decided by the comparison stage (src/lib/domain-compare.ts), so after the single
 * readings every job's people are compared side by side and ranked together, as in production.
 *
 * The set holds real résumés, so it lives outside this public repository. The run is hermetic: DATABASE_URL and
 * DIRECT_URL are removed for this process, so no cache, ledger or usage row is read or written — only model calls go
 * out. Stored runs (<set>/runs/) carry ids, scores and verdicts only, never résumé text or names; what the
 * comparison reads is kept next to them in <run>.candidates.json, so --resume can finish a run.
 */
import "./server-only-shim";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { loadTestEnv } from "./test-keys";
import type { GoldenLabels, GoldenPrediction, Thresholds } from "../src/lib/evals/golden-metrics";
import type { DomainCandidate, DomainCandidateRow } from "../src/lib/types";

loadTestEnv();
// Hermetic: no database for this process (caches, ledger and usage meter all switch themselves off).
delete process.env.DATABASE_URL;
delete process.env.DIRECT_URL;

interface Item {
  id: string;
  job: string;
  file: string;
  sha256: string;
  sent: boolean;
  labels: GoldenLabels;
}
interface Job {
  company: string;
  role: string;
  domain: string;
  mandatory: string;
}
interface StoredRun {
  runId: string;
  label: string;
  startedAt: string;
  finishedAt: string;
  code: string;
  setVersion: string;
  chain: string;
  pinned: string;
  limit: number | null;
  totalUsd: number;
  predictions: (GoldenPrediction & { error?: string })[];
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string, fallback = ""): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const SET = resolve(value("set", process.env.GOLDEN_SET_DIR || join(process.cwd(), "..", "psm-evals", "golden")));
const RUNS = join(SET, "runs");
const BASELINE = join(SET, "baseline.json");
const THRESHOLDS: Thresholds = JSON.parse(readFileSync(join(process.cwd(), "evals", "golden-thresholds.json"), "utf8"));
const CANDIDATE_MS = 180_000;
const RETRIES = 2;

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".html": "text/html",
  ".htm": "text/html",
  ".txt": "text/plain",
};

function loadSet(): { items: Item[]; jobs: Record<string, Job>; version: string } {
  if (!existsSync(join(SET, "items.jsonl"))) throw new Error(`No golden set at ${SET} (items.jsonl missing). Pass --set <dir> or set GOLDEN_SET_DIR.`);
  const items = readFileSync(join(SET, "items.jsonl"), "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Item);
  const jobs = JSON.parse(readFileSync(join(SET, "jobs.json"), "utf8")) as Record<string, Job>;
  const manifest = existsSync(join(SET, "manifest.json")) ? JSON.parse(readFileSync(join(SET, "manifest.json"), "utf8")) : {};
  return { items, jobs, version: String(manifest.version ?? "unknown") };
}

function codeVersion(): string {
  try {
    const sha = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain -- src", { encoding: "utf8" }).trim() ? "+local" : "";
    return sha + dirty;
  } catch {
    return "unknown";
  }
}

const fmt = (v: number | null | undefined, digits = 3) => (v === null || v === undefined ? "—" : Number.isInteger(v) ? String(v) : v.toFixed(digits));

function printGate(result: ReturnType<typeof import("../src/lib/evals/golden-metrics").gate>, hasBase: boolean) {
  const rows = result.checks.map((c) => [
    c.ok ? "ok  " : "FAIL",
    c.label,
    hasBase ? fmt(c.base) : "",
    fmt(c.cand),
    c.ci ? `[${fmt(c.ci.lo)}, ${fmt(c.ci.hi)}]` : "",
    c.why,
  ]);
  const head = ["", "metric", hasBase ? "baseline" : "", "this run", "90% CI of change", ""];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((x, i) => x.padEnd(widths[i])).join("  ").trimEnd();
  console.log(line(head));
  for (const r of rows) console.log(line(r));
  console.log("\nCalibration (mean reference fit by domain-score band):");
  for (const b of result.candMetrics.calibration) console.log(`  ${b.band.padEnd(7)} n=${String(b.n).padStart(3)}  mean fit ${fmt(b.meanRefFit, 2)}`);
  console.log(`\n${result.candMetrics.screened}/${result.candMetrics.n} screened.  Gate: ${result.pass ? "PASS" : "FAIL"}`);
}

async function main() {
  const { gate, stability } = await import("../src/lib/evals/golden-metrics");
  const { items, jobs, version } = loadSet();

  if (flag("check")) {
    let bad = 0;
    for (const it of items) {
      const p = join(SET, "files", it.file);
      if (!existsSync(p)) {
        bad++;
        console.log(`missing file: ${it.file}`);
      } else if (sha256(readFileSync(p)) !== it.sha256) {
        bad++;
        console.log(`checksum changed: ${it.file}`);
      }
      if (!jobs[it.job]) {
        bad++;
        console.log(`unknown job ${it.job} for ${it.id}`);
      }
    }
    const fit = items.filter((i) => i.labels.refFit !== null).length;
    const dec = items.filter((i) => i.labels.companyAdvance !== null).length;
    console.log(`${version}: ${items.length} résumés, ${Object.keys(jobs).length} jobs, ${fit} with a reference read, ${dec} with a company decision; ${bad} problem(s).`);
    process.exit(bad ? 1 : 0);
  }

  if (flag("compare")) {
    const i = args.indexOf("--compare");
    const [a, b] = [args[i + 1], args[i + 2]].map((f) => (f && (isAbsolute(f) ? f : existsSync(f) ? resolve(f) : join(RUNS, f))) || "");
    if (!a || !b || !existsSync(a) || !existsSync(b)) throw new Error("--compare needs two stored run files (names in <set>/runs or paths).");
    const A = JSON.parse(readFileSync(a, "utf8")) as StoredRun;
    const B = JSON.parse(readFileSync(b, "utf8")) as StoredRun;
    console.log(`Comparing ${A.label} (${A.code}, ${A.pinned}) → ${B.label} (${B.code}, ${B.pinned})\n`);
    const r = gate(items, A.predictions, B.predictions, { base: A.pinned, cand: B.pinned }, THRESHOLDS);
    printGate(r, true);
    const s = stability(A.predictions, B.predictions);
    const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);
    console.log(
      `\nStability (${s.n} screened in both): score ρ ${fmt(s.scoreSpearman)}, mean |change| ${fmt(s.meanAbsScoreChange, 1)} pts; ` +
        `shortlist verdict flipped ${s.shortlistFlips} (${pct(s.shortlistFlipRate)}), meets-mandatory flipped ${s.mandatoryFlips} (${pct(s.mandatoryFlipRate)}).`,
    );
    process.exit(r.pass ? 0 : 1);
  }

  if (flag("accept-stored")) {
    // Accept a stored full run as the baseline after reviewing it (no model calls): it must pass the absolute limits.
    const f = value("accept-stored");
    const p = f && (isAbsolute(f) ? f : existsSync(f) ? resolve(f) : join(RUNS, f));
    if (!p || !existsSync(p)) throw new Error("--accept-stored needs a stored run file (name in <set>/runs or a path).");
    const R = JSON.parse(readFileSync(p, "utf8")) as StoredRun;
    if (R.limit || R.predictions.length < items.length) throw new Error(`Not accepted: ${R.runId} covers ${R.predictions.length} of ${items.length} résumés.`);
    const r = gate(items, null, R.predictions, { base: R.pinned, cand: R.pinned }, THRESHOLDS);
    printGate(r, false);
    if (!r.pass) {
      console.log("\nNot accepted: the run breaks an absolute limit.");
      process.exit(1);
    }
    writeFileSync(BASELINE, JSON.stringify({ run: basename(p), acceptedAt: new Date().toISOString(), code: R.code, pinned: R.pinned }, null, 1));
    console.log(`\nAccepted as the baseline: ${R.runId}`);
    process.exit(0);
  }

  const { screenDomainCandidate } = await import("../src/lib/domain-screen");
  const { collectLlmUsage } = await import("../src/lib/llm/context");
  const { callUsage } = await import("../src/lib/llm/run-usage");
  const { chainSpec } = await import("../src/lib/domain-autofill");
  const { rankCandidates } = await import("../src/lib/domain-ranking");
  const { combinedScore } = await import("../src/lib/domain-scoring");
  const { PINNED_CHAIN } = await import("../src/lib/domain-model-pin");
  const { comparePool } = await import("../src/lib/domain-compare");
  const { readCompareGroup } = await import("../src/lib/domain-compare-judge");

  const chain = (value("chain") || chainSpec().split(",")[0] || "").trim();
  if (!PINNED_CHAIN.test(chain)) throw new Error(`--chain must be one "provider:model" (got "${chain}").`);
  const pinned = chain.replace(":", "/");
  const limit = Number(value("limit")) || null;
  const concurrency = Math.max(1, Math.min(Number(value("concurrency")) || 4, 12));
  const maxUsd = Number(value("max-usd")) || 3;
  const label = value("label", "run").slice(0, 60);
  const todo = limit ? items.slice(0, limit) : items;
  const startedAt = new Date().toISOString();
  const runId = `${startedAt.replace(/[:.]/g, "-").slice(0, 19)}-${label.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40)}`;
  console.log(`${version} · ${todo.length} résumés · ${chain} · ${concurrency} at a time · stop past $${maxUsd}`);

  const frozen = async (url: string) => {
    const file = basename(new URL(url).pathname);
    const p = join(SET, "files", file);
    if (!existsSync(p)) return { ok: false as const, transient: false, error: "frozen file missing" };
    return { ok: true as const, bytes: { data: readFileSync(p), mimeType: MIME[extname(file).toLowerCase()] ?? "application/octet-stream" } };
  };

  const preds = new Map<string, GoldenPrediction & { error?: string }>();
  const cands = new Map<string, DomainCandidate>();
  let spent = 0;
  // --resume <run>: keep that run's screened / not-a-résumé results (same model only) and screen the rest — for a
  // quota-limited model, a run can be finished the next day without paying for it twice.
  const resumeFrom = value("resume");
  let resumed: StoredRun | null = null;
  if (resumeFrom) {
    const p = isAbsolute(resumeFrom) ? resumeFrom : existsSync(resumeFrom) ? resolve(resumeFrom) : join(RUNS, resumeFrom);
    if (!existsSync(p)) throw new Error(`--resume: no stored run ${resumeFrom}`);
    resumed = JSON.parse(readFileSync(p, "utf8")) as StoredRun;
    if (resumed.pinned !== pinned) throw new Error(`--resume: that run used ${resumed.pinned}, this one ${pinned}; a run must stay on one model.`);
    for (const pr of resumed.predictions) if (pr.status !== "failed") preds.set(pr.id, pr);
    spent = resumed.totalUsd;
    const kept = p.replace(/\.json$/, ".candidates.json");
    if (existsSync(kept)) for (const c of JSON.parse(readFileSync(kept, "utf8")) as DomainCandidate[]) cands.set(c.id, c);
    for (const id of [...preds.keys()]) if (preds.get(id)!.status === "screened" && !cands.has(id)) preds.delete(id);
  }
  const queue = todo.filter((i) => !preds.has(i.id));
  if (resumed) console.log(`Resuming ${resumed.runId}: ${preds.size} kept, ${queue.length} to screen.`);
  let done = 0;
  let next = 0;
  let stopped = false;

  async function screenOne(it: Item) {
    const job = jobs[it.job];
    const row: DomainCandidateRow = {
      id: it.id,
      name: it.id,
      resumeUrl: `https://golden.invalid/${it.file}`,
      assessmentReport: "",
      tr1Panelist: "",
      tr1PanelLinkedin: "",
      tr1Recording: "",
      tr2Panelist: "",
      tr2PanelLinkedin: "",
      tr2Recording: "",
      placedCompany: "",
      ctc: "",
    };
    let pred: GoldenPrediction & { error?: string } = {
      id: it.id,
      job: it.job,
      status: "failed",
      domainScore: null,
      rankScore: null,
      meetsMandatory: null,
      shortlisted: false,
      scoredBy: "",
      ms: 0,
      costUsd: 0,
    };
    const started = performance.now();
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      const { tally, done: work } = collectLlmUsage(() =>
        screenDomainCandidate(row, {
          domain: job.domain,
          mandatory: job.mandatory,
          useDsa: false,
          useGithub: false,
          requireExperience: false,
          checkPresentation: false,
          chain,
          cache: false,
          fetchResume: frozen,
        }),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ ok: false; kind: "error"; error: string; retryable: boolean }>((res) => {
        timer = setTimeout(() => res({ ok: false, kind: "error", error: `timed out after ${CANDIDATE_MS / 1000}s`, retryable: true }), CANDIDATE_MS);
      });
      const res = await Promise.race([work.finally(() => clearTimeout(timer)), timeout]);
      const usage = callUsage(tally, performance.now() - started);
      spent += usage.costUsd;
      pred.costUsd += usage.costUsd;
      if (res.ok) {
        const c = res.candidate;
        cands.set(it.id, c);
        pred = {
          ...pred,
          status: "screened",
          domainScore: c.domainScore,
          rankScore: Math.round(combinedScore(c, false, false, false) * 100) / 100,
          meetsMandatory: Boolean(c.meetsMandatory),
          shortlisted: false, // decided below, next to the others of the job
          scoredBy: c.scoredBy ?? "",
          error: undefined,
        };
        break;
      }
      pred = { ...pred, status: res.kind === "invalid" ? "invalid" : "failed", error: res.error.slice(0, 200) };
      if (res.kind === "invalid" || !res.retryable || attempt === RETRIES) break;
      await new Promise((r) => setTimeout(r, 5_000 * (attempt + 1) ** 2));
    }
    pred.ms = Math.round(performance.now() - started);
    preds.set(it.id, pred);
    done++;
    if (done % 10 === 0 || done === queue.length) {
      const failed = [...preds.values()].filter((p) => p.status === "failed").length;
      console.log(`  ${done}/${queue.length} ·$${spent.toFixed(3)} · ${failed} failed`);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (next < queue.length && !stopped) {
        if (spent >= maxUsd) {
          stopped = true;
          console.log(`Stopped: spend reached $${spent.toFixed(2)} (--max-usd ${maxUsd}).`);
          break;
        }
        await screenOne(queue[next++]);
      }
    }),
  );

  // Stage 2, job by job: compare, then the production ranking. Nothing is compared while résumés are still unread (finish
  // the run with --resume first), so a job's pool is always whole.
  const unread = [...preds.values()].filter((p) => p.status === "failed").length;
  let uncompared = 0;
  if (unread) console.log(`${unread} résumés are still unread: the comparison waits for --resume.`);
  else
    for (const id of [...new Set(todo.map((i) => i.job))]) {
      const job = jobs[id];
      const pool = todo.filter((i) => i.job === id && cands.has(i.id)).map((i) => cands.get(i.id)!);
      const wanted = pool.filter((c) => !c.compared);
      if (wanted.length) {
        const { tally, done: work } = collectLlmUsage(() =>
          comparePool(pool, { concurrency: 2, ask: (g) => readCompareGroup(g, { domain: job.domain, mandatory: job.mandatory, chain: value("compare-chain", chain) }) }),
        );
        const res = await work;
        spent += callUsage(tally, 0).costUsd;
        for (const c of pool) c.compared = res.scores.get(c.id);
        uncompared += res.unread.length;
        console.log(`  compared ${id}: ${res.scores.size} of ${pool.length}`);
      }
      const mandatoryActive = Boolean(job.mandatory.trim());
      const r = rankCandidates(pool, {
        gates: { mandatoryActive, requireExperience: false, minLeetcode: 0, minCommits: 0, checkPresentation: false, minPresentation: 0 },
        useGithub: false,
        checkPresentation: false,
        useDsa: false,
        internalFirst: false,
      });
      const ranked = new Set(r.ranked.map((c) => c.id));
      for (const { c } of r.judged) {
        const p = preds.get(c.id)!;
        p.shortlisted = ranked.has(c.id);
        p.rankScore = Math.round(combinedScore(c, false, false, false) * 100) / 100;
      }
    }
  if (uncompared) console.log(`${uncompared} people could not be compared (they count on their first reading); --resume tries again.`);

  const predictions = todo.filter((i) => preds.has(i.id)).map((i) => preds.get(i.id)!);
  const run: StoredRun = {
    runId,
    label: resumed ? `${label} (resumed ${resumed.runId})`.slice(0, 120) : label,
    startedAt,
    finishedAt: new Date().toISOString(),
    code: codeVersion(),
    setVersion: version,
    chain,
    pinned,
    limit,
    totalUsd: Math.round(spent * 1e6) / 1e6,
    predictions,
  };
  mkdirSync(RUNS, { recursive: true });
  const file = join(RUNS, `${runId}.json`);
  writeFileSync(file, JSON.stringify(run, null, 1));
  writeFileSync(join(RUNS, `${runId}.candidates.json`), JSON.stringify([...cands.values()]));
  console.log(`\nStored ${file}  ($${run.totalUsd.toFixed(3)}, ${((Date.parse(run.finishedAt) - Date.parse(startedAt)) / 60000).toFixed(1)} min)\n`);

  const baseline = existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as { run: string }) : null;
  const base = baseline && existsSync(join(RUNS, baseline.run)) ? (JSON.parse(readFileSync(join(RUNS, baseline.run), "utf8")) as StoredRun) : null;
  if (base) console.log(`Baseline: ${base.label} (${base.code}, ${base.pinned}, ${base.startedAt.slice(0, 10)})\n`);
  else console.log("No accepted baseline yet: absolute limits only.\n");
  const evalItems = items.filter((i) => preds.has(i.id));
  const result = gate(evalItems, base ? base.predictions : null, predictions, { base: base?.pinned ?? pinned, cand: pinned }, THRESHOLDS);
  printGate(result, Boolean(base));

  const fails = predictions.filter((p) => p.status === "failed");
  if (fails.length) {
    const why = new Map<string, number>();
    for (const f of fails) why.set((f.error ?? "").slice(0, 90), (why.get((f.error ?? "").slice(0, 90)) ?? 0) + 1);
    console.log("\nWhy résumés failed:");
    for (const [w, n] of [...why.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)) console.log(`  ${n} × ${w}`);
  }

  if (flag("accept")) {
    if (limit) console.log("\nNot accepted: a --limit run can't be the baseline.");
    else if (stopped) console.log("\nNot accepted: the run stopped early (--max-usd).");
    else if (!result.pass) console.log("\nNot accepted: the gate failed.");
    else {
      writeFileSync(BASELINE, JSON.stringify({ run: `${runId}.json`, acceptedAt: new Date().toISOString(), code: run.code, pinned }, null, 1));
      console.log(`\nAccepted as the new baseline: ${runId}`);
    }
  }
  process.exit(result.pass ? 0 : 1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(2);
});
