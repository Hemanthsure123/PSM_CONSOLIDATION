-- 032 — AI usage meter: accept Anthropic (Claude) rows in app.llm_usage.
--
-- Claude is an optional, paid judge for Domain Shortlisting (src/lib/llm/anthropic.ts). Its calls are
-- metered like every other provider's, under provider 'anthropic', tier 'paid' (cost_usd = real spend;
-- the paid Gemini budget reads only provider 'gemini'). Migration 026 allowed four providers only.
--
-- Until this runs, the meter keeps Claude's rows in memory (today's only) and writes everything else
-- as before (src/lib/llm/usage.ts flushLlmUsage), so applying it late loses nothing but older Claude rows.
--
-- Idempotent. Only widens a check constraint; no data changes.

set local lock_timeout = '5s';

do $$
declare
  c text;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'app.llm_usage'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%provider%'
       and pg_get_constraintdef(oid) not ilike '%''anthropic''%'
  loop
    execute format('alter table app.llm_usage drop constraint %I', c);
  end loop;
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'app.llm_usage'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%''anthropic''%'
  ) then
    alter table app.llm_usage add constraint llm_usage_provider_check
      check (provider in ('gemini', 'openai', 'mistral', 'groq', 'anthropic'));
  end if;
end $$;
