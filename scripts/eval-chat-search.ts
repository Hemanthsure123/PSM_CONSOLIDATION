/**
 * "Ask the pool" retrieval eval: does the document search find the right person?
 *
 *   npx tsx scripts/eval-chat-search.ts                run on the saved questions (made once, then fixed)
 *   npx tsx scripts/eval-chat-search.ts --make 40      (re)make the question set from 40 random resume projects
 *
 * Free AI keys by default; --paid uses the paid key (ask the user first).
 *
 * Known-item test: for a sample of real resume pieces, a model writes the question a recruiter would ask to find that
 * piece, WITHOUT names and in other words. The search passes when that person is in the results. Other people can have
 * done the same kind of project, so this is a lower bound on quality, good for comparing versions and catching breakage.
 *   - vector:   embedding of the question only
 *   - keywords: the planner's keywords only
 *   - hybrid:   what the chat really runs (the planner writes the search call; both lists fused)
 * The question set is made from real resumes, so it lives outside this public repo (../psm-evals/chat/search-golden.json).
 * Exit code 1 when the hybrid recall@10 is under searchRecallAt10Min in evals/chat-thresholds.json.
 */
import "./server-only-shim";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadTestEnv } from "./test-keys";

loadTestEnv();

const args = process.argv.slice(2);
const opt = (name: string, d = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? d) : d;
};
const FILE = resolve(process.env.CHAT_EVAL_DIR || "../psm-evals/chat", "search-golden.json");
const MAKE = args.includes("--make") ? Number(opt("make", "40")) || 40 : 0;

interface Q {
  uid: string;
  q: string;
}

async function pool<T, R>(list: T[], width: number, work: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await work(list[i]);
      }
    }),
  );
  return out;
}

async function make(n: number): Promise<Q[]> {
  const { query } = await import("../src/lib/db/client");
  const { geminiGenerateJson } = await import("../src/lib/gemini-keys");
  const { withLlmContext } = await import("../src/lib/llm/context");
  // one project / experience piece per person, people in a fixed pseudo-random order
  const rows = await query<{ uid: string; text: string }>(
    `select uid, text from (
       select distinct on (d.uid) d.uid, c.text from chat.chunks c join chat.documents d on d.id = c.document_id
        join app.pool_candidates p on p.uid = d.uid and p.removed_at is null
        where d.kind = 'resume' and c.section ~ 'project|experience|intern' and length(c.text) > 500 order by d.uid, md5(c.id::text)
     ) x order by md5(uid || 'search-eval') limit $1`,
    [n],
  );
  const made = await pool(rows, 4, async (r) => {
    const raw = await withLlmContext({ feature: "chat-eval-judge", automation: true }, () =>
      geminiGenerateJson(`RESUME PIECE\n${r.text}`, {
        systemInstruction: `A placement teammate wants to find the person who did the most distinctive project or work in this resume piece.
Write the question they would type into a chat ("who has built …", "anyone who worked on …"). Describe WHAT it does and, at most, one
technology. Use your own words: no product names, no company names, no person names, no copied phrases. One sentence, under 25 words.
Return ONLY JSON: {"q":"…"}`,
        models: ["gemini-3-flash-preview", "gemini-3.1-flash-lite"],
        temperature: 0,
        seed: 3,
        thinking: "minimal",
        maxOutputTokens: 200,
        timeoutMs: 30_000,
        feature: "chat-eval-judge",
        preferKeys: "paid",
      }),
    );
    try {
      const q = String((JSON.parse(raw ?? "{}") as { q?: string }).q ?? "").trim();
      return q ? { uid: r.uid, q } : null;
    } catch {
      return null;
    }
  });
  const set = made.filter((x): x is Q => !!x);
  writeFileSync(FILE, JSON.stringify({ note: "Known-item retrieval questions (made by scripts/eval-chat-search.ts --make). Private: made from real resumes.", made: new Date().toISOString(), items: set }, null, 2));
  console.log(`made ${set.length} questions → ${FILE}`);
  return set;
}

async function main() {
  const { getDataContext } = await import("../src/lib/chat/context");
  const { plan } = await import("../src/lib/chat/planner");
  const { searchSql } = await import("../src/lib/chat/search");
  const { runBatch } = await import("../src/lib/chat/executor");
  const { embedQueryText, geminiEmbed } = await import("../src/lib/gemini-keys");
  const { withLlmContext } = await import("../src/lib/llm/context");

  const items: Q[] = MAKE || !existsSync(FILE) ? await make(MAKE || 40) : (JSON.parse(readFileSync(FILE, "utf8")) as { items: Q[] }).items;
  const ctx = await getDataContext();
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

  const rankOf = async (sql: string, uid: string) => {
    const r = await runBatch([{ id: "s", sql, entities: [] }]);
    return r.s.rows.findIndex((x) => x.uid === uid) + 1; // 0 = not found
  };
  const res = await withLlmContext({ feature: "chat-eval-judge", automation: true }, () =>
    pool(items, 3, async (it) => {
      const p = await plan(ctx, { question: it.q, todayIst: today, history: [], resolved: { people: [], ambiguous: [], companies: [] } }, "paid").catch(() => null);
      const call = p?.plan.calls.find((c) => c.tool === "search");
      const [qv, pv] = (await geminiEmbed([it.q, call?.query || it.q].map(embedQueryText), "chat-eval-judge")) ?? [];
      if (!qv || !pv) throw new Error("no embedding (keys busy?)");
      const vector = await rankOf(searchSql({ query: it.q, limit: 30 }, qv).sql, it.uid);
      const keywords = call?.keywords?.length ? await rankOf(searchSql({ query: it.q, keywords: call.keywords, limit: 30 }, null).sql, it.uid) : 0;
      const hybrid = call ? await rankOf(searchSql({ query: call.query || it.q, keywords: call.keywords, docType: call.doc_type, limit: 30 }, pv).sql, it.uid) : 0;
      console.log(`${String(vector || "-").padStart(3)} ${String(keywords || "-").padStart(3)} ${String(hybrid || "-").padStart(3)}  ${call ? "" : "[planner did not search] "}${it.q.slice(0, 110)}`);
      return { vector, keywords, hybrid, searched: !!call };
    }),
  );

  const at = (k: "vector" | "keywords" | "hybrid", n: number) => res.filter((r) => r[k] > 0 && r[k] <= n).length / res.length;
  const mrr = (k: "vector" | "keywords" | "hybrid") => res.reduce((s, r) => s + (r[k] ? 1 / r[k] : 0), 0) / res.length;
  console.log(`\n${items.length} questions (columns above: rank by vector, keywords, hybrid)\n`);
  console.log("             recall@5  recall@10  recall@30   MRR");
  for (const k of ["vector", "keywords", "hybrid"] as const) {
    console.log(`${k.padEnd(10)} ${(100 * at(k, 5)).toFixed(0).padStart(8)}% ${(100 * at(k, 10)).toFixed(0).padStart(9)}% ${(100 * at(k, 30)).toFixed(0).padStart(9)}% ${mrr(k).toFixed(2).padStart(7)}`);
  }
  console.log(`planner chose the document search: ${res.filter((r) => r.searched).length}/${res.length}`);
  const min = Number((JSON.parse(readFileSync("evals/chat-thresholds.json", "utf8")) as { searchRecallAt10Min?: number }).searchRecallAt10Min ?? 0);
  const ok = at("hybrid", 10) >= min;
  console.log(`\n${ok ? "✓" : "✗"} searchRecallAt10: ${(100 * at("hybrid", 10)).toFixed(0)}% ≥ ${100 * min}%`);
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
