import "server-only";
import type { sheets_v4 } from "googleapis";
import {
  ASSESSMENT_OPTIONS,
  CREATE_COL,
  DATE_COL,
  FINAL,
  HIDDEN,
  MR_PANEL_COLS,
  PANEL_COLS,
  PANEL_NAME_COL,
  PANEL_OPTIONS,
  RENAMED_HEADERS,
  RENAMED_TABS,
  RESULT_OPTIONS,
  ROUNDS,
  SOURCE,
  TIME_COL,
  colLetter,
  sheetId,
  sheetsClient,
} from "./sheet";

/**
 * Creates the three round tabs when they are missing and keeps their columns in shape: a missing
 * column is inserted where it belongs (existing data moves with it), and on every run the column
 * rules are (re)applied — Interview Time typed (no dropdown), a Create Meeting checkbox, the Result
 * dropdown, a date picker only if an "Interview Date" column was added back — with the automation's
 * own columns hidden. The assessment tracker's
 * "Assessment Result" column gets a Cleared / Not cleared / Absent dropdown if it has none.
 * Idempotent: nothing is ever deleted or reordered.
 */

const NAVY = { red: 0.078, green: 0.192, blue: 0.361 };
const WHITE = { red: 1, green: 1, blue: 1 };
const ROWS = 1000;

type Req = sheets_v4.Schema$Request;

const colRange = (sheet: number, col: number) => ({ sheetId: sheet, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: col, endColumnIndex: col + 1 });

function dropdown(sheet: number, col: number, options: string[], help?: string): Req {
  return {
    setDataValidation: {
      range: colRange(sheet, col),
      rule: { condition: { type: "ONE_OF_LIST", values: options.map((v) => ({ userEnteredValue: v })) }, strict: false, showCustomUi: true, ...(help ? { inputMessage: help } : {}) },
    },
  };
}

function columnRules(sheet: number, headers: string[], round: string): Req[] {
  const out: Req[] = [
    {
      repeatCell: {
        range: { sheetId: sheet, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: headers.length },
        cell: { userEnteredFormat: { backgroundColor: NAVY, textFormat: { bold: true, foregroundColor: WHITE }, wrapStrategy: "WRAP", verticalAlignment: "MIDDLE" } },
        fields: "userEnteredFormat(backgroundColor,textFormat,wrapStrategy,verticalAlignment)",
      },
    },
    { updateSheetProperties: { properties: { sheetId: sheet, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount" } },
  ];
  const date = headers.indexOf(DATE_COL);
  if (date >= 0) {
    out.push(
      { repeatCell: { range: colRange(sheet, date), cell: { userEnteredFormat: { numberFormat: { type: "DATE", pattern: "dd mmm yyyy" } } }, fields: "userEnteredFormat.numberFormat" } },
      {
        setDataValidation: {
          range: colRange(sheet, date),
          rule: { condition: { type: "DATE_IS_VALID" }, strict: false, showCustomUi: true, inputMessage: "Double-click to pick the date" },
        },
      },
    );
  }
  const time = headers.indexOf(TIME_COL);
  if (time >= 0) {
    out.push(
      { repeatCell: { range: colRange(sheet, time), cell: { userEnteredFormat: { numberFormat: { type: "TIME", pattern: "h:mm am/pm" } } }, fields: "userEnteredFormat.numberFormat" } },
      // Typed by hand ("3:30 PM", "15:30"): no dropdown, and any earlier one is removed.
      { setDataValidation: { range: colRange(sheet, time) } },
    );
  }
  const create = headers.indexOf(CREATE_COL);
  if (create >= 0) {
    out.push({
      setDataValidation: {
        range: colRange(sheet, create),
        rule: { condition: { type: "BOOLEAN" }, strict: true, inputMessage: "Tick to create the Calendar invite and the Meet link" },
      },
    });
  }
  const result = headers.indexOf(`${round} Result`);
  if (result >= 0) out.push(dropdown(sheet, result, RESULT_OPTIONS));
  const panelName = headers.indexOf(PANEL_NAME_COL);
  // Plain text (a column inserted beside Interview Time would otherwise inherit its time format).
  if (panelName >= 0)
    out.push({ repeatCell: { range: colRange(sheet, panelName), cell: { userEnteredFormat: { numberFormat: { type: "TEXT" } } }, fields: "userEnteredFormat.numberFormat" } });
  for (const h of PANEL_COLS) {
    const c = headers.indexOf(h);
    if (c >= 0) out.push(dropdown(sheet, c, PANEL_OPTIONS));
  }
  for (const [h, options] of Object.entries(MR_PANEL_COLS)) {
    const c = headers.indexOf(h);
    if (c >= 0) out.push(dropdown(sheet, c, options));
  }
  for (const h of HIDDEN) {
    const c = headers.indexOf(h);
    if (c >= 0)
      out.push({ updateDimensionProperties: { range: { sheetId: sheet, dimension: "COLUMNS", startIndex: c, endIndex: c + 1 }, properties: { hiddenByUser: true }, fields: "hiddenByUser" } });
  }
  return out;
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

  // 0. Renamed tabs keep their rows: the old tab takes the new name.
  const retitle = Object.entries(RENAMED_TABS).filter(([from, to]) => byTitle.has(from) && !byTitle.has(to));
  if (retitle.length) {
    await api.spreadsheets.batchUpdate({
      spreadsheetId: id,
      requestBody: { requests: retitle.map(([from, to]) => ({ updateSheetProperties: { properties: { sheetId: byTitle.get(from)!.sheetId!, title: to }, fields: "title" } })) },
    });
    for (const [from, to] of retitle) {
      byTitle.set(to, { ...byTitle.get(from)!, title: to });
      byTitle.delete(from);
      out.addedHeaders.push(`tab ${from} → ${to}`);
    }
  }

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

  // 2. Columns: new tabs get every header; existing tabs get each missing one inserted where it belongs.
  const values = await api.spreadsheets.values.batchGet({ spreadsheetId: id, ranges: defs.map((d) => `'${d.tab}'!1:1`) });
  const rules: Req[] = [];
  for (const [i, d] of defs.entries()) {
    const sid = byTitle.get(d.tab)!.sheetId!;
    const fresh = out.created.includes(d.tab);
    let have = ((values.data.valueRanges?.[i]?.values?.[0] ?? []) as unknown[]).map((h) => String(h ?? "").trim());
    if (fresh) {
      await api.spreadsheets.values.update({ spreadsheetId: id, range: `'${d.tab}'!A1`, valueInputOption: "RAW", requestBody: { values: [d.headers] } });
      have = [...d.headers];
      rules.push({ updateDimensionProperties: { range: { sheetId: sid, dimension: "COLUMNS", startIndex: 0, endIndex: have.length }, properties: { pixelSize: 150 }, fields: "pixelSize" } });
    } else {
      const lower = (s: string) => s.toLowerCase();
      // Renamed headers: the old column takes the new name.
      for (const [from, to] of Object.entries(RENAMED_HEADERS)) {
        const c = have.findIndex((x) => lower(x) === lower(from));
        if (c < 0 || have.some((x) => lower(x) === lower(to))) continue;
        await api.spreadsheets.values.update({ spreadsheetId: id, range: `'${d.tab}'!${colLetter(c)}1`, valueInputOption: "RAW", requestBody: { values: [[to]] } });
        have[c] = to;
        out.addedHeaders.push(`${d.tab}: ${from} → ${to}`);
      }
      for (const [k, h] of d.headers.entries()) {
        if (have.some((x) => lower(x) === lower(h))) continue;
        // After the nearest earlier header that exists (or at the end).
        let at = have.length;
        for (let j = k - 1; j >= 0; j--) {
          const p = have.findIndex((x) => lower(x) === lower(d.headers[j]));
          if (p >= 0) {
            at = p + 1;
            break;
          }
        }
        await api.spreadsheets.batchUpdate({
          spreadsheetId: id,
          requestBody: { requests: [{ insertDimension: { range: { sheetId: sid, dimension: "COLUMNS", startIndex: at, endIndex: at + 1 }, inheritFromBefore: at > 0 } }] },
        });
        await api.spreadsheets.values.update({ spreadsheetId: id, range: `'${d.tab}'!${colLetter(at)}1`, valueInputOption: "RAW", requestBody: { values: [[h]] } });
        // A new column inherits its left neighbour's rules: clear them before the column's own are set.
        rules.push({ setDataValidation: { range: colRange(sid, at) } });
        have.splice(at, 0, h);
        out.addedHeaders.push(`${d.tab}: ${h}`);
      }
    }
    if (d.round) {
      rules.push(...columnRules(sid, have, d.round));
      const status = have.indexOf("Meeting Status");
      if (fresh && status >= 0)
        rules.push({ updateDimensionProperties: { range: { sheetId: sid, dimension: "COLUMNS", startIndex: status, endIndex: status + 1 }, properties: { pixelSize: 260 }, fields: "pixelSize" } });
    } else if (fresh) {
      rules.push(...columnRules(sid, have, "").slice(0, 2));
    }
  }
  if (rules.length) await api.spreadsheets.batchUpdate({ spreadsheetId: id, requestBody: { requests: rules } });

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
