/**
 * "Ask the pool" — fills the document search tables (migration 030) from resumes, RSA notes and feedback docs.
 *
 *   npx tsx scripts/chat-ingest.ts                 all new links + docs (safe to re-run: read links are skipped)
 *   npx tsx scripts/chat-ingest.ts --limit 50      at most 50 resume links this run
 *   npx tsx scripts/chat-ingest.ts --docs-only     only RSA + feedback docs
 *   npx tsx scripts/chat-ingest.ts --recheck       also retry links that failed for good before
 *   npx tsx scripts/chat-ingest.ts --rebuild       re-chunk + re-embed documents of an older pipeline version (no download)
 *   npx tsx scripts/chat-ingest.ts --concurrency 4
 *
 * Embeddings use the paid Gemini key (candidate text; free keys only as overflow), metered as "chat-embed".
 */
import "./server-only-shim";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env from the environment */
}

const args = process.argv.slice(2);
const opt = (name: string, d = "") => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? d) : d;
};

async function main() {
  const { resumeLinks, docSources, ingestResumeLink, ingestDoc, checkedLinks, emptyStats, outdatedDocuments, rebuildDocument } = await import("../src/lib/chat/ingest");
  const { flushLlmUsage } = await import("../src/lib/llm/usage").catch(() => ({ flushLlmUsage: undefined as undefined | (() => Promise<void>) }));
  const limit = Number(opt("limit", "0")) || Infinity;
  const concurrency = Math.max(1, Number(opt("concurrency", "4")) || 4);
  const t0 = Date.now();
  const stats = emptyStats();

  if (args.includes("--rebuild")) {
    const ids = await outdatedDocuments();
    console.log(`rebuilding ${ids.length} documents`);
    let next = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < ids.length) {
          await rebuildDocument(ids[next++], stats);
          if (next % 100 === 0) console.log(`  ${next}/${ids.length} · ${stats.chunks} chunks · ${Math.round((Date.now() - t0) / 1000)} s`);
        }
      }),
    );
    console.log(JSON.stringify({ rebuilt: stats.documents, failed: stats.failed, embedFailed: stats.embedFailed, chunks: stats.chunks, seconds: Math.round((Date.now() - t0) / 1000) }));
    await flushLlmUsage?.().catch(() => {});
    process.exit(stats.failed + stats.embedFailed ? 1 : 0);
  }

  const docs = await docSources();
  for (const d of docs) await ingestDoc(d, stats);
  console.log(`docs: ${docs.length} (${stats.documents} new, ${stats.reused} unchanged)`);

  if (!args.includes("--docs-only")) {
    const seen = await checkedLinks(args.includes("--recheck"));
    const all = await resumeLinks();
    const pending = all.filter((l) => !seen.has(`${l.kind}|${l.url}`));
    const todo = pending.slice(0, limit);
    console.log(`resume links: ${all.length} known, ${all.length - pending.length} already read, ${todo.length} of ${pending.length} pending to read now`);
    let next = 0;
    let done = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < todo.length) {
          const l = todo[next++];
          await ingestResumeLink(l, stats);
          if (++done % 25 === 0) console.log(`  ${done}/${todo.length} · ${stats.read} read · ${stats.failed} failed · ${stats.chunks} chunks · ${Math.round((Date.now() - t0) / 1000)} s`);
        }
      }),
    );
  }
  console.log(JSON.stringify({ ...stats, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2));
  await flushLlmUsage?.().catch(() => {});
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
