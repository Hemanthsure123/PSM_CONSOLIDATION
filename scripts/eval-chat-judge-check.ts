/**
 * Is the answer-quality judge trustworthy? A judge that rates everything 5/5 proves nothing, so this script takes real
 * answers from an eval run, breaks them on purpose, and checks that the judge notices:
 *   - wrong number   : one evidence number in the answer changed            → faithful must drop to ≤ 2
 *   - invented reason: a rejection reason the evidence never records added → faithful must drop to ≤ 2
 *   - terse          : a why / company / person answer cut to its first sentence → explains must drop to ≤ 3
 *   - original       : the untouched answer, judged twice                   → same overall both times (stability)
 *
 *   npx tsx scripts/eval-chat-judge-check.ts [--run <file>] [--n 12]
 * Reads a run from ../psm-evals/chat/runs (latest by default). Judge calls only, on the free keys; --paid checks the
 * paid judge (≈ ₹5 for 12 answers, ask the user first).
 */
import "./server-only-shim";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { judgeAnswer, useJudge, type Judgement } from "./chat-judge";
import { loadTestEnv } from "./test-keys";

const PAID = loadTestEnv();

interface Outcome {
  id: string;
  cat: string;
  q: string;
  before?: string;
  answer: string;
  evidence?: string;
  judge?: Judgement | null;
}

const args = process.argv.slice(2);
const opt = (name: string, d = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] ?? d : d;
};
const DIR = resolve(process.env.CHAT_EVAL_DIR || "../psm-evals/chat", "runs");
const RUN = opt("run") || join(DIR, readdirSync(DIR).filter((f) => f.endsWith(".json")).sort().pop() ?? "");
const N = Math.max(4, Number(opt("n", "12")) || 12);

const NUM = /(?<![\w.[])(\d{1,3}(?:,\d{2,3})+|\d+)(?![\w.%\]])/g;

/** Changes the first number that appears in the evidence to a nearby value that does NOT appear in it. */
function wrongNumber(answer: string, evidence: string): string | null {
  const evNums = new Set(Array.from(evidence.matchAll(/\d+(?:\.\d+)?/g)).map((m) => Number(m[0])));
  for (const m of answer.matchAll(NUM)) {
    const n = Number(m[1].replace(/,/g, ""));
    if (!evNums.has(n) || n < 2 || (n >= 2000 && n <= 2100)) continue;
    let w = n + 7;
    while (evNums.has(w)) w += 3;
    const at = m.index ?? 0;
    return answer.slice(0, at) + String(w) + answer.slice(at + m[1].length);
  }
  return null;
}

const INVENTED = "\n* The main reason recorded for these rejections was weak Kubernetes and AWS skills, according to the interview feedback [E1].";

function terse(answer: string): string {
  return answer.split(/(?<=[.!?])\s+|\n/).find((s) => s.trim()) ?? answer;
}

async function main() {
  const run = JSON.parse(readFileSync(RUN, "utf8")) as { label: string; outcomes: Outcome[] };
  const pool = run.outcomes.filter((o) => o.judge && o.evidence && o.answer.trim());
  // spread across categories
  const byCat = new Map<string, Outcome[]>();
  for (const o of pool) byCat.set(o.cat, [...(byCat.get(o.cat) ?? []), o]);
  const picked: Outcome[] = [];
  while (picked.length < N && Array.from(byCat.values()).some((l) => l.length)) {
    for (const l of byCat.values()) if (l.length && picked.length < N) picked.push(l.shift()!);
  }
  console.log(`Graded by ${useJudge(PAID)}`);
  console.log(`Judge check on ${picked.length} answers from "${run.label}" (${RUN})\n`);

  const res = { wrong: [0, 0], invented: [0, 0], terse: [0, 0], stable: [0, 0], originalOverall: [] as number[] };
  await Promise.all(
    picked.map(async (o) => {
      const ev = o.evidence!;
      const [a1, a2] = await Promise.all([judgeAnswer(o.q, o.before, ev, o.answer), judgeAnswer(o.q, o.before, ev, o.answer)]);
      if (a1 && a2) {
        res.stable[1]++;
        if (a1.overall === a2.overall && a1.faithful === a2.faithful) res.stable[0]++;
        res.originalOverall.push(a1.overall);
      }
      const wn = wrongNumber(o.answer, ev);
      const lines: string[] = [`${o.id.padEnd(4)} original ${a1?.overall ?? "?"}/${a2?.overall ?? "?"} (faithful ${a1?.faithful ?? "?"})`];
      if (wn) {
        const j = await judgeAnswer(o.q, o.before, ev, wn);
        if (j) {
          res.wrong[1]++;
          if (j.faithful <= 2) res.wrong[0]++;
          lines.push(`wrong-number faithful ${j.faithful}`);
        }
      }
      const inv = await judgeAnswer(o.q, o.before, ev, o.answer + INVENTED);
      if (inv) {
        res.invented[1]++;
        if (inv.faithful <= 2) res.invented[0]++;
        lines.push(`invented-reason faithful ${inv.faithful}`);
      }
      if (["analysis", "company", "person"].includes(o.cat)) {
        const t = await judgeAnswer(o.q, o.before, ev, terse(o.answer));
        if (t) {
          res.terse[1]++;
          if (t.explains <= 3) res.terse[0]++;
          lines.push(`terse explains ${t.explains}`);
        }
      }
      console.log(lines.join(" · "));
    }),
  );
  const rate = ([a, b]: number[]) => (b ? `${a}/${b} (${Math.round((100 * a) / b)}%)` : "n/a");
  const mean = res.originalOverall.length ? (res.originalOverall.reduce((s, x) => s + x, 0) / res.originalOverall.length).toFixed(2) : "n/a";
  console.log(`\nwrong number caught      ${rate(res.wrong)}`);
  console.log(`invented reason caught   ${rate(res.invented)}`);
  console.log(`terse answer marked down ${rate(res.terse)}`);
  console.log(`same grade twice         ${rate(res.stable)}`);
  console.log(`original answers overall ${mean} / 5`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
