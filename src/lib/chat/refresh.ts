import "server-only";
import { query, transaction } from "@/lib/db/client";
import { checkedLinks, docSources, emptyStats, ingestDoc, ingestResumeLink, linksToRecheck, resumeLinks, type IngestStats } from "./ingest";

/**
 * "Ask the pool" — keeps the document search current (Step 4). Every 10 minutes, from the server's ticker and whenever
 * the chat is used (so it also works on a computer where the ticker is off):
 *
 *  1. feedback docs / RSA notes that changed since we read them;
 *  2. resume links not read yet, newest first (a link that failed for a passing reason waits 6 hours);
 *  3. Google links read more than a day ago, a few per run: a resume can be replaced behind the same link
 *     (a link we could not open is tried again after 3 days, someone may have shared it by then);
 *  4. clean-up: a document no link points to any more (its resume was replaced) and the documents of people who left
 *     the pool a week ago are deleted, so an old resume is never quoted.
 *
 * One run at a time over all servers: the row MARK in app.sync_marks is claimed for 10 minutes, and a run stops taking
 * new work after 4. It waits while a screening runs (free plan: one CPU). Never throws.
 */

export const MARK = "chat:docs";
export const DONE_MARK = "chat:docs:done";
const EVERY_MIN = 10;
const BUDGET_MS = 4 * 60_000;
const NEW_PER_RUN = 20;
const RECHECK_PER_RUN = 8;
/** More than this many documents to delete at once means something upstream broke (an empty sheet read): delete nothing. */
const MAX_DELETE = 60;

export interface RefreshResult {
  at: string;
  ms: number;
  docs: number;
  newLinks: number;
  waiting: number;
  rechecked: number;
  replaced: number;
  deleted: number;
  failed: number;
  error?: string;
}

const g = globalThis as unknown as { __chatRefresh?: { running: boolean; askedAt: number; last?: RefreshResult } };
const state = () => (g.__chatRefresh ??= { running: false, askedAt: 0 });

export const lastRefresh = () => state().last;

/** Takes the turn for the next 10 minutes; false when another run (or server) has it. */
async function claim(): Promise<boolean> {
  const rows = await query(
    `insert into app.sync_marks (name, at) values ($1, now())
     on conflict (name) do update set at = now() where app.sync_marks.at < now() - make_interval(mins => $2) returning name`,
    [MARK, EVERY_MIN],
  );
  return rows.length > 0;
}

/** Which documents may go. Pure, so the guard is tested. */
export function deletable(ids: string[], total: number): string[] {
  if (ids.length > MAX_DELETE || ids.length > Math.max(5, total * 0.1)) return [];
  return ids;
}

async function cleanUp(): Promise<number> {
  const rows = await query<{ id: string; total: number }>(
    `select d.id, (select count(*)::int from chat.documents) as total from chat.documents d
      where (d.updated_at < now() - interval '1 hour' and not exists (select 1 from chat.links l where l.document_id = d.id))
         or (d.uid is not null and not exists (select 1 from app.pool_candidates p where p.uid = d.uid and (p.removed_at is null or p.removed_at > now() - interval '7 days')))`,
  );
  if (!rows.length) return 0;
  const ids = deletable(rows.map((r) => r.id), rows[0].total);
  if (!ids.length) {
    console.warn(`[chat-docs] ${rows.length} of ${rows[0].total} documents look deletable at once: nothing deleted, please check the pool sync`);
    return 0;
  }
  return transaction(async (tx) => {
    await tx.query(`delete from chat.links where document_id = any($1::bigint[])`, [ids]);
    await tx.query(`delete from chat.documents where id = any($1::bigint[])`, [ids]);
    return ids.length;
  });
}

/** One refresh now (the caller has the turn). */
export async function refreshDocs(opts: { budgetMs?: number; newPerRun?: number; recheckPerRun?: number } = {}): Promise<RefreshResult> {
  const t0 = Date.now();
  const until = t0 + (opts.budgetMs ?? BUDGET_MS);
  const stats: IngestStats = emptyStats();
  const r: RefreshResult = { at: new Date(t0).toISOString(), ms: 0, docs: 0, newLinks: 0, waiting: 0, rechecked: 0, replaced: 0, deleted: 0, failed: 0 };

  for (const d of await docSources(true)) {
    if (Date.now() > until) break;
    await ingestDoc(d, stats);
    r.docs++;
  }
  const seen = await checkedLinks(false, true);
  const queue = (await resumeLinks()).filter((l) => !seen.has(`${l.kind}|${l.url}`));
  for (const l of queue.slice(0, opts.newPerRun ?? NEW_PER_RUN)) {
    if (Date.now() > until) break;
    await ingestResumeLink(l, stats);
    r.newLinks++;
  }
  r.waiting = queue.length - r.newLinks;
  for (const l of await linksToRecheck(opts.recheckPerRun ?? RECHECK_PER_RUN)) {
    if (Date.now() > until) break;
    const before = stats.documents;
    await ingestResumeLink(l, stats, true);
    r.rechecked++;
    r.replaced += stats.documents - before;
  }
  r.deleted = await cleanUp();
  r.failed = stats.failed + stats.embedFailed;
  await query(`insert into app.sync_marks (name, at) values ($1, now()) on conflict (name) do update set at = now()`, [DONE_MARK]);
  r.ms = Date.now() - t0;
  return r;
}

/** Runs a refresh in this process when one is due. Cheap to call often; resolves when the run (if any) is over. */
export async function refreshDocsIfDue(): Promise<void> {
  if (process.env.CHAT_DOCS_REFRESH === "off") return;
  const s = state();
  if (s.running || Date.now() - s.askedAt < 60_000) return;
  s.askedAt = Date.now();
  s.running = true;
  const t0 = Date.now();
  try {
    const [busy] = await query<{ n: number }>("select count(*)::int as n from automation.jobs where status = 'processing'");
    if ((busy?.n ?? 0) > 0 || !(await claim())) return;
    s.last = await refreshDocs();
    const { docs, newLinks, waiting, replaced, deleted, failed, ms } = s.last;
    if (docs + newLinks + replaced + deleted) console.log(`[chat-docs] ${newLinks} new links, ${docs} docs, ${replaced} replaced, ${deleted} deleted, ${failed} failed, ${waiting} waiting · ${Math.round(ms / 1000)} s`);
  } catch (err) {
    const m = err instanceof Error ? err.message.slice(0, 200) : String(err);
    if (/relation "(chat\.\w+|app\.sync_marks|automation\.jobs)" does not exist/.test(m)) return; // before migration 030
    s.last = { at: new Date(t0).toISOString(), ms: Date.now() - t0, docs: 0, newLinks: 0, waiting: 0, rechecked: 0, replaced: 0, deleted: 0, failed: 0, error: m };
    console.warn("[chat-docs] refresh failed:", m);
  } finally {
    s.running = false;
  }
}
