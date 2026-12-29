import "server-only";
import type { sheets_v4 } from "googleapis";
import { getSheetsWriter } from "@/lib/sheets";
import {
  ATS_OPTIONS,
  AUTO_CANDIDATE_COLS,
  BACKUP_DAYS,
  C,
  CANDIDATE_HEADERS,
  CANDIDATE_HIDDEN,
  CANDIDATES_TAB,
  env,
  HEADER_ALIASES,
  HOW_TAB,
  LINKS_OPTIONS,
  LOOP,
  OWNER_COLS,
  OWNER_COLS_TEXT,
  QUALITY_OPTIONS,
  type SettingValues,
  SETTINGS_TAB,
  setSettings,
  SHARED_OPTIONS,
  SLA_H,
  TRACKER_TAB_RENAMES,
  TRACKER_TABS,
  UPDATED_SLOTS,
  VERIFIED,
  VERIFIED_OPTIONS,
} from "./config";
import { hadColumn, inputsFrom, type OldRow, oldRowsFrom, ownerCells, type Stored } from "./model";
import { parseDay, readSettings, type SettingsResult } from "./settings";
import { batch, colLetter, listRule, q, readLinks, readTable, sr, tabIds } from "./sheet";

/**
 * The layout of the owner's sheet (Candidates, Settings, How it works) and of the tracker. Plain look:
 * bold headers, no colours, no symbols. Checked on every pass: when the Candidates header row is not
 * the expected one (a column moved, renamed or deleted, or an earlier layout), the tab is rebuilt —
 * a hidden copy of the old tab is kept for BACKUP_DAYS days, the owner's typed values are carried over
 * by column name (from the database when a column is gone), and the pass refills the rest.
 */

const ROWS = 3000;
const IST = 330 * 60_000;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const BACKUP_PREFIX = "Candidates (old layout, ";

async function ensureTabs(id: string, titles: string[], renames: Record<string, string> = {}): Promise<Map<string, number>> {
  let ids = await tabIds(id);
  const rename = Object.entries(renames).filter(([from, to]) => ids.has(from) && !ids.has(to));
  if (rename.length) {
    await batch(id, rename.map(([from, to]) => ({ updateSheetProperties: { properties: { sheetId: ids.get(from)!, title: to }, fields: "title" } })));
    ids = await tabIds(id);
  }
  const missing = titles.filter((t) => !ids.has(t));
  if (missing.length) {
    await batch(id, missing.map((title) => ({ addSheet: { properties: { title, gridProperties: { rowCount: ROWS, columnCount: 40 } } } })));
    ids = await tabIds(id);
  }
  // The blank first tab of a new spreadsheet goes once the real tabs exist.
  const extra = [...ids.entries()].filter(([t]) => /^Sheet1$/.test(t) && !titles.includes(t));
  if (extra.length) {
    await batch(id, extra.map(([, gid]) => ({ deleteSheet: { sheetId: gid } })));
    ids = await tabIds(id);
  }
  return ids;
}

async function headersOf(id: string, tab: string): Promise<string[]> {
  const r = await sr(() => getSheetsWriter().spreadsheets.values.get({ spreadsheetId: id, range: `${q(tab)}!1:1` }));
  return (r.data.values?.[0] ?? []).map((c) => String(c).trim());
}

const width = (gid: number, from: number, to: number, px: number, hidden = false): sheets_v4.Schema$Request => ({
  updateDimensionProperties: { range: { sheetId: gid, dimension: "COLUMNS", startIndex: from, endIndex: to }, properties: { pixelSize: px, hiddenByUser: hidden }, fields: "pixelSize,hiddenByUser" },
});

// ── How it works ───────────────────────────────────────────────────────────

export const HOW_TEXT = (owner: string, everyMin: number): string[][] => {
  const every = everyMin === 60 ? "every hour" : `every ${everyMin} minutes`;
  return [
    ["Résumé refinement loop: how it works"],
    [""],
    ["What this sheet is", `One row for every Academy assessed candidate. The automation updates it ${every}. A candidate enters the loop when their profile is not shortlisted for a job, either by the company or by NxtWave's own screening before the profiles are sent.`],
    ["Not shortlisted for", `Every company the candidate was not shortlisted for, newest first, with the date. Click a company to open its tab in the candidate's feedback document. "– written" is added once the feedback for that company is written.`],
    ["1. Write feedback", "Open the company's tab and write at least 3 improvement points (or 25 words) below the company line. The automation reads the documents and counts the company as written. Nothing to mark by hand."],
    ["2. Share", `When the feedback for every company is written, send the "Feedback document" link to the candidate and set "Document shared?".`],
    ["3. Updated résumé", `Paste the candidate's updated résumé link (anyone with the link can view) in "Updated résumé 1" (up to 5). The automation checks it and adds a note to the cell. Review it and set "Résumé 1 check" to ${VERIFIED.yes} or ${VERIFIED.fix}.`],
    ["4. Rate", "Set Project quality, ATS friendly and Links working. The last two are suggested from the latest résumé when they are empty."],
    ["Status", `${LOOP.analysis}, then ${LOOP.share}, then ${LOOP.resume}, then ${LOOP.verify}, then ${LOOP.closed}. A new company opens the loop again.`],
    ["Your columns", `${owner} fills: ${OWNER_COLS_TEXT}. Everything else is filled by the automation and asks for confirmation before anyone types over it.`],
    ["Target", `Feedback written within ${SLA_H} hours of a company appearing.`],
    ["Settings", "The Settings tab holds the owner's name, who gets alert emails and which task list is read. A change there is used from the next update."],
    ["If something breaks", `The sheet repairs itself: if a column is moved or deleted, the next update puts the layout back and keeps what was typed (a copy of the old tab is kept for ${BACKUP_DAYS} days). Problems show at the top of the tracker, and the alert emails get a message when a problem lasts a day.`],
  ];
};

async function refreshHow(id: string, gid: number): Promise<void> {
  const want = HOW_TEXT(env.owner(), env.everyMin());
  const cur = await sr(() => getSheetsWriter().spreadsheets.values.get({ spreadsheetId: id, range: `${q(HOW_TAB)}!A1:C40` }));
  const norm = (rows: unknown[][]) => {
    const out = rows.map((r) => {
      const x = r.map((c) => String(c ?? ""));
      while (x.length && !x[x.length - 1]) x.pop();
      return x;
    });
    while (out.length && !out[out.length - 1].length) out.pop();
    return JSON.stringify(out);
  };
  if (norm(cur.data.values ?? []) === norm(want)) return;
  await sr(() => getSheetsWriter().spreadsheets.values.clear({ spreadsheetId: id, range: `${q(HOW_TAB)}!A1:C40` }));
  await sr(() => getSheetsWriter().spreadsheets.values.update({ spreadsheetId: id, range: `${q(HOW_TAB)}!A1`, valueInputOption: "RAW", requestBody: { values: want } }));
  await batch(id, [
    { repeatCell: { range: { sheetId: gid }, cell: { userEnteredFormat: { wrapStrategy: "WRAP", verticalAlignment: "TOP" } }, fields: "userEnteredFormat" } },
    { repeatCell: { range: { sheetId: gid, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 13 }, wrapStrategy: "OVERFLOW_CELL" } }, fields: "userEnteredFormat(textFormat,wrapStrategy)" } },
    { repeatCell: { range: { sheetId: gid, startRowIndex: 2, endRowIndex: 40, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: "userEnteredFormat.textFormat" } },
    width(gid, 0, 1, 190),
    width(gid, 1, 2, 760),
  ]);
}

// ── Settings ───────────────────────────────────────────────────────────────

/**
 * Reads the Settings tab of the owner's sheet (made, or a missing row added, with the values in use)
 * and puts its values in force for this pass. [lastGood]: the last valid values (database).
 */
export async function applySettings(id: string, lastGood: Partial<SettingValues>): Promise<SettingsResult> {
  setSettings({});
  const defaults: SettingValues = { owner: env.owner(), alertTo: env.alertTo(), from: env.from(), sourceSheetId: env.sourceSheetId(), sourceTab: env.sourceTab() };
  const ids = await ensureTabs(id, [CANDIDATES_TAB, SETTINGS_TAB, HOW_TAB]);
  const r = await sr(() => getSheetsWriter().spreadsheets.values.get({ spreadsheetId: id, range: `${q(SETTINGS_TAB)}!A1:C30` }));
  const rows = (r.data.values ?? []).map((row) => row.map((c) => String(c ?? "")));
  const result = readSettings(rows, lastGood, defaults);
  if (result.fill) {
    const gid = ids.get(SETTINGS_TAB)!;
    await sr(() => getSheetsWriter().spreadsheets.values.clear({ spreadsheetId: id, range: `${q(SETTINGS_TAB)}!A1:C30` }));
    await sr(() => getSheetsWriter().spreadsheets.values.update({ spreadsheetId: id, range: `${q(SETTINGS_TAB)}!A1`, valueInputOption: "RAW", requestBody: { values: result.fill } }));
    await batch(id, [
      { repeatCell: { range: { sheetId: gid }, cell: { userEnteredFormat: { wrapStrategy: "WRAP", verticalAlignment: "TOP" } }, fields: "userEnteredFormat" } },
      { repeatCell: { range: { sheetId: gid, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: "userEnteredFormat.textFormat" } },
      { repeatCell: { range: { sheetId: gid, startRowIndex: 1, endRowIndex: 30, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: "userEnteredFormat.textFormat" } },
      { updateSheetProperties: { properties: { sheetId: gid, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount" } },
      width(gid, 0, 1, 160),
      width(gid, 1, 2, 420),
      width(gid, 2, 3, 560),
    ]);
  }
  setSettings(result.values);
  return result;
}

// ── Candidates ─────────────────────────────────────────────────────────────

export interface Layout {
  gid: number;
  /** The tab was rebuilt this pass. */
  rebuilt: boolean;
  /** The rows as they were before the rebuild (by today's column names). */
  old: OldRow[] | null;
  backup: string | null;
}

const ci = (h: string) => CANDIDATE_HEADERS.indexOf(h);
const N = CANDIDATE_HEADERS.length;

function candidateLayout(gid: number, ids: Map<string, number>): sheets_v4.Schema$Request[] {
  const cw: Record<string, number> = {
    [C.name]: 190, [C.phone]: 105, [C.mentor]: 100, [C.track]: 120, [C.list]: 380, [C.companies]: 90, [C.written]: 90, [C.latest]: 110,
    [C.doc]: 125, [C.shared]: 150, [C.received]: 90, [C.approved]: 90, [C.status]: 190, [C.quality]: 115, [C.ats]: 95, [C.links]: 160, [C.notes]: 220, [C.updated]: 115,
  };
  for (let n = 1; n <= UPDATED_SLOTS; n++) {
    cw[C.resume(n)] = 160;
    cw[C.check(n)] = 120;
  }
  const rule = (h: string, values: string[]): sheets_v4.Schema$Request => ({
    setDataValidation: { range: { sheetId: gid, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: ci(h), endColumnIndex: ci(h) + 1 }, rule: listRule(values) },
  });
  // Contiguous runs of automation columns, each with a warning-only protection.
  const runs: [number, number][] = [];
  CANDIDATE_HEADERS.forEach((h, i) => {
    if (!AUTO_CANDIDATE_COLS.has(h)) return;
    const last = runs[runs.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  });
  return [
    {
      updateCells: {
        range: { sheetId: gid, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: N },
        rows: [{ values: CANDIDATE_HEADERS.map((h) => ({ userEnteredValue: { stringValue: h }, userEnteredFormat: { textFormat: { bold: true }, wrapStrategy: "WRAP", verticalAlignment: "MIDDLE" } })) }],
        fields: "userEnteredValue,userEnteredFormat",
      },
    },
    { updateSheetProperties: { properties: { sheetId: gid, index: 0, gridProperties: { frozenRowCount: 1, frozenColumnCount: 1 } }, fields: "index,gridProperties(frozenRowCount,frozenColumnCount)" } },
    { updateDimensionProperties: { range: { sheetId: gid, dimension: "ROWS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 40 }, fields: "pixelSize" } },
    ...CANDIDATE_HEADERS.map((h, i) => width(gid, i, i + 1, cw[h] ?? 120, CANDIDATE_HIDDEN.includes(h))),
    { repeatCell: { range: { sheetId: gid, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: 0, endColumnIndex: N }, cell: { userEnteredFormat: { wrapStrategy: "CLIP", verticalAlignment: "TOP" } }, fields: "userEnteredFormat(wrapStrategy,verticalAlignment)" } },
    { repeatCell: { range: { sheetId: gid, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: ci(C.list), endColumnIndex: ci(C.list) + 1 }, cell: { userEnteredFormat: { wrapStrategy: "WRAP" } }, fields: "userEnteredFormat.wrapStrategy" } },
    { repeatCell: { range: { sheetId: gid, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: ci(C.latest), endColumnIndex: ci(C.latest) + 1 }, cell: { userEnteredFormat: { numberFormat: { type: "DATE", pattern: "d mmm yyyy" } } }, fields: "userEnteredFormat.numberFormat" } },
    rule(C.shared, SHARED_OPTIONS),
    rule(C.quality, QUALITY_OPTIONS),
    rule(C.ats, ATS_OPTIONS),
    rule(C.links, LINKS_OPTIONS),
    ...Array.from({ length: UPDATED_SLOTS }, (_, i) => rule(C.check(i + 1), VERIFIED_OPTIONS)),
    ...runs.map(([from, to]) => ({
      addProtectedRange: {
        protectedRange: {
          range: { sheetId: gid, startRowIndex: 0, endRowIndex: ROWS, startColumnIndex: from, endColumnIndex: to },
          description: `Filled by the automation. Type only in: ${OWNER_COLS_TEXT}.`,
          warningOnly: true,
        },
      },
    })),
    { setBasicFilter: { filter: { range: { sheetId: gid, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: N } } } },
    // Tab order: Candidates, Settings, How it works (backups, hidden, after them).
    ...[SETTINGS_TAB, HOW_TAB].flatMap((t, k) => (ids.has(t) ? [{ updateSheetProperties: { properties: { sheetId: ids.get(t)!, index: k + 1 }, fields: "index" } }] : [])),
  ];
}

const stampName = (ms: number) => {
  const d = new Date(ms + IST);
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, "0")}.${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

/** When a backup tab was made, from its name (null: not a backup). */
export function backupTime(title: string): number | null {
  const m = title.match(/^Candidates \(old layout, (\d{1,2} [A-Za-z]{3} \d{4}) (\d{2})\.(\d{2})\)$/);
  const day = m ? parseDay(m[1]) : null;
  return m && day ? Date.parse(`${day}T${m[2]}:${m[3]}:00Z`) - IST : null;
}

/** Backups of the Candidates tab older than BACKUP_DAYS go. */
async function dropOldBackups(id: string, ids: Map<string, number>, now: number): Promise<void> {
  const old = [...ids.entries()].filter(([t]) => {
    const at = backupTime(t);
    return at !== null && now - at > BACKUP_DAYS * 86400_000;
  });
  if (old.length) await batch(id, old.map(([, gid]) => ({ deleteSheet: { sheetId: gid } })));
}

/** The owner's sheet: Candidates (one row per assessed candidate), Settings, How it works. */
export async function ensureWorkingLayout(id: string, stored: Map<string, Stored> = new Map(), now = Date.now()): Promise<Layout> {
  const ids = await ensureTabs(id, [CANDIDATES_TAB, SETTINGS_TAB, HOW_TAB]);
  const gid = ids.get(CANDIDATES_TAB)!;
  await refreshHow(id, ids.get(HOW_TAB)!);
  await dropOldBackups(id, ids, now);
  const head = await headersOf(id, CANDIDATES_TAB);
  // Extra columns after the layout (someone's own) are left alone.
  if (head.slice(0, N).join("|") === CANDIDATE_HEADERS.join("|")) return { gid, rebuilt: false, old: null, backup: null };
  return rebuild(id, gid, ids, stored, now);
}

async function rebuild(id: string, gid: number, ids: Map<string, number>, stored: Map<string, Stored>, now: number): Promise<Layout> {
  const table = await readTable(id, CANDIDATES_TAB, gid);
  const canon = table.headers.map((h) => HEADER_ALIASES[h] ?? h);
  const slotCols = Array.from({ length: UPDATED_SLOTS }, (_, k) => canon.indexOf(C.resume(k + 1))).filter((i) => i >= 0);
  const links = table.rows.length ? await readLinks(id, CANDIDATES_TAB, slotCols, table.rows.length) : new Map<string, string>();
  const old = oldRowsFrom(table.headers, table.rows, links);

  // A hidden copy of the old tab first.
  let backup: string | null = null;
  if (table.rows.some((r) => r.some((c) => String(c).trim()))) {
    backup = `${BACKUP_PREFIX}${stampName(now)})`;
    if (!ids.has(backup)) {
      const res = await sr(() =>
        getSheetsWriter().spreadsheets.batchUpdate({ spreadsheetId: id, requestBody: { requests: [{ duplicateSheet: { sourceSheetId: gid, insertSheetIndex: ids.size, newSheetName: backup! } }] } }),
      );
      const copy = res.data.replies?.[0]?.duplicateSheet?.properties?.sheetId;
      if (copy !== undefined && copy !== null) await batch(id, [{ updateSheetProperties: { properties: { sheetId: copy, hidden: true }, fields: "hidden" } }]);
    }
  }

  // Wipe the tab: values, formats, dropdowns, notes, colours, protections, filter, hidden columns.
  const meta = await sr(() =>
    getSheetsWriter().spreadsheets.get({ spreadsheetId: id, fields: "sheets(properties(sheetId,gridProperties),conditionalFormats,protectedRanges.protectedRangeId,basicFilter.range)" }),
  );
  const s = meta.data.sheets?.find((x) => x.properties?.sheetId === gid);
  const cols = s?.properties?.gridProperties?.columnCount ?? N;
  const wipe: sheets_v4.Schema$Request[] = [];
  for (let i = (s?.conditionalFormats?.length ?? 0) - 1; i >= 0; i--) wipe.push({ deleteConditionalFormatRule: { sheetId: gid, index: i } });
  for (const p of s?.protectedRanges ?? []) if (p.protectedRangeId) wipe.push({ deleteProtectedRange: { protectedRangeId: p.protectedRangeId } });
  if (s?.basicFilter) wipe.push({ clearBasicFilter: { sheetId: gid } });
  wipe.push({ updateCells: { range: { sheetId: gid }, fields: "*" } });
  wipe.push({ updateDimensionProperties: { range: { sheetId: gid, dimension: "COLUMNS", startIndex: 0, endIndex: cols }, properties: { hiddenByUser: false }, fields: "hiddenByUser" } });
  if (cols > N) wipe.push({ deleteDimension: { range: { sheetId: gid, dimension: "COLUMNS", startIndex: N, endIndex: cols } } });
  if (cols < N) wipe.push({ appendDimension: { sheetId: gid, dimension: "COLUMNS", length: N - cols } });
  await batch(id, [...wipe, ...candidateLayout(gid, ids)]);

  // The rows back, in their old order: who they are, the owner's typed values (from the database when the
  // column was lost) and the UID. The pass fills the rest straight after.
  const seen = new Set<string>();
  const values: string[][] = [];
  for (const row of old) {
    const uid = row.values[C.uid] ?? "";
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    const fromSheet = ownerCells(inputsFrom(row));
    const fromDb = ownerCells(stored.get(uid)?.inputs ?? inputsFrom({ values: {}, resumes: [] }));
    const line = new Array<string>(N).fill("");
    line[ci(C.name)] = row.values[C.name] ?? "";
    line[ci(C.phone)] = row.values[C.phone] ?? "";
    line[ci(C.mentor)] = row.values[C.mentor] ?? "";
    line[ci(C.track)] = row.values[C.track] ?? "";
    line[ci(C.uid)] = uid;
    for (const h of OWNER_COLS) line[ci(h)] = hadColumn(table.headers, h) ? fromSheet[h] : fromDb[h];
    values.push(line);
  }
  if (values.length) {
    await sr(() =>
      getSheetsWriter().spreadsheets.values.update({ spreadsheetId: id, range: `${q(CANDIDATES_TAB)}!A2:${colLetter(N - 1)}${values.length + 1}`, valueInputOption: "RAW", requestBody: { values } }),
    );
  }
  return { gid, rebuilt: true, old, backup };
}

/** The newest backup of the Candidates tab (to import the old memory when the database is empty). */
export async function readNewestBackup(id: string): Promise<OldRow[] | null> {
  const ids = await tabIds(id);
  const backups = [...ids.entries()].filter(([t]) => backupTime(t) !== null).sort((a, b) => backupTime(b[0])! - backupTime(a[0])!);
  if (!backups.length) return null;
  const [tab, gid] = backups[0];
  const table = await readTable(id, tab, gid);
  if (!table.headers.includes("State")) return null;
  return oldRowsFrom(table.headers, table.rows, new Map());
}

// ── Tracker ────────────────────────────────────────────────────────────────

/** The tracker's tabs, in order (an earlier name is renamed in place). */
export async function ensureTrackerLayout(id: string): Promise<Map<string, number>> {
  const ids = await ensureTabs(id, Object.values(TRACKER_TABS), TRACKER_TAB_RENAMES);
  const order = Object.values(TRACKER_TABS);
  await batch(id, order.map((t, i) => ({ updateSheetProperties: { properties: { sheetId: ids.get(t)!, index: i }, fields: "index" } })));
  return ids;
}
