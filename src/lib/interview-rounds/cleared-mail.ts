import "server-only";
import { sendEmail } from "@/lib/team/mail";
import { titleName } from "./rejection";
import { ST, colLetter, sheetId, sheetsClient, type Table } from "./sheet";

/**
 * The "you cleared the assessment, TR-1 is next" mail (text approved by the drive team on
 * 2026-12-19). Every candidate in Assessment Cleared gets it once, from the team account, unless
 * TR-1 has already started or has a result; the "Cleared Mail" column records when.
 * INTERVIEW_CLEARED_MAIL=off stops the sending.
 */

export const CLEARED_MAIL_COL = "Cleared Mail";
export const CLEARED_SUBJECT = "Congratulations! You've cleared the NxtWave SDE Mentor assessment";
const isEmail = (s: string) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(s);
/** TR-1 is under way or over: the mail would come too late. */
const STARTED = new Set<string>([ST.live, ST.waiting, ST.making, ST.queued, ST.ready, ST.short, ST.noTranscript, ST.noShow]);

export function clearedText(name: string): string {
  return [
    `Hi ${titleName(name) || "there"},`,
    "",
    "Congratulations! You have cleared the NxtWave SDE Mentor assessment.",
    "",
    "Your next step is Technical Round 1 (TR-1), an interview with technical and coding questions. Our team will share your interview time with you shortly.",
    "",
    "Please keep your resume handy and be ready to explain your projects.",
    "",
    "All the best!",
    "",
    "Warm regards,",
    "NxtWave Hiring Team",
  ].join("\n");
}

const stamp = (d: Date) =>
  `Sent ${d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "numeric", minute: "2-digit", hour12: true })}`;

/** Sends the pending mails in the TR-1 tab (Assessment Cleared). Returns how many went out. */
export async function sendClearedMails(t: Table | undefined, round: string, now = new Date()): Promise<number> {
  if (!t || (process.env.INTERVIEW_CLEARED_MAIL ?? "").trim().toLowerCase() === "off") return 0;
  const col = t.col(CLEARED_MAIL_COL);
  if (col < 0) return 0; // setup adds the column
  const due: number[] = [];
  for (let r = 0; r < t.rows.length; r++) {
    if (!t.get(r, "Candidate Name") || t.get(r, CLEARED_MAIL_COL)) continue;
    if (t.get(r, `${round} Result`) || t.get(r, "Transcript") || STARTED.has(t.get(r, "Meeting Status"))) continue;
    due.push(r);
  }
  if (!due.length) return 0;
  const api = sheetsClient();
  const tab = `'${t.tab.replace(/'/g, "''")}'`;
  let sent = 0;
  // Five at a time, each group's log written straight after it (a crash can repeat at most a few).
  for (let i = 0; i < due.length; i += 5) {
    const data: { range: string; values: string[][] }[] = [];
    for (const r of due.slice(i, i + 5)) {
      const email = t.get(r, "Email ID").toLowerCase();
      let note: string;
      if (!isEmail(email)) note = "Not sent: email missing or not valid";
      else {
        try {
          await sendEmail({ to: [email], subject: CLEARED_SUBJECT, text: clearedText(t.get(r, "Candidate Name")) });
          note = stamp(now);
          sent++;
        } catch (err) {
          console.warn(`[interview-rounds] cleared mail, row ${t.rowNo(r)}:`, err instanceof Error ? err.message : err);
          continue; // tried again next minute
        }
      }
      data.push({ range: `${tab}!${colLetter(col)}${t.rowNo(r)}`, values: [[note]] });
    }
    if (data.length) await api.spreadsheets.values.batchUpdate({ spreadsheetId: sheetId(), requestBody: { valueInputOption: "RAW", data } });
  }
  return sent;
}
