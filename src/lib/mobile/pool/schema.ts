import "server-only";
import { query } from "@/lib/db/client";

/**
 * Whether migration 020 (Academy shares, all assessed rows, 1.10.0 notifications) is applied. Code
 * deployed before the migration keeps the 1.9 behaviour: the pool keeps only mentored rows, and the
 * shares sync, interview pushes and digest stay off. Checked at most every 5 minutes; once present
 * it stays present.
 */

const g = globalThis as unknown as { __academySchema?: { at: number; ok: boolean } };
const RECHECK_MS = 5 * 60_000;

export async function academySchemaReady(): Promise<boolean> {
  const hit = g.__academySchema;
  if (hit && (hit.ok || Date.now() - hit.at < RECHECK_MS)) return hit.ok;
  const rows = await query<{ ok: boolean }>(
    "select (to_regclass('app.company_shares') is not null and to_regclass('app.sync_marks') is not null and to_regclass('app.pool_interview_marks') is not null) as ok",
  );
  const ok = Boolean(rows[0]?.ok);
  g.__academySchema = { at: Date.now(), ok };
  return ok;
}

const gc = globalThis as unknown as { __companiesSchema?: { at: number; ok: boolean } };

/**
 * Whether migration 022 (requirements, HubSpot deals, tentative starts, company_shares.status) is
 * applied. Until it is, Companies answers 503 not_ready and the sync keeps the 1.11 behaviour.
 */
export async function companiesSchemaReady(): Promise<boolean> {
  const hit = gc.__companiesSchema;
  if (hit && (hit.ok || Date.now() - hit.at < RECHECK_MS)) return hit.ok;
  const rows = await query<{ ok: boolean }>(
    `select (to_regclass('app.crp_requirements') is not null and to_regclass('app.hubspot_deals') is not null
             and to_regclass('app.requirement_starts') is not null
             and exists (select 1 from information_schema.columns where table_schema = 'app' and table_name = 'company_shares' and column_name = 'status')) as ok`,
  );
  const ok = Boolean(rows[0]?.ok);
  gc.__companiesSchema = { at: Date.now(), ok };
  return ok;
}

const gf = globalThis as unknown as { __feedbackSchema?: { at: number; ok: boolean } };

/**
 * Whether migration 023 (internal sheets, applications, company_shares.resume_url, candidate feedback
 * documents) is applied. Until it is, the applications sync stays off and feedback documents answer
 * 503 not_ready.
 */
export async function feedbackSchemaReady(): Promise<boolean> {
  const hit = gf.__feedbackSchema;
  if (hit && (hit.ok || Date.now() - hit.at < RECHECK_MS)) return hit.ok;
  const rows = await query<{ ok: boolean }>(
    `select (to_regclass('app.internal_sheets') is not null and to_regclass('app.job_applications') is not null
             and to_regclass('app.candidate_feedback_docs') is not null and to_regclass('app.candidate_feedback_runs') is not null
             and exists (select 1 from information_schema.columns where table_schema = 'app' and table_name = 'company_shares' and column_name = 'resume_url')
             and to_regclass('app.application_reviews') is not null and to_regclass('app.job_comparisons') is not null
             and exists (select 1 from information_schema.columns where table_schema = 'app' and table_name = 'crp_requirements' and column_name = 'internal_sheet_id')
             and exists (select 1 from information_schema.columns where table_schema = 'app' and table_name = 'crp_requirements' and column_name = 'id_month')) as ok`,
  );
  const ok = Boolean(rows[0]?.ok);
  gf.__feedbackSchema = { at: Date.now(), ok };
  return ok;
}

/** "relation app.company_shares does not exist" and the like: the migration isn't applied (yet). */
export const isMissingSchema = (err: unknown) => /relation "app\.(company_\w+|sync_marks|pool_interview_marks)" does not exist/.test(err instanceof Error ? err.message : String(err));

/**
 * How stale a listed_at / last_seen_at stamp may get before an hourly read that changed nothing
 * rewrites the row just to move it (company_sheets, crp_requirements, company_shares, internal_sheets,
 * job_applications). Every reader of these stamps works in days: "unreadable" sheets listed in the
 * last 3 days, retention after 400 days, HubSpot / suggestions windows of 45+ days; removal is found
 * by comparing reads, never by these stamps. Rows whose facts changed are written at once, as before.
 */
export const STAMP_REFRESH = "1 day";

/**
 * Not a first-run marker: its `at` is when the hourly sync last stored a read of the CRPs master
 * (shares-sync.ts saveRequirements; the Companies screen's "CRPs master last read").
 */
export const MASTER_READ_MARK = "crp:master-read";

/** Whether [name] has run before (its first run is a baseline: it records, it doesn't notify). */
export async function hasRunBefore(name: string): Promise<boolean> {
  if (ran.has(name)) return true;
  const yes = (await query("select 1 from app.sync_marks where name = $1", [name])).length > 0;
  if (yes) ran.add(name);
  return yes;
}

/** Records that [name] has completed its first (baseline) run. */
export async function markRun(name: string): Promise<void> {
  await query("insert into app.sync_marks (name) values ($1) on conflict (name) do nothing", [name]);
  ran.add(name);
}

const gm = globalThis as unknown as { __syncMarks?: Set<string> };
const ran = (gm.__syncMarks ??= new Set<string>());

const g17 = globalThis as unknown as { __release117Schema?: { at: number; ok: boolean } };

/**
 * Whether migration 026 (AI usage, HubSpot applications, suggestions, recording requests, company
 * WhatsApp groups) is applied. Until it is, those features answer 503 not_ready and their jobs skip.
 */
export async function release117SchemaReady(): Promise<boolean> {
  const hit = g17.__release117Schema;
  if (hit && (hit.ok || Date.now() - hit.at < RECHECK_MS)) return hit.ok;
  const rows = await query<{ ok: boolean }>(
    `select (to_regclass('app.llm_usage') is not null and to_regclass('app.hubspot_job_scans') is not null
             and to_regclass('app.hubspot_applications') is not null and to_regclass('app.suggestions') is not null
             and to_regclass('app.suggestion_checks') is not null and to_regclass('app.recording_requests') is not null
             and to_regclass('app.company_groups') is not null and to_regclass('app.company_group_members') is not null) as ok`,
  ).catch(() => [{ ok: false }]);
  const ok = Boolean(rows[0]?.ok);
  g17.__release117Schema = { at: Date.now(), ok };
  return ok;
}
