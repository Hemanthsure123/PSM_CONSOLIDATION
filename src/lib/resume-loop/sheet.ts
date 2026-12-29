import "server-only";
import type { sheets_v4 } from "googleapis";
import { getSheetsWriter, withSheetsRetry } from "@/lib/sheets";

/**
 * Small Sheets helpers for the résumé loop's two spreadsheets (service account, edit access): read a
 * tab by header name, write single cells / rows, a cell with one link per line. Writes go in batches.
 */

/** Sheets calls share the service account's per-minute quota with every other job: retry for about a minute. */
export const sr = <T>(fn: () => Promise<T>): Promise<T> => withSheetsRetry(fn, 5, 4000);

export const q = (t: string) => `'${t.replace(/'/g, "''")}'`;

export function colLetter(n: number): string {
  let s = "";
  for (let x = n + 1; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

export interface Table {
  tab: string;
  gid: number;
  headers: string[];
  /** Data rows (row 2 onwards), formatted values. */
  rows: string[][];
  idx: (h: string) => number;
  get: (r: number, h: string) => string;
  /** 1-based sheet row of data row r. */
  sheetRow: (r: number) => number;
}

export async function tabIds(spreadsheetId: string): Promise<Map<string, number>> {
  const meta = await sr(() => getSheetsWriter().spreadsheets.get({ spreadsheetId, fields: "sheets.properties(title,sheetId)" }));
  return new Map((meta.data.sheets ?? []).map((s) => [s.properties!.title!, s.properties!.sheetId!]));
}

export async function readTable(spreadsheetId: string, tab: string, gid: number): Promise<Table> {
  const res = await sr(() => getSheetsWriter().spreadsheets.values.get({ spreadsheetId, range: `${q(tab)}!A1:BZ5000`, valueRenderOption: "FORMATTED_VALUE" }));
  const all = (res.data.values ?? []).map((r) => r.map((c) => String(c ?? "")));
  const headers = (all[0] ?? []).map((h) => h.trim());
  const rows = all.slice(1);
  const pos = new Map(headers.map((h, i) => [h, i]));
  const idx = (h: string) => pos.get(h) ?? -1;
  return {
    tab,
    gid,
    headers,
    rows,
    idx,
    get: (r, h) => {
      const i = idx(h);
      return i < 0 ? "" : (rows[r]?.[i] ?? "").trim();
    },
    sheetRow: (r) => r + 2,
  };
}

/** Hyperlinks (a pasted link chip or a linked cell shows a title, not the URL) for some columns. */
export async function readLinks(spreadsheetId: string, tab: string, cols: number[], rowCount: number): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!cols.length || rowCount <= 0) return out;
  const ranges = cols.map((c) => `${q(tab)}!${colLetter(c)}2:${colLetter(c)}${rowCount + 1}`);
  const res = await sr(() =>
    getSheetsWriter().spreadsheets.get({
      spreadsheetId,
      ranges,
      fields: "sheets.data(startColumn,startRow,rowData.values(formattedValue,hyperlink,chipRuns.chip.richLinkProperties.uri,textFormatRuns.format.link.uri))",
    }),
  );
  for (const block of res.data.sheets?.[0]?.data ?? []) {
    const c0 = block.startColumn ?? 0;
    const r0 = block.startRow ?? 1;
    (block.rowData ?? []).forEach((rd, i) => {
      const v = rd.values?.[0];
      if (!v) return;
      const uri =
        v.hyperlink ??
        (v as { chipRuns?: { chip?: { richLinkProperties?: { uri?: string } } }[] }).chipRuns?.find((c) => c.chip?.richLinkProperties?.uri)?.chip?.richLinkProperties?.uri ??
        v.textFormatRuns?.find((t) => t.format?.link?.uri)?.format?.link?.uri ??
        (/^https?:\/\//i.test(String(v.formattedValue ?? "").trim()) ? String(v.formattedValue).trim() : "");
      if (uri) out.set(`${r0 + i - 1}:${c0}`, uri);
    });
  }
  return out;
}

export interface CellWrite {
  row: number;
  col: number;
  value: string | number;
}

/** Writes cells (USER_ENTERED, so "=HYPERLINK(…)" works), grouped into contiguous row runs. */
export async function writeCells(spreadsheetId: string, tab: string, cells: CellWrite[]): Promise<void> {
  if (!cells.length) return;
  const byRow = new Map<number, CellWrite[]>();
  for (const c of cells) byRow.set(c.row, [...(byRow.get(c.row) ?? []), c]);
  const data: sheets_v4.Schema$ValueRange[] = [];
  for (const [row, list] of byRow) {
    list.sort((a, b) => a.col - b.col);
    let run: CellWrite[] = [];
    const flush = () => {
      if (!run.length) return;
      data.push({ range: `${q(tab)}!${colLetter(run[0].col)}${row}:${colLetter(run[run.length - 1].col)}${row}`, values: [run.map((c) => c.value)] });
      run = [];
    };
    for (const c of list) {
      if (run.length && c.col !== run[run.length - 1].col + 1) flush();
      run.push(c);
    }
    flush();
  }
  for (let i = 0; i < data.length; i += 400) {
    const part = data.slice(i, i + 400);
    await sr(() => getSheetsWriter().spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: "USER_ENTERED", data: part } }));
  }
}

export async function appendRows(spreadsheetId: string, tab: string, firstRow: number, rows: (string | number)[][]): Promise<void> {
  if (!rows.length) return;
  const width = Math.max(...rows.map((r) => r.length));
  await sr(() =>
    getSheetsWriter().spreadsheets.values.update({
      spreadsheetId,
      range: `${q(tab)}!A${firstRow}:${colLetter(width - 1)}${firstRow + rows.length - 1}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: rows },
    }),
  );
}

export const listRule = (values: string[], strict = true): sheets_v4.Schema$DataValidationRule => ({
  condition: { type: "ONE_OF_LIST", values: values.map((v) => ({ userEnteredValue: v })) },
  showCustomUi: true,
  strict,
});

/** A note on a cell (the updated-résumé check). */
export function cellNote(gid: number, row: number, col: number, note: string): sheets_v4.Schema$Request {
  return {
    updateCells: {
      range: { sheetId: gid, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: col, endColumnIndex: col + 1 },
      rows: [{ values: [{ note }] }],
      fields: "note",
    },
  };
}

export async function batch(spreadsheetId: string, requests: sheets_v4.Schema$Request[]): Promise<void> {
  for (let i = 0; i < requests.length; i += 300) {
    const part = requests.slice(i, i + 300);
    await sr(() => getSheetsWriter().spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: part } }));
  }
}

/** One cell of text with links on parts of it (textFormatRuns), e.g. one link per line. */
export function richCell(gid: number, row: number, col: number, text: string, links: { start: number; end: number; uri: string }[]): sheets_v4.Schema$Request {
  const runs: sheets_v4.Schema$TextFormatRun[] = [];
  let at = 0;
  for (const l of links) {
    if (l.start > at) runs.push({ startIndex: at, format: {} });
    runs.push({ startIndex: l.start, format: { link: { uri: l.uri } } });
    at = l.end;
  }
  if (runs.length && at < text.length) runs.push({ startIndex: at, format: {} });
  return {
    updateCells: {
      range: { sheetId: gid, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: col, endColumnIndex: col + 1 },
      rows: [{ values: [{ userEnteredValue: { stringValue: text }, textFormatRuns: runs }] }],
      fields: "userEnteredValue,textFormatRuns",
    },
  };
}

/**
 * A date cell (IST day of [ms], or empty) with its "d mmm yyyy" format set on the cell itself: a typed
 * date would make Sheets pick its own format (2026-12-18), and the pass would rewrite it every hour.
 */
export function dateCell(gid: number, row: number, col: number, ms: number | null): sheets_v4.Schema$Request {
  const day = ms === null ? null : new Date(ms + 330 * 60_000);
  const serial = day ? Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) / 86400_000 + 25569 : null;
  return {
    updateCells: {
      range: { sheetId: gid, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: col, endColumnIndex: col + 1 },
      rows: [{ values: [{ ...(serial === null ? {} : { userEnteredValue: { numberValue: serial } }), userEnteredFormat: { numberFormat: { type: "DATE", pattern: "d mmm yyyy" } } }] }],
      fields: "userEnteredValue,userEnteredFormat.numberFormat",
    },
  };
}
