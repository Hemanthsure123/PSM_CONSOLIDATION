-- 026 — Suggestions, applied alerts from HubSpot, recording requests, WhatsApp groups, AI usage (PSM 1.17.0).
--
-- app.llm_usage              per IST day, feature, provider, model and key tier (free | paid): calls,
--                            failures, input / cached / output / thinking tokens, what the paid key cost
--                            (cost_usd) and what the calls would cost at paid prices (list_cost_usd).
--                            The paid key's daily budget is checked against it.
-- app.hubspot_job_scans      per Jobs Pipeline deal: when its application associations were last listed
--                            (GET only) and how many there were.
-- app.hubspot_applications   per HubSpot application deal (Users Pipeline, "User Job Application Deal"):
--                            the job it is for, when it was made and its stage, and the Academy pool uid
--                            it matched (null: not in the pool). Ids and dates only: no names, phones or
--                            emails are stored.
-- app.suggestions            a candidate suggested for a requirement (≥ 60% match, above the pool
--                            average) and what the mentor did: new → asked / dismissed (reason) /
--                            applied (an application appeared) / expired (the requirement closed).
-- app.suggestion_checks      the last match check of a (candidate, requirement) pair and the inputs it
--                            was made from, so an unchanged pair is never judged twice.
-- app.recording_requests     a given prep (or a Meet that was to be recorded) without its recording:
--                            missing → submitted / not_recorded (reason), and the reminders sent.
-- app.company_groups         a company's WhatsApp group: its name and invite link (made in a mentor's own
--                            WhatsApp; the server never joins or messages it).
-- app.company_group_members  who was invited to it (by whom, when), joined or taken off.
--
-- Idempotent. Code deployed before this migration keeps working: it checks for these tables and
-- answers 503 not_ready / skips the new jobs until they exist. Closed to the anon / authenticated roles
-- like the other app tables (RLS on, no policies): only the server reads and writes them.

create table if not exists app.llm_usage (
  day              date not null,
  feature          text not null check (char_length(feature) between 1 and 60),
  provider         text not null check (provider in ('gemini', 'openai', 'mistral', 'groq')),
  model            text not null check (char_length(model) between 1 and 80),
  tier             text not null check (tier in ('free', 'paid')),
  calls            integer not null default 0 check (calls >= 0),
  failures         integer not null default 0 check (failures >= 0),
  input_tokens     bigint not null default 0 check (input_tokens >= 0),
  cached_tokens    bigint not null default 0 check (cached_tokens >= 0),
  output_tokens    bigint not null default 0 check (output_tokens >= 0),
  thinking_tokens  bigint not null default 0 check (thinking_tokens >= 0),
  cost_usd         numeric(12, 6) not null default 0 check (cost_usd >= 0),
  list_cost_usd    numeric(12, 6) not null default 0 check (list_cost_usd >= 0),
  updated_at       timestamptz not null default now(),
  primary key (day, feature, provider, model, tier)
);
comment on table app.llm_usage is 'LLM calls and tokens per IST day, feature, model and key tier; cost_usd = what the paid key was charged, list_cost_usd = the same calls at paid prices.';

create table if not exists app.hubspot_job_scans (
  job_deal_id      text primary key check (job_deal_id ~ '^[0-9]{3,20}$'),
  last_scanned_at  timestamptz,
  applications     integer not null default 0 check (applications >= 0),
  pending          integer not null default 0 check (pending >= 0),
  error            text check (error is null or char_length(error) <= 300),
  updated_at       timestamptz not null default now()
);
comment on table app.hubspot_job_scans is 'When each Jobs Pipeline deal''s application associations were last listed from HubSpot (GET only).';

create table if not exists app.hubspot_applications (
  deal_id        text primary key check (deal_id ~ '^[0-9]{3,20}$'),
  job_deal_id    text not null check (job_deal_id ~ '^[0-9]{3,20}$'),
  job_id         text check (job_id is null or char_length(job_id) <= 80),
  uid            text references app.pool_candidates (uid) on delete set null,
  matched_by     text check (matched_by is null or matched_by in ('uid', 'phone', 'email')),
  stage          text check (stage is null or char_length(stage) <= 80),
  applied_at     timestamptz,
  first_seen_at  timestamptz not null default now(),
  fetched_at     timestamptz,
  error          text check (error is null or char_length(error) <= 300)
);
comment on table app.hubspot_applications is 'HubSpot application deals (Users Pipeline) per job deal: ids, dates, stage and the matched Academy pool uid only.';
create index if not exists hubspot_applications_job_idx on app.hubspot_applications (job_deal_id);
create index if not exists hubspot_applications_uid_idx on app.hubspot_applications (uid) where uid is not null;
create index if not exists hubspot_applications_unread_idx on app.hubspot_applications (first_seen_at) where fetched_at is null;

create table if not exists app.suggestions (
  id                uuid primary key default gen_random_uuid(),
  uid               text not null references app.pool_candidates (uid) on delete cascade,
  requirement_key   text not null check (char_length(requirement_key) between 1 and 64),
  job_id            text not null default '' check (char_length(job_id) <= 80),
  company           text not null check (char_length(company) between 1 and 200),
  role              text not null default '' check (char_length(role) <= 200),
  match_pct         integer not null check (match_pct between 0 and 100),
  method            text not null check (method in ('ai', 'rules')),
  matched           text[] not null default '{}' check (cardinality(matched) <= 12),
  missing           text[] not null default '{}' check (cardinality(missing) <= 8),
  reasons           text not null default '' check (char_length(reasons) <= 600),
  internal_score    numeric(8, 2),
  pool_average      numeric(8, 2),
  mentor_email      text check (mentor_email is null or char_length(mentor_email) <= 254),
  status            text not null default 'new' check (status in ('new', 'asked', 'applied', 'dismissed', 'expired')),
  dismissed_reason  text check (dismissed_reason is null or dismissed_reason in ('not_interested', 'not_eligible', 'already_placed', 'weak_match', 'other')),
  note              text check (note is null or char_length(note) <= 300),
  created_at        timestamptz not null default now(),
  notified_at       timestamptz,
  acted_at          timestamptz,
  acted_by          text check (acted_by is null or char_length(acted_by) <= 254),
  applied_at        timestamptz,
  expired_at        timestamptz,
  updated_at        timestamptz not null default now(),
  unique (uid, requirement_key)
);
comment on table app.suggestions is 'Academy candidates suggested for open requirements they have not applied to, and what the mentor did with each suggestion.';
create index if not exists suggestions_open_idx on app.suggestions (status, created_at desc) where status in ('new', 'asked');
create index if not exists suggestions_mentor_idx on app.suggestions (mentor_email) where status in ('new', 'asked');

create table if not exists app.suggestion_checks (
  uid              text not null references app.pool_candidates (uid) on delete cascade,
  requirement_key  text not null check (char_length(requirement_key) between 1 and 64),
  input_hash       text not null check (char_length(input_hash) between 8 and 64),
  match_pct        integer not null check (match_pct between 0 and 100),
  method           text not null check (method in ('ai', 'rules')),
  result           jsonb not null default '{}'::jsonb,
  checked_at       timestamptz not null default now(),
  primary key (uid, requirement_key)
);
comment on table app.suggestion_checks is 'The last match check per candidate and requirement, keyed by its inputs, so an unchanged pair is never judged twice.';

create table if not exists app.recording_requests (
  prep_key          text not null check (char_length(prep_key) between 1 and 64),
  medium            text not null check (medium in ('call', 'meet')),
  meeting_id        uuid,
  state             text not null default 'missing' check (state in ('missing', 'submitted', 'not_recorded')),
  since             timestamptz not null default now(),
  reminders         integer not null default 0 check (reminders between 0 and 10),
  last_reminded_at  timestamptz,
  reason            text check (reason is null or reason in ('call_dropped', 'candidate_declined', 'in_person', 'recorder_failed', 'forgot', 'other')),
  note              text check (note is null or char_length(note) <= 300),
  resolved_by       text check (resolved_by is null or char_length(resolved_by) <= 254),
  resolved_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  primary key (prep_key, medium)
);
comment on table app.recording_requests is 'Given preps (and Meets that were to be recorded) without their recording: reminders sent and how each was resolved.';
create index if not exists recording_requests_open_idx on app.recording_requests (since) where state = 'missing';

create table if not exists app.company_groups (
  company_key  text primary key check (char_length(company_key) between 1 and 200),
  company      text not null check (char_length(company) between 1 and 200),
  name         text not null check (char_length(name) between 1 and 100),
  invite_link  text not null check (invite_link ~ '^https://chat\.whatsapp\.com/[A-Za-z0-9]{10,40}$'),
  created_by   text not null check (char_length(created_by) <= 254),
  updated_by   text not null check (char_length(updated_by) <= 254),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
comment on table app.company_groups is 'A company''s WhatsApp group (made in a mentor''s own WhatsApp): name and invite link.';

create table if not exists app.company_group_members (
  company_key  text not null references app.company_groups (company_key) on delete cascade,
  uid          text not null references app.pool_candidates (uid) on delete cascade,
  state        text not null check (state in ('invited', 'joined', 'removed')),
  by_email     text not null check (char_length(by_email) <= 254),
  at           timestamptz not null default now(),
  primary key (company_key, uid)
);
comment on table app.company_group_members is 'Who was invited to a company WhatsApp group, by whom and when; joined / removed as the mentor marks it.';

alter table app.llm_usage              enable row level security;
alter table app.hubspot_job_scans      enable row level security;
alter table app.hubspot_applications   enable row level security;
alter table app.suggestions            enable row level security;
alter table app.suggestion_checks      enable row level security;
alter table app.recording_requests     enable row level security;
alter table app.company_groups         enable row level security;
alter table app.company_group_members  enable row level security;
