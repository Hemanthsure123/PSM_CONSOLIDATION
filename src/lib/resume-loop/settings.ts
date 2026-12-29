/**
 * Résumé refinement loop — the Settings tab of the owner's sheet: who the owner is, who gets alert
 * emails, which task list to read and from which day. Changed there, used from the next hourly pass:
 * no code change, no deploy. Pure (the self-test runs it).
 *
 * A value that is empty or not valid never stops the loop: the last valid value is used (else the
 * server's default) and the problem shows on the tracker and in the Settings tab.
 */

import type { SettingValues } from "./config";
import type { Problem } from "./health";

export interface SettingDef {
  key: keyof SettingValues;
  label: string;
  help: string;
}

export const SETTINGS: SettingDef[] = [
  { key: "owner", label: "Owner name", help: "The person who writes the feedback and closes the loop. Change it when someone else takes over." },
  { key: "alertTo", label: "Alert emails", help: "Who gets an email when the loop is blocked (separate several with commas)." },
  { key: "from", label: "Tasks from", help: "Shortlisting tasks dated on or after this day are covered (for example 15 Dec 2026)." },
  { key: "sourceSheetId", label: "Task list sheet", help: "Link to the sheet with the shortlisting tasks. Change it if the task list moves to a new sheet." },
  { key: "sourceTab", label: "Task list tab", help: "The tab in that sheet that lists the tasks (its header row has \"Job ID\")." },
];

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "15 Dec 2026", "2026-12-15" or "15/12/2026" → "2026-12-15" (null when not a date). */
export function parseDay(v: string): string | null {
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*[\s-,]+(\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) return `${m[3]}-${String(MONTHS[m[2].toLowerCase()] + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}
export const dayText = (iso: string) => {
  const [y, mo, d] = iso.split("-").map(Number);
  return `${d} ${MON[mo - 1]} ${y}`;
};

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
export const splitEmails = (v: string) => v.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
export const sheetIdOf = (v: string) => v.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/)?.[1] ?? (/^[a-zA-Z0-9_-]{30,}$/.test(v.trim()) ? v.trim() : null);
export const sheetLink = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`;

/** A setting as typed → its value, or why it is not valid. */
function check(key: keyof SettingValues, raw: string): { value: string } | { why: string } {
  const v = raw.trim();
  if (!v) return { why: "it is empty" };
  switch (key) {
    case "owner":
      return v.length <= 60 ? { value: v } : { why: "it is longer than a name" };
    case "alertTo": {
      const bad = splitEmails(v).filter((e) => !EMAIL.test(e));
      return bad.length ? { why: `not an email address: ${bad.join(", ")}` } : { value: splitEmails(v).join(", ") };
    }
    case "from": {
      const d = parseDay(v);
      return d ? { value: d } : { why: "not a date like 15 Dec 2026" };
    }
    case "sourceSheetId": {
      const id = sheetIdOf(v);
      return id ? { value: id } : { why: "not a Google Sheets link" };
    }
    case "sourceTab":
      return { value: v };
  }
}

/** What the Settings tab shows for a value (a date and a sheet are shown the friendly way). */
export function shown(key: keyof SettingValues, value: string): string {
  if (!value) return "";
  if (key === "from") return dayText(value);
  if (key === "sourceSheetId") return sheetLink(value);
  return value;
}

export interface SettingsResult {
  values: SettingValues;
  /** Valid values to remember as the last good ones. */
  good: Partial<SettingValues>;
  problems: Problem[];
  /** Rows to write when the tab is new or a row is missing (label, value, help). */
  fill: string[][] | null;
}

/**
 * [rows]: the tab as read (label, value, …). [lastGood]: remembered valid values. [defaults]: the
 * server's environment. A missing tab or row is filled with the value in use.
 */
export function readSettings(rows: string[][], lastGood: Partial<SettingValues>, defaults: SettingValues): SettingsResult {
  const byLabel = new Map(rows.map((r) => [String(r[0] ?? "").trim().toLowerCase(), String(r[1] ?? "")]));
  const values = { ...defaults };
  const good: Partial<SettingValues> = {};
  const problems: Problem[] = [];
  let missing = false;
  for (const d of SETTINGS) {
    const raw = byLabel.get(d.label.toLowerCase());
    const fallback = lastGood[d.key] || defaults[d.key];
    if (raw === undefined) {
      missing = true;
      values[d.key] = fallback;
      continue;
    }
    const r = check(d.key, raw);
    if ("value" in r) {
      values[d.key] = r.value;
      good[d.key] = r.value;
    } else {
      values[d.key] = fallback;
      problems.push({
        key: `setting:${d.key}`,
        text: `The setting "${d.label}" is not valid (${r.why})${fallback ? `, so "${shown(d.key, fallback)}" is used` : ""}`,
        fix: "Correct it in the Settings tab of the owner's sheet",
      });
    }
  }
  // What was typed stays as typed; only missing rows get the value in use.
  const fill = missing ? [["Setting", "Value", "What it is"], ...SETTINGS.map((d) => [d.label, byLabel.get(d.label.toLowerCase()) ?? shown(d.key, values[d.key]), d.help])] : null;
  return { values, good, problems, fill };
}
