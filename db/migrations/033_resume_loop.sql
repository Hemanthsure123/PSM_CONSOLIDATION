-- 033 — Résumé refinement loop: the loop's memory moves from a hidden "State" cell in each sheet row into
-- the database.
--
-- Until now each candidate's rejections, document tab ids, "feedback written" checks and updated-résumé
-- checks lived as JSON in a hidden column of the working sheet. One careless edit or sort could wipe it,
-- a cell holds at most 50,000 characters, and a candidate's history vanished with their row when they left
-- the assessed pool. From now on the database is the truth and the sheet is a view (plus the owner's
-- input columns, copied here every pass so a damaged sheet can be rebuilt).
--
--   resume_loop_candidates  one row per candidate ever in the loop (kept after they leave the pool)
--   resume_loop_rejections  one row per candidate × job not shortlisted (never deleted; dropped_at when the
--                           candidate turned out to be sent after all)
--   resume_loop_resumes     updated résumés the owner pasted, with the automatic check and approval time
--   resume_loop_runs        one row per hourly pass (health, history; ~8,800 rows a year)
--   resume_loop_alerts      open problems and when each was last emailed (one email per problem per day)
--   resume_loop_settings    the last valid value of each setting in the sheet's Settings tab
--
-- Written only by the server's hourly pass (src/lib/resume-loop/store.ts). Nothing existing is changed.
--
-- Idempotent.

set local lock_timeout = '5s';

create table if not exists app.resume_loop_candidates (
  uid text primary key,
  name text not null default '',
  doc_id text,
  doc_layout integer not null default 0,
  -- the document's Drive modifiedTime when its tabs were last read
  doc_read_at text,
  -- the owner's inputs in the sheet
  shared text not null default '',
  shared_at timestamptz,
  quality text not null default '',
  ats text not null default '',
  links text not null default '',
  notes text not null default '',
  -- what was last written into the "Not shortlisted for" cell (text + tab links), to rewrite only on change
  list_sig text not null default '',
  in_pool boolean not null default true,
  left_pool_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists app.resume_loop_rejections (
  key text primary key,
  uid text not null,
  job_id text not null,
  company text not null default '',
  role text not null default '',
  ctc text not null default '',
  label text not null default '',
  -- 'Company screening' | 'NxtWave screening'
  source text not null,
  happened_at timestamptz not null,
  detected_at timestamptz not null,
  resume_url text,
  -- our internal screening note (never shown to the candidate or in the owner's sheet)
  note text not null default '',
  tab_id text,
  -- 'Tab being prepared' | 'Feedback not written yet' | 'Feedback written' | 'Tab missing in the document'
  feedback text not null,
  written_at timestamptz,
  dropped_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists resume_loop_rejections_uid on app.resume_loop_rejections (uid);

create table if not exists app.resume_loop_resumes (
  uid text not null,
  url text not null,
  slot integer not null,
  verified text not null default '',
  verified_at timestamptz,
  checked jsonb,
  first_seen_at timestamptz not null default now(),
  removed_at timestamptz,
  primary key (uid, url)
);

create table if not exists app.resume_loop_runs (
  id bigserial primary key,
  started_at timestamptz not null,
  finished_at timestamptz not null default now(),
  ok boolean not null,
  counts jsonb not null default '{}'::jsonb,
  problems jsonb not null default '[]'::jsonb
);
create index if not exists resume_loop_runs_started on app.resume_loop_runs (started_at desc);

create table if not exists app.resume_loop_alerts (
  problem text primary key,
  text text not null default '',
  fix text not null default '',
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null,
  last_emailed_at timestamptz,
  resolved_at timestamptz
);

create table if not exists app.resume_loop_settings (
  name text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

-- Like every app table: row-level security on, no policies (Supabase's public API sees nothing; the
-- server connects as the owner).
alter table app.resume_loop_candidates enable row level security;
alter table app.resume_loop_rejections enable row level security;
alter table app.resume_loop_resumes    enable row level security;
alter table app.resume_loop_runs       enable row level security;
alter table app.resume_loop_alerts     enable row level security;
alter table app.resume_loop_settings   enable row level security;
