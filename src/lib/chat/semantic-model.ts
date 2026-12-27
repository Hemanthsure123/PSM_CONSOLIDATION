/**
 * "Ask the pool" — the semantic model (Step 1 of the chatbot, 2026-12-12).
 *
 * One place that says what the Academy assessed pool data MEANS: the entities a question can be about,
 * each one's SQL (read-only, over the existing tables — no migration), every field with a plain
 * description, synonyms the team uses, and the business terms ("shared", "selected", "≥8 LPA") defined
 * once. The planner reads a compact rendering of this file; the DSL compiler and the SQL guard only
 * accept what is declared here. Changing a definition = editing this file (reviewed like code).
 *
 * Scope: the Academy "> 8 LPA Assessed Pool" (app.pool_candidates, live rows) and what happened to those
 * people: company shares and their rounds, HubSpot applications, our own shortlisting reviews,
 * internal assessment marks, mentor activity, and the company requirements (CRP).
 * Phone numbers and e-mail addresses are deliberately NOT exposed by any entity.
 */

import { notCheckableList, skillFormsValues } from "./skills";
import { APPLICANT_TAB_WORDS, EMPTY_FACTS, type Facts, type InterviewRow } from "./facts";

export type FieldType = "text" | "number" | "date" | "bool" | "text[]";

export interface Field {
  name: string;
  type: FieldType;
  desc: string;
  /** Load the distinct values (with counts) so the planner uses real spellings. */
  enumerate?: boolean;
  synonyms?: string[];
}

export interface Entity {
  name: EntityName;
  /** One line: what one row is. */
  row: string;
  desc: string;
  /** SELECT body of the CTE (reads only app.* / placement.* tables). */
  sql: string;
  fields: Field[];
  /** Field that names the person on the row (citations / tables link to the candidate). */
  personKey?: "uid";
  synonyms?: string[];
  /** Entities this one's SQL reads (their CTEs are emitted first). */
  uses?: EntityName[];
  /** Left out of the data context's row counts / value lists (too costly to compute over everything). */
  noStats?: boolean;
  /** Whose words these are — printed with the evidence, so our own reasons are never reported as the company's. */
  source?: string;
}

export type EntityName =
  | "people"
  | "shares"
  | "interviews"
  | "job_matches"
  | "applications"
  | "job_applications"
  | "reviews"
  | "scores"
  | "requirements"
  | "events"
  | "internal_rounds"
  | "feedback"
  | "documents"
  | "skill_match"
  | "resumes"
  | "all_candidates"
  | "product_funnel"
  | "product_rounds"
  | "screening"
  | "screening_runs";

/**
 * The products a person comes from, in the team's own words. The order is the team's rule (src/lib/mobile/pool/funnel.ts
 * classifySource): in the Academy assessed pool → Academy assessed; Academy marks but not in the pool → Academy non-assessed;
 * then Edge 2.0, then Edge 1.0. The sheet sources of app.drive_funnels use the same keys.
 */
export const PRODUCTS = ["Academy assessed", "Academy non-assessed", "Edge 2.0", "Edge 1.0"] as const;
const productLabel = (col: string) =>
  `(case ${col} when 'academy_assessed' then 'Academy assessed' when 'academy_non_assessed' then 'Academy non-assessed' when 'edge2' then 'Edge 2.0' when 'edge1' then 'Edge 1.0' when 'edge' then 'Edge (version not known)' when 'external' then 'External' else 'Not known' end)`;

/** reasonKey of the feedback docs (src/lib/feedback-docs/model.ts) in plain words: codes must never reach an answer. */
const FEEDBACK_REASONS: Record<string, string> = {
  fits: "Fits the job, stronger candidates were chosen",
  core_missing: "Core skills of the job not used in any project",
  low_fit: "Profile matches other roles better",
  experience: "Job needed full-time work experience",
  unreadable: "Resume file could not be read",
  no_resume: "Resume not available for review",
  closed: "Company closed the requirement",
  no_show: "Did not attend the round",
};

/**
 * CTC text ("8", "8-10", "7.5–8", "12 - 15", "1200000") → lakhs per annum; stipends written in K are not a CTC.
 * Rupee amounts: ≥ 1,00,000 is a yearly figure (÷ 1,00,000); 1,000–99,999 is a MONTHLY figure ("50000" = ₹50k a month
 * = 6 LPA), so × 12 ÷ 1,00,000. (Found by the eval cross-check 2026-12-12: "50000" had been read as 0.5 LPA.)
 */
function ctcExpr(col: string, agg: "min" | "max"): string {
  const v = `(select ${agg}(m[1]::numeric) from regexp_matches(coalesce(${col}, ''), '(\\d+(?:\\.\\d+)?)', 'g') m)`;
  return `(case when coalesce(${col}, '') ~* '\\dk\\y|k\\s*$' then null else (case when ${v} >= 100000 then round(${v} / 100000.0, 2) when ${v} >= 1000 then round(${v} * 12 / 100000.0, 2) else ${v} end) end)`;
}

/** A free-text round name ("TR Round1", "Technical Round1", "Screening Round") → one canonical stage. */
function canonicalRound(col: string): string {
  return `(case
    when ${col} is null or trim(${col}) = '' then null
    when ${col} ~* 'tele?ph?onic|telephone' then 'Telephonic round'
    when ${col} ~* 'resume|scre+n+i?ng|skill profile|telephonic' then 'Resume / profile screening'
    when ${col} ~* 'assignment' then 'Assignment'
    when ${col} ~* 'assessment|online coding|coding round|\\yoa\\y' then 'Online assessment'
    when ${col} ~* '\\y(tr|technical)\\s*(round)?\\s*-?\\s*2\\y' then 'Technical round 2'
    when ${col} ~* '\\y(tr|technical)\\s*(round)?\\s*-?\\s*3\\y' then 'Technical round 3'
    when ${col} ~* '\\y(tr|technical)\\s*(round)?\\s*-?\\s*4\\y' then 'Technical round 4'
    when ${col} ~* '\\y(tr|technical)\\y' then 'Technical round 1'
    when ${col} ~* '\\ymr\\y|managerial' then 'Managerial round'
    when ${col} ~* 'culture' then 'Culture fit round'
    when ${col} ~* '\\yhr\\y' then 'HR round'
    when ${col} ~* 'offline drive' then 'Offline drive'
    else trim(${col}) end)`;
}

/**
 * Applicant tabs: the words of isApplicationsTab() in src/lib/mobile/pool/shares.ts. \m \M = word boundaries.
 */
const APPLICATIONS_TAB_RE = `\\m(${APPLICANT_TAB_WORDS})\\M`;

/** Funnel order of the canonical stages (for sorting "where people drop"). */
export const STAGE_ORDER = [
  "Resume / profile screening",
  "Telephonic round",
  "Online assessment",
  "Assignment",
  "Technical round 1",
  "Technical round 2",
  "Technical round 3",
  "Technical round 4",
  "Managerial round",
  "Culture fit round",
  "HR round",
  "Offline drive",
];

const stageOrderExpr = (col: string) =>
  `(case ${STAGE_ORDER.map((s, i) => `when ${col} = '${s}' then ${i + 1}`).join(" ")} else 99 end)`;

/** A HubSpot application stage, grouped (shared by applications and job_applications). */
const APPLICATION_STAGE_GROUP = (col: string) => `case
          when ${col} ~* 'hired|final placement' then 'hired'
          when ${col} ~* 'rejected|not selected' then 'rejected'
          when ${col} ~* 'requirement closed' then 'closed'
          when ${col} ~* 'didn.t|not attended|didn.t submit' then 'no_show'
          when ${col} ~* 'selected' then 'progressing'
          when ${col} ~* 'waiting|scheduled' then 'in_process'
          when ${col} ~* '^applied' then 'applied'
          else 'other' end`;

/**
 * The CRPs master's company and role for the sheet a screening run read (the sheet id before "·" in source_ref is the line's
 * internal_sheet_id), each only when the sheet names one (2026-12-27: runs with a blank company and no "||" in their name were
 * counted for no company, and their role was never named).
 */
const RUN_SHEET_CRP = (ru: string) =>
  `select case when count(distinct cr.company) = 1 then max(cr.company) end as company, case when count(distinct nullif(trim(cr.role), '')) = 1 then max(nullif(trim(cr.role), '')) end as role
    from app.crp_requirements cr where cr.internal_sheet_id = nullif(trim(split_part(${ru}.source_ref, '·', 1)), '')`;

const POOL_JOIN = (alias: string, uidCol: string) =>
  `join app.pool_candidates ${alias} on ${alias}.uid = ${uidCol} and ${alias}.removed_at is null`;

/**
 * Company spellings differ between sheets ("Neurofin" / "Neurofin AI Technologies", "NoBroker" / "Nobroker",
 * "A.P. Moller" / "A.P. Moller - Maersk"). The data context computes variant → canonical name from the live data
 * (resolver.companyAliases) and every entity reads company through this map, so a company is counted once and
 * "company = Neurofin" finds both spellings. Lower-cased variant → canonical display name.
 */
// kept on globalThis like the data context it comes from (a dev-server module reload must not drop it)
const aliasHolder = globalThis as unknown as { __chatCompanyAliases?: Record<string, string> };
export function setCompanyAliases(map: Record<string, string>): void {
  aliasHolder.__chatCompanyAliases = { ...map };
}
export function getCompanyAliases(): Record<string, string> {
  return aliasHolder.__chatCompanyAliases ?? {};
}
const sqlLit = (s: string) => `'${String(s).replace(/'/g, "''")}'`;
function companyAliasCte(): string {
  const rows = Object.entries(getCompanyAliases());
  return rows.length
    ? `company_alias as (select * from (values ${rows.map(([v, c]) => `(${sqlLit(v)}, ${sqlLit(c)})`).join(", ")}) v(variant, canonical))`
    : `company_alias as (select null::text as variant, null::text as canonical where false)`;
}
/**
 * What facts.ts worked out (the real status of a share, the requirement it belongs to, the hire month, the company
 * interviews), sent to Postgres as small literal tables with the queries that need them. Set by the data context.
 */
const factsHolder = globalThis as unknown as { __chatFacts?: Facts };
export function setFacts(f: Facts): void {
  factsHolder.__chatFacts = f;
}
export function getFacts(): Facts {
  return factsHolder.__chatFacts ?? EMPTY_FACTS;
}
const idList = (ids: number[]) => `'{${ids.filter(Number.isFinite).join(",")}}'::bigint[]`;
function factCtes(sql: string): string[] {
  const f = getFacts();
  const out: string[] = [];
  if (/\bfact_status\b/.test(sql)) {
    const parts = Object.entries(f.statusOverride).map(([st, ids]) => `select unnest(${idList(ids ?? [])}) as share_id, ${sqlLit(st)}::text as status`);
    out.push(`fact_status as (${parts.length ? parts.join(" union all ") : "select null::bigint as share_id, null::text as status where false"})`);
  }
  if (/\bfact_requirement\b/.test(sql)) {
    const parts = Object.entries(f.requirementOf).map(([k, ids]) => `(${sqlLit(k)}, ${idList(ids)})`);
    out.push(`fact_requirement as (${parts.length ? `select unnest(v.ids) as share_id, v.key from (values ${parts.join(", ")}) v(key, ids)` : "select null::bigint as share_id, null::text as key where false"})`);
  }
  if (/\bfact_drop\b/.test(sql)) {
    out.push(`fact_drop as (${f.dropStage.length ? `select * from (values ${f.dropStage.map(([id, r]) => `(${id}::bigint, ${sqlLit(r)}::text)`).join(", ")}) v(share_id, round)` : "select null::bigint as share_id, null::text as round where false"})`);
  }
  if (/\bfact_hired\b/.test(sql)) {
    out.push(`fact_hired as (${f.hiredMonth.length ? `select * from (values ${f.hiredMonth.map(([id, m]) => `(${id}::bigint, ${sqlLit(m)}::text)`).join(", ")}) v(share_id, month)` : "select null::bigint as share_id, null::text as month where false"})`);
  }
  if (/\bfact_interviews\b/.test(sql)) {
    // one text literal, split in Postgres: a third of the size of a VALUES list (it travels to Seoul with the query)
    const rounds = Array.from(new Set(f.interviews.map((r) => `${r.round}|${r.type}`)));
    const results = Array.from(new Set(f.interviews.map((r) => r.result)));
    const clean = (s: string) => s.replace(/[|~]/g, " ").trim();
    const row = (r: InterviewRow) =>
      [r.shareId ?? "", r.shareId ? "" : r.uid, r.shareId ? "" : clean(r.company), rounds.indexOf(`${r.round}|${r.type}`) + 1, results.indexOf(r.result) + 1, r.on ?? "", clean(r.time), clean(r.prep), clean(r.prepBy)].join("|").replace(/\|+$/, "");
    out.push(
      f.interviews.length
        ? `fact_interviews as (select nullif(split_part(l, '|', 1), '')::bigint as share_id, nullif(split_part(l, '|', 2), '') as uid, nullif(split_part(l, '|', 3), '') as company,
            split_part((array[${rounds.map(sqlLit).join(", ")}])[split_part(l, '|', 4)::int], '|', 1) as round, split_part((array[${rounds.map(sqlLit).join(", ")}])[split_part(l, '|', 4)::int], '|', 2) as round_type,
            (array[${results.map(sqlLit).join(", ")}])[split_part(l, '|', 5)::int] as result, nullif(split_part(l, '|', 6), '')::date as interview_on, nullif(split_part(l, '|', 7), '') as interview_time,
            nullif(split_part(l, '|', 8), '') as prep, nullif(split_part(l, '|', 9), '') as prep_by
          from unnest(string_to_array(${sqlLit(f.interviews.map(row).join("~"))}, '~')) l)`
        : "fact_interviews as (select null::bigint as share_id, null::text as uid, null::text as company, null::text as round, null::text as round_type, null::text as result, null::date as interview_on, null::text as interview_time, null::text as prep, null::text as prep_by where false)",
    );
  }
  return out;
}

/** A raw company column → its canonical name. */
export const co = (col: string) => `coalesce((select ca.canonical from company_alias ca where ca.variant = lower(trim(${col}))), nullif(trim(${col}), ''))`;

export const ENTITIES: Entity[] = [
  {
    name: "people",
    row: "one person in the Academy > 8 LPA assessed pool (live rows of the pool sheet)",
    desc: "The Academy assessed pool: who they are, their track, mentor, college and internal standing.",
    synonyms: ["candidates", "students", "pool", "academy pool", "assessed pool", "learners"],
    personKey: "uid",
    sql: `select p.uid, p.name, p.yog,
        nullif(p.college, '') as college, nullif(p.course, '') as course, nullif(p.specialization, '') as specialization,
        nullif(p.location, '') as location, nullif(p.sheet_tech_stack, '') as tech_stack,
        coalesce(nullif(s.track, ''), nullif(p.sheet_track, '')) as track,
        nullif(p.mentor_name, '') as mentor,
        s.priority, coalesce(s.tags, '{}') as tags,
        coalesce(a.eligible, false) as job_eligible, a.job_eligibility, a.pool_standing,
        r.internal_score, r.stage_label as academy_stage, r.tier as academy_tier, r.dsa_offline_cleared,
        (p.first_seen_at at time zone 'Asia/Kolkata')::date as added_on
      from app.pool_candidates p
      left join app.pool_state s on s.uid = p.uid
      left join placement.candidates c on c.user_id = p.uid
      left join placement.assessed_people a on a.candidate_id = c.id
      left join placement.academy_records r on r.uid = p.uid
      where p.removed_at is null`,
    fields: [
      { name: "uid", type: "text", desc: "the person's unique id (UID)" },
      { name: "name", type: "text", desc: "full name" },
      // "2026 passouts", "'26 grads", "class of 2026" name the batch too (2026-12-27; the recipes read them with batchOf)
      { name: "yog", type: "number", desc: "year of graduation", enumerate: true, synonyms: ["batch", "graduation year", "passout", "passouts", "pass-outs", "grads", "graduates", "class of"] },
      { name: "college", type: "text", desc: "college name" },
      { name: "course", type: "text", desc: "degree, e.g. B.Tech" },
      { name: "specialization", type: "text", desc: "branch / specialization" },
      { name: "location", type: "text", desc: "current location / city" },
      // 2026-12-27: read as skills, it said "0 of our 500 people know Python" (441 résumés mention it)
      { name: "tech_stack", type: "text", desc: "the pool sheet's track label for the person (FULL STACK, Frontend, Backend, AI/ML), blank for most: NOT the skills they have; for a skill, search the résumé text (documents, doc_type = 'resume')" },
      { name: "track", type: "text", desc: "placement track (mentor-set track wins over the sheet's)", enumerate: true, synonyms: ["domain", "bucket"] },
      { name: "mentor", type: "text", desc: "mentor's first name", enumerate: true },
      { name: "priority", type: "text", desc: "mentor-set priority p0..p3", enumerate: true },
      { name: "tags", type: "text[]", desc: "mentor-set tech tags" },
      { name: "job_eligible", type: "bool", desc: "true when the internal Job Eligibility tag is Eligible; false otherwise (no tag counts as not eligible)" },
      { name: "job_eligibility", type: "text", desc: "Job Eligibility tag text as typed (blank for some people). To count eligible or NOT eligible people use job_eligible, never this", enumerate: true },
      { name: "pool_standing", type: "text", desc: "internal standing label", enumerate: true },
      { name: "internal_score", type: "number", desc: "internal Academy score (0-100)" },
      { name: "academy_stage", type: "text", desc: "Academy stage label", enumerate: true },
      { name: "academy_tier", type: "number", desc: "Academy tier", enumerate: true },
      { name: "dsa_offline_cleared", type: "bool", desc: "cleared the DSA offline exam" },
      { name: "added_on", type: "date", desc: "date the person first appeared in the pool sheet" },
    ],
  },
  {
    name: "shares",
    row: "one profile WE shared with one company role (company sheets; applicant tabs excluded), with its interview rounds",
    desc: "Profiles shared with companies and the outcome: current status, the round of rejection, hired or not, CTC of the role. For the interview rounds themselves (dates, who cleared a round) use interviews.",
    synonyms: ["shared profiles", "profiles sent", "company shares", "placements", "offers", "selections", "hires", "rejections"],
    personKey: "uid",
    sql: `select s.id as share_id, s.uid, pc.name, ${co("s.company")} as company, nullif(s.role, '') as role,
        s.stage as stage_raw, coalesce(fs.status, s.status) as status, nullif(s.final_status, '') as final_status,
        ${canonicalRound("(case when s.stage ~ '·' then split_part(s.stage, '·', 1) end)")} as last_round,
        case when coalesce(fs.status, s.status) = 'rejected' then coalesce(fd.round, ${canonicalRound("(case when s.stage ~ '·' then split_part(s.stage, '·', 1) else 'Resume / profile screening' end)")}) end as drop_stage,
        (select string_agg((x->>'name') || ': ' || (x->>'value'), '; ') from jsonb_array_elements(case when jsonb_typeof(s.rounds) = 'array' then s.rounds else '[]'::jsonb end) x) as rounds,
        (s.first_seen_at at time zone 'Asia/Kolkata')::date as shared_on,
        to_char(s.first_seen_at at time zone 'Asia/Kolkata', 'YYYY-MM') as shared_month, s.baseline as shared_on_estimated,
        (s.outcome_at at time zone 'Asia/Kolkata')::date as outcome_on, fh.month as hired_month,
        (greatest(s.changed_at, s.first_seen_at) at time zone 'Asia/Kolkata')::date as last_update_on,
        cr.ctc_min, cr.ctc_max, cr.job_type, cr.crp_month, cr.job_tech_stack,
        coalesce(nullif(ps.track, ''), nullif(pc.sheet_track, '')) as track, ar.internal_score, pc.yog,
        nullif(pc.sheet_tech_stack, '') as person_tech_stack, nullif(pc.mentor_name, '') as mentor
      from app.company_shares s
      ${POOL_JOIN("pc", "s.uid")}
      left join fact_status fs on fs.share_id = s.id
      left join fact_hired fh on fh.share_id = s.id
      left join fact_drop fd on fd.share_id = s.id
      left join fact_requirement fr on fr.share_id = s.id
      left join app.pool_state ps on ps.uid = s.uid
      left join placement.academy_records ar on ar.uid = s.uid
      left join lateral (
        select ${ctcExpr("r.ctc_text", "min")} as ctc_min, ${ctcExpr("r.ctc_text", "max")} as ctc_max,
               nullif(r.job_type, '') as job_type, nullif(r.crp_month, '') as crp_month, nullif(r.tech_stack, '') as job_tech_stack
        from app.crp_requirements r where r.sheet_id = s.sheet_id
        order by (r.key = fr.key) desc nulls last, (lower(r.role) = lower(s.role)) desc,
          coalesce(position(lower(nullif(trim(split_part(r.role, '–', 1)), '')) in lower(s.role)) > 0, false) desc, r.listed_at desc nulls last limit 1
      ) cr on true
      where s.removed_at is null
        -- applicant tabs ("Applied Users", "Academy Applied", "Total Applications", form responses) hold people who
        -- APPLIED, not profiles we shared: same rule as isApplicationsTab (src/lib/mobile/pool/shares.ts)
        and coalesce(s.tab, '') !~* '${APPLICATIONS_TAB_RE}'`,
    fields: [
      { name: "share_id", type: "number", desc: "row id" },
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "company", type: "text", desc: "company name" },
      { name: "role", type: "text", desc: "role / batch name in the company sheet" },
      { name: "stage_raw", type: "text", desc: "latest stage exactly as written in the company sheet" },
      {
        name: "status",
        type: "text",
        desc: "where the profile stands NOW: shared (sent, the company has not started rounds with them), in_process (in the company's rounds, a next round is due), awaiting (round done, result awaited), on_hold (the company paused the role), selected (hired), rejected, no_show, closed (the company closed the role before a result: over, not active)",
        enumerate: true,
      },
      { name: "final_status", type: "text", desc: "final status column of the company sheet (e.g. Hired)", enumerate: true },
      { name: "last_round", type: "text", desc: "the latest round written in the company sheet. For who reached / cleared / was rejected at a round (TR1, HR …) use entity interviews, never this field", enumerate: true },
      { name: "drop_stage", type: "text", desc: "for rejected shares: the canonical round where the person was rejected", enumerate: true, synonyms: ["rejected at", "rejection round", "where they drop"] },
      { name: "rounds", type: "text", desc: "every round and its result, e.g. 'Screening Round: Selected; TR Round 1: Rejected'" },
      { name: "shared_on", type: "date", desc: "date the profile first appeared in the company sheet (IST)" },
      { name: "shared_month", type: "text", desc: "YYYY-MM of shared_on", enumerate: true },
      { name: "shared_on_estimated", type: "bool", desc: "true = the profile was already in the sheet when we first read it (late November 2026), so shared_on is an estimate (the résumé date or the sheet's creation date), not the real send day. Say so when dates or time-to-result matter" },
      { name: "outcome_on", type: "date", desc: "date we saw the result change (recorded only since late November 2026; blank for older results)" },
      { name: "hired_month", type: "text", desc: "for selected shares: YYYY-MM the person was hired (the month that company's interview drive ended when the exact day isn't recorded). The ONLY field for \"hired in <month>\"", enumerate: true },
      { name: "last_update_on", type: "date", desc: "date this row last changed in the company sheet (use for \"no update for N days\")" },
      { name: "ctc_min", type: "number", desc: "lower end of the role's CTC in LPA (from the CRP requirement)" },
      { name: "ctc_max", type: "number", desc: "upper end of the role's CTC in LPA" },
      { name: "job_type", type: "text", desc: "job type from the CRP (full time / intern …)", enumerate: true },
      { name: "crp_month", type: "text", desc: "CRP month of the requirement", enumerate: true },
      { name: "job_tech_stack", type: "text", desc: "tech stack the company asked for" },
      { name: "track", type: "text", desc: "the shared person's placement track", enumerate: true },
      { name: "internal_score", type: "number", desc: "the shared person's internal Academy score (0-100)" },
      { name: "yog", type: "number", desc: "the shared person's year of graduation" },
      { name: "person_tech_stack", type: "text", desc: "the shared person's tech stack (pool sheet)" },
      { name: "mentor", type: "text", desc: "the shared person's mentor", enumerate: true },
    ],
  },
  {
    name: "interviews",
    source: "REAL company interviews: dates from the interview schedule, results from the company sheets; our internal assessments are not in here; people in our Academy assessed pool only",
    row: "one round of a COMPANY's interview process for one person (person x company x round)",
    desc: "Company interviews: who has an interview when, with which company and round, and how it went. The ONLY source for questions about interviews, TR1 / TR2 / HR / managerial rounds, upcoming interviews and interview results.",
    synonyms: ["interviews", "company interviews", "company rounds", "interview schedule", "upcoming interviews", "tr1", "tr2", "technical round", "hr round", "managerial round"],
    personKey: "uid",
    uses: ["shares"],
    sql: `select coalesce(s.uid, fi.uid) as uid, pc.name, coalesce(s.company, ${co("fi.company")}) as company, s.role,
        fi.round, fi.round_type, fi.result, fi.interview_on, fi.interview_time, to_char(fi.interview_on, 'YYYY-MM') as interview_month,
        (fi.result in ('cleared', 'rejected', 'result_awaited', 'not_recorded') or (fi.result in ('closed', 'on_hold') and fi.interview_on <= (now() at time zone 'Asia/Kolkata')::date)) as held,
        fi.prep, fi.prep_by, s.status as share_status, s.ctc_min, s.ctc_max,
        coalesce(nullif(ps.track, ''), nullif(pc.sheet_track, '')) as track, nullif(pc.mentor_name, '') as mentor, s.shared_on, s.last_update_on, iar.internal_score
      from fact_interviews fi
      left join shares s on s.share_id = fi.share_id
      ${POOL_JOIN("pc", "coalesce(s.uid, fi.uid)")}
      left join app.pool_state ps on ps.uid = pc.uid
      left join placement.academy_records iar on iar.uid = pc.uid
      where fi.share_id is null or s.share_id is not null`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "company", type: "text", desc: "company holding the interview" },
      { name: "role", type: "text", desc: "role" },
      { name: "round", type: "text", desc: "round of the company's process (TR1 = Technical round 1, MR = Managerial round)", enumerate: true, synonyms: ["tr1", "tr2", "mr", "hr"] },
      { name: "round_type", type: "text", desc: "interview (a person talks to the company), test (online / written test), assignment (take-home). To COUNT interviews ALWAYS filter round_type = interview", enumerate: true },
      {
        name: "result",
        type: "text",
        desc: "upcoming (today or later), to_be_scheduled (due, no date yet), result_awaited (held, company has not answered), cleared, rejected, no_show, on_hold, closed (company closed the role before a result), cancelled, not_recorded (held long ago, no result written)",
        enumerate: true,
      },
      { name: "held", type: "bool", desc: "true = the interview took place (whatever came of it). To count interviews that happened / were held / conducted filter held eq true; no-shows, cancelled and future ones are not held" },
      { name: "interview_on", type: "date", desc: "interview date (IST). Known only for interviews that are in the schedule; blank = date not recorded" },
      { name: "interview_time", type: "text", desc: "time (IST)" },
      { name: "interview_month", type: "text", desc: "YYYY-MM of interview_on", enumerate: true },
      { name: "prep", type: "text", desc: "did our team give interview prep for it: done, pending, no_response (candidate did not pick up), missed, not_needed, not_informed, rescheduled, cancelled", enumerate: true },
      { name: "prep_by", type: "text", desc: "team member giving the prep" },
      { name: "share_status", type: "text", desc: "where the person stands with that company now (same values as shares.status)", enumerate: true },
      { name: "ctc_min", type: "number", desc: "lower end of the role's CTC in LPA" },
      { name: "ctc_max", type: "number", desc: "upper end of the role's CTC in LPA" },
      { name: "track", type: "text", desc: "the person's placement track" },
      { name: "mentor", type: "text", desc: "the person's mentor", enumerate: true },
      { name: "shared_on", type: "date", desc: "date the profile was sent to that company" },
      { name: "last_update_on", type: "date", desc: "date the person's row last changed in the company sheet" },
      { name: "internal_score", type: "number", desc: "the person's INTERNAL Academy score (0-100), only to compare people who cleared with people who were rejected" },
    ],
  },
  {
    name: "job_matches",
    source: "possible matches found by our own matching job from resumes and job descriptions; suggestions to check, not applications",
    row: "one pool person who looks like a fit for one OPEN company role and has not been sent for it yet",
    desc: "Who to push next: people whose resume matches an open requirement, with the match score, the matched skills and the missing ones.",
    synonyms: ["suggestions", "who should we send", "best fit", "who fits", "candidates to push", "matches"],
    personKey: "uid",
    uses: ["requirements"],
    sql: `select g.uid, pc.name, ${co("g.company")} as company, coalesce(nullif(g.role, ''), rq.role) as role, g.match_pct, g.matched as matched_skills, g.missing as missing_skills,
        g.status, g.internal_score, nullif(pc.mentor_name, '') as mentor, coalesce(nullif(ps.track, ''), nullif(pc.sheet_track, '')) as track,
        (g.created_at at time zone 'Asia/Kolkata')::date as found_on, rq.openings, rq.ctc_min, rq.ctc_max
      from app.suggestions g
      ${POOL_JOIN("pc", "g.uid")}
      left join app.pool_state ps on ps.uid = g.uid
      join lateral (select r.role, r.openings, r.ctc_min, r.ctc_max from requirements r where r.job_id = g.job_id and r.state = 'open' limit 1) rq on true
      where g.status in ('new', 'asked')`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "company", type: "text", desc: "company with the open role" },
      { name: "role", type: "text", desc: "open role" },
      { name: "match_pct", type: "number", desc: "how well the resume fits the job, 0-100" },
      { name: "matched_skills", type: "text[]", desc: "job skills the resume shows" },
      { name: "missing_skills", type: "text[]", desc: "job skills the resume does not show" },
      { name: "status", type: "text", desc: "new (nobody acted yet), asked (the mentor asked the person to apply)", enumerate: true },
      { name: "internal_score", type: "number", desc: "internal Academy score" },
      { name: "mentor", type: "text", desc: "the person's mentor", enumerate: true },
      { name: "track", type: "text", desc: "the person's track" },
      { name: "found_on", type: "date", desc: "date the match was found" },
      { name: "openings", type: "number", desc: "openings of the role" },
      { name: "ctc_min", type: "number", desc: "lower end of CTC in LPA" },
      { name: "ctc_max", type: "number", desc: "upper end of CTC in LPA" },
    ],
  },
  {
    name: "applications",
    row: "one HubSpot job application by an ASSESSED POOL person only (for every application a company / role / month received, everyone included, use job_applications)",
    desc: "Jobs the ASSESSED POOL applied to (HubSpot) and the stage each application reached. Only applications by assessed pool people are here: for how many applications a company / role / month received in all (everyone who applied), or applications from people outside the assessed pool, use job_applications.",
    synonyms: ["applied", "job applications", "hubspot"],
    personKey: "uid",
    sql: `select h.uid, pc.name, h.job_id,
        ${co("split_part(d.deal_name, ' - ', 1)")} as company,
        nullif(substr(d.deal_name, length(split_part(d.deal_name, ' - ', 1)) + 4), '') as role,
        trim(h.stage) as stage,
        ${APPLICATION_STAGE_GROUP("h.stage")} as stage_group,
        case when h.stage ~* 'rejected|not selected' then ${canonicalRound("regexp_replace(h.stage, '\\s*(rejected|not selected).*$', '', 'i')")} end as drop_stage,
        (h.applied_at at time zone 'Asia/Kolkata')::date as applied_on,
        to_char(h.applied_at at time zone 'Asia/Kolkata', 'YYYY-MM') as applied_month,
        (h.fetched_at at time zone 'Asia/Kolkata')::date as stage_read_on,
        cr.ctc_min, cr.ctc_max
      from app.hubspot_applications h
      ${POOL_JOIN("pc", "h.uid")}
      left join app.hubspot_deals d on d.deal_id = h.job_deal_id
      left join lateral (
        select ${ctcExpr("r.ctc_text", "min")} as ctc_min, ${ctcExpr("r.ctc_text", "max")} as ctc_max
        from app.crp_requirements r where r.job_id = h.job_id order by r.listed_at desc nulls last limit 1
      ) cr on true`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "job_id", type: "text", desc: "job id" },
      { name: "company", type: "text", desc: "company (from the HubSpot job deal name)" },
      { name: "role", type: "text", desc: "role (from the HubSpot job deal name)" },
      { name: "stage", type: "text", desc: "HubSpot application stage, as written", enumerate: true },
      { name: "stage_group", type: "text", desc: "applied, progressing, in_process, rejected, no_show, closed, hired, other", enumerate: true },
      { name: "drop_stage", type: "text", desc: "for rejected applications: canonical round of rejection", enumerate: true },
      { name: "applied_on", type: "date", desc: "application date (IST)" },
      { name: "applied_month", type: "text", desc: "YYYY-MM of applied_on", enumerate: true },
      { name: "stage_read_on", type: "date", desc: "date we last read this stage from HubSpot (each application is re-read every few days)" },
      { name: "ctc_min", type: "number", desc: "lower end of the job's CTC in LPA (CRP)" },
      { name: "ctc_max", type: "number", desc: "upper end of the job's CTC in LPA (CRP)" },
    ],
  },
  {
    name: "job_applications",
    source: "HubSpot job applications from EVERYONE who applied; people outside the assessed pool are counted but not identified",
    row: "one HubSpot job application by ANYONE who applied, assessed pool or not (most applicants are outside the pool: their applications are counted, but who they are is not stored, so never count them as people). Use it for how many applications a company / role / month received in all",
    desc: "EVERY application a job received in HubSpot, including people who are not in the assessed pool (most applicants). Use it for how many applications a company / role / month got in all, and for applications from people outside the assessed pool. Who those people are is not stored: they have no name, uid or product, so count their applications, never their people. from_pool = true marks an application by an assessed pool person (the only ones with uid and name; entity applications has more detail on them).",
    synonyms: ["all applications", "applications received", "total applications", "applicants", "everyone who applied", "non-assessed applications", "outside the pool"],
    noStats: true,
    sql: `select h.deal_id as application_id, h.job_id,
        ${co("split_part(d.deal_name, ' - ', 1)")} as company,
        nullif(substr(d.deal_name, length(split_part(d.deal_name, ' - ', 1)) + 4), '') as role,
        trim(h.stage) as stage,
        ${APPLICATION_STAGE_GROUP("h.stage")} as stage_group,
        (pc.uid is not null) as from_pool,
        case when pc.uid is not null then 'Academy assessed (in our pool)' else 'not in the assessed pool (not identified)' end as applicant_type,
        pc.uid, pc.name,
        (h.applied_at at time zone 'Asia/Kolkata')::date as applied_on,
        to_char(h.applied_at at time zone 'Asia/Kolkata', 'YYYY-MM') as applied_month,
        cr.ctc_min, cr.ctc_max
      from app.hubspot_applications h
      left join app.pool_candidates pc on pc.uid = h.uid and pc.removed_at is null
      left join app.hubspot_deals d on d.deal_id = h.job_deal_id
      left join (select distinct on (r.job_id) r.job_id, ${ctcExpr("r.ctc_text", "min")} as ctc_min, ${ctcExpr("r.ctc_text", "max")} as ctc_max
                 from app.crp_requirements r where nullif(r.job_id, '') is not null order by r.job_id, r.listed_at desc nulls last) cr on cr.job_id = h.job_id`,
    fields: [
      { name: "application_id", type: "text", desc: "application id (one per application)" },
      { name: "job_id", type: "text", desc: "job id" },
      { name: "company", type: "text", desc: "company (from the HubSpot job deal name)" },
      { name: "role", type: "text", desc: "role (from the HubSpot job deal name)" },
      { name: "stage", type: "text", desc: "HubSpot application stage, as written" },
      { name: "stage_group", type: "text", desc: "applied, progressing, in_process, rejected, no_show, closed, hired, other" },
      { name: "from_pool", type: "bool", desc: "true = the applicant is in our assessed pool (Academy assessed); false = not in the assessed pool, not identified" },
      { name: "applicant_type", type: "text", desc: "'Academy assessed (in our pool)' or 'not in the assessed pool (not identified)'" },
      { name: "uid", type: "text", desc: "person UID, only for assessed pool applicants (blank for everyone else)" },
      { name: "name", type: "text", desc: "person's name, only for assessed pool applicants (blank for everyone else)" },
      { name: "applied_on", type: "date", desc: "application date (IST)" },
      { name: "applied_month", type: "text", desc: "YYYY-MM of applied_on" },
      { name: "ctc_min", type: "number", desc: "lower end of the job's CTC in LPA (CRP)" },
      { name: "ctc_max", type: "number", desc: "upper end of the job's CTC in LPA (CRP)" },
    ],
  },
  {
    name: "reviews",
    source: "OUR shortlisting decisions before a profile is sent; companies' own reasons for rejecting are NOT recorded in this data",
    row: "our internal shortlisting review of one person's application to one job",
    desc: "Whether WE sent the profile to the company after applying, and the main reason when we did not (resume rejection analysis).",
    synonyms: ["shortlisting", "resume rejection", "not shortlisted", "not sent", "internal review"],
    personKey: "uid",
    sql: `select a.uid, pc.name, a.job_id, cr.company, cr.role, cr.ctc_min, cr.ctc_max, a.applied, a.sent, a.decision,
        nullif(a.primary_reason, '') as primary_reason, coalesce(a.reasons, '{}') as reasons,
        (a.created_at at time zone 'Asia/Kolkata')::date as reviewed_on
      from app.application_reviews a
      ${POOL_JOIN("pc", "a.uid")}
      left join lateral (select ${co("r.company")} as company, nullif(r.role, '') as role, ${ctcExpr("r.ctc_text", "min")} as ctc_min, ${ctcExpr("r.ctc_text", "max")} as ctc_max from app.crp_requirements r where r.job_id = a.job_id order by r.listed_at desc nulls last limit 1) cr on true`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "job_id", type: "text", desc: "job id" },
      { name: "company", type: "text", desc: "company of the job" },
      { name: "role", type: "text", desc: "role of the job" },
      { name: "ctc_min", type: "number", desc: "lower end of the job's CTC in LPA (CRP); use it for \"8 LPA+\" questions about reviews" },
      { name: "ctc_max", type: "number", desc: "upper end of the job's CTC in LPA (CRP)" },
      { name: "applied", type: "bool", desc: "the person applied" },
      { name: "sent", type: "bool", desc: "true = we shared the profile with the company; false = not sent by us" },
      { name: "decision", type: "text", desc: "company decision recorded on the review (selected / rejected), often empty", enumerate: true },
      { name: "primary_reason", type: "text", desc: "main reason. For \"why we did not send\" ALWAYS also filter sent = false (the same reason text can appear on sent reviews)", enumerate: true },
      { name: "reasons", type: "text[]", desc: "all reasons recorded" },
      { name: "reviewed_on", type: "date", desc: "date of the review (IST)" },
    ],
  },
  {
    name: "scores",
    source: "INTERNAL assessments our own team conducts; never a company interview",
    row: "one INTERNAL assessment result of a pool person (an exam or mock round we conduct ourselves)",
    desc: "Marks in our own assessments: DSA / frontend / backend / software offline exams, competency rounds, internal mock rounds. NOT company interviews.",
    synonyms: ["marks", "internal assessment", "exam", "internal marks", "internal scores"],
    personKey: "uid",
    sql: `select pc.uid, pc.name, coalesce(asm.label, sc.assessment) as assessment, sc.assessment as assessment_key,
        sc.score, sc.max_score, round(100 * sc.score / nullif(sc.max_score, 0), 1) as pct,
        sc.taken_on, nullif(sc.result, '') as result, sc.passed, sc.attempt
      from placement.assessment_scores sc
      join placement.candidates c on c.id = sc.candidate_id
      ${POOL_JOIN("pc", "c.user_id")}
      left join placement.assessments asm on asm.key = sc.assessment`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "assessment", type: "text", desc: "assessment name", enumerate: true },
      { name: "assessment_key", type: "text", desc: "assessment key (dsa_offline, frontend_offline, bucket_b_tr1 …)", enumerate: true },
      { name: "score", type: "number", desc: "marks scored" },
      { name: "max_score", type: "number", desc: "maximum marks" },
      { name: "pct", type: "number", desc: "score as a percentage of max" },
      { name: "taken_on", type: "date", desc: "date taken" },
      { name: "result", type: "text", desc: "result text", enumerate: true },
      { name: "passed", type: "bool", desc: "passed / cleared" },
      { name: "attempt", type: "text", desc: "attempt label" },
    ],
  },
  {
    name: "requirements",
    row: "one company requirement (role) from the CRPs master",
    desc: "Company requirements: openings, CTC, tech stack, CRP month, how many Academy profiles were sent.",
    synonyms: ["crp", "jobs", "openings", "positions", "companies", "roles", "requirements"],
    sql: `select ${co("r.company")} as company, nullif(r.role, '') as role, nullif(r.job_id, '') as job_id, nullif(r.job_type, '') as job_type,
        nullif(r.crp_month, '') as crp_month, r.crp_year, nullif(r.id_month, '') as id_month, r.id_year, r.openings,
        nullif(r.ctc_text, '') as ctc_text, ${ctcExpr("r.ctc_text", "min")} as ctc_min, ${ctcExpr("r.ctc_text", "max")} as ctc_max,
        nullif(r.final_status, '') as final_status, nullif(r.stage, '') as stage, nullif(r.id_status, '') as id_status,
        (case when nullif(trim(r.final_status), '') is not null then (case when r.final_status ~* 'closed|no candidate selected|cancel|not hired|filled|withdrawn|dropped' then 'closed' when r.final_status ~* 'hold' then 'on_hold' else 'open' end)
              when nullif(trim(r.stage), '') is not null then (case when r.stage ~* 'closed' then 'closed' when r.stage ~* 'hold' then 'on_hold' else 'open' end)
              when nullif(trim(r.id_status), '') is not null then (case when r.id_status ~* 'requirement closed|id done' then 'closed' when r.id_status ~* 'hold' then 'on_hold' else 'open' end)
              else 'unknown' end) as state,
        r.academy_sent, r.assessed_sent, r.non_assessed_sent, coalesce(sc.n, 0)::int as profiles_in_sheet, nullif(r.tech_stack, '') as tech_stack, nullif(r.pass_out, '') as pass_out,
        nullif(r.interview_process, '') as interview_process, (r.listed_at at time zone 'Asia/Kolkata')::date as listed_on,
        nullif(r.requested, '') as requested, nullif(r.ise, '') as ise, nullif(r.crm, '') as crm, r.crp_week,
        nullif(array_to_string(d.mandatory_tech, ', '), '') as mandatory_tech, nullif(array_to_string(d.optional_tech, ', '), '') as optional_tech,
        nullif(left(regexp_replace(coalesce(nullif(d.shortlisting_remarks, ''), d.remarks, ''), '\\s+', ' ', 'g'), 600), '') as company_brief
      from app.crp_requirements r
      left join app.hubspot_deals d on d.deal_id = r.hubspot_deal_id
      left join lateral (select count(*) as n from app.company_shares s ${POOL_JOIN("pcs", "s.uid")} left join fact_requirement fr on fr.share_id = s.id
                 where s.sheet_id = r.sheet_id and s.removed_at is null and coalesce(s.tab, '') !~* '${APPLICATIONS_TAB_RE}' and (fr.key is null or fr.key = r.key)) sc on true`,
    fields: [
      { name: "company", type: "text", desc: "company name" },
      { name: "role", type: "text", desc: "role" },
      { name: "job_id", type: "text", desc: "job id" },
      { name: "job_type", type: "text", desc: "full time / intern …", enumerate: true },
      { name: "crp_month", type: "text", desc: "CRP month label", enumerate: true },
      { name: "crp_year", type: "number", desc: "CRP year" },
      { name: "id_month", type: "text", desc: "month the interview drive (ID) was done", enumerate: true },
      { name: "id_year", type: "number", desc: "year of the ID" },
      { name: "openings", type: "number", desc: "number of openings / positions" },
      { name: "ctc_text", type: "text", desc: "CTC as written" },
      { name: "ctc_min", type: "number", desc: "lower end of CTC in LPA (null for stipends in K)" },
      { name: "ctc_max", type: "number", desc: "upper end of CTC in LPA" },
      { name: "state", type: "text", desc: "is the role still running NOW: open, on_hold, closed. Use it for \"open / active roles\"", enumerate: true },
      { name: "final_status", type: "text", desc: "requirement final status", enumerate: true },
      { name: "stage", type: "text", desc: "requirement stage", enumerate: true },
      { name: "id_status", type: "text", desc: "ID status", enumerate: true },
      { name: "academy_sent", type: "number", desc: "Academy profiles sent (as counted in the CRPs master) — the one to use for \"profiles sent\"" },
      { name: "assessed_sent", type: "number", desc: "only the ASSESSED part of academy_sent; use it only when the question says assessed" },
      { name: "non_assessed_sent", type: "number", desc: "the NON-assessed part of academy_sent (a count only; their names are not in this data)" },
      { name: "profiles_in_sheet", type: "number", desc: "assessed Academy profiles found in this role's own company sheet. A role with NO profile sent = academy_sent 0 AND profiles_in_sheet 0 (the CRPs count is often updated late)" },
      { name: "tech_stack", type: "text", desc: "required tech stack" },
      { name: "pass_out", type: "text", desc: "eligible graduation years" },
      { name: "interview_process", type: "text", desc: "interview process described" },
      { name: "listed_on", type: "date", desc: "date the row was last listed" },
      { name: "requested", type: "text", desc: "which profiles the company asked for, as written in the CRPs master (for example 'Academy Assessed Pool')", enumerate: true },
      { name: "ise", type: "text", desc: "our team member (ISE) who handles this requirement, as written in the CRPs master", enumerate: true },
      { name: "crm", type: "text", desc: "our CRM owner of this requirement, as written in the CRPs master", enumerate: true },
      { name: "crp_week", type: "number", desc: "week (1-6) of the CRP month the requirement came in: the nearest thing to when the drive started (no start date is recorded)" },
      { name: "mandatory_tech", type: "text", desc: "must-have skills for the role (HubSpot job)" },
      { name: "optional_tech", type: "text", desc: "good-to-have skills (HubSpot job)" },
      { name: "company_brief", type: "text", desc: "what the company told us about the role / the profiles it wants (HubSpot remarks)" },
    ],
  },
  {
    name: "events",
    row: "one mentor action on a pool person (meeting, call, WhatsApp, priority change …)",
    desc: "Mentor activity log for the pool.",
    synonyms: ["activity", "meetings", "calls", "mentor activity", "follow ups"],
    personKey: "uid",
    sql: `select e.uid, pc.name, e.action, nullif(e.value, '') as value, coalesce(u.name, 'someone') as actor,
        (e.at at time zone 'Asia/Kolkata')::date as on_date, to_char(e.at at time zone 'Asia/Kolkata', 'YYYY-MM') as month
      from app.pool_events e
      ${POOL_JOIN("pc", "e.uid")}
      left join app.users u on u.email = e.actor_email`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "action", type: "text", desc: "meeting, call, whatsapp, priority, feedback_doc, track, tags, email", enumerate: true },
      { name: "value", type: "text", desc: "detail of the action" },
      { name: "actor", type: "text", desc: "team member who did it", enumerate: true },
      { name: "on_date", type: "date", desc: "date (IST)" },
      { name: "month", type: "text", desc: "YYYY-MM", enumerate: true },
    ],
  },
  {
    name: "feedback",
    source: "reasons written by US in our feedback docs to the few candidates who have one, one row per candidate AND job (not per candidate); companies' own reasons are not recorded",
    row: "one job line of a candidate's Resume Rejection Analysis doc (our written feedback to the candidate)",
    desc: "Per candidate and job: the result and OUR written reason (e.g. the job's core skills not used in any project). Few candidates so far.",
    synonyms: ["resume rejection analysis", "feedback doc", "candidate feedback", "rejection reason"],
    personKey: "uid",
    sql: `select d.uid, pc.name, ${co("j->>'company'")} as company, nullif(j->>'role', '') as role, nullif(j->>'result', '') as result,
        nullif(j->>'outcome', '') as outcome, nullif(nullif(trim(j->>'reason'), ''), '–') as reason, (case j->>'reasonKey' ${Object.entries(FEEDBACK_REASONS).map(([k, v]) => `when '${k}' then '${v}'`).join(" ")} else nullif(j->>'reasonKey', '') end) as reason_key,
        d.period_from, d.period_to
      from app.candidate_feedback_docs d
      ${POOL_JOIN("pc", "d.uid")}
      cross join lateral jsonb_array_elements(case when jsonb_typeof(d.content->'jobs') = 'array' then d.content->'jobs' else '[]'::jsonb end) j`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "company", type: "text", desc: "company of the job" },
      { name: "role", type: "text", desc: "role of the job" },
      { name: "result", type: "text", desc: "result as written in the doc (e.g. 'Selected by company; TR1 cleared', 'Not selected')" },
      { name: "outcome", type: "text", desc: "selected, not_shortlisted, not_forwarded, awaited, closed, no_show", enumerate: true },
      { name: "reason", type: "text", desc: "our written reason for that job" },
      { name: "reason_key", type: "text", desc: "our reason group for that job", enumerate: true },
      { name: "period_from", type: "date", desc: "start of the period the doc covers" },
      { name: "period_to", type: "date", desc: "end of the period the doc covers" },
    ],
  },
  {
    name: "internal_rounds",
    source: "INTERNAL mock rounds our own team conducts; never a company interview",
    row: "one INTERNAL Academy mock round (a round our own team conducts, by bucket) of a pool person",
    desc: "Our own internal mock rounds. Use ONLY when the question says internal / mock / Academy round. 'TR1', 'TR2' or 'interview' alone means the company's round: use interviews.",
    synonyms: ["internal mock rounds", "internal rounds", "academy mock rounds"],
    personKey: "uid",
    sql: `select pc.uid, pc.name, ar.bucket::text as bucket, ar.round, ar.score, nullif(ar.status, '') as status, ar.cleared
      from placement.academy_rounds ar
      join placement.candidates c on c.id = ar.candidate_id
      ${POOL_JOIN("pc", "c.user_id")}`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "bucket", type: "text", desc: "Academy bucket", enumerate: true },
      { name: "round", type: "number", desc: "internal round number: 1 = our Academy TR-1 (the internal / mock TR1 of the person's bucket), 2 = our Academy TR-2 (internal / mock TR2). 'mock TR1' or 'internal TR1' = round 1" },
      { name: "score", type: "number", desc: "score" },
      { name: "status", type: "text", desc: "status text", enumerate: true },
      { name: "cleared", type: "bool", desc: "cleared the round" },
    ],
  },
  {
    name: "resumes",
    row: "one resume file a pool person used: with one job application, or on a profile we sent to a company",
    desc: "Resume LINKS: which resume a person applied with or we sent, to which company and role, and when. The only source for 'give me the resume / resume link / CV of X' and for resume links by company or period. The resume's text is in documents.",
    synonyms: ["resume link", "resume links", "cv", "cv link", "resume pdf", "resume file", "resume url"],
    personKey: "uid",
    sql: `select x.uid, pc.name, x.company, x.role, x.via, x.on_date, to_char(x.on_date, 'YYYY-MM') as month, x.resume_url
      from (
        select j.uid, ${co("r.company")} as company, nullif(r.role, '') as role, 'applied' as via,
               (coalesce(j.applied_at, j.first_seen_at) at time zone 'Asia/Kolkata')::date as on_date, j.resume_url
        from app.job_applications j
        left join lateral (select r.company, r.role from app.crp_requirements r where r.job_id = j.job_id order by r.listed_at desc nulls last limit 1) r on true
        where j.removed_at is null and j.resume_url ~ '^https?://'
        union all
        select s.uid, ${co("s.company")}, nullif(s.role, ''), 'sent_by_us', (s.first_seen_at at time zone 'Asia/Kolkata')::date, s.resume_url
        from app.company_shares s
        where s.removed_at is null and s.resume_url ~ '^https?://' and coalesce(s.tab, '') !~* '${APPLICATIONS_TAB_RE}'
      ) x
      ${POOL_JOIN("pc", "x.uid")}`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "company", type: "text", desc: "company of the job applied to, or the company we sent the profile to" },
      { name: "role", type: "text", desc: "role" },
      { name: "via", type: "text", desc: "applied (the person applied to the job with this resume) or sent_by_us (the resume on a profile we sent to the company)", enumerate: true },
      { name: "on_date", type: "date", desc: "date of the application, or the date we sent the profile (IST)" },
      { name: "month", type: "text", desc: "YYYY-MM of on_date" },
      { name: "resume_url", type: "text", desc: "link to the resume file. Never write it out: the screen turns it into an 'Open resume' link" },
    ],
  },
  {
    name: "documents",
    row: "one searchable piece (~1,500 characters) of a resume, an RSA interview note or a candidate feedback doc",
    desc: "Text of documents (migration 030): resumes of pool people, RSA interview notes, candidate feedback docs. Phone numbers and e-mails are removed.",
    synonyms: ["resume", "resumes", "cv", "resume text", "rsa", "interview notes", "feedback doc"],
    personKey: "uid",
    sql: `select d.uid, coalesce(pc.name, d.person_name) as name, d.kind as doc_type, ${co("d.company")} as company,
        c.section, c.text, d.title
      from chat.chunks c
      join chat.documents d on d.id = c.document_id and d.status = 'ok'
      left join (select uid, max(name) as name from app.pool_candidates where removed_at is null group by uid) pc on pc.uid = d.uid
      where d.uid is null or pc.uid is not null`,
    fields: [
      { name: "uid", type: "text", desc: "person UID (a person can have several resumes)" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "doc_type", type: "text", desc: "resume / rsa / feedback", enumerate: true },
      { name: "company", type: "text", desc: "company the doc is about (RSA notes)" },
      { name: "section", type: "text", desc: "resume section of the piece (projects, experience, skills …) when a heading was found" },
      { name: "text", type: "text", desc: "the text. Keyword questions (\"how many resumes mention Kubernetes\") = filter text contains + count_distinct uid; for meaning questions use the search tool" },
      { name: "title", type: "text", desc: "doc title" },
    ],
  },
  {
    name: "skill_match",
    row: "one (profile we sent to a company × one must-have skill of the job it was sent for) with whether the skill appears in the person's resume",
    desc: "Must-have skills of the job each profile was sent for (its CRP requirement's HubSpot job) checked against the resume text of each person we sent (word match, common spellings included, in any resume we have of the person).",
    synonyms: ["skill match", "must-have coverage", "resume vs requirement", "skills in resume"],
    personKey: "uid",
    uses: ["shares"],
    noStats: true,
    // each profile is checked against the must-haves of its OWN job (the requirement the shares entity picks for its sheet),
    // not every job of the company: a Backend Intern profile was counted as missing the React Native intern's skills
    // (2026-12-26 review). The résumé text is read once per profile, the skills once per job.
    // 2026-12-27: a sheet role written "Backend Intern || Batch 1 || JD-2" matched no requirement by name and took the newest
    // one (the React Native intern), so 6 Backend profiles were checked for React Native skills; a requirement whose role,
    // before its " – " detail, appears in the sheet role now comes first (the shares entity picks the same way)
    sql: `with req_skills as materialized (
        select k.key, k.skill, (select array_agg('% ' || f || ' %') from unnest(coalesce(sf.forms, array[k.norm, replace(k.norm, ' ', ''), k.norm || 's'])) f) as patterns
        from (
          select distinct r.key, lower(trim(x)) as skill, trim(regexp_replace(lower(x), '[^a-z0-9+#]+', ' ', 'g')) as norm
          from app.crp_requirements r join app.hubspot_deals d on d.deal_id = r.hubspot_deal_id cross join lateral unnest(d.mandatory_tech) as x
        ) k
        left join (values ${skillFormsValues()}) sf(norm, forms) on sf.norm = k.norm
        where k.norm <> '' and k.norm not in (${notCheckableList()})
      ), share_req as materialized (
        select distinct on (cs.id) cs.id as share_id, r.key
        from app.company_shares cs join app.crp_requirements r on r.sheet_id = cs.sheet_id left join fact_requirement fr on fr.share_id = cs.id
        where cs.removed_at is null
        order by cs.id, (r.key = fr.key) desc nulls last, (lower(r.role) = lower(cs.role)) desc,
          coalesce(position(lower(nullif(trim(split_part(r.role, '–', 1)), '')) in lower(cs.role)) > 0, false) desc, r.listed_at desc nulls last
      )
      select s.uid, s.name, s.company, s.role, s.status, s.drop_stage, t.skill, (rs.txt is not null) as resume_on_file, t.in_resume
      from shares s
      join share_req rq on rq.share_id = s.share_id
      left join lateral (
        select ' ' || regexp_replace(lower(string_agg(c.text, ' ')), '[^a-z0-9+#]+', ' ', 'g') || ' ' as txt
        from chat.documents d join chat.chunks c on c.document_id = d.id
        where d.uid = s.uid and d.kind = 'resume' and d.status = 'ok'
      ) rs on true
      join lateral (select k.skill, case when rs.txt is not null then rs.txt like any (k.patterns) end as in_resume from req_skills k where k.key = rq.key) t on true`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "company", type: "text", desc: "company the profile was sent to" },
      { name: "role", type: "text", desc: "role" },
      { name: "status", type: "text", desc: "share status (selected, rejected, in_process …)" },
      { name: "drop_stage", type: "text", desc: "round of rejection" },
      { name: "skill", type: "text", desc: "one must-have skill of the company" },
      { name: "resume_on_file", type: "bool", desc: "we have a readable resume of this person" },
      { name: "in_resume", type: "bool", desc: "the skill appears in the person's resume (null when no resume on file)" },
    ],
  },
  {
    name: "all_candidates",
    source: "our own placement records of every product (Academy, Edge 2.0, Edge 1.0); Academy learners who are not assessed and have no Academy marks are not in them",
    row: "one person known to the placement team in ANY product: Academy assessed (the pool), Academy non-assessed, Edge 2.0 or Edge 1.0",
    desc: "Which product someone is from, and how many people each product has. The ONLY entity with Edge people and non-assessed Academy people: every other entity covers the Academy assessed pool only. 'Academy non-assessed' here = has Academy marks but is not in the assessed pool; Academy learners with no marks at all are not in the data.",
    synonyms: ["edge", "edge candidates", "edge 2.0", "edge 1.0", "non-assessed academy", "not assessed", "which product", "every product", "all candidates", "everyone we know"],
    personKey: "uid",
    sql: `select coalesce(c.user_id, pc.uid) as uid, coalesce(pc.name, c.name) as name,
        case when pc.uid is not null then 'Academy assessed' when m.candidate_id is not null then 'Academy non-assessed' when e2.candidate_id is not null then 'Edge 2.0' when e1.candidate_id is not null then 'Edge 1.0' else 'Not known' end as product,
        nullif(concat_ws(', ', case when (pc.uid is not null or m.candidate_id is not null) and e2.candidate_id is not null then 'Edge 2.0' end,
          case when (pc.uid is not null or m.candidate_id is not null or e2.candidate_id is not null) and e1.candidate_id is not null then 'Edge 1.0' end), '') as also_in,
        case when pc.uid is not null then coalesce(ar.stage_label, cs.best_label) when m.candidate_id is not null then coalesce(ar.stage_label, 'Academy marks, not in the assessed pool')
          when e2.candidate_id is not null then e2.stage_label else e1.stage_label end as internal_stage,
        case when pc.uid is not null or m.candidate_id is not null then ar.internal_score when e2.candidate_id is not null then e2.internal_score else e1.internal_score end as internal_score,
        coalesce(cp.yog, ar.yog, pc.yog) as yog, coalesce(nullif(cp.college, ''), nullif(pc.college, '')) as college, nullif(cp.degree, '') as degree, nullif(cp.department, '') as branch
      from placement.candidates c
      full join (select * from app.pool_candidates where removed_at is null) pc on pc.uid = c.user_id
      left join (select candidate_id from placement.assessment_scores union select candidate_id from placement.academy_records) m on m.candidate_id = c.id
      left join placement.edge2_records e2 on e2.candidate_id = c.id
      left join placement.edge1_records e1 on e1.candidate_id = c.id
      left join placement.candidate_standing cs on cs.candidate_id = c.id
      left join placement.academy_records ar on ar.candidate_id = c.id
      left join placement.candidate_profiles cp on cp.candidate_id = c.id`,
    fields: [
      { name: "uid", type: "text", desc: "person id (UID for Academy, user id for Edge)" },
      { name: "name", type: "text", desc: "full name" },
      { name: "product", type: "text", desc: "the product the person is counted under (one per person)", enumerate: true, synonyms: ["edge or academy", "candidate type", "source"] },
      { name: "also_in", type: "text", desc: "another product the same person also has a record in (blank for most)", enumerate: true },
      { name: "internal_stage", type: "text", desc: "OUR OWN assessment / mock-interview stage label (e.g. 'Edge 2.0 · TR-2 cleared'): our internal rounds, never a company interview" },
      { name: "internal_score", type: "number", desc: "our own internal score of the person (0-100)" },
      { name: "yog", type: "number", desc: "year of graduation", enumerate: true },
      { name: "college", type: "text", desc: "college" },
      { name: "degree", type: "text", desc: "degree" },
      { name: "branch", type: "text", desc: "branch / department" },
    ],
  },
  {
    name: "product_funnel",
    source: "each company sheet's rows, counted by product by the daily sheet read (counts of profiles, not people: one person can be in many sheets)",
    row: "one company role (company sheet tab) × one product: how many profiles of that product were in it and how they ended",
    desc: "Compare PRODUCTS (Academy assessed, Academy non-assessed, Edge 2.0, Edge 1.0) company by company: profiles, hired, rejected, dropped, still in process. Counts of sheet rows (profiles), not people. For the Academy assessed pool alone, `shares` has the person-level detail; use this to compare products.",
    synonyms: ["academy vs edge", "edge vs academy", "product comparison", "by product", "each product", "drive funnel"],
    sql: `select ${co("cs.company")} as company, nullif(trim(f.role), '') as role, f.tab, f.kind, ${productLabel("x.key")} as product,
        coalesce((x.value->>'rows')::int, 0) as profiles, coalesce((x.value->'final'->>'hired')::int, 0) as hired, coalesce((x.value->'final'->>'rejected')::int, 0) as rejected,
        coalesce((x.value->'final'->>'dropped')::int, 0) as dropped, coalesce((x.value->'final'->>'in_process')::int, 0) as in_process,
        nullif(array_to_string(cs.crp_months, ', '), '') as crp_months, (f.computed_at at time zone 'Asia/Kolkata')::date as read_on
      from app.drive_funnels f
      join app.company_sheets cs on cs.sheet_id = f.sheet_id
      cross join lateral jsonb_each(case when jsonb_typeof(f.counts) = 'object' then f.counts else '{}'::jsonb end) x`,
    fields: [
      { name: "company", type: "text", desc: "company" },
      { name: "role", type: "text", desc: "role (tab of the company sheet)" },
      { name: "tab", type: "text", desc: "tab name as written" },
      { name: "kind", type: "text", desc: "shared = profiles WE sent to the company; applied = people who applied themselves (applicant tabs). Comparisons of what we sent use kind = 'shared'", enumerate: true },
      { name: "product", type: "text", desc: "product of the profiles", enumerate: true, synonyms: ["edge or academy", "source"] },
      { name: "profiles", type: "number", desc: "profiles (sheet rows) of that product" },
      { name: "hired", type: "number", desc: "of them, hired" },
      { name: "rejected", type: "number", desc: "of them, rejected by the company" },
      { name: "dropped", type: "number", desc: "of them, the candidate left (backed out, declined, did not attend): not a company rejection" },
      { name: "in_process", type: "number", desc: "of them, no final result yet" },
      { name: "crp_months", type: "text", desc: "CRP month(s) of the company sheet" },
      { name: "read_on", type: "date", desc: "date the sheet was last counted" },
    ],
  },
  {
    name: "product_rounds",
    source: "each company sheet's round columns, counted by product by the daily sheet read (profiles we sent, not people)",
    row: "one round of one company role × one product: how many profiles of that product reached, cleared or were rejected in it",
    desc: "Round by round, by PRODUCT: where Academy profiles drop compared with Edge profiles (resume screening, TR1, HR …). Profiles we sent (applicant tabs left out). Rates: cleared ÷ reached of the same round.",
    synonyms: ["rounds by product", "academy vs edge by round", "drop by product", "round-wise product funnel"],
    sql: `select ${co("cs.company")} as company, nullif(trim(f.role), '') as role, ${productLabel("x.key")} as product, r.ord::int as round_no,
        ${canonicalRound("r.name")} as round, r.name as round_as_written,
        coalesce((x.value->'rounds'->(r.ord::int - 1)->>0)::int, 0) as reached, coalesce((x.value->'rounds'->(r.ord::int - 1)->>1)::int, 0) as cleared,
        coalesce((x.value->'rounds'->(r.ord::int - 1)->>2)::int, 0) as rejected, coalesce((x.value->'rounds'->(r.ord::int - 1)->>3)::int, 0) as no_show,
        coalesce((x.value->'rounds'->(r.ord::int - 1)->>4)::int, 0) as on_hold, coalesce((x.value->'rounds'->(r.ord::int - 1)->>5)::int, 0) as pending
      from app.drive_funnels f
      join app.company_sheets cs on cs.sheet_id = f.sheet_id
      cross join lateral jsonb_each(case when jsonb_typeof(f.counts) = 'object' then f.counts else '{}'::jsonb end) x
      cross join lateral jsonb_array_elements_text(case when jsonb_typeof(f.rounds) = 'array' then f.rounds else '[]'::jsonb end) with ordinality r(name, ord)
      where f.kind = 'shared'`,
    fields: [
      { name: "company", type: "text", desc: "company" },
      { name: "role", type: "text", desc: "role" },
      { name: "product", type: "text", desc: "product of the profiles", enumerate: true, synonyms: ["edge or academy", "source"] },
      { name: "round_no", type: "number", desc: "position of the round in that company's process (1 = first)" },
      { name: "round", type: "text", desc: "canonical round", enumerate: true },
      { name: "round_as_written", type: "text", desc: "round name as written in the sheet" },
      { name: "reached", type: "number", desc: "profiles that reached this round" },
      { name: "cleared", type: "number", desc: "of them, cleared it" },
      { name: "rejected", type: "number", desc: "of them, rejected in it" },
      { name: "no_show", type: "number", desc: "of them, did not attend / left" },
      { name: "on_hold", type: "number", desc: "of them, on hold" },
      { name: "pending", type: "number", desc: "of them, result not in yet" },
    ],
  },
  {
    name: "screening",
    source: "OUR screening tool's scores (fit to the job's must-haves, read from the resume and GitHub), runs from December 2026 on; not the company's view",
    row: "one Academy assessed pool person screened by OUR screening tool for one company role",
    desc: "Why we picked (or did not pick) someone for a company: our tool's fit score, whether the job's must-have skills were met, domain experience, the tool's shortlist and rank, internal standing, GitHub score, where the proof came from and which must-haves were missing. Only screening runs from December 2026 on; earlier sends have no recorded reason.",
    synonyms: ["screening tool", "fit score", "why we sent", "why shortlisted", "our shortlisting score", "must-haves met"],
    personKey: "uid",
    // a run keys each person by the pool uid OR by phone (the 14 Dec SalesDuo run stored phone numbers in uid, and many runs
    // leave uid empty): match the pool on either, the pool's phones read once, so those runs are no longer 0 rows (2026-12-27)
    // a run with a blank company and no "||" in its name ("Business Process Engineering (BPE) Intern") takes its company and
    // role from the CRPs master line of the sheet it read (RUN_SHEET_CRP), so its people count for that company (2026-12-27)
    sql: `with pk as materialized (
        select uid, name, right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) as ph from app.pool_candidates where removed_at is null
      ),
      rc as materialized (
        select ru.id, ru.run_day, ru.mandatory,
          ${co(`regexp_replace(coalesce(nullif(trim(ru.company), ''), case when ru.run_name like '%||%' then trim(split_part(ru.run_name, '||', 1)) end, m.company), '\\s+[-–—]\\s+.*$', '')`)} as company,
          coalesce(nullif(trim(ru.role), ''), case when ru.run_name like '%||%||%' and trim(split_part(ru.run_name, '||', 2)) !~* '^(internal)?$' then trim(split_part(ru.run_name, '||', 2)) end, m.role) as role
        from automation.screening_runs ru left join lateral (${RUN_SHEET_CRP("ru")}) m on true
      )
      select coalesce(pu.uid, pp.uid) as uid, coalesce(pu.name, pp.name) as name, ru.company, ru.role,
        ru.run_day as screened_on, nullif(trim(ru.mandatory), '') as must_haves, r.domain_score as fit_score, r.meets_mandatory as meets_must_haves, r.has_domain_experience,
        r.shortlisted as shortlisted_by_tool, r.rank, nullif(r.internal_label, '') as internal_standing, r.github_score, r.status, nullif(r.excluded_reason, '') as excluded_reason,
        nullif(array_to_string(array(select jsonb_array_elements_text(case when jsonb_typeof(r.detail->'proofSources') = 'array' then r.detail->'proofSources' else '[]'::jsonb end)), ', '), '') as proof_from,
        nullif(array_to_string(array(select jsonb_array_elements_text(case when jsonb_typeof(r.detail->'mustHaves'->'missing') = 'array' then r.detail->'mustHaves'->'missing' else '[]'::jsonb end)), ', '), '') as must_haves_missing
      from automation.screening_results r
      join rc ru on ru.id = r.run_id
      left join pk pu on pu.uid = r.uid
      left join pk pp on pu.uid is null and length(pp.ph) = 10 and pp.ph = right(regexp_replace(coalesce(r.phone, r.uid, ''), '\\D', '', 'g'), 10)
      where coalesce(pu.uid, pp.uid) is not null`,
    fields: [
      { name: "uid", type: "text", desc: "person UID" },
      { name: "name", type: "text", desc: "person's name" },
      { name: "company", type: "text", desc: "company the screening was for" },
      { name: "role", type: "text", desc: "role (blank when the run did not name one)" },
      { name: "screened_on", type: "date", desc: "date of the screening run" },
      { name: "must_haves", type: "text", desc: "the job's must-have skills the tool checked" },
      { name: "fit_score", type: "number", desc: "our tool's fit to the job, 0-100 (from the resume and GitHub)" },
      { name: "meets_must_haves", type: "bool", desc: "the tool found every must-have skill in the person's proof" },
      { name: "has_domain_experience", type: "bool", desc: "the tool found real work or projects in the job's domain" },
      { name: "shortlisted_by_tool", type: "bool", desc: "the tool put the person on its shortlist" },
      { name: "rank", type: "number", desc: "rank in that run (1 = best)" },
      { name: "internal_standing", type: "text", desc: "our internal standing label at the time" },
      { name: "github_score", type: "number", desc: "GitHub code score (blank when not checked)" },
      { name: "status", type: "text", desc: "screened / failed (the tool could not read the resume) / skipped", enumerate: true },
      { name: "excluded_reason", type: "text", desc: "why the tool left the person out, when it did" },
      { name: "proof_from", type: "text", desc: "where the proof was read from (resume, GitHub …)" },
      { name: "must_haves_missing", type: "text", desc: "must-have skills the tool did not find" },
    ],
  },
  {
    // every applicant a run checked, not only our pool: "we got 336 SalesDuo applicants, were the rest weak?" needs the whole
    // applicant tab (336 checked, 171 with every must-have, top 20 shortlisted), which the per-person entity cannot hold
    // (2026-12-27). Re-runs of the same tab are kept, flagged by latest_for_its_tab, so a count is never doubled.
    name: "screening_runs",
    source: "OUR screening tool's runs (December 2026 on): every applicant in the company's applicant tab, from any product or none",
    row: "one run of OUR screening tool for one company role and one applicant tab",
    desc: "How many applicants our tool checked for a company role (everyone in the tab, not only our pool), how many met every must-have skill, passed every check, and made its shortlist (its top N); with how many of them are in our assessed pool. A re-run of the same tab is a second row: count only latest_for_its_tab.",
    synonyms: ["screening run", "applicants checked", "tool shortlist", "top 20", "everyone who applied, by our tool", "were the rest weak"],
    noStats: true,
    // the company and role of a run that names neither come from the CRPs master line of the sheet it read (RUN_SHEET_CRP:
    // JioStar's BPE Intern run, 253 checked, was counted for no company); where the others stopped, from the tool's own reason;
    // and the re-runs of one tab, with the different people shortlisted across them (A.P. Moller: 20 in the latest run, 29
    // across both) (2026-12-27)
    sql: `with pk as materialized (
        select uid, right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) as ph from app.pool_candidates where removed_at is null
      ),
      rc as materialized (
        select ru.id, ru.run_name, ru.source_ref, ru.run_day, ru.top_n, ru.started_at,
          ${co(`regexp_replace(coalesce(nullif(trim(ru.company), ''), case when ru.run_name like '%||%' then trim(split_part(ru.run_name, '||', 1)) end, m.company, ru.run_name), '\\s+[-–—]\\s+.*$', '')`)} as company,
          coalesce(nullif(trim(ru.role), ''), case when ru.run_name like '%||%||%' and trim(split_part(ru.run_name, '||', 2)) !~* '^(internal)?$' then trim(split_part(ru.run_name, '||', 2)) end, m.role) as role
        from automation.screening_runs ru left join lateral (${RUN_SHEET_CRP("ru")}) m on true
      )
      select ru.id::text as run_id, ru.company, ru.role,
        ru.run_day as screened_on, nullif(trim(split_part(ru.source_ref, '·', 2)), '') as applicant_tab, ru.top_n as shortlist_cap,
        count(r.id)::int as applicants_in_run,
        count(r.id) filter (where r.status = 'screened')::int as applicants_checked,
        count(r.id) filter (where r.meets_mandatory)::int as met_every_must_have,
        count(r.id) filter (where r.shortlisted or r.excluded_reason like 'Cleared every gate%')::int as passed_every_check,
        count(r.id) filter (where r.shortlisted)::int as shortlisted,
        count(distinct coalesce(pu.uid, pp.uid))::int as pool_people_checked,
        count(distinct coalesce(pu.uid, pp.uid)) filter (where r.shortlisted)::int as pool_people_shortlisted,
        count(r.id) filter (where r.excluded_reason like 'Domain fit%')::int as below_fit_bar,
        max(substring(r.excluded_reason from 'below the ([0-9]+) bar')::int) as fit_bar,
        count(r.id) filter (where r.excluded_reason ilike 'Miss%')::int as missed_a_must_have,
        count(r.id) filter (where r.excluded_reason ilike 'No domain%')::int as no_domain_experience,
        count(r.id) filter (where r.status = 'failed')::int as could_not_assess,
        row_number() over (partition by ru.company, ru.run_name, ru.source_ref order by ru.started_at desc nulls last, ru.run_day desc) = 1 as latest_for_its_tab,
        (count(*) over (partition by ru.company, ru.run_name, ru.source_ref))::int as runs_of_tab,
        (select count(distinct coalesce(nullif(r2.phone, ''), r2.uid)) from automation.screening_results r2 join automation.screening_runs ru2 on ru2.id = r2.run_id
          where ru2.run_name = ru.run_name and ru2.source_ref is not distinct from ru.source_ref and r2.shortlisted)::int as shortlisted_across_runs_of_tab
      from rc ru
      join automation.screening_results r on r.run_id = ru.id
      left join pk pu on pu.uid = r.uid
      left join pk pp on pu.uid is null and length(pp.ph) = 10 and pp.ph = right(regexp_replace(coalesce(r.phone, r.uid, ''), '\\D', '', 'g'), 10)
      group by ru.id, ru.run_name, ru.source_ref, ru.run_day, ru.top_n, ru.started_at, ru.company, ru.role`,
    fields: [
      { name: "run_id", type: "text", desc: "the run's id" },
      { name: "company", type: "text", desc: "company the run was for" },
      { name: "role", type: "text", desc: "role (blank when the run did not name one)" },
      { name: "screened_on", type: "date", desc: "date of the run" },
      { name: "applicant_tab", type: "text", desc: "the company sheet tab the applicants came from" },
      { name: "shortlist_cap", type: "number", desc: "the shortlist size asked for (top N; blank = no cap)" },
      { name: "applicants_in_run", type: "number", desc: "applicants in the run (everyone in the tab)" },
      { name: "applicants_checked", type: "number", desc: "applicants the tool read and scored" },
      { name: "met_every_must_have", type: "number", desc: "applicants with every must-have skill found" },
      { name: "passed_every_check", type: "number", desc: "applicants who passed every check (shortlisted, or cleared every check but ranked below the top N)" },
      { name: "shortlisted", type: "number", desc: "applicants on the tool's shortlist" },
      { name: "pool_people_checked", type: "number", desc: "of the applicants, people in our assessed pool" },
      { name: "pool_people_shortlisted", type: "number", desc: "of the shortlist, people in our assessed pool" },
      { name: "latest_for_its_tab", type: "bool", desc: "the latest run of this tab (count only these, a re-run is not new applicants)" },
      { name: "below_fit_bar", type: "number", desc: "applicants left out because their fit score was below the run's fit bar (OUR tool's reason)" },
      { name: "fit_bar", type: "number", desc: "the fit score the run asked for (its bar), when it left anyone out for it" },
      { name: "missed_a_must_have", type: "number", desc: "applicants left out for a missing must-have skill (OUR tool's reason)" },
      { name: "no_domain_experience", type: "number", desc: "applicants left out for no internship or work in the job's domain (OUR tool's reason)" },
      { name: "could_not_assess", type: "number", desc: "applicants the tool could not assess (it could not read the resume): a tool error, not a verdict" },
      { name: "runs_of_tab", type: "number", desc: "how many times the tool ran on this applicant tab (re-runs included)" },
      { name: "shortlisted_across_runs_of_tab", type: "number", desc: "different applicants shortlisted across every run of this tab" },
    ],
  },
];

/** Business terms, defined once. DRAFT until the team confirms them. */
export const GLOSSARY: Array<{ term: string; means: string }> = [
  { term: "pool / Academy assessed pool / candidates", means: "rows of `people` (live rows of the Academy > 8 LPA Assessed Pool sheet)" },
  { term: "not assessed / non-assessed / unassessed Academy people", means: "all_candidates.product = 'Academy non-assessed' (Academy marks, not in the assessed pool). Everyone in `people` is assessed (a blank academy_stage or internal_score = not recorded, never 'not assessed'). Academy learners with no marks at all are not in the data. Profiles sent by product: product_funnel" },
  { term: "Edge / Edge 2.0 / Edge 1.0 people, which product someone is from", means: "all_candidates.product (Edge 2.0, Edge 1.0, Academy assessed, Academy non-assessed); every other entity is the Academy assessed pool only" },
  { term: "Academy vs Edge / by product / compare products", means: "product_funnel (profiles, hired, rejected per company role and product; kind = 'shared' for what we sent) and product_rounds (round by round). Counts are profiles (sheet rows), not people" },
  { term: "why we sent / why shortlisted someone", means: "screening (OUR tool's fit score, must-haves met, missing must-haves; December 2026 runs on) with skill_match and reviews; older sends have no recorded reason" },
  { term: "interview / interviews / TR1 / TR2 / HR round / rounds", means: "ALWAYS the company's real interview process = `interviews` (round_type = 'interview' when counting). Our own assessments and mock rounds (`scores`, `internal_rounds`) are used only when the question says marks, score, internal, assessment or mock" },
  { term: "interviews today / this week / upcoming", means: "interviews.interview_on in that period; upcoming = interviews.result = 'upcoming'. Never use shared_on for interviews" },
  { term: "cleared TR1 / cleared an interview", means: "interviews.result = 'cleared' and interviews.round = 'Technical round 1'" },
  { term: "in process / in interviews now / actively interviewing", means: "shares.status in ('in_process','awaiting') (in the company's rounds or waiting for its result; profiles only sent with status 'shared' are NOT in process)" },
  { term: "shared / profiles sent", means: "a row in `shares` (the profile appears in a company sheet). Count people with count_distinct(uid), shares with count" },
  { term: "selected / hired / placed / offer", means: "shares.status = 'selected' (final status Hired)" },
  { term: "rejected / where they drop", means: "shares.status = 'rejected'; shares.drop_stage = the round of rejection" },
  { term: "active / pending / still open", means: "shares.status in ('shared','in_process','awaiting'): the company can still hire (includes profiles sent). on_hold (role paused) and closed (role over) are NOT active" },
  { term: "hired in <month>", means: "shares.status = 'selected' and shares.hired_month = 'YYYY-MM' (never shared_month)" },
  { term: "open roles / active companies", means: "requirements.state = 'open'" },
  { term: "who should we push / send / who fits an open role", means: "rows of `job_matches` (highest match_pct)" },
  { term: "no show", means: "shares.status = 'no_show'" },
  { term: "≥ 8 LPA / 8 LPA+ company", means: "ctc_min >= 8 (CTC in lakhs per annum from the CRP requirement; stipends in K are excluded)" },
  { term: "applied / applications", means: "rows of `applications` (HubSpot)" },
  { term: "not sent by us / not shortlisted by us", means: "reviews.sent = false; reviews.primary_reason says why" },
  { term: "eligible", means: "people.job_eligible = true (internal Job Eligibility tag)" },
  { term: "IIT / NIT / IIIT / BITS (college names)", means: "people.college word IIT (or 'Indian Institute of Technology'): op word, never contains (contains 'IIT' also matches IIIT)" },
  { term: "placement rate", means: "people hired (count_distinct uid in shares status selected) out of people in the pool, and out of people sent; give both with their numbers" },
  { term: "idle / no chances / not active anywhere / not with any company (yet) / no company now", means: "people.uid not_in_entity shares with status in ('shared','in_process','awaiting')" },
  { term: "not placed / unplaced / not hired yet", means: "people.uid not_in_entity shares with status = 'selected' (nothing else: someone in a company's rounds is also not placed yet)" },
  { term: "month", means: "YYYY-MM in IST (e.g. November 2026 = '2026-11')" },
  { term: "conversion / selection rate", means: "selected ÷ shared (state the denominator)" },
];

export const ENTITY_BY_NAME: Record<EntityName, Entity> = Object.fromEntries(ENTITIES.map((e) => [e.name, e])) as Record<EntityName, Entity>;

export function isEntityName(s: string): s is EntityName {
  return s in ENTITY_BY_NAME;
}

export function fieldOf(entity: EntityName, field: string): Field | undefined {
  return ENTITY_BY_NAME[entity].fields.find((f) => f.name === field);
}

/** WITH clause for the entities a query uses (unused entities are not sent to Postgres). */
export function withClause(used: Iterable<EntityName>): string {
  // dependencies first (an entity may read other entities' CTEs, e.g. skill_match → shares, requirements)
  const names: EntityName[] = [];
  const visit = (n: EntityName) => {
    if (names.includes(n)) return;
    for (const d of ENTITY_BY_NAME[n].uses ?? []) visit(d);
    names.push(n);
  };
  Array.from(new Set(used)).filter(isEntityName).forEach(visit);
  if (!names.length) return "";
  // a costly entity is inlined, so each query's own filter (one company) applies before the work, not after
  const parts = names.map((n) => `${n} as ${ENTITY_BY_NAME[n].noStats ? "not materialized " : ""}(${ENTITY_BY_NAME[n].sql})`);
  const all = names.map((n) => ENTITY_BY_NAME[n].sql).join("\n");
  parts.unshift(...factCtes(all));
  if (all.includes("company_alias")) parts.unshift(companyAliasCte());
  return "with " + parts.join(",\n");
}

/** A stage name → its funnel position (for ordering drop stages). */
export function stageOrder(stage: string | null | undefined): number {
  const i = STAGE_ORDER.indexOf(String(stage ?? ""));
  return i < 0 ? 99 : i + 1;
}

export { stageOrderExpr };
