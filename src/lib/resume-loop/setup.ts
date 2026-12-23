import "server-only";
import type { sheets_v4 } from "googleapis";
import { getSheetsWriter } from "@/lib/sheets";
import {
  ATS_OPTIONS,
  AUTO_CANDIDATE_COLS,
  C,
  CANDIDATE_HEADERS,
  CANDIDATE_HIDDEN,
  CANDIDATES_TAB,
  env,
  HOW_TAB,
  LINKS_OPTIONS,
  LOOP,
  QUALITY_OPTIONS,
  SHARED_OPTIONS,
  SLA_H,
  TRACKER_TABS,
  UPDATED_SLOTS,
  VERIFIED,
  VERIFIED_OPTIONS,
} from "./config";
import { batch, listRule, q, sr, tabIds } from "./sheet";

/**
 * The two spreadsheets' layout: tabs, headers, dropdowns, widths, hidden state columns, colours and
 * warnings on the automation's columns. Idempotent: run by the setup script and again whenever a
 * pass finds a header row missing.
 */

const rgb = (hex: string) => ({ red: parseInt(hex.slice(0, 2), 16) / 255, green: parseInt(hex.slice(2, 4), 16) / 255, blue: parseInt(hex.slice(4, 6), 16) / 255 });
const HEAD_BG = rgb("1A4D8F");
const AUTO_BG = rgb("F1F4F9");
const ROWS = 3000;

async function ensureTabs(id: string, titles: string[]): Promise<Map<string, number>> {
  let ids = await tabIds(id);
  const missing = titles.filter((t) => !ids.has(t));
  if (missing.length) {
    await batch(id, missing.map((title) => ({ addSheet: { properties: { title, gridProperties: { rowCount: ROWS, columnCount: 40 } } } })));
    ids = await tabIds(id);
  }
  // The blank first tab of a new spreadsheet goes once the real tabs exist.
  const extra = [...ids.entries()].filter(([t]) => /^Sheet1$/.test(t) && !titles.includes(t));
  if (extra.length) await batch(id, extra.map(([, gid]) => ({ deleteSheet: { sheetId: gid } })));
  return ids;
}

async function headersOf(id: string, tab: string): Promise<string[]> {
  const r = await sr(() => getSheetsWriter().spreadsheets.values.get({ spreadsheetId: id, range: `${q(tab)}!1:1` }));
  return (r.data.values?.[0] ?? []).map((c) => String(c).trim());
}

function headerRequests(gid: number, headers: string[], hidden: string[], widths: Record<string, number>, auto: Set<string>): sheets_v4.Schema$Request[] {
  const reqs: sheets_v4.Schema$Request[] = [
    {
      updateCells: {
        range: { sheetId: gid, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: headers.length },
        rows: [{ values: headers.map((h) => ({ userEnteredValue: { stringValue: h }, userEnteredFormat: { backgroundColor: HEAD_BG, textFormat: { bold: true, foregroundColor: rgb("FFFFFF") }, wrapStrategy: "WRAP", verticalAlignment: "MIDDLE" } })) }],
        fields: "userEnteredValue,userEnteredFormat(backgroundColor,textFormat,wrapStrategy,verticalAlignment)",
      },
    },
    { updateSheetProperties: { properties: { sheetId: gid, gridProperties: { frozenRowCount: 1, frozenColumnCount: 1 } }, fields: "gridProperties(frozenRowCount,frozenColumnCount)" } },
    { updateDimensionProperties: { range: { sheetId: gid, dimension: "ROWS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 44 }, fields: "pixelSize" } },
  ];
  headers.forEach((h, i) => {
    reqs.push({
      updateDimensionProperties: {
        range: { sheetId: gid, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
        properties: { pixelSize: widths[h] ?? 130, hiddenByUser: hidden.includes(h) },
        fields: "pixelSize,hiddenByUser",
      },
    });
    if (auto.has(h) && !hidden.includes(h)) {
      reqs.push({
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: i, endColumnIndex: i + 1 },
          cell: { userEnteredFormat: { backgroundColor: AUTO_BG } },
          fields: "userEnteredFormat.backgroundColor",
        },
      });
    }
  });
  return reqs;
}

const colRule = (gid: number, col: number, values: string[], strict = true): sheets_v4.Schema$Request => ({
  setDataValidation: { range: { sheetId: gid, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: col, endColumnIndex: col + 1 }, rule: listRule(values, strict) },
});

const textColor = (gid: number, col: number, text: string, fg: string, bg: string, contains = false): sheets_v4.Schema$Request => ({
  addConditionalFormatRule: {
    rule: {
      ranges: [{ sheetId: gid, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: col, endColumnIndex: col + 1 }],
      booleanRule: {
        condition: { type: contains ? "TEXT_CONTAINS" : "TEXT_EQ", values: [{ userEnteredValue: text }] },
        format: { backgroundColor: rgb(bg), textFormat: { foregroundColor: rgb(fg), bold: true } },
      },
    },
    index: 0,
  },
});

const autoWarning = (gid: number, col: number, owner: string): sheets_v4.Schema$Request => ({
  addProtectedRange: {
    protectedRange: {
      range: { sheetId: gid, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: col, endColumnIndex: col + 1 },
      description: `Filled by the automation every few minutes. ${owner}: use the white columns.`,
      warningOnly: true,
    },
  },
});

async function clearRulesAndProtections(id: string, gid: number): Promise<sheets_v4.Schema$Request[]> {
  const meta = await sr(() => getSheetsWriter().spreadsheets.get({ spreadsheetId: id, fields: "sheets(properties.sheetId,conditionalFormats,protectedRanges.protectedRangeId)" }));
  const s = meta.data.sheets?.find((x) => x.properties?.sheetId === gid);
  const out: sheets_v4.Schema$Request[] = [];
  for (let i = (s?.conditionalFormats?.length ?? 0) - 1; i >= 0; i--) out.push({ deleteConditionalFormatRule: { sheetId: gid, index: i } });
  for (const p of s?.protectedRanges ?? []) if (p.protectedRangeId) out.push({ deleteProtectedRange: { protectedRangeId: p.protectedRangeId } });
  return out;
}

const HOW_TEXT = (owner: string) => [
  ["Résumé refinement loop — how it works"],
  [""],
  ["Rows", "One row per Academy assessed candidate (the row count always equals the assessed pool). A candidate enters the loop when their profile was not shortlisted for a job: by the company's screening, or by NxtWave's screening before sending (applied, but not in the company sheet once the shortlist is delivered, or 2 days after the task date; with no company sheet, our final shortlist in the internal sheet tells who was sent). Shortlisting tasks dated on or after the start day in 'Profile Shortlisting - New' are covered; new tasks are picked up automatically. 'Feedback prepared %' = the candidate's rejections whose tab is ready in the document."],
  ["1. Open the loop", `Each candidate has ONE feedback document ("Feedback document"), with one tab per company. The automation adds the tab with only the company, role and CTC on it. ${owner}: pick the company in "Not shortlisted for ▼", click "Open that tab", and write 3–5 improvement points below that line.`],
  ["2. Done properly", `The automation reads every tab. A company counts as analysed (✓ in the dropdown, "Analysed properly", "Analysis %") only when at least 3 real points (or 25 words) are written. Nothing to mark by hand.`],
  ["3. Share", `When every company is ✓, send the document link on WhatsApp and set "Document shared?". The document never names who screened: it says the profile was not shortlisted and how to improve for similar companies.`],
  ["4. Close the loop", `Collect the updated résumé (a Drive link anyone can view) and paste it in "Updated résumé 1" (up to 5). The automation checks it (text PDF? GitHub and live links open?) and adds a note to the cell. Review it and set "Verified" to ${VERIFIED.yes} or ${VERIFIED.fix}.`],
  ["5. Rate", `Set Project quality, ATS friendly and Verifiable links (the last two are suggested from the latest résumé when empty).`],
  ["Loop status", `${LOOP.analysis} → ${LOOP.share} → ${LOOP.resume} → ${LOOP.verify} → ${LOOP.closed} (a verified résumé after the latest rejection). A new rejection opens the loop again.`],
  ["Columns", `Grey columns are filled by the automation (every ${env.everyMin()} minutes); white columns are ${owner}'s. "Why not shortlisted" is our internal screening note: never share it.`],
  ["Turnaround target", `${SLA_H} hours from detection to the improvement points written.`],
];

let howChecked = false;

/** Kasif's working sheet: "How it works" + "Candidates" (one row per assessed candidate). */
export async function ensureWorkingLayout(id: string): Promise<number> {
  const ids = await ensureTabs(id, [HOW_TAB, CANDIDATES_TAB]);
  const cg = ids.get(CANDIDATES_TAB)!;
  const hg = ids.get(HOW_TAB)!;
  const ch = await headersOf(id, CANDIDATES_TAB);
  if (ch.join("|") === CANDIDATE_HEADERS.join("|")) {
    // Once per server start: the "How it works" text follows the code.
    if (!howChecked) {
      const want = HOW_TEXT(env.owner());
      const now = await sr(() => getSheetsWriter().spreadsheets.values.get({ spreadsheetId: id, range: `${q(HOW_TAB)}!A1:B${want.length}` }));
      const same = want.every((row, i) => row.every((c, j) => String(now.data.values?.[i]?.[j] ?? "") === c));
      if (!same) await sr(() => getSheetsWriter().spreadsheets.values.update({ spreadsheetId: id, range: `${q(HOW_TAB)}!A1`, valueInputOption: "RAW", requestBody: { values: want } }));
      howChecked = true;
    }
    return cg;
  }
  // A new column in the layout: insert it in place so every existing column keeps its data.
  if (ch.some(Boolean)) {
    let k = 0;
    const isSubsequence = CANDIDATE_HEADERS.every((h) => (ch[k] === h ? (k++, true) : true)) && k === ch.filter(Boolean).length;
    if (!isSubsequence) throw new Error(`"${CANDIDATES_TAB}" columns were moved by hand: put them back in order before the automation runs`);
    const inserts: sheets_v4.Schema$Request[] = [];
    const cur = [...ch];
    CANDIDATE_HEADERS.forEach((h, i) => {
      if (cur[i] === h) return;
      inserts.push({ insertDimension: { range: { sheetId: cg, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 }, inheritFromBefore: i > 0 } });
      cur.splice(i, 0, h);
    });
    if (inserts.length) await batch(id, inserts);
  }
  const owner = env.owner();
  const ci = (h: string) => CANDIDATE_HEADERS.indexOf(h);
  const cw: Record<string, number> = {
    [C.name]: 190, [C.phone]: 105, [C.mentor]: 90, [C.track]: 110, [C.latest]: 105, [C.rejections]: 85, [C.prepared]: 95, [C.analysed]: 85, [C.pct]: 75,
    [C.pick]: 300, [C.open]: 90, [C.doc]: 120, [C.why]: 260, [C.shared]: 150, [C.loop]: 210, [C.notes]: 220, [C.updated]: 120,
  };
  for (let n = 1; n <= UPDATED_SLOTS; n++) {
    cw[C.resume(n)] = 160;
    cw[C.verified(n)] = 115;
  }
  const reqs: sheets_v4.Schema$Request[] = [
    ...(await clearRulesAndProtections(id, cg)),
    ...headerRequests(cg, CANDIDATE_HEADERS, CANDIDATE_HIDDEN, cw, AUTO_CANDIDATE_COLS),
    colRule(cg, ci(C.shared), SHARED_OPTIONS),
    colRule(cg, ci(C.quality), QUALITY_OPTIONS),
    colRule(cg, ci(C.ats), ATS_OPTIONS),
    colRule(cg, ci(C.links), LINKS_OPTIONS),
    ...Array.from({ length: UPDATED_SLOTS }, (_, i) => colRule(cg, ci(C.verified(i + 1)), VERIFIED_OPTIONS)),
    ...[C.pct, C.prepared].map((h) => ({ repeatCell: { range: { sheetId: cg, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: ci(h), endColumnIndex: ci(h) + 1 }, cell: { userEnteredFormat: { numberFormat: { type: "PERCENT", pattern: "0%" } } }, fields: "userEnteredFormat.numberFormat" } })),
    { repeatCell: { range: { sheetId: cg, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: ci(C.latest), endColumnIndex: ci(C.latest) + 1 }, cell: { userEnteredFormat: { numberFormat: { type: "DATE", pattern: "d mmm yyyy" } } }, fields: "userEnteredFormat.numberFormat" } },
    { repeatCell: { range: { sheetId: cg, startRowIndex: 1, endRowIndex: ROWS, startColumnIndex: 0, endColumnIndex: CANDIDATE_HEADERS.length }, cell: { userEnteredFormat: { wrapStrategy: "CLIP", verticalAlignment: "MIDDLE" } }, fields: "userEnteredFormat(wrapStrategy,verticalAlignment)" } },
    textColor(cg, ci(C.loop), LOOP.closed, "1E7B3A", "E6F4EA"),
    textColor(cg, ci(C.loop), LOOP.analysis, "9A6212", "FDF3E1"),
    textColor(cg, ci(C.loop), LOOP.share, "1A4D8F", "E8F0FB"),
    textColor(cg, ci(C.loop), LOOP.resume, "1A4D8F", "E8F0FB"),
    textColor(cg, ci(C.loop), LOOP.verify, "5C3A6E", "F1EAF6"),
    textColor(cg, ci(C.pick), "✓", "1E7B3A", "E6F4EA", true),
    textColor(cg, ci(C.pick), "○", "9A6212", "FDF3E1", true),
    ...Array.from({ length: UPDATED_SLOTS }, (_, i) => textColor(cg, ci(C.verified(i + 1)), VERIFIED.yes, "1E7B3A", "E6F4EA")),
    ...Array.from({ length: UPDATED_SLOTS }, (_, i) => textColor(cg, ci(C.verified(i + 1)), VERIFIED.fix, "B3261E", "FCE8E6")),
    ...CANDIDATE_HEADERS.filter((h) => AUTO_CANDIDATE_COLS.has(h) && !CANDIDATE_HIDDEN.includes(h)).map((h) => autoWarning(cg, ci(h), owner)),
    { setBasicFilter: { filter: { range: { sheetId: cg, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: CANDIDATE_HEADERS.length } } } },
    // How it works
    { updateDimensionProperties: { range: { sheetId: hg, dimension: "COLUMNS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 170 }, fields: "pixelSize" } },
    { updateDimensionProperties: { range: { sheetId: hg, dimension: "COLUMNS", startIndex: 1, endIndex: 2 }, properties: { pixelSize: 760 }, fields: "pixelSize" } },
    {
      repeatCell: {
        range: { sheetId: hg, startRowIndex: 0, endRowIndex: 20, startColumnIndex: 0, endColumnIndex: 2 },
        cell: { userEnteredFormat: { wrapStrategy: "WRAP", verticalAlignment: "TOP" } },
        fields: "userEnteredFormat(wrapStrategy,verticalAlignment)",
      },
    },
    { repeatCell: { range: { sheetId: hg, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 14, foregroundColor: HEAD_BG } } }, fields: "userEnteredFormat.textFormat" } },
    { repeatCell: { range: { sheetId: hg, startRowIndex: 2, endRowIndex: 20, startColumnIndex: 0, endColumnIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: "userEnteredFormat.textFormat" } },
    { updateSheetProperties: { properties: { sheetId: cg, index: 0 }, fields: "index" } },
  ];
  await batch(id, reqs);
  await sr(() => getSheetsWriter().spreadsheets.values.update({ spreadsheetId: id, range: `${q(HOW_TAB)}!A1`, valueInputOption: "RAW", requestBody: { values: HOW_TEXT(owner) } }));
  return cg;
}

/** The tracker: four tabs the pass rewrites in full. */
export async function ensureTrackerLayout(id: string): Promise<Map<string, number>> {
  const ids = await ensureTabs(id, Object.values(TRACKER_TABS));
  const dash = ids.get(TRACKER_TABS.dash)!;
  const head = await headersOf(id, TRACKER_TABS.dash);
  if (head[0]) return ids;
  const reqs: sheets_v4.Schema$Request[] = [
    { updateSheetProperties: { properties: { sheetId: dash, index: 0, gridProperties: { hideGridlines: true } }, fields: "index,gridProperties.hideGridlines" } },
    { updateDimensionProperties: { range: { sheetId: dash, dimension: "COLUMNS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 330 }, fields: "pixelSize" } },
    { updateDimensionProperties: { range: { sheetId: dash, dimension: "COLUMNS", startIndex: 1, endIndex: 2 }, properties: { pixelSize: 150 }, fields: "pixelSize" } },
    { updateDimensionProperties: { range: { sheetId: dash, dimension: "COLUMNS", startIndex: 2, endIndex: 8 }, properties: { pixelSize: 150 }, fields: "pixelSize" } },
  ];
  for (const t of [TRACKER_TABS.candidates, TRACKER_TABS.companies, TRACKER_TABS.pending]) {
    const gid = ids.get(t)!;
    reqs.push(
      { updateSheetProperties: { properties: { sheetId: gid, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount" } },
      { updateDimensionProperties: { range: { sheetId: gid, dimension: "COLUMNS", startIndex: 0, endIndex: 14 }, properties: { pixelSize: 140 }, fields: "pixelSize" } },
      { updateDimensionProperties: { range: { sheetId: gid, dimension: "COLUMNS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 200 }, fields: "pixelSize" } },
      {
        repeatCell: {
          range: { sheetId: gid, startRowIndex: 0, endRowIndex: 1 },
          cell: { userEnteredFormat: { backgroundColor: HEAD_BG, textFormat: { bold: true, foregroundColor: rgb("FFFFFF") }, wrapStrategy: "WRAP" } },
          fields: "userEnteredFormat(backgroundColor,textFormat,wrapStrategy)",
        },
      },
    );
  }
  await batch(id, reqs);
  return ids;
}

export { rgb, HEAD_BG };
