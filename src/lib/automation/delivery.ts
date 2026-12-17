import "server-only";
import { buildDomainReport } from "@/actions/domain";
import { getSheetsWriter } from "@/lib/sheets";
import { env } from "@/lib/env";
import { withSheetsRetry } from "@/lib/automation/control-sheet";
import { PLACEHOLDER_STATUSES, deliveredKeys, deliveryTable, placeholderRows, planHeaders, rowKey, sheetRows, unscoredRow } from "@/lib/automation/delivery-rules";
import { JobError } from "@/lib/automation/errors";
import { destinationTabName } from "@/lib/automation/instructions";
import { loadCandidates, logEvent } from "@/lib/automation/store";
import { jobVerdict, mainModelOf, missFlags, reviewFlags } from "@/lib/automation/validation";
import { mentorLabelFor } from "@/lib/pool/mentor-label";
import { mentorLabelsFor } from "@/lib/pool/mentors";
import type { UnscoredRow } from "@/lib/domain-csv";
import type { LedgerInput } from "@/lib/screening-ledger-rows";
import type { RunContext } from "@/lib/automation/context";
import type { JobResult } from "@/lib/automation/types";
import type { DomainCandidate, DomainReportResult } from "@/lib/types";

/**
 * Validation + Delivery agents.
 *
 * Validation ranks every screened candidate with Domain shortlisting's own report builder
 * (internal assessments first, then the evidence-grounded rank score; the strict gates), then
 * runs deterministic checks on the shortlist (validation.ts) and decides COMPLETED or
 * AWAITING_REVIEW. Missing assessments never count as passed: a person not in the eligible
 * pool is external, an unread DSA profile scores nothing.
 *
 * Delivery writes to psm_final_shortlisted_<date> in the candidates' spreadsheet: first the
 * shortlist (as soon as it is final), then every other candidate below it (the complete
 * screening). The tab is created if missing, existing rows are never touched, columns are
 * matched by name, and a candidate already written for this job (by mobile number) is never
 * written again — so a retried or repeated delivery is a no-op, not a duplicate.
 */

const q = (tab: string) => `'${tab.replace(/'/g, "''")}'`;
const APPEND_CHUNK = 250;

/** One delivery at a time per destination tab (header changes + appends must not interleave). */
const tabLocks = new Map<string, Promise<unknown>>();
async function withTabLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = tabLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(work);
  tabLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (tabLocks.get(key) === next) tabLocks.delete(key);
  }
}

const deliveredAtText = (at = new Date()) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }).format(at) + " IST";

export interface Validated {
  report: DomainReportResult;
  flags: Map<string, string[]>;
  sourceTabOf: Map<string, string>;
  unscored: (UnscoredRow & { sourceTab: string })[];
  status: "completed" | "awaiting_review";
  reasons: string[];
  stats: { read: number; scored: number; notResumes: number; unscored: number; duplicates: number };
}

/** Rank the screened candidates and check the shortlist. `final` = the whole sheet is screened. */
export async function validate(ctx: RunContext, final = true): Promise<Validated> {
  const all = await loadCandidates(ctx.job.id);
  const screened = all.filter((c) => c.state === "screened" && c.candidate);
  const candidates: DomainCandidate[] = screened.map((c) => ({ ...c.candidate!, internal: c.internal }));
  // The final ranking goes to the screening ledger (migration 027), so the shortlist can later be
  // compared with what was sent and what the company decided. Best effort; never fails the job.
  const startedAt = ctx.job.startedAt ?? ctx.job.createdAt;
  const ledger: LedgerInput | undefined = final
    ? {
        run: {
          runKey: `job:${ctx.job.id}`,
          source: "automation",
          automationJobId: ctx.job.id,
          company: ctx.job.companyName || "",
          role: ctx.plan.domainName || "",
          jobId: "",
          sourceRef: `${ctx.plan.sourceSpreadsheetId} · ${ctx.plan.tabs.map((t) => t.name).join(", ")}`,
          runName: `${ctx.job.companyName || ctx.plan.sourceTitle} — automation`,
          domain: ctx.plan.brief,
          mandatory: ctx.plan.mandatory,
          settings: {
            dsa: ctx.plan.dsa,
            github: ctx.plan.github,
            review: ctx.plan.review,
            requireExperience: Boolean(ctx.plan.requireExperience),
            briefSource: ctx.plan.briefSource,
            internalFirst: true,
            engine: ctx.plan.engine ?? null,
          },
          topN: null,
          runBy: "automation",
          startedAt,
          runMs: Math.max(0, Date.now() - new Date(startedAt).getTime()),
          usage: null,
        },
        usageById: Object.fromEntries(screened.filter((c) => c.metrics?.usage).map((c) => [c.candidate!.id, c.metrics!.usage!])),
        unscored: all
          .filter((c) => c.state === "invalid" || c.state === "error" || c.state === "pending")
          .map((c) => ({ id: c.row.id, phone: c.row.phone, userId: c.row.userId, status: c.state === "invalid" ? ("invalid" as const) : ("failed" as const), reason: c.error ?? "" })),
      }
    : undefined;
  const built = await buildDomainReport(candidates, {
    domain: ctx.plan.domainName,
    runName: `${ctx.job.companyName || ctx.plan.sourceTitle} — automation`,
    resumesScanned: all.filter((c) => c.state !== "duplicate").length,
    useDsa: ctx.plan.dsa.use,
    useGithub: ctx.plan.github !== "off",
    showDomainCommit: false,
    showStats: false,
    generateReport: false,
    dsaGates: ctx.plan.dsa.gates,
    minCommits: 0,
    mandatoryActive: ctx.plan.mandatory.trim().length > 0,
    requireExperience: Boolean(ctx.plan.requireExperience),
    checkPresentation: false,
    minPresentation: 0,
    poolChecked: true,
    unscored: all.filter((c) => c.state === "error" || c.state === "pending").length,
    notResumes: all.filter((c) => c.state === "invalid").length,
    ledger,
  });
  if (!built.ok) throw new JobError(`Ranking failed: ${built.error}`, true);
  if (built.data.ledger && !built.data.ledger.recorded && !built.data.ledger.notReady) {
    await logEvent(ctx.job.id, "validating", "warn", `Screening history not updated: ${built.data.ledger.error ?? "unknown error"}`).catch(() => undefined);
  }
  const report = built.data;
  const flags = new Map<string, string[]>();
  const run = { mainModel: mainModelOf(candidates) };
  const mandatoryActive = ctx.plan.mandatory.trim().length > 0;
  for (const c of report.candidates) {
    const f = c.shortlisted ? reviewFlags(c, ctx.plan, run) : missFlags(c, mandatoryActive);
    if (f.length || c.shortlisted) flags.set(c.id, f);
  }
  const shortlistedIds = new Set(report.candidates.filter((c) => c.shortlisted).map((c) => c.id));
  const possibleMisses = report.candidates.filter((c) => !c.shortlisted && (flags.get(c.id) ?? []).length).length;
  const sourceTabOf = new Map(screened.map((c) => [c.candidate!.id, c.sourceTab]));
  const live = all.filter((c) => c.state !== "duplicate");
  const unscored = live
    .filter((c) => c.state === "invalid" || c.state === "error" || c.state === "pending")
    .map((c) => unscoredRow(c.row, c.state as "invalid" | "error" | "pending", c.error ?? "", c.internal, c.sourceTab));
  const stats = {
    read: live.length,
    scored: screened.length,
    notResumes: live.filter((c) => c.state === "invalid").length,
    unscored: live.filter((c) => c.state === "error" || c.state === "pending").length,
    duplicates: all.length - live.length,
  };
  const shortlisted = report.candidates.filter((c) => c.shortlisted).length;
  const verdict = jobVerdict({
    shortlisted,
    requested: null,
    unscored: final ? stats.unscored : 0,
    flaggedShortlisted: [...flags.entries()].filter(([id, f]) => shortlistedIds.has(id) && f.length).length,
    briefSource: ctx.plan.briefSource,
  });
  await logEvent(
    ctx.job.id,
    "validating",
    "info",
    `${final ? "" : "Shortlist final before the full screening: "}${shortlisted} shortlisted of ${stats.scored} scored; ${verdict.status}${verdict.reasons.length ? `: ${verdict.reasons.join("; ")}` : ""}.` +
      (possibleMisses ? ` ${possibleMisses} not shortlisted marked "possible miss" by the second opinion.` : ""),
  );
  await logEvent(
    ctx.job.id,
    "validating",
    report.coverage.complete ? "info" : "warn",
    `Nobody strong left out? ${report.bands.strong} strong, ${report.bands.good} good, ${report.bands.possible} possible. ${report.coverage.checks.map((c) => `${c.ok ? "OK" : "CHECK"}: ${c.text}`).join(" ")}`,
  ).catch(() => undefined);
  return { report, flags, sourceTabOf, unscored, status: verdict.status, reasons: verdict.reasons, stats };
}

/** Write the shortlist (`only: "shortlist"`) or every candidate (`"all"`) to the job's tab. */
export async function deliver(ctx: RunContext, v: Validated, only: "shortlist" | "all" = "all"): Promise<JobResult> {
  const runDate = ctx.job.runDate ?? new Date().toISOString().slice(0, 10);
  const tab = destinationTabName(runDate);
  const spreadsheetId = ctx.plan.sourceSpreadsheetId;
  // The Mentor column (after Internal Standing): read fresh from the Academy assessed pool; blank
  // when it can't be read (never fails the delivery).
  const mentors = await mentorLabelsFor([...v.report.candidates, ...v.unscored.map((u) => u.row)].map((r) => ({ phone: r.phone, userId: r.userId })));
  const { headers: wanted, rows } = deliveryTable(
    v.report,
    ctx.plan,
    {
      jobId: ctx.job.id,
      deliveredAt: deliveredAtText(),
      sourceTabOf: (id) => v.sourceTabOf.get(id) ?? "",
      flagsOf: (id) => v.flags.get(id) ?? [],
      unscored: v.unscored,
      mentorOf: (row) => mentorLabelFor(mentors, row),
    },
    only,
  );
  const sheets = getSheetsWriter();

  const written = await withTabLock(`${spreadsheetId}|${tab}`, async () => {
    try {
      // 1. The tab (created if missing; another job creating it at the same moment is fine).
      const fields = "sheets.properties(sheetId,title,gridProperties(columnCount))";
      const meta = await withSheetsRetry(() => sheets.spreadsheets.get({ spreadsheetId, fields }));
      let sheet = (meta.data.sheets ?? []).find((s) => s.properties?.title === tab)?.properties;
      if (!sheet) {
        try {
          const added = await withSheetsRetry(() =>
            sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ addSheet: { properties: { title: tab, gridProperties: { frozenRowCount: 1 } } } }] } }),
          );
          sheet = added.data.replies?.[0]?.addSheet?.properties ?? undefined;
          await logEvent(ctx.job.id, "delivering", "info", `Created the tab "${tab}".`);
        } catch (err) {
          if (!/already exists/i.test(String((err as Error).message))) throw err;
          const again = await withSheetsRetry(() => sheets.spreadsheets.get({ spreadsheetId, fields }));
          sheet = (again.data.sheets ?? []).find((s) => s.properties?.title === tab)?.properties;
        }
      }
      if (!sheet || sheet.sheetId === undefined || sheet.sheetId === null) throw new JobError(`Couldn't create the tab "${tab}".`, true);
      const sheetId = sheet.sheetId;

      // 2. What the tab holds: its header, and the rows this job already wrote (by mobile number).
      const existing = await withSheetsRetry(() => sheets.spreadsheets.values.get({ spreadsheetId, range: q(tab) }));
      const values = ((existing.data.values ?? []) as unknown[][]).map((r) => r.map((c) => String(c ?? "")));
      const plan = planHeaders(values[0] ?? [], wanted);
      const already = deliveredKeys(values[0] ?? [], values.slice(1), ctx.job.id);
      const toWrite = rows.filter((r) => !already.has(rowKey(r)));
      // Rows this job wrote as "Not evaluated" that now have a result: rewritten in place.
      const placeholders = placeholderRows(values[0] ?? [], values.slice(1), ctx.job.id);
      const toFill = rows.filter((r) => placeholders.has(rowKey(r)) && !PLACEHOLDER_STATUSES.has(r.Status ?? ""));

      // 3. Header: key columns missing from an older tab are inserted in place, other new ones appended.
      const requests: object[] = plan.inserts.map((index) => ({ insertDimension: { range: { sheetId, dimension: "COLUMNS", startIndex: index, endIndex: index + 1 }, inheritFromBefore: false } }));
      const have = (sheet.gridProperties?.columnCount ?? 0) + plan.inserts.length;
      if (have < plan.headers.length) requests.push({ appendDimension: { sheetId, dimension: "COLUMNS", length: plan.headers.length - have } });
      if (requests.length) await withSheetsRetry(() => sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } }));
      if (plan.inserts.length || plan.appended.length || !values.length) {
        await withSheetsRetry(() =>
          sheets.spreadsheets.values.update({ spreadsheetId, range: `${q(tab)}!A1`, valueInputOption: "RAW", requestBody: { values: [plan.headers] } }),
        );
      }

      // 4. The new rows, appended below whatever is there, in chunks (RAW: nothing in a cell runs as a formula).
      for (let i = 0; i < toWrite.length; i += APPEND_CHUNK) {
        const chunk = toWrite.slice(i, i + APPEND_CHUNK);
        await withSheetsRetry(() =>
          sheets.spreadsheets.values.append({
            spreadsheetId,
            range: `${q(tab)}!A1`,
            valueInputOption: "RAW",
            insertDataOption: "INSERT_ROWS",
            requestBody: { values: sheetRows(plan.headers, chunk) },
          }),
        );
      }
      // 5. Placeholders filled in (a PUT of known rows: safe to retry).
      for (let i = 0; i < toFill.length; i += APPEND_CHUNK) {
        const chunk = toFill.slice(i, i + APPEND_CHUNK);
        await withSheetsRetry(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId,
            requestBody: { valueInputOption: "RAW", data: chunk.map((r) => ({ range: `${q(tab)}!A${placeholders.get(rowKey(r))}`, values: sheetRows(plan.headers, [r]) })) },
          }),
        );
      }
      return { written: toWrite.length, filled: toFill.length, skipped: rows.length - toWrite.length - toFill.length, gid: sheetId };
    } catch (err) {
      if (err instanceof JobError) throw err;
      const status = Number((err as { code?: number }).code ?? (err as { response?: { status?: number } }).response?.status);
      if (status === 403) {
        throw new JobError(`Can't write to "${ctx.plan.sourceTitle}" — give ${env.gcp.clientEmail} edit access, then type start again (screening is kept).`, false);
      }
      throw new JobError(`Writing the shortlist failed: ${err instanceof Error ? err.message : "error"}`, true);
    }
  });

  await logEvent(
    ctx.job.id,
    "delivering",
    "info",
    `${only === "shortlist" ? "Shortlist" : "Complete screening"}: wrote ${written.written} rows to "${tab}"${written.filled ? `, filled in ${written.filled} not evaluated before` : ""}${written.skipped ? ` (${written.skipped} already there)` : ""}.`,
  );
  return {
    destinationTab: tab,
    destinationUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${written.gid}`,
    sourceTitle: ctx.plan.sourceTitle,
    shortlisted: v.report.candidates.filter((c) => c.shortlisted).length,
    requested: null,
    read: v.stats.read,
    scored: v.stats.scored,
    notResumes: v.stats.notResumes,
    unscored: v.stats.unscored,
    duplicates: v.stats.duplicates,
    flagged: [...v.flags.values()].filter((f) => f.length).length,
    reviewReasons: v.reasons,
    rowsWritten: written.written + written.filled + written.skipped,
    complete: only === "all",
  };
}
