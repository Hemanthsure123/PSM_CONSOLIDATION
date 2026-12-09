import "server-only";
import { query } from "@/lib/db/client";
import { getSheetsWriter } from "@/lib/sheets";
import { withSheetsRetry } from "@/lib/automation/control-sheet";
import { UserError } from "@/lib/mobile/http";
import { findPoolColumns } from "@/lib/mobile/pool/parse";
import { poolCandidateAccess, poolDetail } from "@/lib/mobile/pool/service";
import { POOL_SHEET, syncPool } from "@/lib/mobile/pool/sync";
import { listRoster, normName, type RosterUser } from "@/lib/mobile/roster";
import { audit } from "@/lib/mobile/tasks";
import { readTab } from "@/lib/pool/sync";

/**
 * Assigning an Academy candidate's mentor from the app (1.19.0, app ADR 0015). The Academy sheet's MENTOR
 * cell stays the source of truth: the app writes that one cell (the exact dropdown option, RAW), then
 * syncs the pool from the table it just read and changed, so the app shows the new mentor at once and
 * the new mentor gets the usual pool_assigned push. Leads and admins only, like every other
 * change to someone else's candidate.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "AK" for 36 (0-based). */
export function columnLetter0(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/**
 * The value to write for [person]: the dropdown option that names them (the sheet's own spelling,
 * trailing spaces included, so a strict dropdown accepts it), else their roster name.
 */
export function mentorCellValue(person: RosterUser, options: string[] | null): string {
  const keys = new Set([person.name, ...person.aliases].map(normName).filter(Boolean));
  return options?.find((o) => keys.has(normName(o))) ?? person.name;
}

/** The 0-based row of [uid] in the tab (below the header), or -1. */
export function rowOfUid(table: string[][], headerRow: number, uidCol: number, uid: string): number {
  for (let r = headerRow + 1; r < table.length; r++) if (String(table[r]?.[uidCol] ?? "").trim() === uid) return r;
  return -1;
}

async function dropdownOptions(a1: string): Promise<string[] | null> {
  const res = await withSheetsRetry(() =>
    getSheetsWriter().spreadsheets.get({ spreadsheetId: POOL_SHEET.spreadsheetId, ranges: [a1], fields: "sheets.data.rowData.values.dataValidation" }),
  ).catch(() => null);
  const rule = res?.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0]?.dataValidation;
  if (rule?.condition?.type !== "ONE_OF_LIST") return null;
  return (rule.condition.values ?? []).map((v) => String(v.userEnteredValue ?? "")).filter((v) => v.trim());
}

const googleStatus = (err: unknown) => Number((err as { code?: unknown; status?: unknown } | null)?.code ?? (err as { status?: unknown } | null)?.status ?? 0);

export async function assignPoolMentor(user: RosterUser, uid: string, input: { email?: unknown }) {
  if (user.role !== "admin" && user.role !== "lead") throw new UserError(403, "Only leads and admins can assign a mentor.", "lead_only");
  if (input.email !== null && typeof input.email !== "string") throw new UserError(422, "Send email (a roster email) or null to unassign.", "invalid_body");
  const roster = await listRoster();
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : null;
  const person = email ? roster.find((u) => u.email === email) ?? null : null;
  if (email && !person?.active) throw new UserError(422, "Pick someone who is on the team.", "not_on_roster");
  const before = await poolCandidateAccess(user, uid, roster);
  if ((before.mentor?.email ?? null) === (person?.email ?? null) && (person || !before.mentorName)) return poolDetail(user, uid);

  // The tab as it is now, so a row that moved is found where it is.
  const table = await readTab(POOL_SHEET.spreadsheetId, POOL_SHEET.tab);
  const cols = findPoolColumns(table);
  const uidCol = cols.index.uid!;
  const mentorCol = cols.index.mentor!;
  const row = rowOfUid(table, cols.headerRow, uidCol, uid);
  if (row < 0) throw new UserError(409, "This candidate's row isn't in the Academy sheet any more. Refresh the pool.", "row_moved");
  const tab = `'${POOL_SHEET.tab.replace(/'/g, "''")}'`;
  const a1 = `${tab}!${columnLetter0(mentorCol)}${row + 1}`;
  const value = person ? mentorCellValue(person, await dropdownOptions(a1)) : "";
  try {
    // One cell; writing the same value again is harmless, so a retried write is safe.
    await withSheetsRetry(() =>
      getSheetsWriter().spreadsheets.values.update({
        spreadsheetId: POOL_SHEET.spreadsheetId,
        range: a1,
        valueInputOption: "RAW",
        requestBody: { values: [[value]] },
      }),
    );
  } catch (err) {
    const status = googleStatus(err);
    if (status === 403) throw new UserError(503, "The server can't edit the Academy sheet. Ask an admin to give it edit access.", "sheet_not_writable");
    if (status === 400) throw new UserError(422, `The Academy sheet's MENTOR dropdown doesn't list ${person?.name ?? "this value"}. Add them to the dropdown.`, "not_in_dropdown");
    throw err;
  }

  // The pool, from the table just changed (another sync running now steps this one aside: try again briefly).
  const changed = table.map((r) => [...r]);
  while (changed[row].length <= mentorCol) changed[row].push("");
  changed[row][mentorCol] = value;
  let synced = false;
  for (let i = 0; i < 4 && !synced; i++) {
    const r = await syncPool(`mentor:${user.email}`, changed);
    synced = r.status === "succeeded";
    if (r.status === "failed") break;
    if (!synced) await sleep(1_500);
  }
  if (!synced) {
    // The next 10-minute sync reads the sheet anyway; until then the app shows the new mentor.
    await query("update app.pool_candidates set mentor_name = $2, updated_at = now() where uid = $1", [uid, value]);
  }

  const was = before.mentor?.name ?? before.mentorName;
  const now = person?.name ?? "";
  await audit(user.email, "pool.mentor", uid, { from: was || null, to: now || null, cell: a1 });
  await query("insert into app.pool_events (uid, actor_email, action, value) values ($1, $2, 'mentor', $3)", [
    uid,
    user.email,
    (now ? (was ? `${now} (was ${was})` : now) : was ? `Unassigned (was ${was})` : "Unassigned").slice(0, 500),
  ]).catch((err) => {
    // Before migration 028 the history can't hold 'mentor'; the audit log has it.
    if ((err as { code?: string } | null)?.code !== "23514") throw err;
  });
  return poolDetail(user, uid);
}
