import "server-only";
import { sendEmail } from "@/lib/team/mail";
import { SOURCE, colLetter, sheetId, sheetsClient, type Table } from "./sheet";

/**
 * The assessment rejection mail (text approved by the drive team on 2026-12-19). Every row in the
 * assessment tracker marked "Not cleared" gets it once, from the team account; the "Rejection Mail"
 * column (added after the tracker's last used column) records when, so nobody gets it twice.
 * INTERVIEW_REJECTION_MAIL=off stops the sending.
 */

export const REJECTION_COL = "Rejection Mail";
export const REJECTION_SUBJECT = "Your NxtWave SDE Mentor assessment result";
const NOT_CLEARED = /^not\s*cleared$/i;
const isEmail = (s: string) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(s);

/** "MANCHINTI GANESH" → "Manchinti Ganesh", "M.PUJITHA" → "M.Pujitha", "L. naga venkat" → "L. Naga Venkat". */
export function titleName(s: string): string {
  return s
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/(^|[\s.\-'])([a-z])/g, (_, p: string, c: string) => p + c.toUpperCase());
}

export function rejectionText(name: string): string {
  return [
    `Hi ${titleName(name) || "there"},`,
    "",
    "Thank you for taking the NxtWave SDE Mentor assessment and for the time and effort you put into it.",
    "",
    "After reviewing the results, we are unable to move you forward to the interview rounds this time.",
    "",
    "This is not a judgement of your potential. We encourage you to keep building your skills and to apply again for future openings at NxtWave.",
    "",
    "We wish you all the very best.",
    "",
    "Warm regards,",
    "NxtWave Hiring Team",
  ].join("\n");
}

const stamp = (d: Date) =>
  `Sent ${d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "numeric", minute: "2-digit", hour12: true })}`;

/** Sends the pending rejection mails. Returns how many went out. */
export async function sendRejections(t: Table | undefined, now = new Date()): Promise<number> {
  if (!t || (process.env.INTERVIEW_REJECTION_MAIL ?? "").trim().toLowerCase() === "off") return 0;
  const result = t.col(SOURCE.result);
  if (result < 0) return 0;
  const due: number[] = [];
  for (let r = 0; r < t.rows.length; r++) {
    if (NOT_CLEARED.test(t.get(r, SOURCE.result)) && !t.get(r, REJECTION_COL)) due.push(r);
  }
  if (!due.length) return 0;
  const api = sheetsClient();
  const tab = `'${t.tab.replace(/'/g, "''")}'`;
  // The log column: added once, after the tracker's last used column (a header-less formula column counts).
  let col = t.col(REJECTION_COL);
  if (col < 0) {
    col = Math.max(t.header.length, ...t.rows.map((row) => row.length));
    await api.spreadsheets.values.update({ spreadsheetId: sheetId(), range: `${tab}!${colLetter(col)}1`, valueInputOption: "RAW", requestBody: { values: [[REJECTION_COL]] } });
  }
  let sent = 0;
  // Five at a time, each group's log written straight after it (a crash can repeat at most a few).
  for (let i = 0; i < due.length; i += 5) {
    const data: { range: string; values: string[][] }[] = [];
    for (const r of due.slice(i, i + 5)) {
      const email = t.get(r, SOURCE.email).toLowerCase();
      let note: string;
      if (!isEmail(email)) note = "Not sent: email missing or not valid";
      else {
        try {
          await sendEmail({ to: [email], subject: REJECTION_SUBJECT, text: rejectionText(t.get(r, SOURCE.name)) });
          note = stamp(now);
          sent++;
        } catch (err) {
          console.warn(`[interview-rounds] rejection mail, row ${t.rowNo(r)}:`, err instanceof Error ? err.message : err);
          continue; // tried again next minute
        }
      }
      data.push({ range: `${tab}!${colLetter(col)}${t.rowNo(r)}`, values: [[note]] });
    }
    if (data.length) await api.spreadsheets.values.batchUpdate({ spreadsheetId: sheetId(), requestBody: { valueInputOption: "RAW", data } });
  }
  return sent;
}
