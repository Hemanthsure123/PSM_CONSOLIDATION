import "server-only";
import { query } from "@/lib/db/client";
import { ledgerReady } from "@/lib/screening-ledger";
import { companyKey, outcomeFromBatch, outcomeFromShare, type Outcome } from "@/lib/screening-outcome-rules";
import type { BatchPerson } from "@/lib/domain-batches";
import type { EvalResultRow, EvalRunRow } from "@/lib/screening-evals";

/**
 * Fills automation.screening_outcomes (migration 027): was a screened candidate sent, and what did the
 * company decide. Two sources, both written only when something changed:
 *  - the earlier batches' tabs the Domain panel reads (recordBatchOutcomes, when a run with earlier
 *    batches starts): matched to this company's earlier runs by phone, then user id;
 *  - app.company_shares, the hourly company-sheet sync (fillFromCompanyShares, before the accuracy
 *    view is read): matched by company sheet or company name, then person, shared after the run began.
 * Nothing here ever reads or returns names.
 */

const g = globalThis as unknown as { __outcomesFilledAt?: number };
const FILL_EVERY_MS = 10 * 60_000;

const UPSERT = `
  insert into automation.screening_outcomes as o
    (result_id, psm_selected, passed_screening, company_decision, furthest_stage, decision_source, matched_by, source_ref, updated_at)
  select m.result_id, m.psm_selected, m.passed_screening, m.company_decision, m.furthest_stage, m.decision_source, m.matched_by, m.source_ref, now()
    from jsonb_to_recordset($1::jsonb) as m(result_id bigint, psm_selected boolean, passed_screening boolean, company_decision text,
                                             furthest_stage text, decision_source text, matched_by text, source_ref text)
  on conflict (result_id) do update set
    psm_selected = excluded.psm_selected, passed_screening = coalesce(excluded.passed_screening, o.passed_screening),
    company_decision = case when excluded.company_decision in ('shared', 'unknown') and o.company_decision not in ('shared', 'unknown')
                            then o.company_decision else excluded.company_decision end,
    furthest_stage = case when excluded.furthest_stage = '' then o.furthest_stage else excluded.furthest_stage end,
    decision_source = excluded.decision_source, matched_by = excluded.matched_by, source_ref = excluded.source_ref, updated_at = now()
  where (o.psm_selected, o.passed_screening, o.company_decision, o.furthest_stage)
        is distinct from
        (excluded.psm_selected, coalesce(excluded.passed_screening, o.passed_screening),
         case when excluded.company_decision in ('shared', 'unknown') and o.company_decision not in ('shared', 'unknown') then o.company_decision else excluded.company_decision end,
         case when excluded.furthest_stage = '' then o.furthest_stage else excluded.furthest_stage end)`;

interface Match {
  result_id: string;
  psm_selected: boolean;
  passed_screening: boolean | null;
  company_decision: string;
  furthest_stage: string;
  decision_source: "batch_sheet" | "company_sheet";
  matched_by: "uid" | "phone";
  source_ref: string;
}

async function upsert(matches: Match[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < matches.length; i += 500) {
    const rows = await query<{ n: number }>(`with w as (${UPSERT} returning 1) select count(*)::int as n from w`, [JSON.stringify(matches.slice(i, i + 500))]);
    written += rows[0]?.n ?? 0;
  }
  return written;
}

/**
 * The earlier batches' decisions for [company]: each person is matched to the earliest result for
 * them in this company's runs of the last year (a shortlisted one first) — the run that most likely
 * sent them.
 */
export async function recordBatchOutcomes(
  company: string,
  people: Pick<BatchPerson, "batch" | "phone" | "userId" | "screening" | "furthest" | "rejectedInInterview">[],
): Promise<{ ready: boolean; matched: number; written: number }> {
  const key = companyKey(company);
  if (!key || !(await ledgerReady())) return { ready: false, matched: 0, written: 0 };
  const outcomes = people.map(outcomeFromBatch).filter((o): o is Outcome => o !== null);
  if (!outcomes.length) return { ready: true, matched: 0, written: 0 };
  const found = await query<{ i: number; result_id: string; by_uid: boolean }>(
    `with p as (select i, phone, uid from jsonb_to_recordset($2::jsonb) as p(i int, phone text, uid text)),
          runs as (select id, started_at from automation.screening_runs
                    where regexp_replace(lower(company), '[^a-z0-9]', '', 'g') = $1 and started_at > now() - interval '365 days'),
          hits as (
            select p.i, x.id, x.shortlisted, r.started_at, true as by_uid
              from p join automation.screening_results x on x.uid = p.uid join runs r on r.id = x.run_id
             where p.uid is not null
            union all
            select p.i, x.id, x.shortlisted, r.started_at, false
              from p join automation.screening_results x on x.phone = p.phone join runs r on r.id = x.run_id
             where p.phone is not null)
     select distinct on (i) i, id::text as result_id, by_uid
       from hits
      order by i, shortlisted desc, started_at asc, by_uid desc`,
    [key, JSON.stringify(outcomes.map((o, i) => ({ i, phone: o.phone, uid: o.uid })))],
  );
  const byResult = new Map<string, Match>();
  for (const f of found) {
    const o = outcomes[f.i];
    if (!o) continue;
    byResult.set(f.result_id, {
      result_id: f.result_id,
      psm_selected: true,
      passed_screening: o.passedScreening,
      company_decision: o.decision,
      furthest_stage: o.stage,
      decision_source: "batch_sheet",
      matched_by: f.by_uid ? "uid" : "phone",
      source_ref: o.ref.slice(0, 300),
    });
  }
  return { ready: true, matched: byResult.size, written: await upsert([...byResult.values()]) };
}

/** company_shares → outcomes for the runs of the last 180 days (at most every 10 minutes). */
export async function fillFromCompanyShares(force = false): Promise<{ ran: boolean; matched: number; written: number }> {
  if (!force && g.__outcomesFilledAt && Date.now() - g.__outcomesFilledAt < FILL_EVERY_MS) return { ran: false, matched: 0, written: 0 };
  if (!(await ledgerReady())) return { ran: false, matched: 0, written: 0 };
  g.__outcomesFilledAt = Date.now();
  const rows = await query<{
    result_id: string;
    phone: string | null;
    uid: string | null;
    rounds: unknown;
    status: string | null;
    outcome: string | null;
    tab: string;
    sheet_id: string;
    by_uid: boolean;
  }>(
    `with x as (
            select x.id, x.uid, x.phone, r.started_at, r.company_sheet_id, regexp_replace(lower(r.company), '[^a-z0-9]', '', 'g') as company_key
              from automation.screening_runs r join automation.screening_results x on x.run_id = r.id
             where r.started_at > now() - interval '180 days'),
          cs as (
            select lower(uid) as uid, phone, rounds, status, outcome, tab, sheet_id, first_seen_at, changed_at,
                   regexp_replace(lower(company), '[^a-z0-9]', '', 'g') as company_key
              from app.company_shares where removed_at is null),
          hits as (
            select x.id, x.started_at, x.company_sheet_id, x.company_key as run_company, cs.*, true as by_uid
              from x join cs on cs.uid = x.uid
            union all
            select x.id, x.started_at, x.company_sheet_id, x.company_key, cs.*, false
              from x join cs on cs.phone = x.phone)
     select distinct on (id) id::text as result_id, phone, uid, rounds, status, outcome, tab, sheet_id, by_uid
       from hits
      where first_seen_at >= started_at - interval '12 hours'
        and (sheet_id = company_sheet_id or (run_company <> '' and company_key = run_company))
      order by id, changed_at desc, by_uid desc`,
  );
  const matches: Match[] = rows.map((r) => {
    const o = outcomeFromShare({ phone: r.phone, uid: r.uid, rounds: r.rounds, status: r.status, outcome: r.outcome, tab: r.tab, sheetId: r.sheet_id });
    return {
      result_id: r.result_id,
      psm_selected: true,
      passed_screening: o.passedScreening,
      company_decision: o.decision,
      furthest_stage: o.stage,
      decision_source: "company_sheet",
      matched_by: r.by_uid ? "uid" : "phone",
      source_ref: o.ref.slice(0, 300),
    };
  });
  return { ran: true, matched: matches.length, written: await upsert(matches) };
}

/** The runs of the last [days] days and their results (scores and decisions only) for the accuracy view. */
export async function readEvalData(days: number): Promise<{ runs: EvalRunRow[]; results: EvalResultRow[] }> {
  const d = Math.max(1, Math.min(400, Math.round(days)));
  const runs = await query<{
    id: string;
    source: "web" | "automation";
    company: string;
    role: string;
    run_name: string;
    batch_no: number | null;
    run_day: string;
    run_by: string;
    screened: number;
    shortlisted: number;
    input_tokens: string;
    output_tokens: string;
    cost: string;
    run_ms: string;
    internal_first: boolean | null;
  }>(
    `select id::text, source, company, role, run_name, batch_no, to_char(run_day, 'YYYY-MM-DD') as run_day, run_by, screened, shortlisted,
            input_tokens::text, (output_tokens + thinking_tokens)::text as output_tokens, (input_cost_usd + output_cost_usd)::text as cost,
            run_ms::text, (settings ->> 'internalFirst')::boolean as internal_first
       from automation.screening_runs
      where started_at > now() - make_interval(days => $1) and status = 'completed'
      order by started_at desc
      limit 500`,
    [d],
  );
  if (!runs.length) return { runs: [], results: [] };
  const results = await query<{
    run_id: string;
    status: string;
    rank: number | null;
    rank_score: string | null;
    domain_score: number | null;
    meets_mandatory: boolean | null;
    shortlisted: boolean;
    scored_by: string;
    cost_usd: string;
    screen_ms: number;
    psm_selected: boolean | null;
    passed_screening: boolean | null;
    company_decision: string;
  }>(
    `select run_id::text, status, rank, rank_score::text, domain_score, meets_mandatory, shortlisted, scored_by, cost_usd::text, screen_ms,
            psm_selected, passed_screening, company_decision
       from automation.screening_evaluation
      where run_id = any($1::uuid[])`,
    [runs.map((r) => r.id)],
  );
  return {
    runs: runs.map((r) => ({
      id: r.id,
      source: r.source,
      company: r.company,
      role: r.role,
      runName: r.run_name,
      batchNo: r.batch_no,
      runDay: r.run_day,
      runBy: r.run_by,
      screened: r.screened,
      shortlisted: r.shortlisted,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
      costUsd: Number(r.cost) || 0,
      runMs: Number(r.run_ms) || 0,
      internalFirst: r.internal_first,
    })),
    results: results.map((x) => ({
      runId: x.run_id,
      status: x.status,
      rank: x.rank,
      rankScore: x.rank_score === null ? null : Number(x.rank_score),
      domainScore: x.domain_score,
      meetsMandatory: x.meets_mandatory,
      shortlisted: x.shortlisted,
      scoredBy: x.scored_by,
      costUsd: Number(x.cost_usd) || 0,
      screenMs: x.screen_ms,
      psmSelected: x.psm_selected,
      passedScreening: x.passed_screening,
      decision: x.company_decision,
    })),
  };
}
