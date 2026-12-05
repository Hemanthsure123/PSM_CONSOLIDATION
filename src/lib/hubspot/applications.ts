import "server-only";
import { query } from "@/lib/db/client";
import { hubspotConfigured, hubspotGet } from "@/lib/hubspot/client";
import { type AppliedEvent, notifyApplied } from "@/lib/mobile/pool/applied-alerts";
import { hasRunBefore, markRun, release117SchemaReady } from "@/lib/mobile/pool/schema";

/**
 * Applications from HubSpot (PSM 1.17.0), strictly read-only — every call is a GET through
 * src/lib/hubspot/client.ts (the user's rule: GET only, never write, ask before any POST).
 *
 * Each CRPs requirement links its Jobs Pipeline deal; HubSpot associates every application to it as a
 * Users Pipeline deal labelled "User Job Application Deal". Hourly:
 *  1. For up to MAX_JOBS_PER_RUN open requirements (never-scanned first, then oldest scan), list the job
 *     deal's associated deals (GET, 500 a page) and store the application deal ids not seen before.
 *  2. Read up to MAX_DETAILS_PER_RUN unread application deals (GET each, newest first): user id, job id,
 *     stage, created date, and — only to match the Academy pool, never stored — phone and email.
 *  3. Applications matched to the pool, made in the last 72 hours, become `pool_applied` alerts (the first
 *     run of all is a baseline and alerts nobody).
 * About one GET per open job and one per new application an hour; HubSpot's daily quota is shared with
 * the team's production integrations, so the run is capped and paced (the client: 4 a second).
 */

const APP_LABEL = /user job application deal/i;
const MAX_PAGES = 6;
const MAX_JOBS_PER_RUN = 120;
const MAX_DETAILS_PER_RUN = 300;
const RUN_EVERY_MS = 60 * 60_000;
const MARK = "hubspot:applications";
const PROPS = ["user_id", "job_id", "dealstage", "pipeline", "createdate", "email", "phone_number"];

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

const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");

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

async function runOnce(): Promise<void> {
  const baseline = !(await hasRunBefore(MARK));
  // 1. Open requirements' job deals.
  const jobs = await query<{ deal: string; scanned: Date | null }>(
    `select r.deal, s.last_scanned_at as scanned from (
       select distinct hubspot_deal_id as deal from app.crp_requirements
        where hubspot_deal_id ~ '^[0-9]{3,20}$'
          and coalesce(final_status, '') in ('', 'Process in Progress')
          and coalesce(stage, '') not in ('Requirement Closed', 'Hold')
          and coalesce(first_listed_at, listed_at) > now() - interval '75 days') r
     left join app.hubspot_job_scans s on s.job_deal_id = r.deal
     order by s.last_scanned_at nulls first
     limit $1`,
    [MAX_JOBS_PER_RUN],
  );
  let added = 0;
  for (const j of jobs) {
    const r = await applicationIdsOf(j.deal);
    if (!r.ok) {
      await query(
        `insert into app.hubspot_job_scans (job_deal_id, last_scanned_at, error) values ($1, now(), $2)
         on conflict (job_deal_id) do update set last_scanned_at = now(), error = excluded.error, updated_at = now()`,
        [j.deal, r.error.slice(0, 300)],
      );
      if (/answered (401|403)/.test(r.error)) break; // the token is wrong: stop this run
      continue;
    }
    const ins = await query(
      `insert into app.hubspot_applications (deal_id, job_deal_id) select x, $2 from unnest($1::text[]) as x
       on conflict (deal_id) do nothing returning 1`,
      [r.ids, j.deal],
    );
    added += ins.length;
    await query(
      `insert into app.hubspot_job_scans (job_deal_id, last_scanned_at, applications, pending, error)
       values ($1, now(), $2, (select count(*) from app.hubspot_applications where job_deal_id = $1 and fetched_at is null), null)
       on conflict (job_deal_id) do update set last_scanned_at = now(), applications = excluded.applications, pending = excluded.pending, error = null, updated_at = now()`,
      [j.deal, r.ids.length],
    );
  }

  // 2. Read the unread application deals, newest first.
  const unread = await query<{
    deal_id: string;
    job_deal_id: string;
    first_seen_at: Date;
  }>("select deal_id, job_deal_id, first_seen_at from app.hubspot_applications where fetched_at is null order by first_seen_at desc, deal_id desc limit $1", [
    MAX_DETAILS_PER_RUN,
  ]);
  const pool = await query<{
    uid: string;
    phone: string | null;
    email: string | null;
  }>("select uid, phone, email from app.pool_candidates where removed_at is null");
  const byUid = new Set(pool.map((p) => p.uid.toLowerCase()));
  const byPhone = new Map(pool.filter((p) => p.phone).map((p) => [digits(p.phone), p.uid]));
  const byEmail = new Map(pool.filter((p) => p.email).map((p) => [p.email!.trim().toLowerCase(), p.uid]));
  const rollout = baseline ? null : ((await query<{ at: Date }>("select at from app.sync_marks where name = $1", [MARK]))[0]?.at ?? null);
  const fresh: {
    uid: string;
    jobId: string;
    jobDeal: string;
    appliedAt: Date | null;
  }[] = [];
  let read = 0;
  for (const u of unread) {
    const r = await hubspotGet<{ properties?: Record<string, string | null> }>(`/crm/v3/objects/deals/${u.deal_id}?properties=${PROPS.join(",")}`);
    if (!r.ok) {
      await query("update app.hubspot_applications set error = $2, fetched_at = case when $3 then now() else fetched_at end where deal_id = $1", [
        u.deal_id,
        `HubSpot answered ${r.status}: ${r.error.slice(0, 200)}`,
        r.status === 404, // gone: don't ask again
      ]);
      if (r.status === 401 || r.status === 403) break;
      continue;
    }
    read++;
    const p = r.body.properties ?? {};
    const userId = (p.user_id ?? "").trim().toLowerCase();
    let uid: string | null = null;
    let by: "uid" | "phone" | "email" | null = null;
    if (userId && byUid.has(userId)) [uid, by] = [pool.find((x) => x.uid.toLowerCase() === userId)!.uid, "uid"];
    else if (digits(p.phone_number).length === 10 && byPhone.has(digits(p.phone_number))) [uid, by] = [byPhone.get(digits(p.phone_number))!, "phone"];
    else if (p.email && byEmail.has(p.email.trim().toLowerCase())) [uid, by] = [byEmail.get(p.email.trim().toLowerCase())!, "email"];
    const appliedAt = p.createdate ? new Date(p.createdate) : null;
    const jobId = (p.job_id ?? "").trim().toLowerCase().slice(0, 80) || null;
    // Ids, the stage and the date only: the phone and email were used to match and are not kept.
    await query(
      "update app.hubspot_applications set uid = $2, matched_by = $3, stage = $4, applied_at = $5, job_id = $6, fetched_at = now(), error = null where deal_id = $1",
      [
        u.deal_id,
        uid,
        by,
        await stageLabel(p.pipeline ?? null, p.dealstage ?? null),
        appliedAt && !Number.isNaN(appliedAt.getTime()) ? appliedAt : null,
        jobId,
      ],
    );
    if (uid && jobId && rollout && u.first_seen_at > rollout) fresh.push({ uid, jobId, jobDeal: u.job_deal_id, appliedAt });
  }
  if (baseline) await markRun(MARK);
  if (fresh.length) {
    const reqs = await query<{
      deal: string;
      company: string;
      role: string;
      job_id: string;
    }>("select hubspot_deal_id as deal, company, role, job_id from app.crp_requirements where hubspot_deal_id = any($1::text[])", [
      [...new Set(fresh.map((f) => f.jobDeal))],
    ]);
    const events: AppliedEvent[] = fresh.map((f) => {
      const req = reqs.find((x) => x.deal === f.jobDeal && x.job_id.toLowerCase() === f.jobId) ?? reqs.find((x) => x.deal === f.jobDeal);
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
  if (jobs.length || read)
    console.log(`[hubspot] applications: ${jobs.length} jobs listed, ${added} new, ${read} read (GET only)${baseline ? " — baseline run" : ""}`);
}

/** The applications HubSpot has for these candidates (uid → job ids), for "already applied" checks. */
export async function hubspotAppliedJobs(uids: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!uids.length || !(await release117SchemaReady().catch(() => false))) return out;
  for (const r of await query<{ uid: string; job_id: string }>(
    "select uid, job_id from app.hubspot_applications where uid = any($1::text[]) and job_id is not null",
    [uids],
  )) {
    const set = out.get(r.uid) ?? new Set<string>();
    set.add(r.job_id);
    out.set(r.uid, set);
  }
  return out;
}
