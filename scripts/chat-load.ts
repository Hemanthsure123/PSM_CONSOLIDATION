/**
 * "Ask the pool" load test: many people asking at the same moment, on the free AI keys only.
 *   npx tsx scripts/chat-load.ts                 10 people, 2 questions each, all starting together
 *   npx tsx scripts/chat-load.ts --users 16 --turns 3
 * Each simulated person asks different questions (counts, lists, why, definitions, several asks in one), the second one
 * as a follow-up in the same chat. Two people ask the very same question at the same moment, to show it is worked out
 * once. Reports: answered, errors, waits for a turn, time to the first table and to the whole answer (p50 / p95).
 * Runs the engine in this process (no web server), with the answer cache on, like the live app.
 */
import "./server-only-shim";
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { loadTestEnv } from "./test-keys";

loadTestEnv();
const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) || d : d;
};
const USERS = arg("users", 10);
const TURNS = arg("turns", 2);

/** No names of real people or companies: this file is public. */
const OPENERS = [
  "how many people are in the pool",
  "who got hired in october",
  "why do people get rejected the most",
  "how are our interviews going",
  "which companies hired the most of our people",
  "how many profiles did we send in november",
  "which track has the most hires",
  "any interviews coming up this week",
  "how many people are job eligible",
  "top 5 fullstack people by internal score",
  "how many people are in company rounds right now, why do people get rejected the most, and what is TR1?",
  "give me a multi dimensional view of rejections",
  "what does 8 LPA mean and how many of our hires are in 8 LPA+ roles",
  "how many people have we never sent to any company",
  "explain our placement funnel in simple words with the numbers",
  "how many people did we place in october and which company hired the most",
];
const FOLLOW_UPS = ["split that by track", "and which of them are fullstack", "why?", "who are they", "what should we do next"];
const SAME = "how many people got hired";

interface Turn {
  user: number;
  q: string;
  firstContent?: number;
  firstToken?: number;
  total: number;
  ok: boolean;
  error?: string;
  waited: boolean;
  shared: boolean;
  parts: number;
}

const pct = (xs: number[], p: number) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN;
};

(async () => {
  const { ask, chatLoad } = await import("../src/lib/chat/engine");
  const { getDataContext } = await import("../src/lib/chat/context");
  await getDataContext(); // the app loads this when it starts
  const turns: Turn[] = [];
  let peakActive = 0;
  let peakWaiting = 0;
  const meter = setInterval(() => {
    const l = chatLoad();
    peakActive = Math.max(peakActive, l.active);
    peakWaiting = Math.max(peakWaiting, l.waiting);
  }, 100);

  const one = async (user: number, q: string, history: Array<{ q: string; a: string }>, state: unknown) => {
    const t0 = Date.now();
    const turn: Turn = { user, q, total: 0, ok: false, waited: false, shared: false, parts: 1 };
    let text = "";
    let next: unknown = state;
    for await (const e of ask({ question: q, history, state: state as never })) {
      if (e.type === "status" && /next|asking at once/i.test(e.text)) turn.waited = true;
      if (e.type === "status" && /a moment ago/i.test(e.text)) turn.shared = true;
      if (e.type === "evidence" && turn.firstContent === undefined) turn.firstContent = Date.now() - t0;
      if (e.type === "token") {
        if (turn.firstToken === undefined) turn.firstToken = Date.now() - t0;
        text += e.text;
      }
      if (e.type === "replace") text = e.text;
      if (e.type === "plan" && e.plan.parts) turn.parts = e.plan.parts.length;
      if (e.type === "error") turn.error = e.message;
      if (e.type === "done") next = e.state;
    }
    turn.total = Date.now() - t0;
    turn.ok = !turn.error && text.trim().length > 20;
    turns.push(turn);
    return { a: text, state: next };
  };

  const started = Date.now();
  await Promise.all(
    Array.from({ length: USERS }, async (_x, u) => {
      // two people ask the very same question at the very same moment
      let q = u < 2 ? SAME : OPENERS[(u - 2 + OPENERS.length) % OPENERS.length];
      const history: Array<{ q: string; a: string }> = [];
      let state: unknown;
      for (let t = 0; t < TURNS; t++) {
        const r = await one(u + 1, q, history.slice(-3), state);
        history.push({ q, a: r.a.slice(0, 1500) });
        state = r.state;
        q = FOLLOW_UPS[(u + t) % FOLLOW_UPS.length];
      }
    }),
  );
  clearInterval(meter);
  const wall = Date.now() - started;

  const ok = turns.filter((t) => t.ok);
  const summary = {
    at: new Date().toISOString(),
    users: USERS,
    questions: turns.length,
    answered: ok.length,
    errors: turns.filter((t) => t.error).map((t) => `${t.user}: ${t.q} → ${t.error}`),
    waitedForTurn: turns.filter((t) => t.waited).length,
    sharedAnswer: turns.filter((t) => t.shared).length,
    multiAskQuestions: turns.filter((t) => t.parts > 1).length,
    peakActive,
    peakWaiting,
    wallMs: wall,
    firstContentMs: { p50: pct(turns.map((t) => t.firstContent ?? NaN), 50), p95: pct(turns.map((t) => t.firstContent ?? NaN), 95) },
    firstTokenMs: { p50: pct(turns.map((t) => t.firstToken ?? NaN), 50), p95: pct(turns.map((t) => t.firstToken ?? NaN), 95) },
    totalMs: { p50: pct(turns.map((t) => t.total), 50), p95: pct(turns.map((t) => t.total), 95) },
  };
  console.log(`\nLoad test · ${USERS} people · ${turns.length} questions · ${(wall / 1000).toFixed(1)} s wall`);
  console.log(`answered ${ok.length}/${turns.length} · errors ${summary.errors.length} · waited for a turn ${summary.waitedForTurn} · shared answers ${summary.sharedAnswer} · peak at once ${peakActive} (waiting ${peakWaiting})`);
  console.log(`first table p50 ${summary.firstContentMs.p50} ms / p95 ${summary.firstContentMs.p95} ms · first words p50 ${summary.firstTokenMs.p50} ms / p95 ${summary.firstTokenMs.p95} ms · whole answer p50 ${summary.totalMs.p50} ms / p95 ${summary.totalMs.p95} ms`);
  for (const e of summary.errors) console.log(`  error ${e}`);
  const dir = join(process.cwd(), "handover", "evals", "chat-v1", "runs");
  if (existsSync(join(process.cwd(), "handover"))) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${summary.at.replace(/[:.]/g, "-")}-load-${USERS}users.json`);
    writeFileSync(file, JSON.stringify({ ...summary, turns }, null, 2));
    console.log(`Saved ${file}`);
  }
  process.exit(summary.errors.length || ok.length < turns.length ? 1 : 0);
})();
