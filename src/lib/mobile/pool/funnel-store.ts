import "server-only";
import { query, transaction } from "@/lib/db/client";
import type { SheetJob } from "@/lib/mobile/pool/applications";
import { buildApplicantCounts, buildFunnelTabs, type ApplicantCounts, type FunnelTab, type SourceIndex, sourceIndex } from "@/lib/mobile/pool/funnel";
import type { SheetTab } from "@/lib/mobile/pool/shares";

/**
 * Hiring funnels (PSM 1.19.0, migration 028) — storage. The hourly company-sheet run (shares-sync.ts)
 * hands every sheet it reads to a recorder, which counts it (funnel.ts) and replaces that sheet's rows
 * in app.drive_funnels (company sheets) or app.job_applicant_counts (internal sheets) in one
 * transaction. COUNTS ONLY: no phone, email, name or row of anyone is written.
 *
 * Before migration 028 the tables don't exist: funnelRecorder() returns null and nothing is counted
 * (the sync carries on as before). Checked at most every 5 minutes; once present it stays present.
 * A recorder never throws: a sheet that can't be counted keeps its previous counts.
 */

const DRIVE_COLUMNS = ["sheet_id", "tab", "gid", "position", "role", "kind", "rounds", "counts", "rows_seen", "computed_at"] as const;
const APPLICANT_COLUMNS = ["sheet_id", "tab", "job_id", "counts", "rows_seen", "computed_at"] as const;
const RECHECK_MS = 5 * 60_000;

const g = globalThis as unknown as { __funnelSchema?: { at: number; ok: boolean } };
const short = (err: unknown) => (err instanceof Error ? err.message.replace(/\s+/g, " ").slice(0, 200) : String(err).slice(0, 200));

/** app.drive_funnels and app.job_applicant_counts exist with every column this code writes. */
export async function funnelSchemaReady(): Promise<boolean> {
  const hit = g.__funnelSchema;
  if (hit && (hit.ok || Date.now() - hit.at < RECHECK_MS)) return hit.ok;
  try {
    const rows = await query<{ n: number }>(
      `select count(*)::int as n from information_schema.columns
        where table_schema = 'app'
          and ((table_name = 'drive_funnels' and column_name = any($1::text[]))
            or (table_name = 'job_applicant_counts' and column_name = any($2::text[])))`,
      [DRIVE_COLUMNS, APPLICANT_COLUMNS],
    );
    const ok = Number(rows[0]?.n ?? 0) === DRIVE_COLUMNS.length + APPLICANT_COLUMNS.length;
    g.__funnelSchema = { at: Date.now(), ok };
    return ok;
  } catch {
    // The database is unreachable: everything else fails too; don't remember the answer.
    return false;
  }
}

/** Postgres "undefined table" (a placement table missing in a test database). */
const missingTable = (err: unknown) => (err as { code?: string } | null)?.code === "42P01";

/**
 * Who we know, for classifying (funnel.ts SourceIndex): the Academy assessed pool, people with Academy
 * marks, Edge 2.0 and Edge 1.0 records. Held in memory for one run only.
 */
export async function loadSourceIndex(): Promise<SourceIndex> {
  const optional = <T>(p: Promise<T[]>) =>
    p.catch((err) => {
      if (missingTable(err)) return [] as T[];
      throw err;
    });
  type Pair = { p1: string | null; p2: string | null; u1: string | null; u2: string | null };
  const [pool, marks, edge2, edge1] = await Promise.all([
    query<{ uid: string; phone: string | null; email: string | null }>("select uid, phone, email from app.pool_candidates where removed_at is null"),
    optional(
      query<{ phone: string | null; user_id: string | null }>(
        `select c.phone, c.user_id from placement.candidates c
          where exists (select 1 from placement.assessment_scores s where s.candidate_id = c.id)
             or exists (select 1 from placement.academy_records a where a.candidate_id = c.id)`,
      ),
    ),
    optional(query<Pair>("select r.phone as p1, c.phone as p2, r.user_id as u1, c.user_id as u2 from placement.edge2_records r join placement.candidates c on c.id = r.candidate_id")),
    optional(query<Pair>("select r.phone as p1, c.phone as p2, r.user_id as u1, c.user_id as u2 from placement.edge1_records r join placement.candidates c on c.id = r.candidate_id")),
  ]);
  const both = (rows: Pair[]) => rows.flatMap((r) => [{ phone: r.p1, userId: r.u1 }, { phone: r.p2, userId: r.u2 }]);
  return sourceIndex({
    pool,
    marks: marks.map((m) => ({ phone: m.phone, userId: m.user_id })),
    edge2: both(edge2),
    edge1: both(edge1),
  });
}

/** Replaces one company sheet's tabs (delete + insert, one transaction). */
export async function saveCompanyFunnel(sheetId: string, tabs: FunnelTab[]): Promise<void> {
  await transaction(async (tx) => {
    await tx.query("delete from app.drive_funnels where sheet_id = $1", [sheetId]);
    if (!tabs.length) return;
    await tx.query(
      `insert into app.drive_funnels (sheet_id, tab, gid, position, role, kind, rounds, counts, rows_seen, computed_at)
       select $1, x.tab, x.gid, x.position, x.role, x.kind, x.rounds, x.counts, x.rows_seen, now()
         from jsonb_to_recordset($2::jsonb) as x(tab text, gid integer, position integer, role text, kind text, rounds jsonb, counts jsonb, rows_seen integer)
       on conflict (sheet_id, tab) do nothing`,
      [
        sheetId,
        JSON.stringify(
          tabs.map((t, i) => ({ tab: t.tab.slice(0, 200), gid: t.gid, position: i, role: t.role.slice(0, 200), kind: t.kind, rounds: t.rounds, counts: t.counts, rows_seen: t.rowsSeen })),
        ),
      ],
    );
  });
}

/** Replaces one internal sheet's applicant counts (delete + insert, one transaction). */
export async function saveApplicantCounts(sheetId: string, rows: ApplicantCounts[]): Promise<void> {
  await transaction(async (tx) => {
    await tx.query("delete from app.job_applicant_counts where sheet_id = $1", [sheetId]);
    if (!rows.length) return;
    await tx.query(
      `insert into app.job_applicant_counts (sheet_id, tab, job_id, counts, rows_seen, computed_at)
       select $1, x.tab, x.job_id, x.counts, x.rows_seen, now()
         from jsonb_to_recordset($2::jsonb) as x(tab text, job_id text, counts jsonb, rows_seen integer)
       on conflict (sheet_id, tab, job_id) do nothing`,
      [sheetId, JSON.stringify(rows.map((r) => ({ tab: r.tab.slice(0, 200), job_id: r.jobId.slice(0, 80), counts: r.counts, rows_seen: r.rowsSeen })))],
    );
  });
}

export interface FunnelRecorder {
  /** A company sheet just read (the tabs readSheet returned). */
  companySheet(sheet: { sheetId: string; roles: string[] }, tabs: SheetTab[]): Promise<void>;
  /** An internal sheet just read (the tabs readInternalSheet returned). */
  internalSheet(sheet: { sheetId: string; jobIds: string[]; jobs: SheetJob[] }, tabs: SheetTab[]): Promise<void>;
}

/**
 * The run's recorder, or null before migration 028. The source index is loaded once, on the first
 * sheet; when it can't be loaded nothing is counted this run (a sheet counted without it would read
 * as "source unknown").
 */
export async function funnelRecorder(): Promise<FunnelRecorder | null> {
  if (!(await funnelSchemaReady())) return null;
  let index: Promise<SourceIndex | null> | null = null;
  const idx = () =>
    (index ??= loadSourceIndex().catch((err) => {
      console.warn("[funnel] source index not loaded (nothing counted this run):", short(err));
      return null;
    }));
  let warned = 0;
  const guard = async (what: string, work: (i: SourceIndex) => Promise<void>) => {
    try {
      const i = await idx();
      if (i) await work(i);
    } catch (err) {
      if (warned++ < 3) console.warn(`[funnel] ${what} not counted:`, short(err));
    }
  };
  return {
    companySheet: (sheet, tabs) => guard("company sheet", (i) => saveCompanyFunnel(sheet.sheetId, buildFunnelTabs(sheet, tabs, i))),
    internalSheet: (sheet, tabs) => guard("internal sheet", (i) => saveApplicantCounts(sheet.sheetId, buildApplicantCounts(sheet, tabs, i))),
  };
}
