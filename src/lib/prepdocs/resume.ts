import "server-only";
import { query } from "@/lib/db/client";
import { jdText, loadResume } from "@/lib/feedback-docs/review";
import { runLlmChain } from "@/lib/llm-router";
import { isApplicationsTab, readTabRows, resumeLinkOf, tabColumns } from "@/lib/mobile/pool/shares";
import { pacer, readSheet } from "@/lib/mobile/pool/shares-sync";
import { phone10, type PrepRow } from "@/lib/mobile/preps/parse";
import type { PrepDoc, PrepSection } from "@/lib/prepdocs/model";
import { expectationsOf, PERSONAL_SCHEMA, PERSONAL_SHAPE_HINT, PERSONAL_SYSTEM, personalSection } from "@/lib/prepdocs/personal";

/**
 * The resume a candidate applied with, for a personal prep document (PSM 1.14.0), and the
 * "Your Resume for This Round" section built from it.
 *
 * Which resume, in order:
 *   1. the job's company sheet (CRPs master → company sheet): the candidate's row (by phone) in a
 *      shared tab — the resume the company got — else in an applications tab;
 *   2. what the hourly sync stored for an Academy candidate (company-sheet row, internal sheet);
 *   3. the drill-down row's own Resume column.
 * A link the mentor pasted in the app replaces all three.
 */

export type ResumeSource = "company_sheet" | "application" | "drilldown" | "manual";

export interface AppliedResume {
  url: string;
  source: ResumeSource;
  /** Where it was found, for the app: "Stan company sheet · Shortlisted". */
  where: string;
}

interface SheetHit {
  url: string;
  tab: string;
  applications: boolean;
  at: number | null;
  row: number;
}

const g = globalThis as unknown as { __prepResumeSheets?: Map<string, { at: number; byPhone: Map<string, SheetHit[]>; title: string }> };
const sheetCache = (g.__prepResumeSheets ??= new Map());
const SHEET_TTL = 10 * 60_000;

/** A company sheet's resume links by phone (10 minutes in memory: the overview and the build read it moments apart). */
async function resumeLinksIn(sheetId: string, title: string): Promise<Map<string, SheetHit[]>> {
  const hit = sheetCache.get(sheetId);
  if (hit && Date.now() - hit.at < SHEET_TTL) return hit.byPhone;
  const tabs = await readSheet(sheetId, pacer(30));
  const byPhone = new Map<string, SheetHit[]>();
  for (const t of tabs) {
    const cols = tabColumns(t.rows);
    if (!cols || cols.resume === null) continue;
    for (const r of readTabRows(t.rows, cols)) {
      if (!r.resumeUrl) continue;
      for (const p of r.phones) {
        const list = byPhone.get(p) ?? [];
        list.push({ url: r.resumeUrl, tab: t.info.title, applications: isApplicationsTab(t.info.title), at: r.resumeAt, row: r.sheetRow });
        byPhone.set(p, list);
      }
    }
  }
  if (sheetCache.size > 60) sheetCache.delete(sheetCache.keys().next().value!);
  sheetCache.set(sheetId, { at: Date.now(), byPhone, title });
  return byPhone;
}

/** Shared tabs before applications tabs; then the newest upload (else the lowest row: the latest added). */
const better = (a: SheetHit, b: SheetHit) => Number(a.applications) - Number(b.applications) || (b.at ?? 0) - (a.at ?? 0) || b.row - a.row;

/** The candidate's row (by phone) in the job's company sheets: a shared tab's resume link before an applications tab's. */
export async function resumeInCompanySheets(sheets: { sheet_id: string; company: string }[], phone: string): Promise<AppliedResume | null> {
  const hits: (SheetHit & { company: string })[] = [];
  for (const s of sheets.slice(0, 4)) {
    try {
      for (const h of (await resumeLinksIn(s.sheet_id, s.company)).get(phone) ?? []) hits.push({ ...h, company: s.company });
    } catch (err) {
      console.warn("[prep-resume] company sheet unreadable:", s.sheet_id.slice(0, 8), err instanceof Error ? err.message.slice(0, 120) : err);
    }
  }
  const best = hits.sort(better)[0];
  return best ? { url: best.url, source: "company_sheet", where: `${best.company} company sheet · ${best.tab}` } : null;
}

/** The resume this candidate applied with for this job, or null when none is on record. */
export async function findAppliedResume(p: PrepRow, manual?: string | null): Promise<AppliedResume | null> {
  if (manual) return { url: manual, source: "manual", where: "Link added in the app" };
  const phone = phone10(p.phone);
  const jobId = p.jobId.trim().toLowerCase();
  if (phone && jobId) {
    const sheets = await query<{ sheet_id: string; company: string }>(
      "select distinct sheet_id, company from app.crp_requirements where lower(job_id) = $1 and sheet_id is not null",
      [jobId],
    ).catch(() => []);
    const fromSheet = await resumeInCompanySheets(sheets, phone);
    if (fromSheet) return fromSheet;
    // An Academy candidate: what the hourly sync stored (company sheets, then internal sheets).
    const stored = await query<{ url: string; place: string }>(
      `select x.url, x.place from (
         select s.resume_url as url, s.company || ' company sheet · ' || s.tab as place, 1 as rank, s.last_seen_at as at
           from app.company_shares s join app.pool_candidates c on c.uid = s.uid
           join app.crp_requirements r on r.sheet_id = s.sheet_id and lower(r.job_id) = $2
          where c.phone = $1 and s.removed_at is null and s.resume_url is not null
         union all
         select a.resume_url, 'Application · ' || a.tab, 2, a.last_seen_at
           from app.job_applications a join app.pool_candidates c on c.uid = a.uid
          where c.phone = $1 and a.job_id = $2 and a.removed_at is null and a.resume_url is not null
       ) x order by x.rank, x.at desc limit 1`,
      [phone, jobId],
    ).catch(() => []);
    if (stored[0]?.url) return { url: stored[0].url, source: "application", where: stored[0].place };
  }
  const own = resumeLinkOf(p.resumeUrl);
  if (own) return { url: own, source: "drilldown", where: "Drill-down sheet · Resume column" };
  return null;
}

export interface PersonalBuild {
  section: PrepSection;
  model: string;
  dropped: string[];
}

/** The resume read and the personal section written and checked; an error sentence for the mentor otherwise. */
export async function buildPersonalSection(input: {
  company: string;
  role: string;
  round: string;
  doc: PrepDoc;
  resumeUrl: string;
  techStack: string;
  jdUrl: string | null;
}): Promise<PersonalBuild | { error: string }> {
  const resume = await loadResume(input.resumeUrl);
  if (!resume.ok) {
    return {
      error: resume.unavailable
        ? "The candidate's resume couldn't be downloaded (the link may have expired or be private). Add a working link in the app, or turn off the resume option."
        : `The candidate's resume couldn't be read (${resume.problem ?? "unknown reason"}). Add another link, or turn off the resume option.`,
    };
  }
  const jd = await jdText(input.jdUrl).catch(() => null);
  const expectations = expectationsOf(input.doc, { techStack: input.techStack, jd });
  const text = resume.text.slice(0, 14_000);
  const res = await runLlmChain({
    feature: "prep_document",
    system: PERSONAL_SYSTEM,
    schema: PERSONAL_SCHEMA,
    shapeHint: PERSONAL_SHAPE_HINT,
    temperature: 0.2,
    chain: process.env.PREP_LLM_CHAIN?.trim() || "gemini:gemini-3.5-flash,gemini:gemini-2.5-flash,openai:gpt-5.4-mini,mistral:ministral-14b-latest",
    maxOutputTokens: 6_000,
    // A model that hasn't answered in 90 s is passed over (the next one is usually faster than waiting).
    timeoutMs: 90_000,
    label: "prep-doc-personal",
    build: () => {
      const prompt = [
        `COMPANY: ${input.company}`,
        `ROLE: ${input.role || "not stated"}`,
        `ROUND: ${input.round || "not stated"}`,
        "",
        "=== WHAT THE COMPANY EXPECTS (from past interview experiences and the job) ===",
        expectations,
        "",
        "=== THE CANDIDATE'S RESUME (text) ===",
        text,
      ].join("\n");
      return { geminiParts: prompt, text: prompt };
    },
    accept: (json) => personalSection(json, resume.text, expectations).section !== null,
  });
  if (!res.ok) return { error: `The resume section couldn't be written (${res.error.slice(0, 160)}). Try again in a few minutes.` };
  const checked = personalSection(res.json, resume.text, expectations);
  if (!checked.section) return { error: "The resume didn't give enough to personalise this round (no project or skill matched). The shared guide still works for this candidate." };
  return { section: checked.section, model: `${res.provider}/${res.model}`, dropped: checked.dropped };
}
