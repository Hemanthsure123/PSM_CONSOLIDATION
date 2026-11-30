-- 024 — Prep documents personalised with the candidate's resume (PSM 1.14.0).
--
-- A prep document is shared by every candidate of a job and round. With "Use <candidate>'s resume"
-- the server also writes a personal copy for one candidate: the same guide plus a "Your Resume for
-- This Round" section built from the resume the company got (the company sheet's resume link). It is
-- its own Google Doc (its own link), so the shared guide never carries anyone's resume.
--
-- app.prep_documents   + candidate_key: '' for the shared guide, else the candidate's 10-digit phone
--                        (or normalised name); + candidate (first name, for the title) and resume_url
--                        (the resume it was built from). One document per job, round, kind and
--                        candidate_key (was: per job, round and kind).
-- app.prep_doc_runs    + candidate_key: one build at a time per document.
--
-- Idempotent. Code deployed before this migration keeps working: the server checks for the column and
-- offers personal documents only once it exists.

alter table app.prep_documents add column if not exists candidate_key text not null default '';
alter table app.prep_documents add column if not exists candidate     text not null default '';
alter table app.prep_documents add column if not exists resume_url    text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'prep_documents_candidate_key_check') then
    alter table app.prep_documents add constraint prep_documents_candidate_key_check
      check (char_length(candidate_key) <= 120 and char_length(candidate) <= 80
             and (resume_url is null or (char_length(resume_url) <= 1000 and resume_url ~* '^https?://')));
  end if;
end $$;

-- The old uniqueness (job, round, kind) becomes (job, round, kind, candidate_key).
do $$
declare c text;
begin
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'app.prep_documents'::regclass and con.contype = 'u'
       and (select array_agg(att.attname::text order by att.attname)
              from unnest(con.conkey) k join pg_attribute att on att.attrelid = con.conrelid and att.attnum = k)
           = array['job_key', 'kind', 'round_key']
  loop
    execute format('alter table app.prep_documents drop constraint %I', c);
  end loop;
end $$;
create unique index if not exists prep_documents_one_idx on app.prep_documents (job_key, round_key, kind, candidate_key);

alter table app.prep_doc_runs add column if not exists candidate_key text not null default '';
drop index if exists app.prep_doc_runs_busy_idx;
create index if not exists prep_doc_runs_busy2_idx on app.prep_doc_runs (job_key, round_key, kind, candidate_key) where status in ('queued', 'running');
