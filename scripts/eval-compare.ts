/**
 * Eval of the comparison stage (src/lib/domain-compare.ts) on labelled pools: do the people a careful reader called
 * strong end up shortlisted, and high? Runs the production deal → judge → settle → rank on stored first readings, so it
 * costs about one call per four people.
 *
 *   npx tsx scripts/eval-compare.ts --set <dir> --label "what changed" [--chain provider:model[|provider:model]] [--concurrency 4]
 *
 * The set (outside this public repository — it holds real résumés):
 *   <set>/job.json    {"name","domain","mandatory"}
 *   <set>/people.json [{"id","file","fit","exp"?:bool,"github"?:number|null,"label"?: "strong"|"good"|"other","role"?}]
 *   <set>/files/…     résumé text (.txt)
 * Runs are stored in <set>/runs (ids, scores and the judge's sentences). Free keys only. DATABASE_URL is removed.
 * Exit code 2 when a strong person is not shortlisted.
 */
import "./server-only-shim";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadTestEnv } from "./test-keys";

loadTestEnv();
delete process.env.DATABASE_URL;
delete process.env.DIRECT_URL;

const value = (name: string, fallback = "") => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

interface Person {
  id: string;
  file: string;
  fit: number;
  exp?: boolean;
  github?: number | null;
  label?: "strong" | "good" | "other";
}

async function main() {
  const SET = resolve(value("set"));
  const job = JSON.parse(readFileSync(join(SET, "job.json"), "utf8")) as { name: string; domain: string; mandatory: string };
  const people = JSON.parse(readFileSync(join(SET, "people.json"), "utf8")) as Person[];
  const label = value("label", "run").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40);
  const { comparePool, digestOf, isContender, bandOf } = await import("../src/lib/domain-compare");
  const { readCompareGroup } = await import("../src/lib/domain-compare-judge");
  const { achievementsText, workText } = await import("../src/lib/resume-sections");

  const digest = (t: string) => {
    const w = workText(t);
    return digestOf(w.trusted && w.text.trim().length >= 400 ? `${w.text}\n${achievementsText(t)}` : t);
  };
  const pool = people.map((p) => ({ id: p.id, domainScore: p.fit, digest: digest(readFileSync(join(SET, "files", p.file), "utf8")) }));
  console.log(`${job.name}: ${pool.length} people, ${pool.filter(isContender).length} compared`);
  // "a|b" = the groups take turns between chains (a day on which the main model's quota runs out halfway).
  const chains = value("chain").split("|");
  const errors: string[] = [];
  let calls = 0;
  const started = Date.now();
  const res = await comparePool(pool, {
    concurrency: Number(value("concurrency")) || 4,
    ask: async (g) => {
      const r = await readCompareGroup(g, { domain: job.domain, mandatory: job.mandatory, chain: chains[calls++ % chains.length] });
      if (!r.ok) errors.push(r.error);
      return r;
    },
    onProgress: (d, t) => process.stdout.write(`\r${d}/${t}`),
  });
  console.log(`\n${calls} calls, ${errors.length} failed, ${Math.round((Date.now() - started) / 1000)} s, unread ${res.unread.length}`);
  if (errors.length) console.log("last error:", errors[errors.length - 1]);

  const lab = new Map(people.map((p) => [p.id, p]));
  const rows = [...res.scores.entries()].sort((a, b) => b[1].score - a[1].score).map(([id, s], i) => ({ id, rank: i + 1, band: bandOf(s.score), label: lab.get(id)?.label ?? "", fit: lab.get(id)?.fit, ...s }));
  const strong = people.filter((p) => p.label === "strong");
  const at = new Map(rows.map((r) => [r.id, r]));
  const kept = strong.filter((p) => (at.get(p.id)?.band ?? "possible") !== "possible");
  const count = (b: string) => rows.filter((r) => r.band === b).length;
  const within = (n: number) => rows.slice(0, n).filter((r) => r.label === "strong").length;
  const metrics = {
    strong: strong.length,
    strongShortlisted: kept.length,
    strongInStrongBand: strong.filter((p) => at.get(p.id)?.band === "strong").length,
    strongMissed: strong.filter((p) => !kept.includes(p)).map((p) => ({ id: p.id, score: at.get(p.id)?.score ?? null, gap: at.get(p.id)?.gap })),
    bands: { strong: count("strong"), good: count("good"), possible: count("possible") },
    // The reader's strong people among the first N, N = how many strong people there are.
    strongInFirstN: within(strong.length),
    strongInFirst20: within(20),
    distinctScores: new Set(rows.map((r) => Math.round(r.score))).size,
    largestTie: Math.max(...[...rows.reduce((m, r) => m.set(r.score, (m.get(r.score) ?? 0) + 1), new Map<number, number>()).values()]),
    models: Object.fromEntries(rows.reduce((m, r) => m.set(r.scoredBy, (m.get(r.scoredBy) ?? 0) + 1), new Map<string, number>())),
  };
  console.log(JSON.stringify(metrics, null, 1));
  for (const r of rows.slice(0, 45)) console.log(`${String(r.rank).padStart(3)} ${r.id} ${String(r.score).padStart(5)} ±${r.spread} ${r.label.padEnd(6)} fit ${r.fit} | ${r.why.slice(0, 110)}`);
  mkdirSync(join(SET, "runs"), { recursive: true });
  writeFileSync(join(SET, "runs", `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${label}.json`), JSON.stringify({ label, metrics, rows, readings: res.readings }, null, 1));
  if (kept.length < strong.length) process.exitCode = 2;
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
