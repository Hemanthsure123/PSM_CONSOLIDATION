import "server-only";
import { query } from "@/lib/db/client";
import { chunks, hotDeals, matchPoolCandidate, phoneDigits, type PlanRequirement, type PlanScan, planJobScans } from "@/lib/hubspot/applications-plan";
import { hubspotConfigured, hubspotGet } from "@/lib/hubspot/client";
import { type AppliedEvent, notifyApplied } from "@/lib/mobile/pool/applied-alerts";
import { hasRunBefore, markRun, release117SchemaReady } from "@/lib/mobile/pool/schema";

/**
 * Applications from HubSpot (PSM 1.17.0; since 1.20.0 the only source of application facts in the
 * app), strictly read-only — every call is a GET through src/lib/hubspot/client.ts (the user's rule:
 * GET only, never write, ask before any POST).
 *
 * Each CRPs requirement links its Jobs Pipeline deal; HubSpot associates every application to it as a
 * Users Pipeline deal labelled "User Job Application Deal". Hourly, single-flight, in the background:
 *  1. List the due job deals' associated deals (GET, 500 a page; applications-plan.ts decides which:
 *     this CRP month's every hour, open ones every hour, last month's daily, older ones once) and store
 *     the application deal ids not seen before.
 *  2. Read the unread application deals (GET each; this and last month's deals first, newest first):
 *     user id, job id, stage, created date, and — only to match the Academy pool, never stored — phone
 *     and email.
 *  3. Read again the Academy pool's applications on those deals not read for a day, so their stage
 *     stays current (no phone or email asked for).
 *  4. Applications matched to the pool, made in the last 72 hours, become `pool_applied` alerts (the
 *     first run of all is a baseline and alerts nobody).
 * Paced by the client (4 a second, shared with every HubSpot read of the server), capped per run and
 * stopped at RUN_BUDGET_MS, so a run is a few minutes of waiting on the network at most and little CPU.
 * HubSpot's daily quota is shared with the team's production integrations: a steady hour is about one
 * GET per due job deal, one per new application and up to MAX_REFRESH_PER_RUN refreshes.
 * Database writes are batched: one statement per FLUSH_JOBS deals listed and per FLUSH_ROWS deals read.
 */

const APP_LABEL = /user job application deal/i;
const MAX_PAGES = 6;
const MAX_JOBS_PER_RUN = 150;
const MAX_DETAILS_PER_RUN = 600;
const MAX_REFRESH_PER_RUN = 120;
const RUN_BUDGET_MS = 9 * 60_000;
const RUN_EVERY_MS = 60 * 60_000;
const REFRESH_AFTER = "24 hours";
const FLUSH_JOBS = 10;
const FLUSH_ROWS = 50;
const MARK = "hubspot:applications";
const PROPS = ["user_id", "job_id", "dealstage", "pipeline", "createdate", "email", "phone_number"];
/** A refresh needs no phone or email: the row is matched already. */
const REFRESH_PROPS = ["job_id", "dealstage", "pipeline", "createdate"];

const g = globalThis as unknown as {
  __hsApps?: { running: boolean; lastAt: number };
  __hsStages?: { at: number; byPipeline: Map<string, Map<string, string>> };
};
const state = () => (g.__hsApps ??= { running: false, lastAt: 0 });
const short = (err: unknown) => (err instanceof Error ? err.message.slice(0, 200) : String(err));

interface AssocPage {
  results?: {
    toObjectId?: number | string;
    associationTypes?: { label?: string | null; typeId?: number }[];
  }[];
  paging?: { next?: { after?: string } };
}

/** The application deal ids associated to a job deal (GET, paged). */
export async function applicationIdsOf(jobDealId: string): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> {
  const ids: string[] = [];
  let after = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await hubspotGet<AssocPage>(
      `/crm/v4/objects/deals/${jobDealId}/associations/deals?limit=500${after ? `&after=${encodeURIComponent(after)}` : ""}`,
    );
    if (!r.ok)
      return {
        ok: false,
        error: `HubSpot answered ${r.status}: ${r.error.slice(0, 160)}`,
      };
    for (const x of r.body.results ?? []) {
      if ((x.associationTypes ?? []).some((t) => APP_LABEL.test(t.label ?? "")) && /^\d{3,20}$/.test(String(x.toObjectId))) ids.push(String(x.toObjectId));
    }
    after = r.body.paging?.next?.after ?? "";
    if (!after) break;
  }
  return { ok: true, ids: [...new Set(ids)] };
}

/** Stage id → label for a pipeline (GET once a day). */
async function stageLabel(pipeline: string | null, stage: string | null): Promise<string | null> {
  if (!stage) return null;
  if (!pipeline || !/^\d{3,20}$/.test(pipeline)) return stage.slice(0, 80);
  const cache = (g.__hsStages ??= { at: Date.now(), byPipeline: new Map() });
  if (Date.now() - cache.at > 86_400_000) {
    cache.at = Date.now();
    cache.byPipeline.clear();
  }
  let map = cache.byPipeline.get(pipeline);
  if (!map) {
    map = new Map();
    const r = await hubspotGet<{ stages?: { id: string; label: string }[] }>(`/crm/v3/pipelines/deals/${pipeline}`);
    if (r.ok) for (const s of r.body.stages ?? []) map.set(String(s.id), String(s.label).slice(0, 80));
    cache.byPipeline.set(pipeline, map);
  }
  return (map.get(stage) ?? stage).slice(0, 80);
}

/** One hourly run, single-flight and in the background. Never throws. */
export async function hubspotApplicationsTick(now = Date.now()): Promise<void> {
  const s = state();
  if (s.running || now - s.lastAt < RUN_EVERY_MS || !hubspotConfigured()) return;
  if (!(await release117SchemaReady().catch(() => false))) return;
  s.running = true;
  s.lastAt = now;
  void runOnce()
    .catch((err) => console.warn("[hubspot] applications run failed:", short(err)))
    .finally(() => {
      s.running = false;
    });
}

interface ListedJob {
  deal: string;
  ids: string[] | null;
  error: string | null;
}

/** Stores a batch of listings: the new application ids (one statement) and the deals' scan state (one statement). */
async function flushListings(batch: ListedJob[]): Promise<number> {
  if (!batch.length) return 0;
  const pairs = new Map<string, string>();
  for (const b of batch) for (const id of b.ids ?? []) if (!pairs.has(id)) pairs.set(id, b.deal);
  const added = pairs.size
    ? (
        await query(
          `insert into app.hubspot_applications (deal_id, job_deal_id)
           select x.d, x.j from unnest($1::text[], $2::text[]) as x(d, j)
           on conflict (deal_id) do nothing returning 1`,
          [[...pairs.keys()], [...pairs.values()]],
        )
      ).length
    : 0;
  // A failed listing keeps the previous count; a good one replaces it and clears the error.
  await query(
    `insert into app.hubspot_job_scans (job_deal_id, last_scanned_at, applications, error)
     select x.d, now(), coalesce(x.n, 0), x.e from unnest($1::text[], $2::int[], $3::text[]) as x(d, n, e)
     on conflict (job_deal_id) do update set
       last_scanned_at = now(),
       applications = case when excluded.error is null then excluded.applications else app.hubspot_job_scans.applications end,
       error = excluded.error,
       updated_at = now()`,
    [batch.map((b) => b.deal), batch.map((b) => (b.ids ? b.ids.length : null)), batch.map((b) => (b.error ? b.error.slice(0, 300) : null))],
  );
  return added;
}

interface ReadRow {
  deal: string;
  uid: string | null;
  by: "uid" | "phone" | "email" | null;
  stage: string | null;
  appliedAt: Date | null;
  jobId: string | null;
}

/** Stores a batch of first reads (one statement). A uid that left the pool meanwhile is stored as no match. */
async function flushReads(rows: ReadRow[]): Promise<void> {
  if (!rows.length) return;
  await query(
    `update app.hubspot_applications h set
       uid = (select p.uid from app.pool_candidates p where p.uid = x.uid),
       matched_by = case when exists (select 1 from app.pool_candidates p where p.uid = x.uid) then x.by end,
       stage = x.stage, applied_at = x.at, job_id = x.job, fetched_at = now(), error = null
      from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::timestamptz[], $6::text[]) as x(deal, uid, by, stage, at, job)
     where h.deal_id = x.deal`,
    [rows.map((r) => r.deal), rows.map((r) => r.uid), rows.map((r) => r.by), rows.map((r) => r.stage), rows.map((r) => r.appliedAt), rows.map((r) => r.jobId)],
  );
}

/** Stores a batch of refreshes (one statement): stage, date and job id; the match stays. */
async function flushRefreshes(rows: ReadRow[]): Promise<void> {
  if (!rows.length) return;
  await query(
    `update app.hubspot_applications h set stage = x.stage, applied_at = coalesce(x.at, h.applied_at), job_id = coalesce(x.job, h.job_id), fetched_at = now(), error = null
      from unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[]) as x(deal, stage, at, job)
     where h.deal_id = x.deal`,
    [rows.map((r) => r.deal), rows.map((r) => r.stage), rows.map((r) => r.appliedAt), rows.map((r) => r.jobId)],
  );
}

interface FailedRow {
  deal: string;
  error: string;
  gone: boolean;
}

/**
 * Stores a batch of failed reads (one statement). Gone from HubSpot (404): read, and no longer anyone's
 * application (its match is dropped). Otherwise it is asked again next run.
 */
async function flushFailures(rows: FailedRow[]): Promise<void> {
  if (!rows.length) return;
  await query(
    `update app.hubspot_applications h set error = x.err,
       fetched_at = case when x.gone then now() else h.fetched_at end,
       uid = case when x.gone then null else h.uid end,
       matched_by = case when x.gone then null else h.matched_by end
      from unnest($1::text[], $2::text[], $3::bool[]) as x(deal, err, gone)
     where h.deal_id = x.deal`,
    [rows.map((r) => r.deal), rows.map((r) => r.error.slice(0, 300)), rows.map((r) => r.gone)],
  );
}

const validDate = (s: string | null | undefined) => {
  const d = s ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

async function runOnce(): Promise<void> {
  const started = Date.now();
  const deadline = started + RUN_BUDGET_MS;
  const late = () => Date.now() > deadline;
  const baseline = !(await hasRunBefore(MARK));
  let tokenRefused = false;

  // 1. The due job deals (applications-plan.ts).
  const [reqRows, scanRows] = await Promise.all([
    query<{ deal: string | null; crp_month: string; crp_year: number | null; final_status: string; stage: string; listed_at: Date | null }>(
      `select hubspot_deal_id as deal, crp_month, crp_year, final_status, stage, coalesce(first_listed_at, listed_at) as listed_at
         from app.crp_requirements where hubspot_deal_id is not null`,
    ),
    query<{ job_deal_id: string; last_scanned_at: Date | null; error: string | null }>("select job_deal_id, last_scanned_at, error from app.hubspot_job_scans"),
  ]);
  const reqs: PlanRequirement[] = reqRows.map((r) => ({
    dealId: r.deal,
    crpMonth: r.crp_month ?? "",
    crpYear: r.crp_year,
    finalStatus: r.final_status ?? "",
    stage: r.stage ?? "",
    listedAt: r.listed_at,
  }));
  const scans = new Map<string, PlanScan>(scanRows.map((s) => [s.job_deal_id, { lastScannedAt: s.last_scanned_at, error: s.error }]));
  const plan = planJobScans(reqs, scans, started, MAX_JOBS_PER_RUN);
  const hot = hotDeals(reqs, started);
  const touched = new Set<string>();
  let added = 0;
  let listed = 0;
  let batch: ListedJob[] = [];
  for (const j of plan) {
    if (late()) break;
    const r = await applicationIdsOf(j.dealId);
    touched.add(j.dealId);
    listed++;
    batch.push(r.ok ? { deal: j.dealId, ids: r.ids, error: null } : { deal: j.dealId, ids: null, error: r.error });
    if (!r.ok && /answered (401|403)/.test(r.error)) {
      tokenRefused = true; // the token is wrong: stop this run
      break;
    }
    if (batch.length >= FLUSH_JOBS) {
      added += await flushListings(batch);
      batch = [];
    }
  }
  added += await flushListings(batch);

  // 2. The unread application deals: this and last month's deals first, newest first.
  const pool = await query<{ uid: string; phone: string | null; email: string | null }>("select uid, phone, email from app.pool_candidates where removed_at is null");
  const lookup = {
    byUid: new Map(pool.map((p) => [p.uid.toLowerCase(), p.uid])),
    byPhone: new Map(pool.filter((p) => p.phone).map((p) => [phoneDigits(p.phone), p.uid])),
    byEmail: new Map(pool.filter((p) => p.email).map((p) => [p.email!.trim().toLowerCase(), p.uid])),
  };
  const rollout = baseline ? null : ((await query<{ at: Date }>("select at from app.sync_marks where name = $1", [MARK]))[0]?.at ?? null);
  const fresh: { uid: string; jobId: string; jobDeal: string; appliedAt: Date | null }[] = [];
  let read = 0;
  if (!tokenRefused) {
    const unread = await query<{ deal_id: string; job_deal_id: string; first_seen_at: Date }>(
      `select deal_id, job_deal_id, first_seen_at from app.hubspot_applications where fetched_at is null
        order by (job_deal_id = any($2::text[])) desc, first_seen_at desc, deal_id desc limit $1`,
      [MAX_DETAILS_PER_RUN, hot],
    );
    let reads: ReadRow[] = [];
    let failures: FailedRow[] = [];
    for (const u of unread) {
      if (late()) break;
      const r = await hubspotGet<{ properties?: Record<string, string | null> }>(`/crm/v3/objects/deals/${u.deal_id}?properties=${PROPS.join(",")}`);
      touched.add(u.job_deal_id);
      if (!r.ok) {
        failures.push({ deal: u.deal_id, error: `HubSpot answered ${r.status}: ${r.error.slice(0, 200)}`, gone: r.status === 404 });
        if (r.status === 401 || r.status === 403) {
          tokenRefused = true;
          break;
        }
      } else {
        read++;
        const p = r.body.properties ?? {};
        const m = matchPoolCandidate({ userId: p.user_id ?? null, phone: p.phone_number ?? null, email: p.email ?? null }, lookup);
        const appliedAt = validDate(p.createdate);
        const jobId = (p.job_id ?? "").trim().toLowerCase().slice(0, 80) || null;
        // Ids, the stage and the date only: the phone and email were used to match and are not kept.
        reads.push({ deal: u.deal_id, uid: m?.uid ?? null, by: m?.by ?? null, stage: await stageLabel(p.pipeline ?? null, p.dealstage ?? null), appliedAt, jobId });
        if (m && jobId && rollout && u.first_seen_at > rollout) fresh.push({ uid: m.uid, jobId, jobDeal: u.job_deal_id, appliedAt });
      }
      if (reads.length >= FLUSH_ROWS) {
        await flushReads(reads);
        reads = [];
      }
      if (failures.length >= FLUSH_ROWS) {
        await flushFailures(failures);
        failures = [];
      }
    }
    await flushReads(reads);
    await flushFailures(failures);
  }

  // 3. The pool's applications on this and last month's deals, read again after a day (their stage moves).
  let refreshed = 0;
  if (!tokenRefused && !late() && hot.length) {
    const stale = await query<{ deal_id: string; job_deal_id: string }>(
      `select deal_id, job_deal_id from app.hubspot_applications
        where uid is not null and fetched_at < now() - interval '${REFRESH_AFTER}' and job_deal_id = any($2::text[])
        order by fetched_at, deal_id limit $1`,
      [MAX_REFRESH_PER_RUN, hot],
    );
    let rows: ReadRow[] = [];
    let failures: FailedRow[] = [];
    for (const s of stale) {
      if (late()) break;
      const r = await hubspotGet<{ properties?: Record<string, string | null> }>(`/crm/v3/objects/deals/${s.deal_id}?properties=${REFRESH_PROPS.join(",")}`);
      if (!r.ok) {
        failures.push({ deal: s.deal_id, error: `HubSpot answered ${r.status}: ${r.error.slice(0, 200)}`, gone: r.status === 404 });
        if (r.status === 401 || r.status === 403) break;
      } else {
        refreshed++;
        const p = r.body.properties ?? {};
        rows.push({
          deal: s.deal_id,
          uid: null,
          by: null,
          stage: await stageLabel(p.pipeline ?? null, p.dealstage ?? null),
          appliedAt: validDate(p.createdate),
          jobId: (p.job_id ?? "").trim().toLowerCase().slice(0, 80) || null,
        });
      }
      if (rows.length >= FLUSH_ROWS) {
        await flushRefreshes(rows);
        rows = [];
      }
      if (failures.length >= FLUSH_ROWS) {
        await flushFailures(failures);
        failures = [];
      }
    }
    await flushRefreshes(rows);
    await flushFailures(failures);
  }

  // The touched deals' unread counts, in one statement.
  for (const part of chunks([...touched], 500)) {
    await query(
      `update app.hubspot_job_scans s set pending = x.n
         from (select d, (select count(*) from app.hubspot_applications a where a.job_deal_id = d and a.fetched_at is null)::int as n
                 from unnest($1::text[]) as d) x
        where s.job_deal_id = x.d and s.pending is distinct from x.n`,
      [part],
    );
  }

  if (baseline) await markRun(MARK);
  if (fresh.length) {
    const reqsByDeal = await query<{
      deal: string;
      company: string;
      role: string;
      job_id: string;
    }>("select hubspot_deal_id as deal, company, role, job_id from app.crp_requirements where hubspot_deal_id = any($1::text[])", [
      [...new Set(fresh.map((f) => f.jobDeal))],
    ]);
    const events: AppliedEvent[] = fresh.map((f) => {
      const req = reqsByDeal.find((x) => x.deal === f.jobDeal && x.job_id.toLowerCase() === f.jobId) ?? reqsByDeal.find((x) => x.deal === f.jobDeal);
      return {
        uid: f.uid,
        jobId: f.jobId,
        company: req?.company ?? "A company",
        role: req?.role ?? "",
        appliedAt: f.appliedAt,
        source: "hubspot",
      };
    });
    await notifyApplied(events, `hubspot:${new Date().toISOString().slice(0, 13)}`);
  }
  if (listed || read || refreshed)
    console.log(
      `[hubspot] applications: ${listed} job deals listed (${plan.length} due), ${added} new, ${read} read, ${refreshed} refreshed in ${Math.round((Date.now() - started) / 1000)} s (GET only)` +
        `${late() ? " — time budget reached" : ""}${tokenRefused ? " — HubSpot refused the token" : ""}${baseline ? " — baseline run" : ""}`,
    );
}

// ── Readers (the app's application facts) ───────────────────────────────────

export interface HubspotDealApplicants {
  /** When the job deal's applications were last listed (null: never). */
  scannedAt: Date | null;
  /** The last listing failed. */
  error: boolean;
  /** Applications HubSpot lists on the job deal. */
  applications: number;
  /** Distinct Academy assessed pool candidates among those read. */
  academy: number;
  /** Applications whose details aren't read yet (the Academy count may still rise). */
  unread: number;
}

/** Per job deal: HubSpot's applications and how many are the Academy pool's (for the funnel's Applied stage). */
export async function hubspotDealApplicants(dealIds: string[]): Promise<Map<string, HubspotDealApplicants>> {
  const out = new Map<string, HubspotDealApplicants>();
  const ids = [...new Set(dealIds.filter((d) => /^\d{3,20}$/.test(d)))];
  if (!ids.length) return out;
  const rows = await query<{ job_deal_id: string; last_scanned_at: Date | null; error: string | null; applications: number; academy: number; unread: number }>(
    `select s.job_deal_id, s.last_scanned_at, s.error, s.applications, coalesce(a.academy, 0) as academy, coalesce(a.unread, 0) as unread
       from app.hubspot_job_scans s
       left join lateral (select count(distinct h.uid)::int as academy, count(*) filter (where h.fetched_at is null)::int as unread
                            from app.hubspot_applications h where h.job_deal_id = s.job_deal_id) a on true
      where s.job_deal_id = any($1::text[])`,
    [ids],
  );
  for (const r of rows) {
    out.set(r.job_deal_id, { scannedAt: r.last_scanned_at, error: Boolean(r.error), applications: r.applications, academy: r.academy, unread: r.unread });
  }
  return out;
}

/** When HubSpot's applications were last listed (null: never, or before migration 026). */
export async function lastHubspotApplicationsRead(): Promise<Date | null> {
  try {
    if (!(await release117SchemaReady())) return null;
    const rows = await query<{ at: Date | null }>("select max(last_scanned_at) as at from app.hubspot_job_scans where error is null");
    return rows[0]?.at ?? null;
  } catch {
    return null;
  }
}
