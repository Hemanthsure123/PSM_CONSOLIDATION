-- 025 — HubSpot requirement facts for shortlisting (PSM 1.16.0).
--
-- The Jobs Pipeline deal each CRPs requirement links to also carries what the shortlisting needs:
-- the Profiling & Shortlisting Remarks, the Mandatory and Optional Technologies Required and the
-- Other Technologies Required. They are read with GET only (src/lib/hubspot/client.ts) together with
-- the JD link and the Nurturing Team Remarks, and offered in the Domain shortlisting form and the app's
-- screening form, where using them is always the mentor's choice.
--
-- app.hubspot_deals   + shortlisting_remarks (profiling___shortlisting_remarks), mandatory_tech
--                       (technologies_required), optional_tech (optional_technologies_required),
--                       other_tech (other_technologies_required).
--
-- Idempotent. Code deployed before this migration keeps working: the server checks for the columns
-- and reads / writes only the old ones until they exist.

-- First apply only: deals read before 1.16.0 carry none of the new facts, so they are made due and the
-- next refreshes read them again (GET only, a few per run; a requirement opened in the app or the
-- Domain panel is read at once).
do $$ begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'app' and table_name = 'hubspot_deals' and column_name = 'mandatory_tech') then
    update app.hubspot_deals set fetched_at = fetched_at - interval '7 days';
  end if;
end $$;

alter table app.hubspot_deals add column if not exists shortlisting_remarks text;
alter table app.hubspot_deals add column if not exists mandatory_tech text[] not null default '{}';
alter table app.hubspot_deals add column if not exists optional_tech text[] not null default '{}';
alter table app.hubspot_deals add column if not exists other_tech text not null default '';

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'hubspot_deals_facts_check') then
    alter table app.hubspot_deals add constraint hubspot_deals_facts_check
      check ((shortlisting_remarks is null or char_length(shortlisting_remarks) <= 10000)
             and cardinality(mandatory_tech) <= 60 and cardinality(optional_tech) <= 60
             and char_length(other_tech) <= 1000);
  end if;
end $$;

comment on table app.hubspot_deals is 'HubSpot Jobs Pipeline deals linked from the CRPs master: JD link, Nurturing Team Remarks, Profiling & Shortlisting Remarks, mandatory / optional / other technologies. Read with GET only.';
