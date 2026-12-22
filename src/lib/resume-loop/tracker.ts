import "server-only";
import type { sheets_v4 } from "googleapis";
import { getSheetsWriter } from "@/lib/sheets";
import { env, LOOP, type LoopStatus, SLA_H, TRACKER_TABS, WHERE } from "./config";
import { TASK_STATE_TEXT, type TaskResult } from "./detect";
import { type CandidateRow, isDoneProperly, isShared, type Kpis, type RejectionRow, weekOf } from "./model";
import { batch, q, sr } from "./sheet";
import { ensureTrackerLayout, HEAD_BG, rgb } from "./setup";

/**
 * The tracker spreadsheet (the lead's view): rewritten in full after every pass, so it always matches
 * Kasif's sheet. Dashboard (the three KPIs, speed and quality, jobs in scope, weekly trend), the
 * candidates in the loop, a by-company view and the overdue list.
 */

const IST = 330 * 60_000;
export const istStamp = (ms: number) => {
  const d = new Date(ms + IST);
  const mon = d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  return `${d.getUTCDate()} ${mon} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};
const dayText = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}`;
};
const pctText = (v: number | null) => (v === null ? "–" : `${v}%`);

type Cell = string | number;

async function rewrite(id: string, tab: string, rows: Cell[][]): Promise<void> {
  await sr(() => getSheetsWriter().spreadsheets.values.clear({ spreadsheetId: id, range: `${q(tab)}!A1:Z3000` }));
  if (rows.length) await sr(() => getSheetsWriter().spreadsheets.values.update({ spreadsheetId: id, range: `${q(tab)}!A1`, valueInputOption: "USER_ENTERED", requestBody: { values: rows } }));
}

export async function writeTracker(input: {
  kpis: Kpis;
  tasks: TaskResult[];
  candidates: CandidateRow[];
  rejections: RejectionRow[];
  loops: Map<string, LoopStatus>;
  docs: Map<string, string>;
  now: number;
}): Promise<void> {
  const id = env.trackerId();
  if (!id) return;
  const ids = await ensureTrackerLayout(id);
  const { kpis: k, now } = input;
  const owner = env.owner();

  // Dashboard
  const dash: Cell[][] = [
    ["Résumé Refinement Loop — Tracker"],
    [`Academy assessed candidates · jobs in "${env.sourceTab()}" dated ${dayText(env.from())} onwards · updated ${istStamp(now)} IST (every ${env.everyMin()} min)`],
    [],
    ["THE THREE KPIs", "Value", "Detail"],
    ["KPI 1 · Input: rejections to analyse", k.rejections, `${k.companyScreening} by company screening · ${k.nxtwaveScreening} by NxtWave screening · ${k.rejectedCandidates} candidates`],
    ["Feedback prepared (document tab ready)", pctText(k.preparedPct), `${k.prepared} of ${k.rejections} rejections have their tab in the candidate's document`],
    [`KPI 2 · Output: analysed properly by ${owner}`, pctText(k.analysedPct), `${k.analysed} of ${k.rejections} (improvement points written in the candidate's document)`],
    ["KPI 3 · Loop closed (verified updated résumé)", pctText(k.closedPct), `${k.closed} of ${k.rejectedCandidates} candidates with a rejection`],
    [],
    ["SPEED AND QUALITY", "Value", "Detail"],
    ["Analyses not done yet", k.pending + k.preparing, `${k.pending} waiting for ${owner}'s points · ${k.preparing} tabs being prepared · ${k.overdue} older than ${SLA_H} h`],
    ["Median hours from detection to Done", k.medianHours ?? "–", `${pctText(k.withinSlaPct)} within the ${SLA_H} h target`],
    ["Documents shared with candidates", pctText(k.docsSharedPct), `${k.docsShared} of ${k.rejectedCandidates} candidates`],
    ["Updated résumés collected", k.resumes, `${k.withResume} candidates · ${k.verified} verified`],
    ["Project quality (rated)", k.qualityRated, ["Strong", "Average", "Weak"].map((x) => `${x} ${k.quality[x] ?? 0}`).join(" · ")],
    ["ATS friendly", k.atsRated ? `${Math.round((k.atsYes / k.atsRated) * 100)}%` : "–", `${k.atsYes} of ${k.atsRated} rated`],
    ["Strong verifiable links (GitHub + live)", k.linksRated ? `${Math.round((k.linksStrong / k.linksRated) * 100)}%` : "–", `${k.linksStrong} of ${k.linksRated} rated`],
    [],
    ["JOBS IN SCOPE", "Task date", "Role", "CTC (LPA)", "Academy applicants", "Sent to company", "Not shortlisted (company)", "Not shortlisted (NxtWave)", "Status"],
  ];
  const jobsStart = dash.length;
  for (const t of input.tasks) {
    dash.push([
      t.task.company || t.req?.company || "",
      dayText(t.task.day),
      t.req?.role ?? "",
      t.req?.ctc ?? "",
      t.applicants,
      t.sent,
      t.company,
      t.nxtwave,
      TASK_STATE_TEXT[t.state],
    ]);
  }
  dash.push([]);
  const weekStart = dash.length;
  dash.push(["BY WEEK (Monday)", "New rejections", "Analysed properly", "Résumés verified"]);
  const weeks = new Map<string, [number, number, number]>();
  const bump = (ms: number | null, i: 0 | 1 | 2) => {
    if (!ms) return;
    const w = weekOf(ms);
    const v = weeks.get(w) ?? [0, 0, 0];
    v[i]++;
    weeks.set(w, v);
  };
  for (const r of input.rejections) {
    bump(r.detectedAt, 0);
    if (isDoneProperly(r)) bump(r.doneAt, 1);
  }
  for (const c of input.candidates) for (const ms of Object.values(c.state.verifiedAt)) bump(ms, 2);
  for (const [w, v] of [...weeks.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 12)) dash.push([`Week of ${dayText(w)}`, ...v]);
  await rewrite(id, TRACKER_TABS.dash, dash);

  const dg = ids.get(TRACKER_TABS.dash)!;
  const section = (row: number, cols = 3): sheets_v4.Schema$Request => ({
    repeatCell: {
      range: { sheetId: dg, startRowIndex: row, endRowIndex: row + 1, startColumnIndex: 0, endColumnIndex: cols },
      cell: { userEnteredFormat: { backgroundColor: HEAD_BG, textFormat: { bold: true, foregroundColor: rgb("FFFFFF") } } },
      fields: "userEnteredFormat(backgroundColor,textFormat)",
    },
  });
  await batch(id, [
    { repeatCell: { range: { sheetId: dg, startRowIndex: 0, endRowIndex: 60, startColumnIndex: 0, endColumnIndex: 9 }, cell: { userEnteredFormat: { backgroundColor: rgb("FFFFFF"), textFormat: { bold: false, fontSize: 10, foregroundColor: rgb("222222") }, wrapStrategy: "WRAP", verticalAlignment: "MIDDLE" } }, fields: "userEnteredFormat(backgroundColor,textFormat,wrapStrategy,verticalAlignment)" } },
    { repeatCell: { range: { sheetId: dg, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 16, foregroundColor: HEAD_BG }, wrapStrategy: "OVERFLOW_CELL" } }, fields: "userEnteredFormat(textFormat,wrapStrategy)" } },
    { repeatCell: { range: { sheetId: dg, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { textFormat: { italic: true, foregroundColor: rgb("666666") }, wrapStrategy: "OVERFLOW_CELL" } }, fields: "userEnteredFormat(textFormat,wrapStrategy)" } },
    section(3),
    section(8),
    section(jobsStart - 1, 9),
    section(weekStart, 4),
    { repeatCell: { range: { sheetId: dg, startRowIndex: 4, endRowIndex: 7, startColumnIndex: 1, endColumnIndex: 2 }, cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 18, foregroundColor: HEAD_BG }, horizontalAlignment: "CENTER" } }, fields: "userEnteredFormat(textFormat,horizontalAlignment)" } },
    { repeatCell: { range: { sheetId: dg, startRowIndex: 4, endRowIndex: 7, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: "userEnteredFormat.textFormat" } },
    { repeatCell: { range: { sheetId: dg, startRowIndex: 9, endRowIndex: 16, startColumnIndex: 1, endColumnIndex: 2 }, cell: { userEnteredFormat: { textFormat: { bold: true }, horizontalAlignment: "CENTER" } }, fields: "userEnteredFormat(textFormat,horizontalAlignment)" } },
    { updateDimensionProperties: { range: { sheetId: dg, dimension: "ROWS", startIndex: 4, endIndex: 7 }, properties: { pixelSize: 46 }, fields: "pixelSize" } },
  ]);

  // Every Academy assessed candidate (one row each), the open loops first.
  const byUid = new Map<string, RejectionRow[]>();
  for (const r of input.rejections) byUid.set(r.uid, [...(byUid.get(r.uid) ?? []), r]);
  const order: LoopStatus[] = [LOOP.analysis, LOOP.share, LOOP.verify, LOOP.resume, LOOP.closed, LOOP.none];
  const all = [...input.candidates].sort(
    (a, b) => order.indexOf(input.loops.get(a.uid) ?? LOOP.none) - order.indexOf(input.loops.get(b.uid) ?? LOOP.none) || a.name.localeCompare(b.name),
  );
  const candRows: Cell[][] = [
    ["Candidate", "Mentor", "Rejections (input)", "Analysed properly", "Analysis %", "Document shared", "Résumés collected", "Résumés verified", "Loop status", "Project quality", "ATS friendly", "Verifiable links", "Feedback document"],
  ];
  for (const c of all) {
    const rs = byUid.get(c.uid) ?? [];
    const done = rs.filter(isDoneProperly).length;
    const doc = input.docs.get(c.uid);
    candRows.push([
      c.name,
      c.mentor,
      rs.length,
      done,
      rs.length ? `${Math.round((done / rs.length) * 100)}%` : "–",
      rs.length ? (isShared(c.shared) ? c.shared : "Not shared") : "",
      c.resumes.filter((r) => r.url).length,
      c.resumes.filter((r) => r.url && r.verified.startsWith("Verified")).length,
      input.loops.get(c.uid) ?? LOOP.none,
      c.quality,
      c.ats,
      c.links,
      doc ? `=HYPERLINK("${doc}","Open document")` : "",
    ]);
  }
  await rewrite(id, TRACKER_TABS.candidates, candRows);

  // By company
  const byJob = new Map<string, RejectionRow[]>();
  for (const r of input.rejections) byJob.set(r.label, [...(byJob.get(r.label) ?? []), r]);
  const compRows: Cell[][] = [["Company · Role · CTC", "Rejections", "Company screening", "NxtWave screening", "Analysed properly", "Analysis %", "Not done yet", "Oldest not done (days)"]];
  for (const [label, rs] of [...byJob.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const done = rs.filter(isDoneProperly).length;
    const open = rs.filter((r) => !isDoneProperly(r));
    const oldest = open.reduce((m, r) => Math.min(m, r.detectedAt ?? now), now);
    compRows.push([label, rs.length, rs.filter((r) => r.where === WHERE.company).length, rs.filter((r) => r.where === WHERE.nxtwave).length, done, `${Math.round((done / rs.length) * 100)}%`, open.length, open.length ? Math.floor((now - oldest) / 86400_000) : "–"]);
  }
  await rewrite(id, TRACKER_TABS.companies, compRows);

  // Candidates with an analysis older than the target (one row per candidate).
  const lateRows: Cell[][] = [["Candidate", "Mentor", "Companies waiting", "Oldest waiting since", "Hours waiting", "Companies"]];
  const late = [...byUid.entries()]
    .map(([uid, rs]) => ({ uid, open: rs.filter((r) => !isDoneProperly(r) && r.detectedAt !== null && now - r.detectedAt > SLA_H * 3600_000) }))
    .filter((x) => x.open.length)
    .map((x) => ({ ...x, oldest: Math.min(...x.open.map((r) => r.detectedAt!)) }))
    .sort((a, b) => a.oldest - b.oldest);
  const byId = new Map(input.candidates.map((c) => [c.uid, c]));
  for (const x of late) {
    const c = byId.get(x.uid);
    lateRows.push([c?.name ?? x.uid, c?.mentor ?? "", x.open.length, istStamp(x.oldest), Math.round((now - x.oldest) / 3600_000), x.open.map((r) => r.label).join("; ")]);
  }
  if (!late.length) lateRows.push([`Nothing older than ${SLA_H} hours.`]);
  await rewrite(id, TRACKER_TABS.pending, lateRows);
}
