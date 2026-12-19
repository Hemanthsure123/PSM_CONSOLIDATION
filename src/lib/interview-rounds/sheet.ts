import "server-only";
import type { sheets_v4 } from "googleapis";
import { getSheetsWriter } from "@/lib/sheets";

/**
 * The interview-rounds sheet (INTERVIEW_ROUNDS_SHEET_ID): the assessment tracker the team already
 * fills, and three tabs this feature owns —
 *   "Assessment Cleared" → TR-1 interviews, "TR-1 Cleared" → MR (final round) interviews, "MR Cleared" → final list.
 * Everything is read and written by header name (columns can be moved); the automation's own state
 * lives in hidden columns at the end, so nothing needs a database.
 */

export const sheetId = () => process.env.INTERVIEW_ROUNDS_SHEET_ID?.trim() || "";
export const COMPANY = "NxtWave";
export const ROLE = "SDE Mentor";
export const durationMin = () => Math.min(180, Math.max(15, Number(process.env.INTERVIEW_ROUNDS_DURATION_MIN) || 45));

export const SOURCE = {
  tab: process.env.INTERVIEW_ROUNDS_SOURCE_TAB?.trim() || "Candidate Tracker New",
  name: "Candidate Name",
  mobile: "Mobile Number",
  email: "Email ID",
  resume: "Resume Link",
  result: "Assessment Result",
};

const START = ["Candidate Name", "Mobile Number", "Email ID", "Resume Link"];
export const HIDDEN = ["Event ID", "Scheduled For", "Guests", "Attempts", "Next Try", "Note"];

export interface RoundTab {
  tab: string;
  round: "TR-1" | "MR";
  /** How the calendar invite names the round. */
  label: string;
  /** The tab a "Cleared" row is copied to. */
  next: string;
  headers: string[];
  /** Extra columns copied to the next tab (besides the first four). */
  carry: string[];
}

/** Not in the layout (interviews are today). Read only if the team adds it back, for another day. */
export const DATE_COL = "Interview Date";
export const TIME_COL = "Interview Time";
export const CREATE_COL = "Create Meeting";
/** The column this sheet used before the date and the time were split (read as a fallback only). */
export const LEGACY_DATETIME_COL = "Interview Date & Time";

/** The panel's own TR-1 ratings (dropdown), filled by hand next to the AI scorecard. */
export const PANEL_COLS = ["Coding Explanation", "Communication", "Project Explanation", "Tech Stack Based Questions", "AI Knowledge"];
export const PANEL_OPTIONS = ["Strong Hire", "Medium Hire", "Low Hire"];
/** The panel's own MR (final round) notes, each a dropdown that still takes typed text. */
export const MR_PANEL_COLS: Record<string, string[]> = {
  "Panel Verdict": PANEL_OPTIONS,
  "Technical Depth": ["High", "Medium", "Low"],
  Intent: ["High", "Medium", "Low"],
  "Can Be Suitable for SDEM": ["Yes", "No", "Maybe"],
};

/** Who takes the interview (typed, for tracking only: not invited). */
export const PANEL_NAME_COL = "Panel Name";

const roundCols = (r: string, panel: string[] = [], named = false, after: string[] = []) => [
  TIME_COL,
  ...(named ? [PANEL_NAME_COL] : []),
  CREATE_COL,
  "Meet Link",
  "Meeting Status",
  "Recording",
  "Transcript",
  `${r} Scorecard`,
  `${r} Rating (/10)`,
  `${r} Verdict`,
  ...panel,
  `${r} Result`,
  "Remarks",
  ...after,
];

export const ROUNDS: RoundTab[] = [
  { tab: "Assessment Cleared", round: "TR-1", label: "Technical Round 1", next: "TR-1 Cleared", headers: [...START, ...roundCols("TR-1", PANEL_COLS, true, ["Cleared Mail"]), ...HIDDEN], carry: ["TR-1 Scorecard", "TR-1 Rating (/10)"] },
  {
    tab: "TR-1 Cleared",
    round: "MR",
    label: "Final Round (MR)",
    next: "MR Cleared",
    headers: [...START, "TR-1 Scorecard", "TR-1 Rating (/10)", ...roundCols("MR", Object.keys(MR_PANEL_COLS), true), ...HIDDEN],
    carry: ["TR-1 Scorecard", "TR-1 Rating (/10)", "MR Scorecard", "MR Rating (/10)"],
  },
];
export const FINAL = { tab: "MR Cleared", headers: [...START, "TR-1 Scorecard", "TR-1 Rating (/10)", "MR Scorecard", "MR Rating (/10)", "Remarks"] };
/** The second round was first called TR-2: setup renames the old tab and headers in place (data kept). */
export const RENAMED_TABS: Record<string, string> = { "TR-2 Cleared": "MR Cleared" };
export const RENAMED_HEADERS: Record<string, string> = {
  "TR-2 Scorecard": "MR Scorecard",
  "TR-2 Rating (/10)": "MR Rating (/10)",
  "TR-2 Verdict": "MR Verdict",
  "TR-2 Result": "MR Result",
};

export const RESULT_OPTIONS = ["Cleared", "Not cleared", "Hold"];
/** The Interview Time dropdown: 8:00 AM to 9:00 PM, every 15 minutes. */
export const TIME_OPTIONS = Array.from({ length: 53 }, (_, i) => {
  const m = 8 * 60 + i * 15;
  const h = Math.floor(m / 60);
  return `${((h + 11) % 12) + 1}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
});
/** A ticked checkbox (TRUE), or "Yes" typed by hand. */
export const isTicked = (v: unknown) => v === true || /^(true|yes|y|✓|✔)$/i.test(String(v ?? "").trim());
export const ASSESSMENT_OPTIONS = ["Cleared", "Not cleared", "Absent"];
/** "Cleared" as the team may type it. */
export const isCleared = (v: string) => /^(cleared|clear|qualified|pass(ed)?|select(ed)?|yes)$/i.test(v.trim());

export const ST = {
  needTime: "Type the Interview Time (e.g. 3:30 PM)",
  needTick: "Tick Create Meeting to send the invite",
  badEmail: "Email ID missing or not valid",
  badTime: "Time not understood: type it like 3:30 PM or 15:30",
  past: "That time has passed: type a new time",
  scheduled: "Scheduled · recording + transcript on",
  scheduledManual: "Scheduled · start recording + transcript in Meet",
  live: "Interview in progress",
  waiting: "Interview done · waiting for the transcript",
  making: "Making the report",
  queued: "Report queued · AI busy, retrying",
  ready: "Report ready",
  noShow: "No one joined the meeting",
  short: "Transcript too short for a report",
  noTranscript: "No transcript (transcription was off)",
} as const;

export class Table {
  readonly cols: Map<string, number>;
  constructor(
    readonly tab: string,
    readonly header: string[],
    readonly rows: unknown[][],
  ) {
    this.cols = new Map(header.map((h, i) => [String(h ?? "").trim().toLowerCase(), i] as const).filter(([h]) => h));
  }
  col(name: string): number {
    return this.cols.get(name.trim().toLowerCase()) ?? -1;
  }
  raw(r: number, name: string): unknown {
    const c = this.col(name);
    return c < 0 ? undefined : this.rows[r]?.[c];
  }
  get(r: number, name: string): string {
    const v = this.raw(r, name);
    return v === undefined || v === null ? "" : String(v).trim();
  }
  /** Sheet row number (1-based, header = 1) of data row r. */
  rowNo(r: number): number {
    return r + 2;
  }
}

export function colLetter(i: number): string {
  let s = "";
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

const q = (tab: string) => `'${tab.replace(/'/g, "''")}'`;
const sheets = (): sheets_v4.Sheets => getSheetsWriter();

/** The tabs, read in one call (unformatted values; dates as serial numbers). */
export async function readTabs(tabs: string[]): Promise<Map<string, Table>> {
  const res = await sheets().spreadsheets.values.batchGet({
    spreadsheetId: sheetId(),
    ranges: tabs.map((t) => `${q(t)}!A1:AZ`),
    valueRenderOption: "UNFORMATTED_VALUE",
    dateTimeRenderOption: "SERIAL_NUMBER",
  });
  const out = new Map<string, Table>();
  (res.data.valueRanges ?? []).forEach((vr, i) => {
    const values = (vr.values ?? []) as unknown[][];
    out.set(tabs[i], new Table(tabs[i], (values[0] ?? []).map((h) => String(h ?? "")), values.slice(1)));
  });
  return out;
}

export interface CellWrite {
  table: Table;
  row: number;
  header: string;
  value: string | number;
}

/** Writes cells by header name (RAW: a typed "=" never becomes a formula). Unknown headers are skipped. */
export async function writeCells(writes: CellWrite[]): Promise<void> {
  const data = writes
    .filter((w) => w.table.col(w.header) >= 0)
    .map((w) => ({ range: `${q(w.table.tab)}!${colLetter(w.table.col(w.header))}${w.table.rowNo(w.row)}`, values: [[w.value]] }));
  if (!data.length) return;
  await sheets().spreadsheets.values.batchUpdate({ spreadsheetId: sheetId(), requestBody: { valueInputOption: "RAW", data } });
}

/**
 * Adds rows given as {header: value} under the last candidate (by name, email or mobile), in the
 * tab's own column order. Not values.append: the Create Meeting checkboxes fill every row with
 * FALSE, so Google would put new rows after row 1000. Columns not given are left as they are.
 */
export async function appendRows(table: Table, rows: Record<string, string | number>[]): Promise<void> {
  if (!rows.length) return;
  const width = table.header.length;
  let last = -1;
  for (let r = 0; r < table.rows.length; r++) if (["Candidate Name", "Email ID", "Mobile Number"].some((h) => table.get(r, h))) last = r;
  const values = rows.map((r) => {
    const line: (string | number | null)[] = new Array(width).fill(null);
    for (const [h, v] of Object.entries(r)) {
      const c = table.col(h);
      if (c >= 0) line[c] = v;
    }
    return line;
  });
  await sheets().spreadsheets.values.update({
    spreadsheetId: sheetId(),
    range: `${q(table.tab)}!A${table.rowNo(last + 1)}`,
    valueInputOption: "RAW",
    requestBody: { values },
  });
}

// ---------- dates ----------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const IST_MS = 330 * 60_000;

/** Wall-clock IST parts → the instant. */
export const istInstant = (y: number, m: number, d: number, hh: number, mm: number) => new Date(Date.UTC(y, m - 1, d, hh, mm) - IST_MS);

/**
 * "Interview Date & Time" as the team enters it: a date-time cell (serial number, IST), or text such
 * as "19 Dec 2026 3:00 PM", "19/12/2026 15:00", "2026-12-19 15:00", "19 Dec 3pm" (this year).
 */
export function parseInterviewTime(v: unknown, now = new Date()): Date | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    if (v < 40_000 || v > 80_000 || v === Math.floor(v)) return null; // a date with no time
    const wall = Math.round((v - 25_569) * 86_400_000 / 60_000) * 60_000;
    return new Date(wall - IST_MS);
  }
  const s = String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  const t = s.match(/(\d{1,2})(?:[:.](\d{2}))\s*(am|pm)?|(\d{1,2})\s*(am|pm)/);
  if (!t) return null;
  let hh = Number(t[1] ?? t[4]);
  const mm = Number(t[2] ?? 0);
  const ap = t[3] ?? t[5];
  if (ap === "pm" && hh < 12) hh += 12;
  if (ap === "am" && hh === 12) hh = 0;
  if (hh > 23 || mm > 59) return null;
  const rest = (s.slice(0, t.index) + " " + s.slice((t.index ?? 0) + t[0].length)).replace(/[,@]|\bat\b/g, " ").trim();
  const year = Number(new Date(now.getTime() + IST_MS).toISOString().slice(0, 4));
  let y = year;
  let m = 0;
  let d = 0;
  let mt: RegExpMatchArray | null;
  if ((mt = rest.match(/(\d{4})-(\d{1,2})-(\d{1,2})/))) [y, m, d] = [Number(mt[1]), Number(mt[2]), Number(mt[3])];
  else if ((mt = rest.match(/(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?/))) {
    d = Number(mt[1]);
    m = Number(mt[2]);
    if (mt[3]) y = Number(mt[3].length === 2 ? `20${mt[3]}` : mt[3]);
  } else if ((mt = rest.match(/(\d{1,2})(?:st|nd|rd|th)?[ -]?([a-z]{3})[a-z]*(?:[ -]?(\d{4}))?/))) {
    d = Number(mt[1]);
    m = MONTHS.indexOf(mt[2]) + 1;
    if (mt[3]) y = Number(mt[3]);
  } else if ((mt = rest.match(/([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?/))) {
    m = MONTHS.indexOf(mt[1]) + 1;
    d = Number(mt[2]);
    if (mt[3]) y = Number(mt[3]);
  } else if (/\btoday\b/.test(rest) || !rest) {
    const today = new Date(now.getTime() + IST_MS);
    [y, m, d] = [today.getUTCFullYear(), today.getUTCMonth() + 1, today.getUTCDate()];
  } else if (/\btomorrow\b/.test(rest)) {
    const tmr = new Date(now.getTime() + IST_MS + 86_400_000);
    [y, m, d] = [tmr.getUTCFullYear(), tmr.getUTCMonth() + 1, tmr.getUTCDate()];
  }
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2020 && y <= 2100)) return null;
  return istInstant(y, m, d, hh, mm);
}

/** "19 Dec 2026" in IST. */
export function istDate(at: Date): string {
  const t = new Date(at.getTime() + IST_MS);
  return `${t.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][t.getUTCMonth()]} ${t.getUTCFullYear()}`;
}

/** A date cell (serial number or text) → its IST calendar day; a serial's fraction is kept as the time. */
function dayOf(v: unknown, now: Date): { y: number; m: number; d: number; frac: number | null } | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    if (v < 40_000 || v > 80_000) return null;
    const day = new Date(Math.floor(v) * 86_400_000 - 25_569 * 86_400_000);
    const frac = v - Math.floor(v);
    return { y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate(), frac: frac > 1e-6 ? frac : null };
  }
  const s = String(v ?? "").trim();
  if (!s) return null;
  const t = parseInterviewTime(`${s} 12:00`, now);
  if (!t) return null;
  const ist = new Date(t.getTime() + IST_MS);
  return { y: ist.getUTCFullYear(), m: ist.getUTCMonth() + 1, d: ist.getUTCDate(), frac: null };
}

/** A time cell: a dropdown value ("3:30 PM"), a time serial (0.6458…), or text ("15:30", "3pm"). */
function minutesOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    const frac = v - Math.floor(v);
    return Math.round(frac * 1440) % 1440;
  }
  const s = String(v ?? "").trim().toLowerCase().replace(/\s*([ap])\.?\s*m\.?$/, " $1m");
  const t = s.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/);
  if (!t || (!t[2] && !t[3])) return null;
  let hh = Number(t[1]);
  const mm = Number(t[2] ?? 0);
  if (t[3] === "pm" && hh < 12) hh += 12;
  if (t[3] === "am" && hh === 12) hh = 0;
  return hh <= 23 && mm <= 59 ? hh * 60 + mm : null;
}

/**
 * The interview's start from the row: the typed "Interview Time" on today's date (IST). Also reads a
 * full date-time typed in the time cell, an "Interview Date" column if one is added back, and the
 * older single "Interview Date & Time" column.
 * `missing`: nothing entered yet; `bad`: something entered that can't be read.
 */
export function interviewStart(dateCell: unknown, timeCell: unknown, legacyCell: unknown, now = new Date()): Date | "missing" | "bad" {
  const hasDate = String(dateCell ?? "").trim() !== "";
  const hasTime = String(timeCell ?? "").trim() !== "";
  if (!hasDate && !hasTime) {
    if (String(legacyCell ?? "").trim() === "") return "missing";
    return parseInterviewTime(legacyCell, now) ?? "bad";
  }
  if (!hasDate) {
    // No date: today (IST). A full date and time typed into the time cell is read as such.
    const minutes = minutesOf(timeCell);
    if (minutes === null) return parseInterviewTime(timeCell, now) ?? "bad";
    const today = new Date(now.getTime() + IST_MS);
    return istInstant(today.getUTCFullYear(), today.getUTCMonth() + 1, today.getUTCDate(), Math.floor(minutes / 60), minutes % 60);
  }
  const day = dayOf(dateCell, now);
  if (!day) return parseInterviewTime(dateCell, now) ?? "bad";
  const minutes = hasTime ? minutesOf(timeCell) : day.frac !== null ? Math.round(day.frac * 1440) : null;
  if (minutes === null) return hasTime ? "bad" : "missing";
  return istInstant(day.y, day.m, day.d, Math.floor(minutes / 60), minutes % 60);
}

export function sheetsClient(): sheets_v4.Sheets {
  return sheets();
}
