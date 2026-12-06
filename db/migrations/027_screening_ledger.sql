-- 027 — Screening ledger: every Domain shortlisting run, its per-candidate results and what PSM and the
-- company later did with them, so a shortlist can be checked against the company's decisions. Plus the
-- index / constraint hygiene and in-database retention from the 2026-12-06 database review.
--
-- automation.screening_runs      one row per run (web panel or sheet automation): company / role / job id,
--                                batch, the brief and settings, the team's remarks and the earlier-batch
--                                lessons, who ran it, when, and its LLM tokens and cost split input / output.
--                                No candidate data.
-- automation.screening_results   one row per candidate the run read: phone / uid only (no names, resume
--                                text or links), rank, rank score, domain score, mandatory, shortlisted,
--                                model, tokens / cost / time.
-- automation.screening_outcomes  1:1 with a result, written later and only when it changes: was the
--                                candidate sent (final selection), did the company pass them through its
--                                first filter, how far they got and the company's decision, with the source.
-- automation.screening_evaluation (view) the three joined — what the in-app accuracy view reads.
--
-- Why automation.*: it already holds the screening jobs and the content caches and is closed to the
-- Data API like app.* / placement.* (001 / 003). Conventions kept: text + CHECK instead of enums, phone as
-- text with the 10-digit CHECK, timestamptz everywhere, RLS on with no policies, retention by pg_cron.
--
-- Idempotent. Code deployed before this migration keeps working: the server checks for the tables and
-- skips the ledger until they exist. Every table touched below the ledger is small (under 10k rows), so
-- the plain index builds and CHECK validations finish in milliseconds; lock_timeout makes a busy table
-- fail the migration fast (it is rolled back) instead of queueing behind it.

set local lock_timeout = '5s';

-- ── Screening ledger ─────────────────────────────────────────────────────────

create table if not exists automation.screening_runs (
  id                   uuid primary key default gen_random_uuid(),
  -- Idempotency: the web panel sends a random key per run (a re-built report updates the same run);
  -- automation uses 'job:' || automation_job_id.
  run_key              text not null unique check (char_length(run_key) between 8 and 80),
  source               text not null check (source in ('web', 'automation')),
  automation_job_id    uuid references automation.jobs (id) on delete set null,
  -- What the run was for, copied at run time (never joined live: CRPs rows are deleted when they leave
  -- the master and their key changes when the company / role text is edited).
  company              text not null default '' check (char_length(company) <= 200),
  role                 text not null default '' check (char_length(role) <= 200),
  job_id               text not null default '' check (char_length(job_id) <= 80),
  requirement_key      text check (requirement_key is null or requirement_key ~ '^[0-9a-f]{24}$'),
  hubspot_deal_id      text check (hubspot_deal_id is null or hubspot_deal_id ~ '^[0-9]{3,20}$'),
  company_sheet_id     text check (company_sheet_id is null or company_sheet_id ~ '^[A-Za-z0-9_-]{20,100}$'),
  source_ref           text not null default '' check (char_length(source_ref) <= 300),
  run_name             text not null default '' check (char_length(run_name) <= 200),
  batch_no             smallint check (batch_no is null or batch_no between 1 and 100),
  domain               text not null default '' check (char_length(domain) <= 6000),
  mandatory            text not null default '' check (char_length(mandatory) <= 2000),
  settings             jsonb not null default '{}'::jsonb
                         check (jsonb_typeof(settings) = 'object' and octet_length(settings::text) <= 16000),
  top_n                smallint check (top_n is null or top_n between 1 and 1000),
  code_version         text not null default '' check (char_length(code_version) <= 40),
  -- sha256 of brief + mandatory + settings + remarks + lessons: runs with identical instructions share it.
  inputs_hash          text check (inputs_hash is null or inputs_hash ~ '^[0-9a-f]{64}$'),
  remarks              text check (remarks is null or char_length(remarks) <= 2000),
  company_learning     text check (company_learning is null or char_length(company_learning) <= 4000),
  run_by               text not null default 'web' check (char_length(run_by) between 1 and 254),
  status               text not null default 'completed' check (status in ('running', 'completed', 'failed', 'abandoned')),
  started_at           timestamptz not null default now(),
  finished_at          timestamptz,
  -- The India day of the run (IST has no DST; timezone(text, timestamptz) is immutable).
  run_day              date generated always as ((started_at at time zone 'Asia/Kolkata')::date) stored,
  candidates_total     integer not null default 0 check (candidates_total >= 0),
  screened             integer not null default 0 check (screened >= 0),
  failed               integer not null default 0 check (failed >= 0),
  meets_mandatory      integer not null default 0 check (meets_mandatory >= 0),
  shortlisted          integer not null default 0 check (shortlisted >= 0),
  llm_calls            integer not null default 0 check (llm_calls >= 0),
  llm_failures         integer not null default 0 check (llm_failures >= 0),
  input_tokens         bigint  not null default 0 check (input_tokens >= 0),
  cached_tokens        bigint  not null default 0 check (cached_tokens >= 0),
  output_tokens        bigint  not null default 0 check (output_tokens >= 0),
  thinking_tokens      bigint  not null default 0 check (thinking_tokens >= 0),
  input_cost_usd       numeric(12, 6) not null default 0 check (input_cost_usd >= 0),
  output_cost_usd      numeric(12, 6) not null default 0 check (output_cost_usd >= 0),
  run_ms               bigint  not null default 0 check (run_ms >= 0),
  report_url           text check (report_url is null or (char_length(report_url) <= 1000 and report_url ~* '^https?://')),
  -- When the outcome filler last looked at this run (one row per run, not per result).
  outcomes_checked_at  timestamptz,
  updated_at           timestamptz not null default now(),
  constraint screening_runs_finish_check
    check ((status = 'running') = (finished_at is null) and (finished_at is null or finished_at >= started_at)),
  constraint screening_runs_job_check check (source = 'automation' or automation_job_id is null)
);
comment on table automation.screening_runs is
  'Domain shortlisting runs (web panel and sheet automation): what was asked, by whom, when, the settings, remarks and earlier-batch lessons, and LLM tokens / cost split input and output. No candidate data.';

create unique index if not exists screening_runs_automation_job_idx on automation.screening_runs (automation_job_id) where automation_job_id is not null;
create index if not exists screening_runs_company_idx on automation.screening_runs (lower(company), started_at desc);
create index if not exists screening_runs_job_id_idx on automation.screening_runs (job_id, started_at desc) where job_id <> '';
create index if not exists screening_runs_started_idx on automation.screening_runs (started_at desc);

create table if not exists automation.screening_results (
  id                    bigint generated always as identity primary key,
  run_id                uuid not null references automation.screening_runs (id) on delete cascade,
  -- Unique inside the run: automation's "<tab>!<row>", the web row's id; never a name.
  candidate_key         text not null check (char_length(candidate_key) between 1 and 120),
  phone                 text check (phone is null or phone ~ '^[0-9]{10}$'),
  uid                   text check (uid is null or char_length(uid) between 1 and 64),
  internal_tier         smallint check (internal_tier is null or internal_tier between 1 and 4),
  internal_label        text check (internal_label is null or char_length(internal_label) <= 80),
  status                text not null default 'screened' check (status in ('screened', 'failed', 'invalid', 'duplicate', 'skipped')),
  priority_group        smallint check (priority_group is null or priority_group between 1 and 3),
  rank                  integer check (rank is null or rank >= 1),
  rank_score            numeric(7, 2),
  domain_score          smallint check (domain_score is null or domain_score between 0 and 100),
  raw_domain_score      smallint check (raw_domain_score is null or raw_domain_score between 0 and 100),
  github_score          smallint check (github_score is null or github_score between 0 and 100),
  meets_mandatory       boolean,
  has_domain_experience boolean,
  shortlisted           boolean not null default false,
  excluded_reason       text not null default '' check (char_length(excluded_reason) <= 300),
  scored_by             text not null default '' check (char_length(scored_by) <= 120),
  llm_calls             integer not null default 0 check (llm_calls >= 0),
  llm_failures          integer not null default 0 check (llm_failures >= 0),
  input_tokens          integer not null default 0 check (input_tokens >= 0),
  cached_tokens         integer not null default 0 check (cached_tokens >= 0),
  output_tokens         integer not null default 0 check (output_tokens >= 0),
  thinking_tokens       integer not null default 0 check (thinking_tokens >= 0),
  input_cost_usd        numeric(10, 6) not null default 0 check (input_cost_usd >= 0),
  output_cost_usd       numeric(10, 6) not null default 0 check (output_cost_usd >= 0),
  screen_ms             integer not null default 0 check (screen_ms >= 0),
  -- Small extras for audits (proof sources, capped reason, mandatory overruled …). Never resume text,
  -- names or links.
  detail                jsonb check (detail is null or (jsonb_typeof(detail) = 'object' and octet_length(detail::text) <= 8000)),
  created_at            timestamptz not null default now(),
  constraint screening_results_run_candidate_key unique (run_id, candidate_key),
  constraint screening_results_shortlist_check check (not shortlisted or (status = 'screened' and rank is not null)),
  constraint screening_results_rank_status_check check (rank is null or status = 'screened')
);
comment on table automation.screening_results is
  'Per candidate of a screening run: phone / uid, rank, rank score, domain score, mandatory, shortlisted, model, tokens / cost / time. No names, resume text or links. Kept 400 days.';

create index if not exists screening_results_uid_idx on automation.screening_results (uid) where uid is not null;
create index if not exists screening_results_phone_idx on automation.screening_results (phone) where phone is not null;

create table if not exists automation.screening_outcomes (
  result_id         bigint primary key references automation.screening_results (id) on delete cascade,
  -- Final PSM selection: the candidate was sent to the company (null = not known).
  psm_selected      boolean,
  -- The company moved the candidate past its first filter (résumé screen, call, test or TR1 —
  -- whichever it ran first); null = no decision yet.
  passed_screening  boolean,
  -- The company's overall decision, in company_shares status / outcome vocabulary.
  company_decision  text not null default 'unknown'
                      check (company_decision in ('selected', 'rejected', 'in_process', 'on_hold', 'no_show', 'awaiting', 'closed', 'shared', 'unknown')),
  furthest_stage    text not null default '' check (char_length(furthest_stage) <= 200),
  decision_source   text check (decision_source is null or decision_source in ('company_sheet', 'batch_sheet', 'hubspot', 'manual')),
  matched_by        text check (matched_by is null or matched_by in ('uid', 'phone', 'manual')),
  source_ref        text not null default '' check (char_length(source_ref) <= 300),
  updated_at        timestamptz not null default now()
);
comment on table automation.screening_outcomes is
  'Per screening result, filled later: was the candidate sent (final selection), did the company pass them through its first filter, how far they got and its decision. Written only when it changes.';

create or replace view automation.screening_evaluation with (security_invoker = true) as
select r.id                 as run_id,
       r.source,
       r.company,
       r.role,
       r.job_id,
       r.run_name,
       r.batch_no,
       r.run_day,
       r.run_by,
       r.inputs_hash,
       x.id                 as result_id,
       x.candidate_key,
       x.phone,
       x.uid,
       x.internal_tier,
       x.status,
       x.priority_group,
       x.rank,
       x.rank_score,
       x.domain_score,
       x.meets_mandatory,
       x.shortlisted,
       x.scored_by,
       x.input_cost_usd + x.output_cost_usd as cost_usd,
       x.screen_ms,
       o.psm_selected,
       o.passed_screening,
       coalesce(o.company_decision, 'unknown') as company_decision,
       o.furthest_stage,
       o.decision_source
  from automation.screening_runs r
  join automation.screening_results x on x.run_id = r.id
  left join automation.screening_outcomes o on o.result_id = x.id;
comment on view automation.screening_evaluation is
  'Screening runs × results × outcomes: did the shortlist match what PSM sent and what the company accepted.';

alter table automation.screening_runs     enable row level security;
alter table automation.screening_results  enable row level security;
alter table automation.screening_outcomes enable row level security;

-- ── CHECKs the code already relies on (0 violations on 2026-12-06) ───────────────────────────────

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'edge1_records_phone_format') then
    alter table placement.edge1_records add constraint edge1_records_phone_format check (phone is null or phone ~ '^[0-9]{10}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'edge2_records_phone_format') then
    alter table placement.edge2_records add constraint edge2_records_phone_format check (phone is null or phone ~ '^[0-9]{10}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'academy_records_phone_format') then
    alter table placement.academy_records add constraint academy_records_phone_format check (phone is null or phone ~ '^[0-9]{10}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'jobs_attempts_nonneg') then
    alter table automation.jobs add constraint jobs_attempts_nonneg check (attempts >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'job_candidates_counts_nonneg') then
    alter table automation.job_candidates add constraint job_candidates_counts_nonneg check (attempts >= 0 and ord >= 0);
  end if;
end $$;

-- ── Indexes (review F1 / F10) ────────────────────────────────────────────────

-- Incremental read of app.prep_rows (only rows changed since the last read).
create index if not exists prep_rows_updated_idx on app.prep_rows (updated_at);
-- Foreign keys with no usable index (a delete / key change on the parent scanned the child).
create index if not exists job_requests_job_idx on automation.job_requests (job_id);
create index if not exists rsa_runs_rsa_idx on app.rsa_runs (rsa_id) where rsa_id is not null;
create index if not exists candidate_feedback_runs_document_idx on app.candidate_feedback_runs (document_id) where document_id is not null;
create index if not exists company_group_members_uid_idx on app.company_group_members (uid);
-- company_shares.uid / job_applications.uid only had indexes partial on removed_at is null, which a
-- foreign-key check cannot use; a full one serves both.
create index if not exists company_shares_uid_all_idx on app.company_shares (uid);
create index if not exists job_applications_uid_all_idx on app.job_applications (uid);
-- Redundant: (job_key) leads prep_documents_one_idx, and this one had 0 scans.
drop index if exists app.prep_documents_job_idx;

-- ── Retention inside the database (pg_cron, 011) ─────────────────────────────
-- 21:xx UTC = 02:30–03:30 IST, away from the morning digests. cron.schedule with a job name replaces
-- an existing job of that name, so re-running is safe.

-- Ledger: runs left 'running' for 2 days are closed; results (phone / uid) 400 days, like
-- company_shares / job_applications; runs (no candidate data) 3 years.
select cron.schedule(
  'psm-screening-ledger-retention',
  '7 21 * * *',
  $$
    update automation.screening_runs set status = 'abandoned', finished_at = now(), updated_at = now()
     where status = 'running' and started_at < now() - interval '2 days';
    delete from automation.screening_results x using automation.screening_runs r
     where x.run_id = r.id and r.started_at < now() - interval '400 days';
    delete from automation.screening_runs where started_at < now() - interval '1095 days';
  $$
);

-- Content caches hold resume text: until now only the automation worker pruned them (at its start), so
-- with the worker idle nothing was deleted. Same 90 days as resume-cache.ts. Also LLM usage rows past
-- 400 days and match checks whose requirement left the CRPs master a month ago.
select cron.schedule(
  'psm-cache-usage-retention',
  '17 21 * * *',
  $$
    delete from automation.resume_cache where used_at < now() - interval '90 days';
    delete from automation.judgement_cache where used_at < now() - interval '90 days';
    delete from app.llm_usage where day < current_date - 400;
    delete from app.suggestion_checks c
     where c.checked_at < now() - interval '30 days'
       and not exists (select 1 from app.crp_requirements r where r.key = c.requirement_key);
  $$
);
