import "server-only";
import { withClient } from "@/lib/db/client";
import { withClause, type EntityName } from "./semantic-model";

/**
 * "Ask the pool" — runs every query of one question in ONE round trip, in ONE snapshot, READ ONLY.
 *
 * All queries become sub-selects of a single SELECT (json_build_object of json_agg), so they share one
 * snapshot (numbers inside one answer never disagree) and cost one network round trip to Seoul instead
 * of one per query (+ BEGIN/COMMIT). The batch is sent with the simple query protocol on a dedicated
 * pooled client:  BEGIN READ ONLY; SET LOCAL statement_timeout; SELECT …; COMMIT
 * — SET LOCAL only (never a session SET on the 6543 transaction pooler). Values are SQL literals
 * escaped by the DSL compiler; free SQL has passed the parser guard. Each result is capped at
 * ROW_CAP rows (the extra row tells the caller it was truncated).
 */

export interface BatchItem {
  id: string;
  sql: string;
  entities: EntityName[];
  /** Lists: one row {n, people} = everything that matches, beyond the list's own limit. */
  countSql?: string;
  /** Grouped results: one row with the same measures over everything (different people counted once). */
  overallSql?: string;
}

export interface BatchResult {
  rows: Record<string, unknown>[];
  truncated: boolean;
  /** Everything that matches (lists only). */
  all?: { n: number; people: number | null };
  overall?: Record<string, number>;
}

export const ROW_CAP = 500;
const STATEMENT_TIMEOUT_MS = 6000;
/** The default (2 MB) made every document search spill ~11 MB to disk, the slowest part of the small instance. */
const WORK_MEM = "24MB";

export class QueryFailed extends Error {
  constructor(
    message: string,
    readonly pgCode?: string,
  ) {
    super(message);
  }
}

export function buildBatch(items: BatchItem[]): string {
  const used = new Set<EntityName>();
  for (const it of items) for (const e of it.entities) used.add(e);
  const parts = items.map(
    (it) =>
      `'${it.id.replace(/[^A-Za-z0-9_]/g, "")}', (select coalesce(json_agg(t), '[]'::json) from (select * from (${it.sql}) q limit ${ROW_CAP + 1}) t)`,
  );
  for (const it of items) if (it.countSql) parts.push(`'${it.id.replace(/[^A-Za-z0-9_]/g, "")}_all', (select row_to_json(c) from (${it.countSql}) c)`);
  for (const it of items) if (it.overallSql) parts.push(`'${it.id.replace(/[^A-Za-z0-9_]/g, "")}_sum', (select row_to_json(c) from (${it.overallSql}) c)`);
  return `${withClause(used)}\nselect json_build_object(${parts.join(", ")}) as r`;
}

export async function runBatch(items: BatchItem[]): Promise<Record<string, BatchResult>> {
  if (!items.length) return {};
  const select = buildBatch(items);
  const text = `begin transaction read only; set local statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'; set local work_mem = '${WORK_MEM}'; ${select}; commit;`;
  return withClient(async (client) => {
    try {
      // Simple protocol (no parameters) → several statements in one message → one round trip.
      const res = (await client.query(text)) as unknown as Array<{ command: string; rows: Array<{ r: Record<string, unknown[]> }> }>;
      const sel = (Array.isArray(res) ? res : [res]).find((r) => r.command === "SELECT");
      const obj = sel?.rows?.[0]?.r ?? {};
      const out: Record<string, BatchResult> = {};
      for (const it of items) {
        const rows = (obj[it.id] as Record<string, unknown>[] | undefined) ?? [];
        const all = obj[`${it.id}_all`] as unknown as { n: number; people: number | null } | undefined;
        const sum = obj[`${it.id}_sum`] as unknown as Record<string, unknown> | undefined;
        const overall = sum ? Object.fromEntries(Object.entries(sum).filter(([, v]) => v !== null && Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)])) : undefined;
        out[it.id] = { overall, rows: rows.slice(0, ROW_CAP), truncated: rows.length > ROW_CAP, all: all ? { n: Number(all.n), people: all.people === null ? null : Number(all.people) } : undefined };
      }
      return out;
    } catch (err) {
      await client.query("rollback").catch(() => {});
      const e = err as { message?: string; code?: string };
      throw new QueryFailed(String(e.message ?? err).slice(0, 300), e.code);
    }
  });
}

/** Runs each item alone (used when a batch fails, to find and drop the bad query). */
export async function runEach(items: BatchItem[]): Promise<Record<string, BatchResult | { error: string }>> {
  const out: Record<string, BatchResult | { error: string }> = {};
  await Promise.all(
    items.map(async (it) => {
      try {
        out[it.id] = (await runBatch([it]))[it.id];
      } catch (err) {
        out[it.id] = { error: (err as Error).message };
      }
    }),
  );
  return out;
}
