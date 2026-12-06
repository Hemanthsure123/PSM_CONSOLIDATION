import "server-only";
import { createHash } from "node:crypto";
import { databaseConfigured, query, transaction } from "@/lib/db/client";
import { ledgerKeyOk, ledgerRows, ledgerTotals, type LedgerInput, type LedgerStatus } from "@/lib/screening-ledger-rows";

export type { LedgerStatus };
import type { DomainCandidateOutcome } from "@/lib/types";

/**
 * The screening ledger (migration 027): every Domain shortlisting run, from the web panel or the sheet
 * automation, with each candidate's rank, scores, model and cost (phone / uid only), so the shortlist
 * can later be checked against what PSM sent and what the company decided (screening-outcomes.ts).
 *
 * Best effort: a ledger that isn't there yet (027 not applied), a database that is down or slow never
 * fails or delays a report by more than LEDGER_TIMEOUT_MS. Re-recording the same run key updates the
 * run and its rows in place (a re-built report, an automation job validated again).
 */

const LEDGER_TIMEOUT_MS = 10_000;
const READY_TTL_MS = 5 * 60_000;
const CHUNK = 500;

const g = globalThis as unknown as { __ledgerReady?: { ok: boolean; at: number } };

/** Whether the ledger tables exist (checked at most every 5 minutes). */
export async function ledgerReady(): Promise<boolean> {
  if (!databaseConfigured()) return false;
  const c = g.__ledgerReady;
  if (c && Date.now() - c.at < READY_TTL_MS) return c.ok;
  try {
    const [r] = await query<{ ok: boolean }>("select to_regclass('automation.screening_outcomes') is not null as ok");
    g.__ledgerReady = { ok: Boolean(r?.ok), at: Date.now() };
  } catch {
    g.__ledgerReady = { ok: false, at: Date.now() - READY_TTL_MS + 30_000 };
  }
  return g.__ledgerReady.ok;
}

const hex24 = (s: unknown) => (typeof s === "string" && /^[0-9a-f]{24}$/.test(s) ? s : null);
const sheetId = (s: unknown) => (typeof s === "string" && /^[A-Za-z0-9_-]{20,100}$/.test(s) ? s : null);
const uuid = (s: unknown) => (typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) ? s : null);
const clip = (s: unknown, max: number) => String(s ?? "").slice(0, max);
const isoOr = (s: unknown, fallback: Date) => {
  const d = new Date(String(s ?? ""));
  return Number.isFinite(d.getTime()) ? d : fallback;
};

/** Writes a ranked run to the ledger. Never throws; at most LEDGER_TIMEOUT_MS. */
export async function recordScreeningRun(outcomes: DomainCandidateOutcome[], input: LedgerInput, reportUrl = ""): Promise<LedgerStatus> {
  const work = writeRun(outcomes, input, reportUrl).catch((err): LedgerStatus => {
    console.warn("[ledger] run not recorded:", err instanceof Error ? err.message : err);
    return { recorded: false, error: "The run couldn't be recorded in the screening history." };
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<LedgerStatus>((resolve) => {
    timer = setTimeout(() => resolve({ recorded: false, error: "Recording the run took too long; it may finish in the background." }), LEDGER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function writeRun(outcomes: DomainCandidateOutcome[], input: LedgerInput, reportUrl: string): Promise<LedgerStatus> {
  const run = input?.run;
  if (!run || !ledgerKeyOk(run.runKey) || (run.source !== "web" && run.source !== "automation")) {
    return { recorded: false, error: "The run had no valid key." };
  }
  if (!(await ledgerReady())) return { recorded: false, notReady: true };

  const rows = ledgerRows(outcomes, input);
  const totals = ledgerTotals(rows, run.usage);
  const finishedAt = new Date();
  const startedAt = isoOr(run.startedAt, finishedAt);
  const settings = run.settings && typeof run.settings === "object" ? run.settings : {};
  const settingsJson = JSON.stringify(settings).length <= 16_000 ? settings : {};
  const remarks = clip(run.remarks, 2_000);
  const learning = clip(run.companyLearning, 4_000);
  const domain = clip(run.domain, 6_000);
  const mandatory = clip(run.mandatory, 2_000);
  const inputsHash = createHash("sha256").update(JSON.stringify({ domain, mandatory, settings: settingsJson, remarks, learning })).digest("hex");
  const batchNo = Number.isInteger(run.batchNo) && Number(run.batchNo) >= 1 && Number(run.batchNo) <= 100 ? Number(run.batchNo) : null;
  const topN = Number.isInteger(run.topN) && Number(run.topN) >= 1 && Number(run.topN) <= 1000 ? Number(run.topN) : null;
  const url = /^https?:\/\//i.test(reportUrl) && reportUrl.length <= 1000 ? reportUrl : null;

  const runId = await transaction(async (tx) => {
    const r = await tx.query<{ id: string }>(
      `insert into automation.screening_runs as r (
         run_key, source, automation_job_id, company, role, job_id, requirement_key, company_sheet_id, source_ref, run_name,
         batch_no, domain, mandatory, settings, top_n, code_version, inputs_hash, remarks, company_learning, run_by,
         status, started_at, finished_at, run_ms, report_url,
         candidates_total, screened, failed, meets_mandatory, shortlisted, llm_calls, llm_failures,
         input_tokens, cached_tokens, output_tokens, thinking_tokens, input_cost_usd, output_cost_usd, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, $20,
               'completed', $21, $22, $23, $24,
               $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, now())
       on conflict (run_key) do update set
         company = excluded.company, role = excluded.role, job_id = excluded.job_id, requirement_key = excluded.requirement_key,
         company_sheet_id = excluded.company_sheet_id, source_ref = excluded.source_ref, run_name = excluded.run_name,
         batch_no = excluded.batch_no, domain = excluded.domain, mandatory = excluded.mandatory, settings = excluded.settings,
         top_n = excluded.top_n, code_version = excluded.code_version, inputs_hash = excluded.inputs_hash, remarks = excluded.remarks,
         company_learning = excluded.company_learning, run_by = excluded.run_by, status = 'completed',
         finished_at = excluded.finished_at, run_ms = greatest(r.run_ms, excluded.run_ms), report_url = coalesce(excluded.report_url, r.report_url),
         candidates_total = excluded.candidates_total, screened = excluded.screened, failed = excluded.failed,
         meets_mandatory = excluded.meets_mandatory, shortlisted = excluded.shortlisted, llm_calls = excluded.llm_calls,
         llm_failures = excluded.llm_failures, input_tokens = excluded.input_tokens, cached_tokens = excluded.cached_tokens,
         output_tokens = excluded.output_tokens, thinking_tokens = excluded.thinking_tokens,
         input_cost_usd = excluded.input_cost_usd, output_cost_usd = excluded.output_cost_usd, updated_at = now()
       returning id`,
      [
        run.runKey,
        run.source,
        run.source === "automation" ? uuid(run.automationJobId) : null,
        clip(run.company, 200),
        clip(run.role, 200),
        clip(run.jobId, 80),
        hex24(run.requirementKey),
        sheetId(run.companySheetId),
        clip(run.sourceRef, 300),
        clip(run.runName, 200),
        batchNo,
        domain,
        mandatory,
        JSON.stringify(settingsJson),
        topN,
        clip(process.env.RENDER_GIT_COMMIT ?? "", 40),
        inputsHash,
        remarks || null,
        learning || null,
        clip(run.runBy, 254).trim() || "web",
        startedAt.toISOString(),
        (finishedAt < startedAt ? startedAt : finishedAt).toISOString(),
        Math.max(0, Math.round(Number(run.runMs) || 0)),
        url,
        totals.candidates_total,
        totals.screened,
        totals.failed,
        totals.meets_mandatory,
        totals.shortlisted,
        totals.llm_calls,
        totals.llm_failures,
        totals.input_tokens,
        totals.cached_tokens,
        totals.output_tokens,
        totals.thinking_tokens,
        totals.input_cost_usd,
        totals.output_cost_usd,
      ],
    );
    const id = r.rows[0].id;
    // Rows: one statement per 500, written only when something changed (a re-recorded run with the
    // same ranking writes nothing).
    for (let i = 0; i < rows.length; i += CHUNK) {
      await tx.query(
        `insert into automation.screening_results as x (
           run_id, candidate_key, phone, uid, internal_tier, internal_label, status, priority_group, rank, rank_score,
           domain_score, raw_domain_score, github_score, meets_mandatory, has_domain_experience, shortlisted, excluded_reason,
           scored_by, llm_calls, llm_failures, input_tokens, cached_tokens, output_tokens, thinking_tokens,
           input_cost_usd, output_cost_usd, screen_ms, detail)
         select $1::uuid, j.candidate_key, j.phone, j.uid, j.internal_tier, j.internal_label, j.status, j.priority_group, j.rank,
                j.rank_score, j.domain_score, j.raw_domain_score, j.github_score, j.meets_mandatory, j.has_domain_experience,
                j.shortlisted, j.excluded_reason, j.scored_by, j.llm_calls, j.llm_failures, j.input_tokens, j.cached_tokens,
                j.output_tokens, j.thinking_tokens, j.input_cost_usd, j.output_cost_usd, j.screen_ms, j.detail
           from jsonb_to_recordset($2::jsonb) as j(
             candidate_key text, phone text, uid text, internal_tier smallint, internal_label text, status text,
             priority_group smallint, rank integer, rank_score numeric, domain_score smallint, raw_domain_score smallint,
             github_score smallint, meets_mandatory boolean, has_domain_experience boolean, shortlisted boolean,
             excluded_reason text, scored_by text, llm_calls integer, llm_failures integer, input_tokens integer,
             cached_tokens integer, output_tokens integer, thinking_tokens integer, input_cost_usd numeric,
             output_cost_usd numeric, screen_ms integer, detail jsonb)
         on conflict (run_id, candidate_key) do update set
           phone = excluded.phone, uid = excluded.uid, internal_tier = excluded.internal_tier, internal_label = excluded.internal_label,
           status = excluded.status, priority_group = excluded.priority_group, rank = excluded.rank, rank_score = excluded.rank_score,
           domain_score = excluded.domain_score, raw_domain_score = excluded.raw_domain_score, github_score = excluded.github_score,
           meets_mandatory = excluded.meets_mandatory, has_domain_experience = excluded.has_domain_experience,
           shortlisted = excluded.shortlisted, excluded_reason = excluded.excluded_reason, scored_by = excluded.scored_by,
           llm_calls = greatest(x.llm_calls, excluded.llm_calls), llm_failures = greatest(x.llm_failures, excluded.llm_failures),
           input_tokens = greatest(x.input_tokens, excluded.input_tokens), cached_tokens = greatest(x.cached_tokens, excluded.cached_tokens),
           output_tokens = greatest(x.output_tokens, excluded.output_tokens), thinking_tokens = greatest(x.thinking_tokens, excluded.thinking_tokens),
           input_cost_usd = greatest(x.input_cost_usd, excluded.input_cost_usd), output_cost_usd = greatest(x.output_cost_usd, excluded.output_cost_usd),
           screen_ms = greatest(x.screen_ms, excluded.screen_ms), detail = excluded.detail
         where (x.phone, x.uid, x.status, x.rank, x.rank_score, x.domain_score, x.meets_mandatory, x.shortlisted, x.excluded_reason, x.scored_by,
                x.input_tokens, x.output_tokens, x.screen_ms, x.detail)
               is distinct from
               (excluded.phone, excluded.uid, excluded.status, excluded.rank, excluded.rank_score, excluded.domain_score,
                excluded.meets_mandatory, excluded.shortlisted, excluded.excluded_reason, excluded.scored_by,
                excluded.input_tokens, excluded.output_tokens, excluded.screen_ms, excluded.detail)`,
        [id, JSON.stringify(rows.slice(i, i + CHUNK))],
      );
    }
    return id;
  });
  return { recorded: true, runId };
}
