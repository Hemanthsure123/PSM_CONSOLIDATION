import "server-only";
import type { sheets_v4 } from "googleapis";
import { getSheetsWriter } from "@/lib/sheets";
import { env, LOOP, type LoopStatus, SLA_H, TRACKER_TABS, VERIFIED, WHERE } from "./config";
import { TASK_STATE_TEXT, type TaskResult } from "./detect";
import { type AlertRow, istStamp } from "./health";
import { type CandidateRow, isDoneProperly, isShared, type Kpis, type RejectionRow } from "./model";
import { batch, q, sr } from "./sheet";
import { ensureTrackerLayout } from "./setup";
import type { MonthRow } from "./store";

/**
 * The tracker spreadsheet (the lead's view), rewritten in full after every pass. Plain words, no
 * colours. Dashboard: health (what is blocking the loop and what to do), the summary of the current
 * pool, the shortlisting tasks covered. Then every candidate, by company, waiting over 48 hours, and
 * by month (the whole history, people who left the pool included).
 */

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayText = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MON[m - 1]} ${y}`;
};
const monthText = (ym: string) => {
  const [y, m] = ym.split("-").map(Number);
  return `${MON[m - 1]} ${y}`;
};
const pctText = (v: number | null) => (v === null ? "-" : `${v}%`);

type Cell = string | number;

/** Text stays text ("29 Dec 2026", "0%" are not turned into a date or a number); formulas and numbers as they are. */
const asEntered = (c: Cell): Cell => (typeof c === "string" && c && !c.startsWith("=") ? `'${c}` : c);

async function rewrite(id: string, tab: string, rows: Cell[][]): Promise<void> {
  await sr(() => getSheetsWriter().spreadsheets.values.clear({ spreadsheetId: id, range: `${q(tab)}!A1:Z5000` }));
  if (rows.length) await sr(() => getSheetsWriter().spreadsheets.values.update({ spreadsheetId: id, range: `${q(tab)}!A1`, valueInputOption: "USER_ENTERED", requestBody: { values: rows.map((r) => r.map(asEntered)) } }));
}

/** The health lines at the top of the dashboard. */
export function healthLines(open: AlertRow[], lastOkAt: number): string[][] {
  if (!open.length) return [[`Health: everything was read in the update of ${istStamp(lastOkAt)} IST. Nothing needs attention.`]];
  return [
    [`Health: ${open.length} problem${open.length === 1 ? "" : "s"} need${open.length === 1 ? "s" : ""} attention. The loop keeps running and uses the last good data meanwhile.`],
    ...open.map((p) => [`Since ${istStamp(p.firstSeen)} IST: ${p.text}. What to do: ${p.fix}.`]),
  ];
}

export async function writeTracker(input: {
  kpis: Kpis;
  tasks: TaskResult[];
  candidates: CandidateRow[];
  rejections: RejectionRow[];
  loops: Map<string, LoopStatus>;
  docs: Map<string, string>;
  health: AlertRow[];
  months: MonthRow[];
  now: number;
}): Promise<void> {
  const id = env.trackerId();
  if (!id) return;
  const ids = await ensureTrackerLayout(id);
  const { kpis: k, now } = input;
  const owner = env.owner();
  const every = env.everyMin() === 60 ? "every hour" : `every ${env.everyMin()} minutes`;

  // Dashboard
  const dash: Cell[][] = [
    ["Résumé refinement loop: tracker"],
    [`Updated ${istStamp(now)} IST, ${every}. Covers Academy assessed candidates and the shortlisting tasks in "${env.sourceTab()}" dated ${dayText(env.from())} onwards.`],
    [],
    ...healthLines(input.health, now),
    [],
  ];
  const bold: number[] = [0];
  bold.push(dash.length);
  dash.push(["Summary", "Value", "Detail"]);
  dash.push(
    ["Academy assessed candidates", k.candidates, ""],
    ["Candidates not shortlisted for at least one company", k.rejectedCandidates, ""],
    ["Not-shortlisted cases (one per candidate and company)", k.rejections, `${k.companyScreening} by the company's screening, ${k.nxtwaveScreening} by NxtWave's screening`],
    [`Feedback written by ${owner}`, pctText(k.analysedPct), `${k.analysed} of ${k.rejections}`],
    ["Feedback still to write", k.pending + k.preparing, `${k.overdue} waiting over ${SLA_H} hours`],
    ["Median hours to write feedback", k.medianHours ?? "-", `${pctText(k.withinSlaPct)} within ${SLA_H} hours`],
    ["Documents shared with candidates", pctText(k.docsSharedPct), `${k.docsShared} of ${k.rejectedCandidates} candidates`],
    ["Updated résumés received", k.resumes, `from ${k.withResume} candidates, ${k.verified} approved`],
    ["Loop closed (updated résumé approved)", pctText(k.closedPct), `${k.closed} of ${k.rejectedCandidates} candidates`],
    ["Project quality rated", k.qualityRated, ["Strong", "Average", "Weak"].map((x) => `${x} ${k.quality[x] ?? 0}`).join(", ")],
    ["ATS friendly", k.atsRated ? `${Math.round((k.atsYes / k.atsRated) * 100)}%` : "-", `${k.atsYes} of ${k.atsRated} rated`],
    ["Links working (GitHub and live)", k.linksRated ? `${Math.round((k.linksStrong / k.linksRated) * 100)}%` : "-", `${k.linksStrong} of ${k.linksRated} rated`],
    [],
  );
  bold.push(dash.length);
  dash.push(["Shortlisting tasks covered", "Task date", "Role", "CTC (LPA)", "Academy applicants", "Sent to company", "Not shortlisted by company", "Not shortlisted by NxtWave", "Status"]);
  for (const t of input.tasks) {
    dash.push([t.task.company || t.req?.company || "", dayText(t.task.day), t.req?.role ?? "", t.req?.ctc ?? "", t.applicants, t.sent, t.company, t.nxtwave, TASK_STATE_TEXT[t.state]]);
  }
  if (!input.tasks.length) dash.push(["No shortlisting tasks in this period yet."]);
  await rewrite(id, TRACKER_TABS.dash, dash);

  // Every Academy assessed candidate (one row each), the open loops first.
  const byUid = new Map<string, RejectionRow[]>();
  for (const r of input.rejections) byUid.set(r.uid, [...(byUid.get(r.uid) ?? []), r]);
  const order: LoopStatus[] = [LOOP.analysis, LOOP.share, LOOP.verify, LOOP.resume, LOOP.closed, LOOP.none];
  const all = [...input.candidates].sort(
    (a, b) => order.indexOf(input.loops.get(a.uid) ?? LOOP.none) - order.indexOf(input.loops.get(b.uid) ?? LOOP.none) || a.name.localeCompare(b.name),
  );
  const candRows: Cell[][] = [["Candidate", "Mentor", "Companies", "Feedback written", "Document shared", "Résumés received", "Résumés approved", "Status", "Project quality", "ATS friendly", "Links working", "Feedback document"]];
  for (const c of all) {
    const rs = byUid.get(c.uid) ?? [];
    const doc = input.docs.get(c.uid);
    const received = c.resumes.filter((r) => r.url).length;
    candRows.push([
      c.name,
      c.mentor,
      rs.length || "",
      rs.length ? rs.filter(isDoneProperly).length : "",
      rs.length ? (isShared(c.shared) ? c.shared : "Not shared") : "",
      received || "",
      received ? c.resumes.filter((r) => r.url && r.verified === VERIFIED.yes).length : "",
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
  const compRows: Cell[][] = [["Company, role and CTC", "Not-shortlisted cases", "By the company's screening", "By NxtWave's screening", "Feedback written", "Feedback still to write", "Oldest waiting (days)"]];
  for (const [label, rs] of [...byJob.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    const open = rs.filter((r) => !isDoneProperly(r));
    const oldest = open.reduce((m, r) => Math.min(m, r.detectedAt ?? now), now);
    compRows.push([label, rs.length, rs.filter((r) => r.where === WHERE.company).length, rs.filter((r) => r.where === WHERE.nxtwave).length, rs.length - open.length, open.length, open.length ? Math.floor((now - oldest) / 86400_000) : "-"]);
  }
  if (compRows.length === 1) compRows.push(["No companies yet."]);
  await rewrite(id, TRACKER_TABS.companies, compRows);

  // Candidates whose feedback has waited longer than the target (one row per candidate).
  const lateRows: Cell[][] = [["Candidate", "Mentor", "Companies waiting", "Waiting since", "Hours waiting", "Companies"]];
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
  if (!late.length) lateRows.push([`Nothing has waited over ${SLA_H} hours.`]);
  await rewrite(id, TRACKER_TABS.pending, lateRows);

  // By month: the whole history.
  const monthRows: Cell[][] = [["Month", "New not-shortlisted cases", "Feedback written", "Documents shared", "Updated résumés approved"]];
  for (const m of input.months) monthRows.push([monthText(m.month), m.cases, m.written, m.shared, m.approved]);
  if (monthRows.length === 1) monthRows.push(["Nothing yet."]);
  await rewrite(id, TRACKER_TABS.month, monthRows);

  // Plain look on every tab: formats reset, the header row (and the dashboard's section rows) bold.
  const reqs: sheets_v4.Schema$Request[] = [];
  for (const t of Object.values(TRACKER_TABS)) {
    const gid = ids.get(t)!;
    reqs.push(
      { repeatCell: { range: { sheetId: gid }, cell: { userEnteredFormat: { verticalAlignment: "TOP", wrapStrategy: t === TRACKER_TABS.dash ? "OVERFLOW_CELL" : "CLIP" } }, fields: "userEnteredFormat" } },
      { updateSheetProperties: { properties: { sheetId: gid, gridProperties: { frozenRowCount: t === TRACKER_TABS.dash ? 0 : 1, hideGridlines: false } }, fields: "gridProperties(frozenRowCount,hideGridlines)" } },
      { updateDimensionProperties: { range: { sheetId: gid, dimension: "COLUMNS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: t === TRACKER_TABS.dash ? 380 : 230 }, fields: "pixelSize" } },
      { updateDimensionProperties: { range: { sheetId: gid, dimension: "COLUMNS", startIndex: 1, endIndex: 12 }, properties: { pixelSize: 140 }, fields: "pixelSize" } },
    );
    const rows = t === TRACKER_TABS.dash ? bold : [0];
    for (const r of rows) reqs.push({ repeatCell: { range: { sheetId: gid, startRowIndex: r, endRowIndex: r + 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: "userEnteredFormat.textFormat.bold" } });
  }
  await batch(id, reqs);
}
