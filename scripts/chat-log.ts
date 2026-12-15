/**
 * "Ask the pool": the questions people asked in the app and what they got (chat.messages, migration 031). Read-only.
 *
 *   npx tsx scripts/chat-log.ts                 the last 40 answers
 *   npx tsx scripts/chat-log.ts --days 3        the last 3 days
 *   npx tsx scripts/chat-log.ts --bad           only 👎, failed checks, errors and "I couldn't work this one out"
 *   npx tsx scripts/chat-log.ts --replay        ask the listed questions again on this code (free keys) and print both answers
 *
 * Use it after the team says "the answers are wrong": find the question, replay it, fix the cause, add it to the golden set.
 */
import "./server-only-shim";
import { Client } from "pg";
import { loadTestEnv } from "./test-keys";

loadTestEnv();
const args = process.argv.slice(2);
const opt = (n: string, d: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] ?? d : d);
const days = Number(opt("days", "0")) || 0;
const bad = args.includes("--bad");
const replay = args.includes("--replay");

interface Row {
  id: string;
  at: string;
  question: string;
  previous_question: string | null;
  answer: string | null;
  intent: string | null;
  tools: string[];
  verified: boolean | null;
  model: string | null;
  ms_total: number | null;
  error: string | null;
  feedback: string | null;
}

async function main() {
  const c = new Client({ connectionString: process.env.DIRECT_URL || process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  let rows: Row[] = [];
  try {
    await c.query("begin read only");
    const t = await c.query("select to_regclass('chat.messages')::text as t");
    if (!t.rows[0]?.t) {
      console.log("chat.messages does not exist yet: migration 031 is not applied, so no questions are kept.");
      return;
    }
    const where = [days ? `at > now() - interval '${days} days'` : "", bad ? `(feedback = 'down' or verified = false or error is not null or answer ilike 'I couldn''t work this one out%')` : ""].filter(Boolean);
    rows = (await c.query<Row>(`select id, (at at time zone 'Asia/Kolkata')::text as at, question, previous_question, answer, intent, tools, verified, model, ms_total, error, feedback
      from chat.messages ${where.length ? `where ${where.join(" and ")}` : ""} order by at desc limit ${days ? 500 : 40}`)).rows;
    await c.query("rollback");
  } finally {
    await c.end();
  }
  if (!rows.length) return console.log("No answers logged for this filter.");
  for (const r of rows.reverse()) {
    const flags = [r.feedback === "down" ? "👎" : r.feedback === "up" ? "👍" : "", r.verified === false ? "CHECK FAILED" : "", r.error ? `ERROR ${r.error}` : ""].filter(Boolean).join(" · ");
    console.log(`\n── ${r.at.slice(0, 16)} · ${r.intent ?? "?"} · ${r.tools.join(",") || "-"} · ${r.model ?? "-"} · ${r.ms_total ?? "?"} ms${flags ? ` · ${flags}` : ""}`);
    if (r.previous_question) console.log(`   (after: ${r.previous_question})`);
    console.log(`Q: ${r.question}\nA: ${(r.answer ?? "").replace(/\n+/g, "\n   ").slice(0, 1500)}`);
  }
  if (!replay) return;
  const { ask } = await import("../src/lib/chat/engine");
  console.log("\n════════ replay on this code (free keys) ════════");
  for (const r of rows) {
    const history = r.previous_question ? [{ q: r.previous_question, a: "" }] : [];
    let a = "";
    for await (const e of ask({ question: r.question, history, noCache: true })) if (e.type === "token") a += e.text;
    console.log(`\nQ: ${r.question}\nBEFORE: ${(r.answer ?? "").slice(0, 600)}\nNOW:    ${a.replace(/\n+/g, "\n        ").slice(0, 1200)}`);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
