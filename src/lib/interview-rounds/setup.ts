import "server-only";
import type { sheets_v4 } from "googleapis";
import { ASSESSMENT_OPTIONS, FINAL, HIDDEN, RESULT_OPTIONS, ROUNDS, SOURCE, colLetter, sheetId, sheetsClient } from "./sheet";

/**
 * Creates the three round tabs when they are missing (headers, frozen header row, a date picker on
 * "Interview Date & Time", the Result dropdown, the automation columns hidden), adds any missing
 * header at the end of an existing tab, and puts a Cleared / Not cleared / Absent dropdown on the
 * assessment tracker's empty "Assessment Result" column. Idempotent: an existing tab is never
 * reordered or cleared, and a column that already has a dropdown keeps it.
 */

const NAVY = { red: 0.078, green: 0.192, blue: 0.361 };
const WHITE = { red: 1, green: 1, blue: 1 };
const ROWS = 1000;

type Req = sheets_v4.Schema$Request;

function headerFormat(sheet: number, width: number): Req[] {
  return [
    {
      repeatCell: {
        range: { sheetId: sheet, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: width },
        cell: { userEnteredFormat: { backgroundColor: NAVY, textFormat: { bold: true, foregroundColor: WHITE }, wrapStrategy: "WRAP", verticalAlignment: "MIDDLE" } },
        fields: "userEnteredFormat(backgroundColor,textFormat,wrapStrategy,verticalAlignment)",
      },
    },
    { updateSheetProperties: { properties: { sheetId: sheet, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount" } },
    { updateDimensionProperties: { range: { sheetId: sheet, dimension: "COLUMNS", startIndex: 0, endIndex: width }, properties: { pixelSize: 150 }, fields: "pixelSize" } },
  ];
}

function dropdown(sheet: number, col: number, options: string[]): Req {
  return {
    setDataValidation: {
      range: { sheetId: sheet, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: col, endColumnIndex: col + 1 },
      rule: { condition: { type: "ONE_OF_LIST", values: options.map((v) => ({ userEnteredValue: v })) }, strict: false, showCustomUi: true },
    },
  };
}

function dateTimeColumn(sheet: number, col: number): Req[] {
  const range = { sheetId: sheet, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: col, endColumnIndex: col + 1 };
  return [
    { repeatCell: { range, cell: { userEnteredFormat: { numberFormat: { type: "DATE_TIME", pattern: "dd mmm yyyy h:mm am/pm" } } }, fields: "userEnteredFormat.numberFormat" } },
    {
      setDataValidation: {
        range,
        rule: { condition: { type: "DATE_IS_VALID" }, strict: false, inputMessage: "Double-click for the date picker, then add the time, e.g. 19 Dec 2026 3:00 PM", showCustomUi: true },
      },
    },
  ];
}

export interface SetupResult {
  created: string[];
  addedHeaders: string[];
  assessmentDropdown: boolean;
}

export async function ensureSetup(): Promise<SetupResult> {
  const api = sheetsClient();
  const id = sheetId();
  const meta = await api.spreadsheets.get({ spreadsheetId: id, fields: "sheets(properties(sheetId,title,gridProperties(columnCount)))" });
  const byTitle = new Map((meta.data.sheets ?? []).map((s) => [s.properties!.title!, s.properties!] as const));
  const out: SetupResult = { created: [], addedHeaders: [], assessmentDropdown: false };
  const defs = [...ROUNDS.map((r) => ({ tab: r.tab, headers: r.headers, round: r.round as string | null })), { tab: FINAL.tab, headers: FINAL.headers, round: null }];

  // 1. Missing tabs.
  const add = defs.filter((d) => !byTitle.has(d.tab));
  if (add.length) {
    const res = await api.spreadsheets.batchUpdate({
      spreadsheetId: id,
      requestBody: {
        requests: add.map((d) => ({ addSheet: { properties: { title: d.tab, gridProperties: { rowCount: ROWS, columnCount: d.headers.length, frozenRowCount: 1 } } } })),
      },
    });
    res.data.replies?.forEach((r, i) => {
      const p = r.addSheet?.properties;
      if (p?.title) byTitle.set(p.title, p);
      out.created.push(add[i].tab);
    });
  }

  // 2. Headers (new tabs: all; existing tabs: the missing ones at the end).
  const values = await api.spreadsheets.values.batchGet({ spreadsheetId: id, ranges: defs.map((d) => `'${d.tab}'!1:1`) });
  const requests: Req[] = [];
  const headerWrites: sheets_v4.Schema$ValueRange[] = [];
  defs.forEach((d, i) => {
    const props = byTitle.get(d.tab)!;
    const have = ((values.data.valueRanges?.[i]?.values?.[0] ?? []) as unknown[]).map((h) => String(h ?? "").trim());
    const fresh = out.created.includes(d.tab);
    const missing = d.headers.filter((h) => !have.some((x) => x.toLowerCase() === h.toLowerCase()));
    if (!missing.length && !fresh) return;
    const start = fresh ? 0 : have.length;
    const list = fresh ? d.headers : missing;
    const need = start + list.length;
    if ((props.gridProperties?.columnCount ?? 0) < need) {
      requests.push({ appendDimension: { sheetId: props.sheetId!, dimension: "COLUMNS", length: need - (props.gridProperties?.columnCount ?? 0) } });
    }
    headerWrites.push({ range: `'${d.tab}'!${colLetter(start)}1`, values: [list] });
    if (!fresh) out.addedHeaders.push(...missing.map((h) => `${d.tab}: ${h}`));
    const final = fresh ? d.headers : [...have, ...missing];
    const sid = props.sheetId!;
    if (fresh) requests.push(...headerFormat(sid, final.length));
    else requests.push(...headerFormat(sid, final.length).slice(0, 1));
    if (d.round) {
      const time = final.indexOf("Interview Date & Time");
      const result = final.indexOf(`${d.round} Result`);
      if (fresh || missing.includes("Interview Date & Time")) requests.push(...dateTimeColumn(sid, time));
      if (fresh || missing.includes(`${d.round} Result`)) requests.push(dropdown(sid, result, RESULT_OPTIONS));
      for (const h of HIDDEN) {
        const c = final.indexOf(h);
        if (c >= 0 && (fresh || missing.includes(h))) {
          requests.push({ updateDimensionProperties: { range: { sheetId: sid, dimension: "COLUMNS", startIndex: c, endIndex: c + 1 }, properties: { hiddenByUser: true }, fields: "hiddenByUser" } });
        }
      }
      const status = final.indexOf("Meeting Status");
      if (fresh && status >= 0)
        requests.push({ updateDimensionProperties: { range: { sheetId: sid, dimension: "COLUMNS", startIndex: status, endIndex: status + 1 }, properties: { pixelSize: 260 }, fields: "pixelSize" } });
    }
  });
  if (requests.length) await api.spreadsheets.batchUpdate({ spreadsheetId: id, requestBody: { requests } });
  if (headerWrites.length) await api.spreadsheets.values.batchUpdate({ spreadsheetId: id, requestBody: { valueInputOption: "RAW", data: headerWrites } });

  // 3. The assessment tracker's "Assessment Result" dropdown (only when that column has none yet).
  const src = byTitle.get(SOURCE.tab);
  if (src) {
    const head = await api.spreadsheets.values.get({ spreadsheetId: id, range: `'${SOURCE.tab}'!1:1` });
    const col = ((head.data.values?.[0] ?? []) as unknown[]).findIndex((h) => String(h ?? "").trim().toLowerCase() === SOURCE.result.toLowerCase());
    if (col >= 0) {
      const dv = await api.spreadsheets.get({
        spreadsheetId: id,
        ranges: [`'${SOURCE.tab}'!${colLetter(col)}2:${colLetter(col)}3`],
        fields: "sheets(data(rowData(values(dataValidation))))",
      });
      const has = (dv.data.sheets?.[0]?.data?.[0]?.rowData ?? []).some((r) => r.values?.some((v) => v.dataValidation));
      if (!has) {
        await api.spreadsheets.batchUpdate({ spreadsheetId: id, requestBody: { requests: [dropdown(src.sheetId!, col, ASSESSMENT_OPTIONS)] } });
        out.assessmentDropdown = true;
      }
    }
  }
  return out;
}
