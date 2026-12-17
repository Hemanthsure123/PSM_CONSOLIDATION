/**
 * Recall eval for Domain screening — the tool's key KPI: no strong profile left out (2026-12-15).
 * Runs the production pipeline (screenDomainCandidate → rankCandidates → rankedOutcomes → secondLook) on a labelled pool
 * and reports how many of the profiles a careful human-grade review called strong the tool keeps, where it ranks them,
 * and which weak or risky profiles it lets through.
 *
 *   npx tsx scripts/eval-recall.ts --set <dir> --label "what changed"          free keys, default chain
 *   … --limit 20 · --concurrency 3 · --chain provider:model · --max-usd 2 · --policy strict|recall · --no-second-reading · --no-pin
 *   … --paid   (paid key; costs money — only with the user's go-ahead for that run)
 *
 * The set (outside this public repository — it holds real résumés):
 *   <set>/job.json     {"name","domain","mandatory","remarks"?}
 *   <set>/labels.json  [{"id","file","label": "strong" | "good" | "weak" | "avoid", "note"?}]   file = relative path
 *   <set>/files/…      résumés (.pdf / .docx / .txt)
 * Labels: strong = must be in the shortlist; good = fine as a backup; avoid = must NOT be shortlisted (false claims,
 * injection, copied work); weak = everyone else. Stored runs (<set>/runs/) hold ids, scores and verdicts only.
 *
 * Hermetic like the golden gate: DATABASE_URL / DIRECT_URL are removed, so no cache, ledger or usage row is touched.
 */
import "./server-only-shim";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { loadTestEnv } from "./test-keys";

loadTestEnv();
delete process.env.DATABASE_URL;
delete process.env.DIRECT_URL;

type Label = "strong" | "good" | "weak" | "avoid";
interface Item {
  id: string;
  file: string;
  label: Label;
  note?: string;
}
interface Job {
  name: string;
  domain: string;
  mandatory: string;
  remarks?: string;
}

const args = process.argv.slice(2);
const value = (name: string, fallback = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const flag = (name: string) => args.includes(`--${name}`);
const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain",
};

async function main() {
  const SET = resolve(value("set") || process.env.RECALL_SET_DIR || "");
  if (!value("set") && !process.env.RECALL_SET_DIR) throw new Error("--set <dir> is required");
  const job: Job = JSON.parse(readFileSync(join(SET, "job.json"), "utf8"));
  const all: Item[] = JSON.parse(readFileSync(join(SET, "labels.json"), "utf8"));
  const limit = Number(value("limit")) || 0;
  const items = limit ? all.slice(0, limit) : all;
  const concurrency = Math.max(1, Math.min(Number(value("concurrency")) || 3, 8));
  const maxUsd = Number(value("max-usd")) || 2;
  const policy = value("policy", "recall") === "strict" ? "strict" : "recall";
  const second = !flag("no-second-reading");
  const label = value("label", "run").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 40);

  const { screenDomainCandidate } = await import("../src/lib/domain-screen");
  const { collectLlmUsage } = await import("../src/lib/llm/context");
  const { callUsage } = await import("../src/lib/llm/run-usage");
  const { rankCandidates, rankedOutcomes } = await import("../src/lib/domain-ranking");
  const { combinedScore, MIN_DOMAIN_SCORE, STRONG_FIT } = await import("../src/lib/domain-scoring");
  const { secondLook } = await import("../src/lib/domain-crosscheck");
  const { PINNED_CHAIN, pinPlan } = await import("../src/lib/domain-model-pin");
  type Cand = import("../src/lib/types").DomainCandidate;

  const chain = value("chain").trim();
  if (chain && !PINNED_CHAIN.test(chain)) throw new Error(`--chain must be one "provider:model"`);
  console.log(`${job.name} · ${items.length} résumés · ${chain || "default chain"} · policy ${policy} · second reading ${second ? "on" : "off"} · stop past $${maxUsd}`);

  const local = async (url: string) => {
    const file = decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ""));
    const p = join(SET, "files", file);
    if (!existsSync(p)) return { ok: false as const, transient: false, error: "file missing" };
    return { ok: true as const, bytes: { data: readFileSync(p), mimeType: MIME[extname(p).toLowerCase()] ?? "application/octet-stream" } };
  };

  const got = new Map<string, Cand>();
  const errors = new Map<string, string>();
  const models = new Map<string, number>();
  let spent = 0;
  let calls = 0;
  // One résumé through the production screen (chain = the run's pin, or --chain); 3 tries for passing failures.
  const screenItem = async (it: Item, pin: string): Promise<Cand | null> => {
    const row = { id: it.id, name: it.id, resumeUrl: `https://local/${encodeURIComponent(it.file)}`, assessmentReport: "", tr1Panelist: "", tr1PanelLinkedin: "", tr1Recording: "", tr2Panelist: "", tr2PanelLinkedin: "", tr2Recording: "", placedCompany: "", ctc: "" };
    for (let attempt = 0; attempt < 3; attempt++) {
      const started = performance.now();
      const { tally, done } = collectLlmUsage(() =>
        screenDomainCandidate(row, {
          domain: job.domain,
          mandatory: job.mandatory,
          remarks: job.remarks ?? "",
          useDsa: false,
          useGithub: false,
          requireExperience: false,
          checkPresentation: false,
          cache: false,
          recallPass: second,
          fetchResume: local,
          ...(pin ? { chain: pin } : {}),
        }),
      );
      const res = await done;
      const u = callUsage(tally, performance.now() - started);
      spent += u.costUsd;
      calls += u.calls ?? 0;
      if (res.ok) {
        errors.delete(it.id);
        return res.candidate;
      }
      errors.set(it.id, res.error.slice(0, 160));
      if (!res.retryable) break;
    }
    return null;
  };
  const runAll = async (list: Item[], pin: string, onDone: (it: Item, c: Cand | null) => void) => {
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const it = list[next++];
        if (spent >= maxUsd) {
          if (!got.has(it.id)) errors.set(it.id, "budget");
          continue;
        }
        const c = await screenItem(it, pin);
        onDone(it, c);
        process.stdout.write(c ? "." : "x");
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    console.log("");
  };
  await runAll(items, chain, (it, c) => {
    if (c) got.set(it.id, c);
  });

  // One model per run, as production does (web screen + automation): fallback-scored résumés near or above the bar
  // are re-scored with the run's main model. --no-pin measures the raw mixed-model result.
  let pinNote = "off (--chain given)";
  if (!chain && !flag("no-pin")) {
    const plan = pinPlan([...got.values()], MIN_DOMAIN_SCORE);
    const byId = new Map(items.map((i) => [i.id, i]));
    const targets = plan.chain ? plan.targets.map((c) => byId.get(c.id)).filter((i): i is Item => Boolean(i)) : [];
    let replaced = 0;
    if (targets.length) {
      console.log(`Pin: re-scoring ${targets.length} fallback-scored résumés with ${plan.main}`);
      await runAll(targets, plan.chain, (it, c) => {
        if (c && c.scoredBy === plan.main) {
          got.set(it.id, { ...c, rescoredFrom: got.get(it.id)?.scoredBy });
          replaced++;
        }
      });
    }
    pinNote = `${plan.main || "–"}: ${replaced} of ${targets.length} re-scored, ${targets.length - replaced + plan.left} still on a fallback model`;
  }
  for (const c of got.values()) models.set(c.scoredBy ?? "?", (models.get(c.scoredBy ?? "?") ?? 0) + 1);

  const cands = [...got.values()];
  const opts = {
    gates: { mandatoryActive: job.mandatory.trim().length > 0, mandatoryPolicy: policy as "strict" | "recall", requireExperience: false, minLeetcode: 0, minCommits: 0, checkPresentation: false, minPresentation: 0 },
    useGithub: false,
    checkPresentation: false,
    useDsa: false,
    internalFirst: false,
  };
  const r = rankCandidates(cands, opts);
  const outcomes = rankedOutcomes(r, opts).map((o) => ({ ...o, rankScore: combinedScore(o, false) }));
  const look = new Set(secondLook(outcomes).map((l) => l.candidate.id));
  const byId = new Map(outcomes.map((o) => [o.id, o]));
  const lab = new Map(items.map((i) => [i.id, i]));
  const of = (l: Label) => items.filter((i) => i.label === l && got.has(i.id));

  const strong = of("strong");
  const kept = strong.filter((i) => byId.get(i.id)!.rank > 0);
  const inTop = strong.filter((i) => byId.get(i.id)!.shortlisted);
  const flagged = strong.filter((i) => !(byId.get(i.id)!.rank > 0) && look.has(i.id));
  const lost = strong.filter((i) => !(byId.get(i.id)!.rank > 0) && !look.has(i.id));
  const topList = outcomes.filter((o) => o.shortlisted);
  const avoidInTop = topList.filter((o) => lab.get(o.id)?.label === "avoid");
  const weakInTop = topList.filter((o) => lab.get(o.id)?.label === "weak");
  const goodOrStrongInTop = topList.filter((o) => ["strong", "good"].includes(lab.get(o.id)?.label ?? ""));
  const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "–");
  const recallRuns = cands.filter((c) => c.recallPass);

  const metrics = {
    screened: cands.length,
    failed: errors.size,
    strongTotal: strong.length,
    strongRanked: kept.length,
    strongShortlisted: inTop.length,
    strongOnlyInDoNotMissList: flagged.length,
    strongLost: lost.map((i) => ({ id: i.id, fit: byId.get(i.id)?.domainScore, reason: byId.get(i.id)?.outcomeReason })),
    recallRanked: pct(kept.length, strong.length),
    recallShortlist: pct(inTop.length, strong.length),
    recallIncludingDoNotMiss: pct(kept.length + flagged.length, strong.length),
    shortlisted: topList.length,
    precisionShortlist: pct(goodOrStrongInTop.length, topList.length),
    avoidShortlisted: avoidInTop.map((o) => o.id),
    weakShortlisted: weakInTop.length,
    secondReadings: recallRuns.length,
    secondReadingsAdopted: recallRuns.filter((c) => c.recallPass!.adopted).length,
    strongRescuedBySecondReading: strong.filter((i) => got.get(i.id)?.recallPass?.adopted && (got.get(i.id)?.recallPass?.first ?? 0) < 55 && byId.get(i.id)!.rank > 0).length,
    injectionsFlagged: cands.filter((c) => c.injection).length,
    keywordDumps: cands.filter((c) => c.integrityFlags?.some((f) => f.startsWith("Hidden keyword"))).length,
    strongFitAtLeast75: cands.filter((c) => c.domainScore >= STRONG_FIT).length,
    models: Object.fromEntries(models),
    pin: pinNote,
    usd: Math.round(spent * 1000) / 1000,
    calls,
  };
  console.log(JSON.stringify(metrics, null, 1));
  console.log("\nTop list (rank · label · fit · rank score · gaps):");
  for (const o of topList) console.log(` ${o.rank}. ${lab.get(o.id)?.label.padEnd(6)} ${o.id} fit ${o.domainScore} · ${o.rankScore} · ${o.mandatoryMissing?.length ?? 0} missing`);
  if (lost.length) console.log(`\nSTRONG PROFILES LOST: ${lost.map((i) => i.id).join(", ")}`);

  const runs = join(SET, "runs");
  mkdirSync(runs, { recursive: true });
  const file = join(runs, `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${label}.json`);
  writeFileSync(
    file,
    JSON.stringify(
      {
        label,
        chain: chain || "default",
        policy,
        second,
        metrics,
        rows: outcomes.map((o) => ({
          id: o.id,
          label: lab.get(o.id)?.label,
          rank: o.rank,
          shortlisted: o.shortlisted,
          fit: o.domainScore,
          rankScore: o.rankScore,
          reason: o.outcomeReason,
          missing: o.mandatoryMissing,
          listed: o.mandatoryListed,
          recallPass: o.recallPass,
          scoredBy: o.scoredBy,
          doNotMiss: look.has(o.id),
        })),
        errors: Object.fromEntries(errors),
      },
      null,
      1,
    ),
  );
  console.log(`\nStored: ${file}`);
  // Gate: a strong profile lost without even a "do not miss" flag fails the eval.
  process.exit(lost.length ? 2 : 0);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
