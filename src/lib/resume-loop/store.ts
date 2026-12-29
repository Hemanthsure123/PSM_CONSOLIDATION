import "server-only";
import { query } from "@/lib/db/client";
import { CHECK, CHECK_ALIASES, type Check, type SettingValues } from "./config";
import type { AlertRow, Problem } from "./health";
import { emptyState, type ResumeCheck, type Stored } from "./model";

/**
 * Résumé refinement loop — the loop's memory in the database (migration 033). The hourly pass loads
 * every candidate's state here, works on it, and saves it back; the owner's sheet is rebuilt from it.
 * Rejections are never deleted (dropped_at), a candidate who leaves the pool keeps their history
 * (in_pool = false), and the owner's inputs are copied here so a damaged sheet can be rebuilt.
 *
 * One statement per call over the transaction pooler: no session SET, no temporary tables.
 */

const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : null);
const iso = (n: number | null | undefined) => (n ? new Date(n).toISOString() : null);
export const normalCheck = (c: string): Check => (Object.values(CHECK) as string[]).includes(c) ? (c as Check) : (CHECK_ALIASES[c] ?? CHECK.pending);

export async function loadAll(): Promise<Map<string, Stored>> {
  const [cands, rejs, resumes] = await Promise.all([
    query<{ uid: string; name: string; doc_id: string | null; doc_layout: number; doc_read_at: string | null; shared: string; shared_at: Date | null; quality: string; ats: string; links: string; notes: string; list_sig: string; in_pool: boolean }>(
      "select uid, name, doc_id, doc_layout, doc_read_at, shared, shared_at, quality, ats, links, notes, list_sig, in_pool from app.resume_loop_candidates",
    ),
    query<{ key: string; uid: string; job_id: string; company: string; role: string; ctc: string; label: string; source: string; happened_at: Date; detected_at: Date; resume_url: string | null; note: string; tab_id: string | null; feedback: string; written_at: Date | null }>(
      "select key, uid, job_id, company, role, ctc, label, source, happened_at, detected_at, resume_url, note, tab_id, feedback, written_at from app.resume_loop_rejections where dropped_at is null",
    ),
    query<{ uid: string; url: string; slot: number; verified: string; verified_at: Date | null; checked: ResumeCheck | null }>(
      "select uid, url, slot, verified, verified_at, checked from app.resume_loop_resumes where removed_at is null order by slot",
    ),
  ]);
  const out = new Map<string, Stored>();
  for (const c of cands) {
    const state = emptyState();
    if (c.doc_read_at) state.docReadAt = c.doc_read_at;
    if (c.doc_layout === 2) state.layout = 2;
    out.set(c.uid, {
      uid: c.uid,
      name: c.name,
      docId: c.doc_id ?? "",
      state,
      inputs: { shared: c.shared, quality: c.quality, ats: c.ats, links: c.links, notes: c.notes, resumes: [] },
      sharedAt: ms(c.shared_at),
      listSig: c.list_sig,
      inPool: c.in_pool,
    });
  }
  for (const r of rejs) {
    const s = out.get(r.uid);
    if (!s) continue;
    s.state.rej[r.key] = {
      jobId: r.job_id,
      company: r.company,
      role: r.role,
      ctc: r.ctc,
      label: r.label,
      where: r.source,
      detectedAt: ms(r.detected_at)!,
      at: ms(r.happened_at)!,
      resumeUrl: r.resume_url,
      note: r.note,
      ...(r.tab_id ? { tabId: r.tab_id } : {}),
      check: normalCheck(r.feedback),
      ...(r.written_at ? { doneAt: ms(r.written_at)! } : {}),
    };
  }
  for (const r of resumes) {
    const s = out.get(r.uid);
    if (!s) continue;
    s.inputs.resumes.push({ slot: r.slot, url: r.url, verified: r.verified });
    if (r.checked) s.state.checks[r.url] = r.checked;
    if (r.verified_at) s.state.verifiedAt[r.url] = ms(r.verified_at)!;
  }
  return out;
}

/** Saves candidates (all of them each pass; unchanged rows are not rewritten). */
export async function saveAll(list: Stored[]): Promise<void> {
  if (!list.length) return;
  const byUid = new Map(list.map((s) => [s.uid, s]));
  const cands = [...byUid.values()].map((s) => ({
    uid: s.uid,
    name: s.name,
    doc_id: s.docId || null,
    doc_layout: s.state.layout === 2 ? 2 : 0,
    doc_read_at: s.state.docReadAt ?? null,
    shared: s.inputs.shared,
    shared_at: iso(s.sharedAt),
    quality: s.inputs.quality,
    ats: s.inputs.ats,
    links: s.inputs.links,
    notes: s.inputs.notes,
    list_sig: s.listSig,
    in_pool: s.inPool,
  }));
  await query(
    `insert into app.resume_loop_candidates as t (uid, name, doc_id, doc_layout, doc_read_at, shared, shared_at, quality, ats, links, notes, list_sig, in_pool, left_pool_at)
     select uid, name, doc_id, doc_layout, doc_read_at, shared, shared_at, quality, ats, links, notes, list_sig, in_pool, case when in_pool then null else now() end
       from jsonb_to_recordset($1::jsonb) as x(uid text, name text, doc_id text, doc_layout int, doc_read_at text, shared text, shared_at timestamptz, quality text, ats text, links text, notes text, list_sig text, in_pool boolean)
     on conflict (uid) do update set
       name = excluded.name, doc_id = coalesce(excluded.doc_id, t.doc_id), doc_layout = excluded.doc_layout, doc_read_at = excluded.doc_read_at,
       shared = excluded.shared, shared_at = excluded.shared_at, quality = excluded.quality, ats = excluded.ats, links = excluded.links, notes = excluded.notes,
       list_sig = excluded.list_sig, in_pool = excluded.in_pool,
       left_pool_at = case when excluded.in_pool then null else coalesce(t.left_pool_at, now()) end, updated_at = now()
     where (t.name, t.doc_id, t.doc_layout, t.doc_read_at, t.shared, t.shared_at, t.quality, t.ats, t.links, t.notes, t.list_sig, t.in_pool)
       is distinct from (excluded.name, coalesce(excluded.doc_id, t.doc_id), excluded.doc_layout, excluded.doc_read_at, excluded.shared, excluded.shared_at, excluded.quality, excluded.ats, excluded.links, excluded.notes, excluded.list_sig, excluded.in_pool)`,
    [JSON.stringify(cands)],
  );

  const inPool = [...byUid.values()].filter((s) => s.inPool);
  const rejs = inPool.flatMap((s) =>
    Object.entries(s.state.rej).map(([key, r]) => ({
      key,
      uid: s.uid,
      job_id: r.jobId,
      company: r.company,
      role: r.role,
      ctc: r.ctc,
      label: r.label,
      source: r.where,
      happened_at: iso(r.at),
      detected_at: iso(r.detectedAt),
      resume_url: r.resumeUrl,
      note: r.note,
      tab_id: r.tabId ?? null,
      feedback: r.check,
      written_at: iso(r.doneAt ?? null),
    })),
  );
  if (rejs.length) {
    await query(
      `insert into app.resume_loop_rejections as t (key, uid, job_id, company, role, ctc, label, source, happened_at, detected_at, resume_url, note, tab_id, feedback, written_at)
       select key, uid, job_id, company, role, ctc, label, source, happened_at, detected_at, resume_url, note, tab_id, feedback, written_at
         from jsonb_to_recordset($1::jsonb) as x(key text, uid text, job_id text, company text, role text, ctc text, label text, source text, happened_at timestamptz, detected_at timestamptz, resume_url text, note text, tab_id text, feedback text, written_at timestamptz)
       on conflict (key) do update set
         company = excluded.company, role = excluded.role, ctc = excluded.ctc, label = excluded.label, source = excluded.source, happened_at = excluded.happened_at,
         resume_url = excluded.resume_url, note = excluded.note, tab_id = excluded.tab_id, feedback = excluded.feedback, written_at = excluded.written_at,
         dropped_at = null, updated_at = now()
       where (t.company, t.role, t.ctc, t.label, t.source, t.happened_at, t.resume_url, t.note, t.tab_id, t.feedback, t.written_at, t.dropped_at)
         is distinct from (excluded.company, excluded.role, excluded.ctc, excluded.label, excluded.source, excluded.happened_at, excluded.resume_url, excluded.note, excluded.tab_id, excluded.feedback, excluded.written_at, null)`,
      [JSON.stringify(rejs)],
    );
  }
  // A rejection no longer in a candidate's state was dropped (the candidate was sent after all).
  await query(
    `update app.resume_loop_rejections set dropped_at = now(), updated_at = now()
      where uid = any($1::text[]) and dropped_at is null and not (key = any($2::text[]))`,
    [inPool.map((s) => s.uid), rejs.map((r) => r.key)],
  );

  const seen = new Map<string, { uid: string; url: string; slot: number; verified: string; verified_at: string | null; checked: ResumeCheck | null }>();
  for (const s of inPool)
    for (const r of s.inputs.resumes) {
      if (!r.url || seen.has(`${s.uid}|${r.url}`)) continue;
      seen.set(`${s.uid}|${r.url}`, { uid: s.uid, url: r.url, slot: r.slot, verified: r.verified, verified_at: iso(s.state.verifiedAt[r.url] ?? null), checked: s.state.checks[r.url] ?? null });
    }
  if (seen.size) {
    await query(
      `insert into app.resume_loop_resumes as t (uid, url, slot, verified, verified_at, checked)
       select uid, url, slot, verified, verified_at, checked from jsonb_to_recordset($1::jsonb) as x(uid text, url text, slot int, verified text, verified_at timestamptz, checked jsonb)
       on conflict (uid, url) do update set slot = excluded.slot, verified = excluded.verified, verified_at = excluded.verified_at, checked = coalesce(excluded.checked, t.checked), removed_at = null
       where (t.slot, t.verified, t.verified_at, t.checked, t.removed_at) is distinct from (excluded.slot, excluded.verified, excluded.verified_at, coalesce(excluded.checked, t.checked), null)`,
      [JSON.stringify([...seen.values()])],
    );
  }
  await query(
    `update app.resume_loop_resumes set removed_at = now()
      where uid = any($1::text[]) and removed_at is null and not ((uid || '|' || url) = any($2::text[]))`,
    [inPool.map((s) => s.uid), [...seen.keys()]],
  );
}

// ── Runs, alerts, settings ─────────────────────────────────────────────────

export async function recordRun(startedAt: number, ok: boolean, counts: Record<string, number | string>, problems: Problem[]): Promise<void> {
  await query("insert into app.resume_loop_runs (started_at, ok, counts, problems) values ($1, $2, $3::jsonb, $4::jsonb)", [iso(startedAt), ok, JSON.stringify(counts), JSON.stringify(problems)]);
}

export async function lastRun(ok?: boolean): Promise<number | null> {
  const r = await query<{ at: Date | null }>(`select max(started_at) as at from app.resume_loop_runs${ok ? " where ok" : ""}`);
  return ms(r[0]?.at ?? null);
}

/**
 * Records the problems seen now. [all]: the pass finished, so a problem not seen any more is resolved;
 * otherwise (the pass failed half way) only the given problems are touched.
 */
export async function touchAlerts(list: Problem[], all: boolean): Promise<void> {
  const problems = [...new Map(list.map((p) => [p.key, p])).values()];
  if (problems.length) {
    await query(
      `insert into app.resume_loop_alerts as t (problem, text, fix, first_seen_at, last_seen_at)
       select key, text, fix, now(), now() from jsonb_to_recordset($1::jsonb) as x(key text, text text, fix text)
       on conflict (problem) do update set text = excluded.text, fix = excluded.fix, last_seen_at = now(),
         first_seen_at = case when t.resolved_at is null then t.first_seen_at else now() end,
         last_emailed_at = case when t.resolved_at is null then t.last_emailed_at else null end,
         resolved_at = null`,
      [JSON.stringify(problems.map((p) => ({ key: p.key, text: p.text, fix: p.fix })))],
    );
  }
  if (all) await query("update app.resume_loop_alerts set resolved_at = now() where resolved_at is null and not (problem = any($1::text[]))", [problems.map((p) => p.key)]);
}

export async function openAlerts(): Promise<AlertRow[]> {
  const rows = await query<{ problem: string; text: string; fix: string; first_seen_at: Date; last_seen_at: Date; last_emailed_at: Date | null }>(
    "select problem, text, fix, first_seen_at, last_seen_at, last_emailed_at from app.resume_loop_alerts where resolved_at is null order by first_seen_at",
  );
  return rows.map((r) => ({ key: r.problem, text: r.text, fix: r.fix, firstSeen: ms(r.first_seen_at)!, lastSeen: ms(r.last_seen_at)!, lastEmailed: ms(r.last_emailed_at), resolved: null }));
}

export async function markEmailed(keys: string[]): Promise<void> {
  if (keys.length) await query("update app.resume_loop_alerts set last_emailed_at = now() where problem = any($1::text[])", [keys]);
}

export async function loadSettings(): Promise<Partial<SettingValues>> {
  const rows = await query<{ name: string; value: string }>("select name, value from app.resume_loop_settings");
  return Object.fromEntries(rows.map((r) => [r.name, r.value])) as Partial<SettingValues>;
}

export async function saveSettings(good: Partial<SettingValues>): Promise<void> {
  const rows = Object.entries(good).filter(([, v]) => v);
  if (!rows.length) return;
  await query(
    `insert into app.resume_loop_settings as t (name, value) select name, value from jsonb_to_recordset($1::jsonb) as x(name text, value text)
     on conflict (name) do update set value = excluded.value, updated_at = now() where t.value is distinct from excluded.value`,
    [JSON.stringify(rows.map(([name, value]) => ({ name, value })))],
  );
}

export interface MonthRow {
  month: string;
  cases: number;
  written: number;
  shared: number;
  approved: number;
}

/** Per IST month, over the whole history (people who left the pool included). */
export async function monthly(): Promise<MonthRow[]> {
  return query<MonthRow>(
    `select m as month, sum(a)::int as cases, sum(b)::int as written, sum(c)::int as shared, sum(d)::int as approved from (
       select to_char(detected_at at time zone 'Asia/Kolkata', 'YYYY-MM') as m, 1 as a, 0 as b, 0 as c, 0 as d from app.resume_loop_rejections where dropped_at is null
       union all
       select to_char(written_at at time zone 'Asia/Kolkata', 'YYYY-MM'), 0, 1, 0, 0 from app.resume_loop_rejections where dropped_at is null and written_at is not null
       union all
       select to_char(shared_at at time zone 'Asia/Kolkata', 'YYYY-MM'), 0, 0, 1, 0 from app.resume_loop_candidates where shared_at is not null
       union all
       select to_char(verified_at at time zone 'Asia/Kolkata', 'YYYY-MM'), 0, 0, 0, 1 from app.resume_loop_resumes where verified_at is not null
     ) x group by m order by m desc`,
  );
}
