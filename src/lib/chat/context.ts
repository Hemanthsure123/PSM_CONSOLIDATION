import "server-only";
import { withClient } from "@/lib/db/client";
import { istDay } from "@/lib/llm/usage";
import { normRound, phone10 } from "@/lib/mobile/preps/parse";
import { readPrepSnapshot, type PrepSnapshot } from "@/lib/mobile/preps/sheet";
import type { ShareStatus } from "@/lib/mobile/pool/shares";
import { buildFacts, type FactRequirement, type Facts, type FactSchedule, type FactShare } from "./facts";
import { ENTITIES, setCompanyAliases, setFacts, withClause, type EntityName } from "./semantic-model";
import { buildIndex, companyAliases, type RosterIndex } from "./resolver";

/**
 * "Ask the pool" — the data context kept in memory: the name roster (resolver), the real values of
 * enumerable fields (so the planner writes "Technical round 1", not "TR1"), and the DATA VERSION.
 *
 * One read-only round trip loads all of it. It is reloaded when it is older than CONTEXT_TTL_MS; the
 * data version alone is re-checked every VERSION_TTL_MS (a tiny query) and a change reloads the rest.
 * Answers are cached per data version, so a cached answer is never served after the data changed
 * (beyond VERSION_TTL_MS).
 */

export interface DataContext {
  version: string;
  loadedAt: number;
  checkedAt: number;
  index: RosterIndex;
  /** entity.field → [value, count] most frequent first. */
  enums: Record<string, Array<[string, number]>>;
  counts: Record<EntityName, number>;
  facts: Facts;
  factInputs: { shares: FactShare[]; requirements: FactRequirement[]; phones: Record<string, string> };
  /** When the live interview schedule was read (0 = never); [scheduleDay] = the IST day its "upcoming" was worked out for. */
  scheduleAt: number;
  scheduleDay: string;
  scheduleHash: string;
  /** The data changed and the new context is still loading: queries are live, but a cached answer must not be used. */
  outdated?: boolean;
  /** When each source was last read from where the team edits it (ISO). */
  sources: Record<SourceName, string | null>;
}

export type SourceName =
  | "pool sheet"
  | "company sheets"
  | "interview schedule"
  | "HubSpot"
  | "CRP sheet"
  | "our shortlisting reviews"
  | "internal assessment marks"
  | "mentor activity"
  | "resumes"
  | "Academy and Edge records"
  | "company sheet counts"
  | "our screening tool";

/** Where each entity's data comes from. */
const SOURCES_OF: Record<EntityName, SourceName[]> = {
  people: ["pool sheet"],
  shares: ["company sheets"],
  interviews: ["interview schedule", "company sheets"],
  job_matches: ["CRP sheet"],
  applications: ["HubSpot"],
  job_applications: ["HubSpot"],
  reviews: ["our shortlisting reviews"],
  scores: ["internal assessment marks"],
  requirements: ["CRP sheet"],
  events: ["mentor activity"],
  internal_rounds: ["internal assessment marks"],
  feedback: ["our shortlisting reviews"],
  documents: ["resumes"],
  resumes: ["company sheets"],
  skill_match: ["resumes", "company sheets"],
  all_candidates: ["Academy and Edge records", "pool sheet"],
  product_funnel: ["company sheet counts"],
  product_rounds: ["company sheet counts"],
  screening: ["our screening tool"],
  screening_runs: ["our screening tool"],
};

/** Sources our syncs should refresh by themselves: older than this many minutes = out of date, and the answer says so. */
const STALE_AFTER_MIN: Partial<Record<SourceName, number>> = { "pool sheet": 180, "company sheets": 180, "interview schedule": 30, HubSpot: 24 * 60, "CRP sheet": 180, resumes: 24 * 60, "company sheet counts": 26 * 60 };

export interface SourceAge {
  source: SourceName;
  at: string | null;
  stale: boolean;
}

/** The sources behind some entities, with when they were last read. Sources that only change when someone acts have no "stale". */
export function sourcesOf(ctx: DataContext, entities: Iterable<EntityName>, now = Date.now()): SourceAge[] {
  const names = Array.from(new Set(Array.from(entities).flatMap((e) => SOURCES_OF[e] ?? [])));
  return names.map((source) => {
    const at = source === "interview schedule" ? (ctx.scheduleAt ? new Date(ctx.scheduleAt).toISOString() : null) : ctx.sources[source];
    const max = STALE_AFTER_MIN[source];
    return { source, at, stale: max !== undefined && (!at || now - Date.parse(at) > max * 60_000) };
  });
}

const CONTEXT_TTL_MS = 10 * 60_000;
const VERSION_TTL_MS = 60_000;
/** A context this old is never used while a new one loads. */
const MAX_AGE_MS = 30 * 60_000;
const ENUM_TOP = 25;
/** The interview schedule is read live from the sheet; a question that uses it waits for a read when ours is older than this. */
const SCHEDULE_TTL_MS = 3 * 60_000;

/** When each source was last read. Company sheets: the last sync that finished. */
const SOURCES_SQL = `json_build_object(
  'pool sheet', (select max(finished_at) from app.pool_syncs where status = 'succeeded'),
  'company sheets', (select max(finished_at) from app.company_share_syncs where status = 'succeeded'),
  'HubSpot', (select max(fetched_at) from app.hubspot_applications),
  'CRP sheet', (select max(at) from app.sync_marks where name = 'crp:master-read'),
  'our shortlisting reviews', (select max(updated_at) from app.application_reviews),
  'internal assessment marks', (select max(updated_at) from placement.assessment_scores),
  'mentor activity', (select max(at) from app.pool_events),
  'resumes', (select greatest((select max(updated_at) from chat.documents), (select max(at) from app.sync_marks where name = 'chat:docs:done'))),
  'Academy and Edge records', (select greatest((select max(updated_at) from placement.academy_records), (select max(updated_at) from placement.edge2_records), (select max(updated_at) from placement.edge1_records))),
  'company sheet counts', (select max(computed_at) from app.drive_funnels),
  'our screening tool', (select max(finished_at) from automation.screening_runs))`;

const FACT_SHARES_SQL = `(select coalesce(json_agg(json_build_array(s.id, s.uid, s.sheet_id, coalesce(s.tab, ''), s.company, coalesce(s.role, ''), s.status,
    case when jsonb_typeof(s.rounds) = 'array' then s.rounds else '[]'::jsonb end, extract(epoch from s.changed_at)::bigint,
    to_char(s.outcome_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD'))), '[]'::json)
  from app.company_shares s join app.pool_candidates pc on pc.uid = s.uid and pc.removed_at is null where s.removed_at is null)`;
const FACT_REQS_SQL = `(select coalesce(json_agg(json_build_array(key, sheet_id, coalesce(role, ''), coalesce(job_id, ''), coalesce(crp_month, ''), coalesce(final_status, ''), coalesce(stage, ''), coalesce(id_status, ''), coalesce(id_month, ''), id_year)), '[]'::json)
  from app.crp_requirements)`;
const PHONES_SQL = `(select coalesce(json_agg(json_build_array(phone, uid)), '[]'::json) from app.pool_candidates where removed_at is null)`;

const clock = (min: number) => {
  const h = Math.floor(min / 60) % 24;
  return `${h % 12 || 12}:${String(min % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

/** The pool people's rows of the live interview schedule (read-only; shared 30 s cache with the app). */
function scheduleRows(snap: PrepSnapshot, phones: Record<string, string>): FactSchedule[] {
  return snap.preps
    .filter((p) => p.phone && phones[p.phone])
    .map((p) => ({
      uid: phones[p.phone],
      company: p.company,
      jobId: p.jobId,
      round: normRound(p.round),
      entryDay: p.entryDay,
      day: p.interviewDay,
      time: p.interviewTime ? clock(p.interviewTime.start) : p.interviewTimeText.slice(0, 30),
      state: p.interviewState,
      prep: p.prepStatus === "other" ? p.prepGivenRaw.slice(0, 40) : p.prepStatus,
      prepBy: p.prepBy.join(", ").slice(0, 40),
    }));
}

const hashOf = (v: unknown) => {
  const s = JSON.stringify(v);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
};

const VERSION_SQL = `select concat_ws('|',
  (select max(greatest(last_seen_at, updated_at))::text from app.pool_candidates),
  (select max(greatest(changed_at, last_seen_at))::text from app.company_shares),
  (select max(fetched_at)::text from app.hubspot_applications),
  (select max(updated_at)::text from app.application_reviews),
  (select max(updated_at)::text from app.crp_requirements),
  (select max(updated_at)::text from placement.assessment_scores),
  (select max(at)::text from app.pool_events),
  (select max(updated_at)::text from app.pool_state),
  (select max(updated_at)::text from app.candidate_feedback_docs),
  (select max(fetched_at)::text from app.hubspot_deals),
  (select max(updated_at)::text || '/' || count(*) from chat.documents)) as v`;

/** Every raw company spelling with how many rows use it (for the alias map; read from the base tables, not the entities). */
const COMPANY_SPELLINGS_SQL = `select c, sum(n)::int as n from (
    select company as c, count(*) as n from app.company_shares where removed_at is null group by 1
    union all select company, count(*) from app.crp_requirements group by 1
    union all select split_part(deal_name, ' - ', 1), count(*) from app.hubspot_deals group by 1
  ) x where c is not null and trim(c) <> '' group by 1`;

const g = globalThis as unknown as { __chatCtxV2?: DataContext; __chatCtxLoadingV2?: Promise<DataContext>; __chatSchedLoadingV2?: Promise<void>; __chatSchedV2?: { rows: FactSchedule[]; at: number } };

/** Works the facts out again for [ctx] with the schedule we have, and hands them to the semantic model. */
function applyFacts(ctx: DataContext): void {
  const today = istDay();
  const rows = g.__chatSchedV2?.rows ?? [];
  ctx.facts = buildFacts({ shares: ctx.factInputs.shares, requirements: ctx.factInputs.requirements, schedule: rows, today });
  ctx.scheduleAt = g.__chatSchedV2?.at ?? 0;
  ctx.scheduleDay = today;
  ctx.scheduleHash = hashOf([rows, today]);
  setFacts(ctx.facts);
}

/**
 * Makes the interview facts current: re-reads the live schedule when ours is older than SCHEDULE_TTL_MS (≈ 1–1.5 s,
 * started together with the planner) and recomputes "upcoming" after midnight. A failed read keeps the last one; its
 * age is then shown with the answer.
 */
export async function freshenSchedule(ctx: DataContext): Promise<void> {
  if (Date.now() - ctx.scheduleAt < SCHEDULE_TTL_MS && ctx.scheduleDay === istDay()) return;
  g.__chatSchedLoadingV2 ??= (async () => {
    try {
      const snap = await readPrepSnapshot();
      g.__chatSchedV2 = { rows: scheduleRows(snap, ctx.factInputs.phones), at: snap.readAt.getTime() };
    } catch (err) {
      console.warn("[chat] interview schedule unavailable:", err instanceof Error ? err.message.slice(0, 160) : err);
    }
    applyFacts(g.__chatCtxV2 ?? ctx);
  })().finally(() => {
    g.__chatSchedLoadingV2 = undefined;
  });
  await g.__chatSchedLoadingV2;
  if (ctx !== g.__chatCtxV2) applyFacts(ctx);
}

/** The version answers are cached under: the data, the schedule and the day ("today" changes at midnight). */
export const versionOf = (ctx: DataContext) => `${ctx.version}|${ctx.scheduleHash}|${istDay()}`;

async function load(): Promise<DataContext> {
  const enumFields = ENTITIES.filter((e) => !e.noStats).flatMap((e) => e.fields.filter((f) => f.enumerate).map((f) => ({ entity: e.name, field: f.name })));
  const enumParts = enumFields.map(
    ({ entity, field }) =>
      `'${entity}.${field}', (select coalesce(json_agg(json_build_array(v, n)), '[]'::json) from (select ${field}::text as v, count(*) as n from ${entity} where ${field} is not null and ${field}::text <> '' group by 1 order by 2 desc limit ${ENUM_TOP}) x)`,
  );
  // Postgres takes at most 100 arguments (50 pairs) per call
  const enumGroups: string[][] = [];
  for (let i = 0; i < enumParts.length; i += 40) enumGroups.push(enumParts.slice(i, i + 40));
  const countParts = ENTITIES.filter((e) => !e.noStats).map((e) => `'${e.name}', (select count(*) from ${e.name})`);
  const body = `select (${VERSION_SQL}) as version,
      (select coalesce(json_agg(json_build_array(uid, name)), '[]'::json) from people) as people,
      (select coalesce(json_agg(distinct c), '[]'::json) from (
         select company as c from shares union select company from requirements union select company from applications) x where c is not null and c <> '') as companies,
      ${SOURCES_SQL} as sources,
      (${enumGroups.map((p) => `json_build_object(${p.join(", ")})::jsonb`).join(" || ")}) as enums,
      json_build_object(${countParts.join(", ")}) as counts`;
  let aliases: Record<string, string> = {};
  let inputs: DataContext["factInputs"] = { shares: [], requirements: [], phones: {} };
  // the live schedule is read while Postgres answers (it only needs the phone numbers afterwards)
  const schedule = !g.__chatSchedV2 || Date.now() - g.__chatSchedV2.at > SCHEDULE_TTL_MS ? readPrepSnapshot().catch((err: unknown) => void console.warn("[chat] interview schedule unavailable:", err instanceof Error ? err.message.slice(0, 160) : err)) : null;
  const row = await withClient(async (client) => {
    try {
      // company spellings first: every entity reads company through the alias map
      const sp = await client.query<{ c: string; n: number }>(COMPANY_SPELLINGS_SQL);
      aliases = companyAliases(sp.rows.map((r) => [r.c, Number(r.n)]));
      setCompanyAliases(aliases);
      // the facts need the raw rows first (the entities read them); the schedule is read at the same time
      const raw = (
        await client.query<{ shares: unknown[][]; reqs: unknown[][]; phones: Array<[string, string]> }>(`select ${FACT_SHARES_SQL} as shares, ${FACT_REQS_SQL} as reqs, ${PHONES_SQL} as phones`)
      ).rows[0];
      inputs = {
        shares: raw.shares.map(([id, uid, sheetId, tab, company, role, status, rounds, changed, outcomeOn]) => ({
          id: Number(id),
          uid: String(uid),
          sheetId: String(sheetId ?? ""),
          tab: String(tab),
          company: String(company ?? ""),
          role: String(role),
          status: String(status ?? "shared") as ShareStatus,
          rounds: (rounds as Array<{ name?: unknown; value?: unknown }>).map((r) => ({ name: String(r?.name ?? ""), value: String(r?.value ?? "") })),
          changedAt: Number(changed) * 1000,
          outcomeOn: outcomeOn ? String(outcomeOn) : null,
        })),
        requirements: raw.reqs.map(([key, sheetId, role, jobId, crpMonth, finalStatus, stage, idStatus, idMonth, idYear]) => ({
          key: String(key),
          sheetId: sheetId ? String(sheetId) : null,
          role: String(role),
          jobId: String(jobId),
          crpMonth: String(crpMonth),
          finalStatus: String(finalStatus),
          stage: String(stage),
          idStatus: String(idStatus),
          idMonth: String(idMonth),
          idYear: idYear === null || idYear === undefined ? null : Number(idYear),
        })),
        phones: Object.fromEntries(raw.phones.map(([p, uid]) => [phone10(p), uid]).filter(([p]) => p)),
      };
      const snap = await schedule;
      if (snap) g.__chatSchedV2 = { rows: scheduleRows(snap, inputs.phones), at: snap.readAt.getTime() };
      setFacts(buildFacts({ shares: inputs.shares, requirements: inputs.requirements, schedule: g.__chatSchedV2?.rows ?? [], today: istDay() }));
      const sql = `${withClause(ENTITIES.map((e) => e.name))}\n${body}`;
      const res = (await client.query(`begin transaction read only; set local statement_timeout = '20s'; ${sql}; commit;`)) as unknown as Array<{
        command: string;
        rows: Array<Record<string, unknown>>;
      }>;
      return (Array.isArray(res) ? res : [res]).find((r) => r.command === "SELECT")!.rows[0];
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    }
  });
  const people = ((row.people as Array<[string, string]>) ?? []).map(([uid, name]) => ({ uid, name }));
  const companies = (row.companies as string[]) ?? [];
  const enums: DataContext["enums"] = {};
  for (const [k, list] of Object.entries((row.enums as Record<string, Array<[string, number]>>) ?? {})) enums[k] = list.map(([v, n]) => [String(v), Number(n)]);
  const counts = Object.fromEntries(Object.entries((row.counts as Record<string, number>) ?? {}).map(([k, v]) => [k, Number(v)])) as Record<EntityName, number>;
  const now = Date.now();
  const ctx: DataContext = {
    version: String(row.version ?? ""),
    loadedAt: now,
    checkedAt: now,
    index: buildIndex({ people, companies, companyAliases: aliases }),
    enums,
    counts,
    facts: { statusOverride: {}, requirementOf: {}, hiredMonth: [], dropStage: [], interviews: [] },
    factInputs: inputs,
    scheduleAt: 0,
    scheduleDay: "",
    scheduleHash: "",
    sources: row.sources as DataContext["sources"],
  };
  applyFacts(ctx);
  return ctx;
}

async function currentVersion(): Promise<string> {
  return withClient(async (client) => {
    const r = await client.query<{ v: string }>(VERSION_SQL);
    return String(r.rows[0]?.v ?? "");
  });
}

/**
 * The data context. The version of the data is checked at most once a minute (one tiny query); unchanged data keeps the
 * loaded context. Changed data loads a new one: the question goes on with the old names meanwhile (its queries read
 * live data), without the answer cache, unless the old context is older than MAX_AGE_MS — then it waits.
 */
export async function getDataContext(): Promise<DataContext> {
  const ctx = g.__chatCtxV2;
  const now = Date.now();
  if (ctx && !ctx.outdated) {
    if (now - ctx.checkedAt < VERSION_TTL_MS) return ctx;
    try {
      const v = await currentVersion();
      if (v === ctx.version) {
        ctx.checkedAt = now;
        ctx.loadedAt = now;
        // the syncs also move on when nothing changed ("company sheets read 5 min ago")
        void refreshSources(ctx);
        return ctx;
      }
      ctx.outdated = true;
    } catch {
      if (now - ctx.loadedAt < CONTEXT_TTL_MS) return ctx; // a failed check keeps the loaded context for a while
      ctx.outdated = true;
    }
  }
  if (!g.__chatCtxLoadingV2) {
    g.__chatCtxLoadingV2 = load()
      .then((c) => (g.__chatCtxV2 = c))
      .finally(() => {
        g.__chatCtxLoadingV2 = undefined;
      });
  }
  // a recent context answers while the reload runs (the first load, and one after a long pause, wait)
  if (ctx && now - ctx.loadedAt < MAX_AGE_MS) {
    void g.__chatCtxLoadingV2.catch(() => {});
    return ctx;
  }
  return g.__chatCtxLoadingV2;
}

async function refreshSources(ctx: DataContext): Promise<void> {
  try {
    const r = await withClient((client) => client.query<{ s: DataContext["sources"] }>(`select ${SOURCES_SQL} as s`));
    if (r.rows[0]?.s) ctx.sources = r.rows[0].s;
  } catch {
    /* the previous times stay */
  }
}

/** Warms the context in the background (server start / first page view). */
export function warmDataContext(): void {
  void getDataContext().catch(() => {});
  void warmSearch();
}

let searchWarmAt = 0;
/** The first document search after a quiet spell read every embedding from disk (8-10 s on 2026-12-14, 0.3 s afterwards): read them while the person types. */
async function warmSearch(): Promise<void> {
  if (Date.now() - searchWarmAt < 4 * 60_000) return;
  searchWarmAt = Date.now();
  const zero = `[1${",0".repeat(767)}]`;
  await withClient((client) => client.query(`select count(c.embedding operator(extensions.<=>) '${zero}'::extensions.halfvec(768)) as n, sum(length(c.tsv)) as w, sum(length(c.text)) as t from chat.chunks c`)).catch(() => {});
}
