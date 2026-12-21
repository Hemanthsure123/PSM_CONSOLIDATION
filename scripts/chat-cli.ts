/**
 * "Ask the pool" in the terminal: streams the answer and prints what happened per stage.
 *
 *   npx tsx scripts/chat-cli.ts "How many people were hired in November 2026?"
 *   npx tsx scripts/chat-cli.ts                       interactive (follow-ups keep context; empty line quits)
 *   npx tsx scripts/chat-cli.ts --evidence "..."      also print the evidence tables (first 8 rows)
 *   npx tsx scripts/chat-cli.ts --no-cache "..."      skip the answer cache
 *   npx tsx scripts/chat-cli.ts --paid "..."          use the paid key (free keys by default; ask the user first)
 *
 * Reads the database read-only (BEGIN READ ONLY). Model calls are metered like the app's (feature "chat").
 */
import "./server-only-shim";
import { createInterface } from "node:readline/promises";
import { loadTestEnv } from "./test-keys";

loadTestEnv();

const args = process.argv.slice(2);
const showEvidence = args.includes("--evidence");
const noCache = args.includes("--no-cache");
const questions = args.filter((a) => !a.startsWith("--"));

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

async function main() {
  const { ask } = await import("../src/lib/chat/engine");
  const { flushLlmUsage } = await import("../src/lib/llm/usage");
  type ChatState = import("../src/lib/chat/engine").ChatState;
  const history: Array<{ q: string; a: string }> = [];
  let state: ChatState | undefined;

  const one = async (q: string) => {
    console.log(`\n${bold("Q:")} ${q}`);
    let answer = "";
    let printedA = false;
    for await (const e of ask({ question: q, history, state, noCache })) {
      if (e.type === "status") console.log(dim(`  … ${e.text}`));
      else if (e.type === "plan") {
        const p = e.plan;
        console.log(dim(`  plan: ${p.intent}${p.fastPath ? " (fast path)" : ""}${p.standalone ? ` · "${p.standalone}"` : ""}`));
        for (const c of p.calls) console.log(dim(`    ${c.id} ${c.tool}: ${c.title} — ${c.describe}`));
        for (const w of p.warnings) console.log(`  \x1b[33m! ${w}\x1b[0m`);
      } else if (e.type === "evidence") {
        for (const b of e.blocks) {
          console.log(dim(`  [${b.id}] ${b.title}: ${b.error ? `FAILED ${b.error}` : `${b.total}${b.truncated ? "+" : ""} rows`}`));
          if (showEvidence && b.rows.length) {
            console.log(dim(`      ${b.columns.join(" | ")}`));
            for (const r of b.rows.slice(0, 8)) console.log(dim(`      ${b.columns.map((c) => String(r[c] ?? "")).join(" | ").slice(0, 200)}`));
          }
        }
      } else if (e.type === "clarify") console.log(`  ? ${e.question}  [${e.options.join(" / ")}]`);
      else if (e.type === "token") {
        if (!printedA) {
          process.stdout.write(`${bold("A:")} `);
          printedA = true;
        }
        process.stdout.write(e.text);
        answer += e.text;
      } else if (e.type === "replace") {
        console.log(`\n  \x1b[33m↻ rewritten after the check (${(e.problems ?? []).join("; ")}):\x1b[0m\n${e.text}`);
        answer = e.text;
      } else if (e.type === "verification") {
        const v = e.verification;
        console.log(
          `\n  ${v.ok ? "\x1b[32m✓ verified\x1b[0m" : "\x1b[31m✗ unverified\x1b[0m"} · ${v.numbersChecked} numbers checked · citations ${v.citations.join(",") || "none"}` +
            (v.unsupported.length ? ` · unsupported: ${v.unsupported.join(", ")}` : "") +
            (v.badCitations.length ? ` · bad citations: ${v.badCitations.join(", ")}` : "") +
            (v.misbound.length ? ` · misbound: ${v.misbound.join("; ")}` : "") +
            (v.uncitedNumberSentences ? ` · ${v.uncitedNumberSentences} uncited number sentence(s)` : ""),
        );
      } else if (e.type === "done") {
        const t = e.trace;
        const order = ["context", "resolve", "plan", "repair", "compile", "db", "firstContent", "answerTtft", "firstToken", "answer", "verify", "rewrite", "total"];
        const parts = order.filter((k) => typeof t.ms[k] === "number").map((k) => `${k} ${t.ms[k]}`);
        console.log(dim(`\n  ${e.cached ? "CACHED · " : ""}ms: ${parts.join(" · ")} · ${t.calls} blocks · ${t.rows} rows · $${t.costUsd.toFixed(5)}${t.model ? ` · ${t.model}` : ""}`));
        state = e.state;
      } else if (e.type === "error") console.log(`\n  \x1b[31mERROR: ${e.message}\x1b[0m`);
    }
    history.push({ q, a: answer });
  };

  if (questions.length) {
    for (const q of questions) await one(q);
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    while (true) {
      const q = (await rl.question("\n> ")).trim();
      if (!q) break;
      await one(q);
    }
    rl.close();
  }
  await flushLlmUsage().catch(() => {});
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
