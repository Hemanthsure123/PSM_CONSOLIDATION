import "server-only";
import { google, type sheets_v4 } from "googleapis";
import { query } from "@/lib/db/client";
import { getDrive } from "@/lib/drive";
import { extractSpreadsheetId, getSheets, withSheetsRetry } from "@/lib/sheets";
import { buildApplications, jobOfTitle, poolLookup } from "@/lib/mobile/pool/applications";
import { readInternalSheet } from "@/lib/mobile/pool/applications-sync";
import { withTeam } from "@/lib/team/google";
import { env } from "./config";
import { type Application, detect, type DetectInput, type Rejection, type Requirement, type Share, type Task, type TaskResult } from "./detect";

/**
 * Résumé refinement loop — the inputs of detect(): the task list ("Profile Shortlisting - New"), the
 * CRPs requirements, the company-sheet shares (hourly sync, Academy assessed only), and each task's
 * internal sheet read here (applicants + our screening's "Not shortlisted because"), cached until
 * the sheet changes on Drive.
 */

export interface PoolPerson {
  uid: string;
  name: string;
  phone: string | null;
  email: string | null;
  mentor: string;
  track: string;
}

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
/** The Sheets read quota is shared with every other job: wait up to about a minute before giving up. */
const patient = <T>(fn: () => Promise<T>): Promise<T> => withSheetsRetry(fn, 5, 4000);
const g = globalThis as unknown as { __rlInternal?: Map<string, { modified: string; at: number; apps: Application[]; notes: Map<string, string>; picked: Set<string> }> };
const internalCache = (g.__rlInternal ??= new Map());
const REFRESH_MS = 3 * 3600_000;

const IST_MS = 330 * 60_000;
/** A Sheets serial date-time (the sheet's own time zone, IST here) → ms. */
const serialToMs = (n: number) => Math.round((n - 25569) * 86400_000) - IST_MS;
const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** "15 Dec 2026", "12/16/2026 11:03:00", "16/12/2026 2:00 pm" or a serial → ms (IST wall clock). */
export function parseWhen(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 30000 && v < 80000) return serialToMs(v);
  const s = String(v ?? "").trim();
  if (!s) return null;
  let m = s.match(/^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*[\s-,]+(\d{4})/);
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) return Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1]) - IST_MS;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]m)?)?/i);
  if (m) {
    let a = +m[1];
    let b = +m[2];
    // Day first only when it can't be month first (the sheet's own format is month first).
    if (a > 12 && b <= 12) [a, b] = [b, a];
    let h = m[4] ? +m[4] : 0;
    if (m[6]?.toLowerCase() === "pm" && h < 12) h += 12;
    if (m[6]?.toLowerCase() === "am" && h === 12) h = 0;
    return Date.UTC(+m[3], a - 1, b, h, m[5] ? +m[5] : 0) - IST_MS;
  }
  return null;
}

export const istDay = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 10);
export const dayStartMs = (day: string) => Date.parse(`${day}T00:00:00Z`) - IST_MS;

/** The shortlisting tasks on or after the start day. */
export async function readTasks(): Promise<Task[]> {
  if (!env.sourceSheetId()) throw new Error("RESUME_LOOP_SOURCE_SHEET_ID is not set (the sheet with \"Profile Shortlisting - New\")");
  const res = await patient(() =>
    getSheets().spreadsheets.values.get({
      spreadsheetId: env.sourceSheetId(),
      range: `'${env.sourceTab().replace(/'/g, "''")}'!A1:AJ2000`,
      valueRenderOption: "UNFORMATTED_VALUE",
      dateTimeRenderOption: "SERIAL_NUMBER",
    }),
  );
  const rows = (res.data.values ?? []) as unknown[][];
  const headIdx = rows.findIndex((r) => r.some((c) => String(c).trim().toLowerCase() === "job id"));
  if (headIdx < 0) throw new Error(`"${env.sourceTab()}": no "Job ID" header`);
  const head = rows[headIdx].map((c) => String(c ?? "").trim().toLowerCase());
  const col = (...names: string[]) => head.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
  const ix = {
    date: col("date"),
    job: col("job id"),
    company: col("company name"),
    stack: col("tech stack"),
    internal: col("internal sheets", "internal sheet"),
    jd: col("jd"),
    doneBy: col("task done by"),
    delivered: col("task delivered"),
  };
  const from = dayStartMs(env.from());
  const out: Task[] = [];
  rows.slice(headIdx + 1).forEach((r, i) => {
    const cell = (k: number) => (k >= 0 ? r[k] : "");
    const jobId = String(cell(ix.job) ?? "").trim();
    const when = parseWhen(cell(ix.date));
    if (!jobId || when === null || when < from) return;
    const jd = String(cell(ix.jd) ?? "").trim();
    out.push({
      row: headIdx + 2 + i,
      day: istDay(when),
      jobId,
      company: String(cell(ix.company) ?? "").trim(),
      techStack: String(cell(ix.stack) ?? "").trim(),
      internalSheetId: extractSpreadsheetId(String(cell(ix.internal) ?? "")),
      jdUrl: /^https?:\/\//i.test(jd) ? jd : null,
      doneBy: String(cell(ix.doneBy) ?? "").trim(),
      deliveredAt: parseWhen(cell(ix.delivered)),
    });
  });
  return out;
}

export async function readPool(): Promise<PoolPerson[]> {
  const rows = await query<{ uid: string; name: string; phone: string | null; email: string | null; mentor_name: string | null; track: string | null }>(
    `select uid, coalesce(name, '') as name, phone, email, mentor_name, coalesce(nullif(sheet_track, ''), sheet_tech_stack, '') as track
       from app.pool_candidates where removed_at is null order by name`,
  );
  return rows.map((r) => ({ uid: r.uid, name: r.name.trim(), phone: r.phone, email: r.email, mentor: (r.mentor_name ?? "").trim(), track: (r.track ?? "").trim() }));
}

const lower = (s: string) => s.trim().toLowerCase();

/** A tab holding our final list for the company ("final shortlist", "final shortlisted", "Final Ranking"…), never the input list. */
export const FINAL_TAB = /final|shortlisted|selected|send ?list/i;
const NOT_FINAL_TAB = /need|not ?shortlisted|reject|applied|eligible|registered/i;
const PHONE_CELL = /^\+?[\d\s()-]{10,16}$/;
const EMAIL_CELL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PICKED_STATUS = /^(shortlisted|send|selected)$/i;

/**
 * From an internal sheet, our screening's notes and our final list:
 *  - notes: phone (10 digits) → "Not Shortlisted Because", from the screening tabs;
 *  - picked: phones and emails of the people we shortlisted — every phone / email in a final-list
 *    tab, plus rows marked "Shortlisted" in a screening tab's Status column. Used as the "sent"
 *    list when a job has no company sheet.
 */
async function readOurLists(sheetId: string, client: sheets_v4.Sheets = getSheets()): Promise<{ notes: Map<string, string>; picked: Set<string> }> {
  const notes = new Map<string, string>();
  const picked = new Set<string>();
  const meta = await patient(() => client.spreadsheets.get({ spreadsheetId: sheetId, fields: "sheets.properties(title,sheetType)" }));
  const titles = (meta.data.sheets ?? []).map((s) => s.properties).filter((p) => p?.title && (p.sheetType ?? "GRID") === "GRID").map((p) => p!.title!);
  if (!titles.length) return { notes, picked };
  const q = (t: string) => `'${t.replace(/'/g, "''")}'`;
  const heads = await patient(() => client.spreadsheets.values.batchGet({ spreadsheetId: sheetId, ranges: titles.map((t) => `${q(t)}!A1:BZ1`) }));
  const wanted: { title: string; final: boolean; phone: number; why: number; status: number }[] = [];
  (heads.data.valueRanges ?? []).forEach((vr, i) => {
    const h = (vr.values?.[0] ?? []).map((c) => lower(String(c ?? "")));
    const why = h.findIndex((x) => x === "not shortlisted because");
    const phone = h.findIndex((x) => x === "phone" || x === "phone number" || x === "mobile number");
    const status = h.findIndex((x) => x === "status");
    const final = FINAL_TAB.test(titles[i]) && !NOT_FINAL_TAB.test(titles[i]);
    if (final || (phone >= 0 && (why >= 0 || status >= 0))) wanted.push({ title: titles[i], final, phone, why, status });
  });
  if (!wanted.length) return { notes, picked };
  const data = await patient(() => client.spreadsheets.values.batchGet({ spreadsheetId: sheetId, ranges: wanted.map((w) => `${q(w.title)}!A1:BZ3000`) }));
  (data.data.valueRanges ?? []).forEach((vr, i) => {
    const w = wanted[i];
    const rows = vr.values ?? [];
    if (w.final) {
      for (const r of rows)
        for (const c of r) {
          const v = String(c ?? "").trim();
          if (EMAIL_CELL.test(v)) picked.add(v.toLowerCase());
          else if (PHONE_CELL.test(v)) {
            const d = v.replace(/\D/g, "").slice(-10);
            if (d.length === 10) picked.add(d);
          }
        }
      return;
    }
    for (const r of rows.slice(1)) {
      const phone = String(r[w.phone] ?? "").replace(/\D/g, "").slice(-10);
      if (phone.length !== 10) continue;
      const why = w.why >= 0 ? String(r[w.why] ?? "").replace(/\s+/g, " ").trim() : "";
      if (why && !notes.has(phone)) notes.set(phone, why.slice(0, 300));
      if (w.status >= 0 && PICKED_STATUS.test(String(r[w.status] ?? "").trim())) picked.add(phone);
    }
  });
  return { notes, picked };
}

function isNoAccess(err: unknown): boolean {
  const e = err as { code?: number | string; status?: number };
  const code = Number(e?.code ?? e?.status);
  return code === 404 || (code === 403 && !/rate ?limit|quota/i.test(short(err))) || /does not have permission|not found/i.test(short(err));
}

const pace = (() => {
  let last = 0;
  return async () => {
    const wait = last + 1600 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
  };
})();

/** Applicants (Academy assessed only) and screening notes of one internal sheet, re-read when it changed. */
async function internalSheet(sheetId: string, jobs: { jobId: string; role: string }[], pool: ReturnType<typeof poolLookup>): Promise<{ apps: Application[]; notes: Map<string, string>; picked: Set<string> }> {
  const meta = await getDrive()
    .files.get({ fileId: sheetId, fields: "modifiedTime", supportsAllDrives: true })
    .catch(() => null);
  const modified = meta?.data.modifiedTime ?? "";
  const hit = internalCache.get(sheetId);
  if (hit && hit.modified === modified && Date.now() - hit.at < REFRESH_MS) return hit;
  // The service account first; a sheet shared only with the team account is read through it.
  const read = async (client?: sheets_v4.Sheets) => {
    const tabs = await readInternalSheet(sheetId, pace, client);
    const lists = await readOurLists(sheetId, client).catch(() => ({ notes: new Map<string, string>(), picked: new Set<string>() }));
    return { tabs, ...lists };
  };
  const { tabs, notes, picked } = await read().catch((err) => {
    if (!isNoAccess(err)) throw err;
    return withTeam((auth) => read(google.sheets({ version: "v4", auth })));
  });
  const built = buildApplications({ jobIds: jobs.map((j) => j.jobId), jobs: jobs.map((j) => ({ jobId: lower(j.jobId), role: j.role })) }, tabs, pool);
  const apps: Application[] = built.applications.map((a) => ({ uid: a.uid, jobId: lower(a.jobId), resumeUrl: a.resumeUrl, appliedAt: a.appliedAt }));
  const entry = { modified, at: Date.now(), apps, notes, picked };
  internalCache.set(sheetId, entry);
  return entry;
}

export interface Detection {
  tasks: TaskResult[];
  rejections: Rejection[];
  /** Rejection keys of candidates who are in the job's company sheet. */
  sent: Set<string>;
  pool: PoolPerson[];
  errors: string[];
}

export async function loadAndDetect(now = Date.now()): Promise<Detection> {
  const errors: string[] = [];
  const [tasks, pool] = await Promise.all([readTasks(), readPool()]);
  const jobIds = [...new Set(tasks.map((t) => lower(t.jobId)))];
  const reqRows = jobIds.length
    ? await query<{ job_id: string; company: string; role: string; ctc_text: string; sheet_id: string | null; jd_url: string | null; tech_stack: string; listed_at: Date }>(
        `select lower(trim(job_id)) as job_id, company, role, coalesce(ctc_text, '') as ctc_text, sheet_id, jd_url, coalesce(tech_stack, '') as tech_stack, listed_at
           from app.crp_requirements where lower(trim(job_id)) = any($1::text[]) order by listed_at`,
        [jobIds],
      )
    : [];
  const reqs = new Map<string, Requirement>();
  for (const r of reqRows) {
    const prev = reqs.get(r.job_id);
    reqs.set(r.job_id, {
      jobId: r.job_id,
      company: r.company,
      role: r.role,
      ctc: r.ctc_text,
      // The latest listing wins, but a sheet link is never lost to a later row without one.
      sheetId: r.sheet_id ?? prev?.sheetId ?? null,
      jdUrl: r.jd_url ?? prev?.jdUrl ?? null,
      techStack: r.tech_stack || prev?.techStack || "",
    });
  }
  const sheetIds = [...new Set([...reqs.values()].map((r) => r.sheetId).filter((s): s is string => Boolean(s)))];
  const jobsBySheet = new Map<string, { jobId: string; role: string }[]>();
  const sharesBySheet = new Map<string, Share[]>();
  const sheetReadAt = new Map<string, number | null>();
  if (sheetIds.length) {
    const sheetJobs = await query<{ sheet_id: string; job_id: string; role: string }>(
      `select distinct sheet_id, lower(trim(job_id)) as job_id, role from app.crp_requirements where sheet_id = any($1::text[]) and coalesce(job_id, '') <> ''`,
      [sheetIds],
    );
    for (const r of sheetJobs) jobsBySheet.set(r.sheet_id, [...(jobsBySheet.get(r.sheet_id) ?? []), { jobId: r.job_id, role: r.role }]);
    const shares = await query<{ uid: string; sheet_id: string; tab: string; role: string; outcome: string; stage: string; at: Date }>(
      `select uid, sheet_id, tab, role, outcome, stage, coalesce(outcome_at, changed_at) as at
         from app.company_shares where removed_at is null and sheet_id = any($1::text[])`,
      [sheetIds],
    );
    for (const s of shares)
      sharesBySheet.set(s.sheet_id, [...(sharesBySheet.get(s.sheet_id) ?? []), { uid: s.uid, sheetId: s.sheet_id, tab: s.tab, role: s.role, outcome: s.outcome, stage: s.stage, at: s.at.getTime() }]);
    const reads = await query<{ sheet_id: string; last_read_at: Date | null }>("select sheet_id, last_read_at from app.company_sheets where sheet_id = any($1::text[])", [sheetIds]);
    for (const r of reads) sheetReadAt.set(r.sheet_id, r.last_read_at?.getTime() ?? null);
  }

  const lookup = poolLookup(pool.map((p) => ({ uid: p.uid, phone: p.phone, email: p.email })));
  const applications = new Map<string, Application[]>();
  const notes = new Map<string, Map<string, string>>();
  const picked = new Map<string, Set<string>>();
  const unreadable = new Set<string>();
  const byInternal = new Map<string, { jobId: string; role: string }[]>();
  for (const t of tasks) {
    if (!t.internalSheetId) continue;
    const req = reqs.get(lower(t.jobId));
    const list = byInternal.get(t.internalSheetId) ?? [];
    if (!list.some((j) => j.jobId === lower(t.jobId))) list.push({ jobId: lower(t.jobId), role: req?.role ?? t.techStack });
    byInternal.set(t.internalSheetId, list);
  }
  for (const [sheetId, jobs] of byInternal) {
    try {
      const r = await internalSheet(sheetId, jobs, lookup);
      notes.set(sheetId, r.notes);
      picked.set(sheetId, r.picked);
      for (const a of r.apps) applications.set(a.jobId, [...(applications.get(a.jobId) ?? []), a]);
    } catch (e) {
      unreadable.add(sheetId);
      errors.push(`internal sheet ${sheetId}: ${short(e)}`);
    }
  }

  const input: DetectInput = {
    tasks,
    reqs,
    jobsBySheet,
    sharesBySheet,
    sheetReadAt,
    applications,
    notes,
    phones: new Map(pool.map((p) => [p.uid, (p.phone ?? "").replace(/\D/g, "").slice(-10) || null])),
    emails: new Map(pool.map((p) => [p.uid, (p.email ?? "").trim().toLowerCase() || null])),
    picked,
    unreadable,
    fromMs: dayStartMs(env.from()),
    now,
    jobOfTitle: (title, jobs) => jobOfTitle(title, jobs.map((j) => ({ jobId: lower(j.jobId), role: j.role }))),
  };
  const { rejections, tasks: results, sent } = detect(input);
  return { tasks: results, rejections, sent, pool, errors };
}
