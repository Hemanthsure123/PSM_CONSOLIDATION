-- 028 — PSM 1.19.0: admin copies of mentors' notifications, assigning an Academy candidate's mentor
-- from the phone, and hiring-drive funnels by candidate source.
--
-- app.user_settings          one row per person who changed a setting. copy_mentor_notifications: an admin
--                            gets a copy of every notification a mentor (member or lead) gets. Seeded on for
--                            today's active admins (the admin asked for it, 2026-12-09).
-- app.pool_events            the history may now say who the mentor became ('mentor'); the value names
--                            them ("Rakesh (was Faraaz)"). The Academy sheet's MENTOR cell stays the source
--                            of truth: the app writes the chosen name there, then re-reads the pool.
-- app.drive_funnels          per company-sheet tab: how many people from each source reached, cleared or
--                            left each round, and their final status. COUNTS ONLY: no phone, email, name or
--                            row of anyone outside the Academy assessed pool is stored (the rule since 015).
-- app.job_applicant_counts   per internal-sheet tab and job id: how many applied, per source. Counts only.
--
-- Idempotent. Code deployed before this migration keeps working: the server checks for the tables and
-- skips copies, the 'mentor' history line and funnel counts until they exist.

set local lock_timeout = '5s';

-- ── Settings ────────────────────────────────────────────────────────────────

create table if not exists app.user_settings (
  user_email                text primary key references app.users (email) on update cascade on delete cascade,
  copy_mentor_notifications boolean not null default false,
  updated_at                timestamptz not null default now(),
  updated_by                text
);

insert into app.user_settings (user_email, copy_mentor_notifications, updated_by)
select email, true, 'migration 028'
  from app.users
 where role = 'admin' and active
on conflict (user_email) do nothing;

alter table app.user_settings enable row level security;

-- ── Pool history: mentor changes ────────────────────────────────────────────

do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'app.pool_events'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%action%'
       and pg_get_constraintdef(oid) not ilike '%''mentor''%'
  loop
    execute format('alter table app.pool_events drop constraint %I', c);
  end loop;
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'app.pool_events'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%''mentor''%'
  ) then
    alter table app.pool_events add constraint pool_events_action_check
      check (action in ('priority', 'track', 'tags', 'resume_added', 'resume_updated', 'resume_removed', 'meeting', 'call',
                        'whatsapp', 'email', 'feedback_doc', 'mentor'));
  end if;
end $$;

-- ── Hiring-drive funnels (counts only) ──────────────────────────────────────

-- Written by the hourly company-sheet run (src/lib/mobile/pool/funnel-store.ts): each read of a sheet
-- replaces that sheet's rows (delete + insert in one transaction). Source keys: academy_assessed,
-- academy_non_assessed, edge2, edge1, edge (version unknown), external, unknown (src/lib/mobile/pool/funnel.ts).
create table if not exists app.drive_funnels (
  sheet_id    text not null,
  tab         text not null check (length(tab) <= 200),
  gid         integer,
  -- The tab's place among the sheet's counted tabs (0 = first): the order roles are listed in.
  position    integer not null default 0 check (position >= 0),
  role        text not null default '' check (length(role) <= 200),
  -- 'shared': profiles sent to the company, with their rounds; 'applied': an applications / responses tab.
  kind        text not null check (kind in ('shared', 'applied')),
  -- The tab's round columns in use, in process order (screening first), as typed in the header.
  rounds      jsonb not null default '[]'::jsonb,
  -- { "<source>": { "rows": n, "acted": n (rows with a round or final status filled in),
  --                 "rounds": [[reached, cleared, rejected, no_show, on_hold, pending], …] (one per round),
  --                 "final": { "hired": n, "rejected": n, "dropped": n, "in_process": n } } }
  counts      jsonb not null default '{}'::jsonb,
  rows_seen   integer not null default 0 check (rows_seen >= 0),
  computed_at timestamptz not null default now(),
  primary key (sheet_id, tab)
);

create table if not exists app.job_applicant_counts (
  sheet_id    text not null,
  tab         text not null check (length(tab) <= 200),
  -- Lower case; '' when the row's job couldn't be told (a form in a sheet serving several jobs).
  job_id      text not null default '' check (length(job_id) <= 80),
  -- { "<source>": n } — each person once per job in the whole internal sheet.
  counts      jsonb not null default '{}'::jsonb,
  rows_seen   integer not null default 0 check (rows_seen >= 0),
  computed_at timestamptz not null default now(),
  primary key (sheet_id, tab, job_id)
);

create index if not exists job_applicant_counts_job on app.job_applicant_counts (lower(job_id));

alter table app.drive_funnels        enable row level security;
alter table app.job_applicant_counts enable row level security;
