import "server-only";
import { isEmail } from "@/lib/team/contacts";
import { readGoogleDocText, shareViewOnly, subFolder, uploadFile } from "@/lib/team/drive";
import { htmlToPdf } from "@/lib/pdf";
import { createInterview, docUrl, eventArtifacts, fileUrl, type Guest, idFromUrl, meetCodeOf, meetState, moveInterview, setGuests } from "./meet";
import { evaluateTranscript, ModelsBusyError, transcriptWordCount } from "./scorecard/evaluate";
import { render, reportTitle } from "./scorecard/render";
import { SDE_MENTOR, SDE_MENTOR_MR } from "./scorecard/tracks";
import { transcriptOnly } from "./scorecard/transcript";
import { sendClearedMails } from "./cleared-mail";
import { sendRejections, titleName } from "./rejection";
import { ensureSetup } from "./setup";
import {
  PANEL_NAME_COL,
  COMPANY,
  type CellWrite,
  durationMin,
  FINAL,
  CREATE_COL,
  DATE_COL,
  interviewStart,
  isCleared,
  isTicked,
  istDate,
  LEGACY_DATETIME_COL,
  TIME_COL,
  readTabs,
  ROLE,
  ROUNDS,
  type RoundTab,
  SOURCE,
  ST,
  sheetId,
  type Table,
  appendRows,
  writeCells,
} from "./sheet";

/**
 * The interview rounds, once a minute (mobile ticker, Render):
 *  1. "Cleared" rows move forward: assessment tracker → Assessment Cleared → TR-1 Cleared → MR Cleared;
 *  2. a row with a name, an email and an interview time gets its Calendar event + open Meet (auto
 *     recording + transcript); a changed time moves the event, changed emails update the guests;
 *  3. as soon as Meet has the transcript (whatever the time), its links are written to the row; a
 *     transcript link pasted into the row by the team is used the same way;
 * and, beside it, the reports: the transcript becomes a scorecard PDF (anyone with the link can view),
 * written back to the row. Every failure is retried later; the row says what is happening.
 */

const g = globalThis as unknown as { __irSetupAt?: number; __irChecked?: Map<string, number> };
const checked = (g.__irChecked ??= new Map());
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 180);
const BACKOFF_MIN = [2, 5, 10, 30];
const PRE = new Set<string>([ST.scheduled, ST.scheduledManual, ST.live, ST.waiting, ST.needTime, ST.needTick, ST.past, ST.badTime, ST.badEmail, ""]);
const REPORT_DUE = new Set<string>([ST.making, ST.queued]);
/** Rows whose Meet is still looked at: before/during the call, and after a "no one joined" / "no transcript" (the call may have happened later). */
const WATCH = new Set<string>([...PRE, ST.noShow, ST.noTranscript]);

const emailKey = (t: Table, r: number, h = "Email ID") => t.get(r, h).toLowerCase();
const mobileKey = (t: Table, r: number, h = "Mobile Number") => t.get(r, h).replace(/\D/g, "").slice(-10);

function hasCandidate(t: Table, email: string, mobile: string): boolean {
  for (let r = 0; r < t.rows.length; r++) {
    if (email && emailKey(t, r) === email) return true;
    if (!email && mobile && mobileKey(t, r) === mobile) return true;
  }
  return false;
}

/** 1. Rows marked Cleared are copied to the next tab (once per candidate). */
async function copyForward(tabs: Map<string, Table>): Promise<number> {
  let n = 0;
  const move = async (from: Table, result: string, to: Table, cols: Record<string, string>) => {
    const rows: Record<string, string | number>[] = [];
    for (let r = 0; r < from.rows.length; r++) {
      if (!isCleared(from.get(r, result))) continue;
      const name = from.get(r, cols["Candidate Name"]);
      const email = from.get(r, cols["Email ID"]).toLowerCase();
      const mobile = from.get(r, cols["Mobile Number"]).replace(/\D/g, "").slice(-10);
      if (!name || (!email && !mobile)) continue;
      if (hasCandidate(to, email, mobile) || rows.some((x) => (email && String(x["Email ID"]).toLowerCase() === email) || (!email && String(x["Mobile Number"]).replace(/\D/g, "").slice(-10) === mobile))) continue;
      const line: Record<string, string | number> = {};
      for (const [toH, fromH] of Object.entries(cols)) line[toH] = from.get(r, fromH);
      rows.push(line);
    }
    if (rows.length) {
      await appendRows(to, rows);
      n += rows.length;
    }
  };
  const src = tabs.get(SOURCE.tab);
  const first = tabs.get(ROUNDS[0].tab);
  if (src && first && src.col(SOURCE.result) >= 0) {
    await move(src, SOURCE.result, first, {
      "Candidate Name": SOURCE.name,
      "Mobile Number": SOURCE.mobile,
      "Email ID": SOURCE.email,
      "Resume Link": SOURCE.resume,
    });
  }
  for (const round of ROUNDS) {
    const from = tabs.get(round.tab);
    const to = tabs.get(round.next);
    if (!from || !to) continue;
    const cols: Record<string, string> = { "Candidate Name": "Candidate Name", "Mobile Number": "Mobile Number", "Email ID": "Email ID", "Resume Link": "Resume Link" };
    for (const c of round.carry) cols[c] = c;
    await move(from, `${round.round} Result`, to, cols);
  }
  return n;
}

/** The candidate, plus anyone in a "Panel Email" column if the team adds one back. */
function guestsOf(t: Table, r: number): Guest[] {
  const out: Guest[] = [{ email: emailKey(t, r), name: t.get(r, "Candidate Name") }];
  for (const e of t.get(r, "Panel Email").split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(isEmail)) if (!out.some((x) => x.email === e)) out.push({ email: e });
  return out;
}
const guestKey = (gs: Guest[]) => gs.map((x) => x.email).sort().join(",");

/** 2 + 3. One round tab: schedule, move, and pick up finished calls. */
async function roundTab(round: RoundTab, t: Table, now: Date): Promise<CellWrite[]> {
  const w: CellWrite[] = [];
  const set = (r: number, header: string, value: string | number) => {
    if (t.get(r, header) !== String(value)) w.push({ table: t, row: r, header, value });
  };
  for (let r = 0; r < t.rows.length; r++) {
    const name = t.get(r, "Candidate Name");
    if (!name) continue;
    const status = t.get(r, "Meeting Status");
    const eventId = t.get(r, "Event ID");
    const email = emailKey(t, r);
    const start0 = interviewStart(t.raw(r, DATE_COL), t.raw(r, TIME_COL), t.raw(r, LEGACY_DATETIME_COL), now);
    const when = start0 instanceof Date ? start0 : null;
    try {
      // A transcript link in the row (pasted by the team, or Meet's): the report is made from it, whatever the time.
      if (WATCH.has(status) && status !== ST.noTranscript && !t.get(r, `${round.round} Scorecard`) && t.get(r, "Transcript").split(/\s+/).some((x) => idFromUrl(x))) {
        set(r, "Attempts", 0);
        set(r, "Next Try", now.toISOString());
        set(r, "Meeting Status", ST.making);
        continue;
      }
      if (!eventId) {
        if (!isEmail(email)) set(r, "Meeting Status", ST.badEmail);
        else if (start0 === "missing") set(r, "Meeting Status", ST.needTime);
        else if (start0 === "bad" || !when) set(r, "Meeting Status", ST.badTime);
        else if (when.getTime() < now.getTime() - 3 * 3600_000) set(r, "Meeting Status", ST.past);
        // The sheet has the Create Meeting checkbox: the invite goes out only once it's ticked.
        else if (t.col(CREATE_COL) >= 0 && !isTicked(t.raw(r, CREATE_COL))) set(r, "Meeting Status", ST.needTick);
        else {
          const guests = guestsOf(t, r);
          const created = await createInterview({
            seed: `${sheetId()}|${round.tab}|${email}`,
            title: `${COMPANY} || ${ROLE} || ${round.round} || ${name}`,
            description: `${COMPANY} · ${ROLE} · ${round.label}\nCandidate: ${name}\n\nPlease join from a laptop with your camera on. This interview is recorded and transcribed.`,
            start: when,
            end: new Date(when.getTime() + durationMin() * 60_000),
            guests,
          });
          // Written at once: the event exists, so this row must never make a second one.
          await writeCells([
            { table: t, row: r, header: "Event ID", value: created.eventId },
            { table: t, row: r, header: "Meet Link", value: created.meetUrl },
            { table: t, row: r, header: "Meeting Status", value: created.recordingOn ? ST.scheduled : ST.scheduledManual },
            { table: t, row: r, header: "Scheduled For", value: when.toISOString() },
            { table: t, row: r, header: "Guests", value: guestKey(guests) },
            { table: t, row: r, header: "Note", value: created.open ? "" : "Meet is not open to all: admit guests from the Meet window" },
          ]);
        }
        continue;
      }
      if (!WATCH.has(status)) continue; // the report side owns the row now
      const scheduledFor = new Date(t.get(r, "Scheduled For"));
      // A new time before the call: move the event (same Meet link).
      if (PRE.has(status) && when && Number.isFinite(scheduledFor.getTime()) && Math.abs(when.getTime() - scheduledFor.getTime()) >= 60_000 && when.getTime() > now.getTime() - 3600_000 && status !== ST.live && status !== ST.waiting) {
        await moveInterview(eventId, when, new Date(when.getTime() + durationMin() * 60_000));
        set(r, "Scheduled For", when.toISOString());
        set(r, "Meeting Status", ST.scheduled);
        continue;
      }
      const guests = guestsOf(t, r);
      if (PRE.has(status) && isEmail(email) && guestKey(guests) !== t.get(r, "Guests")) {
        await setGuests(eventId, guests);
        set(r, "Guests", guestKey(guests));
      }
      // Meet is looked at whatever the time (a call may start early or late): every 2 minutes, and
      // every 10 after a "no one joined" / "no transcript".
      const start = Number.isFinite(scheduledFor.getTime()) ? scheduledFor : when;
      const last = checked.get(eventId) ?? 0;
      if (now.getTime() - last < (PRE.has(status) ? 2 : 10) * 60_000) continue;
      checked.set(eventId, now.getTime());
      // The call's files, as Meet attaches them to the calendar event: the notes / transcript doc
      // (the report is made from it now) and the recording (it may follow later).
      const art = await eventArtifacts(eventId);
      const docsValue = art.docs.map(docUrl).join("\n");
      if (art.docs.length && !(status === ST.noTranscript && docsValue === t.get(r, "Transcript"))) {
        for (const d of art.docs) await shareViewOnly(d).catch(() => undefined);
        for (const f of art.recordings) await shareViewOnly(f).catch(() => undefined);
        set(r, "Transcript", docsValue);
        if (art.recordings.length) set(r, "Recording", art.recordings.map(fileUrl).join("\n"));
        set(r, "Attempts", 0);
        set(r, "Next Try", now.toISOString());
        set(r, "Note", `Interview ${istDate(start ?? now)}`);
        set(r, "Meeting Status", ST.making);
        continue;
      }
      const code = meetCodeOf(t.get(r, "Meet Link"));
      if (!code) continue;
      const m = await meetState(code).catch(() => ({ kind: "none" }) as const);
      const end = start ? start.getTime() + durationMin() * 60_000 : Infinity;
      if (m.kind === "none") {
        if (now.getTime() > end + 6 * 3600_000) set(r, "Meeting Status", ST.noShow);
      } else if (m.kind === "live") set(r, "Meeting Status", ST.live);
      else if (m.kind === "pending") set(r, "Meeting Status", ST.waiting);
      else if (m.kind === "no_transcript") {
        if (now.getTime() - m.endedAt.getTime() > 45 * 60_000) {
          for (const f of m.recordingFiles) await shareViewOnly(f).catch(() => undefined);
          if (m.recordingFiles.length) set(r, "Recording", m.recordingFiles.map(fileUrl).join("\n"));
          set(r, "Meeting Status", ST.noTranscript);
        } else set(r, "Meeting Status", ST.waiting);
      } else {
        // The transcript is ready: the report is made from it now (the recording link follows when Google finishes it).
        for (const d of m.transcriptDocs) await shareViewOnly(d).catch(() => undefined);
        for (const f of m.recordingFiles) await shareViewOnly(f).catch(() => undefined);
        set(r, "Transcript", m.transcriptDocs.map(docUrl).join("\n"));
        if (m.recordingFiles.length) set(r, "Recording", m.recordingFiles.map(fileUrl).join("\n"));
        set(r, "Attempts", 0);
        set(r, "Next Try", now.toISOString());
        set(r, "Note", `Interview ${istDate(m.startedAt)}`);
        set(r, "Meeting Status", ST.making);
      }
    } catch (err) {
      console.warn(`[interview-rounds] ${round.tab} row ${t.rowNo(r)}:`, short(err));
      set(r, "Note", `Will retry: ${short(err)}`);
    }
  }
  return w;
}

/** Recording links that Google finished after the report started (rows already past the call). */
async function lateRecordings(t: Table, now: Date): Promise<CellWrite[]> {
  const w: CellWrite[] = [];
  for (let r = 0; r < t.rows.length; r++) {
    const status = t.get(r, "Meeting Status");
    if (PRE.has(status) || t.get(r, "Recording") || !t.get(r, "Transcript")) continue;
    const eventId = t.get(r, "Event ID");
    const code = meetCodeOf(t.get(r, "Meet Link"));
    if (!eventId || !code) continue;
    const last = checked.get(`rec:${eventId}`) ?? 0;
    if (now.getTime() - last < 5 * 60_000) continue;
    checked.set(`rec:${eventId}`, now.getTime());
    let files = (await eventArtifacts(eventId).catch(() => null))?.recordings ?? [];
    if (!files.length) {
      const m = await meetState(code).catch(() => null);
      files = m && (m.kind === "ready" || m.kind === "no_transcript") ? m.recordingFiles : [];
    }
    if (!files.length) continue;
    for (const f of files) await shareViewOnly(f).catch(() => undefined);
    w.push({ table: t, row: r, header: "Recording", value: files.map(fileUrl).join("\n") });
  }
  return w;
}

export async function interviewRoundsTick(now = new Date()): Promise<void> {
  if (!sheetId()) return;
  if (!g.__irSetupAt || now.getTime() - g.__irSetupAt > 6 * 3600_000) {
    await ensureSetup();
    g.__irSetupAt = now.getTime();
  }
  let tabs = await readTabs([SOURCE.tab, ...ROUNDS.map((r) => r.tab), FINAL.tab]);
  if (await copyForward(tabs)) tabs = await readTabs([SOURCE.tab, ...ROUNDS.map((r) => r.tab), FINAL.tab]);
  for (const round of ROUNDS) {
    const t = tabs.get(round.tab);
    if (!t) continue;
    const writes = [...(await roundTab(round, t, now)), ...(await lateRecordings(t, now))];
    await writeCells(writes);
  }
  // "Not cleared" in the assessment tracker: the approved rejection mail, once per candidate.
  try {
    const sent = await sendRejections(tabs.get(SOURCE.tab), now);
    if (sent) console.log(`[interview-rounds] rejection mails sent: ${sent}`);
  } catch (err) {
    console.warn("[interview-rounds] rejection mails:", short(err));
  }
  // Assessment Cleared: the approved "TR-1 is next" mail, once per candidate.
  try {
    const sent = await sendClearedMails(tabs.get(ROUNDS[0].tab), ROUNDS[0].round, now);
    if (sent) console.log(`[interview-rounds] cleared mails sent: ${sent}`);
  } catch (err) {
    console.warn("[interview-rounds] cleared mails:", short(err));
  }
}

/** The report for one row: transcript → scorecard → PDF on Drive (anyone with the link can view). */
async function makeReport(round: RoundTab, t: Table, r: number): Promise<CellWrite[]> {
  const set = (header: string, value: string | number): CellWrite => ({ table: t, row: r, header, value });
  const docs = t.get(r, "Transcript").split(/\s+/).map(idFromUrl).filter((x): x is string => Boolean(x));
  let text = "";
  for (const d of docs) text += `${await readGoogleDocText(d)}\n`;
  const transcript = transcriptOnly(text);
  // The notes doc is attached when note-taking starts and filled in after the call: within 4 hours of
  // the slot, an empty or transcript-less doc is looked at again in 4 minutes.
  const slot = Date.parse(t.get(r, "Scheduled For"));
  const fresh = Number.isFinite(slot) && Date.now() - slot < 4 * 3600_000;
  if ((transcript === null || transcriptWordCount(transcript) < 150) && fresh)
    return [set("Next Try", new Date(Date.now() + 4 * 60_000).toISOString()), set("Note", "Waiting for Meet to finish the transcript")];
  // Notes by Gemini without the transcript tab: there is nothing to score from.
  if (transcript === null) return [set("Meeting Status", ST.noTranscript)];
  if (transcriptWordCount(transcript) < 150) return [set("Meeting Status", ST.short)];
  const name = t.get(r, "Candidate Name");
  const date = t.get(r, "Note").match(/^Interview (.+)$/)?.[1] ?? istDate(new Date(t.get(r, "Scheduled For") || Date.now()));
  // (the Note may say "Waiting for Meet…": the date then comes from the slot)
  const recording = t.get(r, "Recording").split(/\s+/)[0] ?? "";
  const res = await evaluateTranscript({
    transcript,
    candidate: name,
    round: round.round,
    date,
    track: round.round === "MR" ? SDE_MENTOR_MR : SDE_MENTOR,
    links: { transcript: docs[0] ? docUrl(docs[0]) : "", recording },
  });
  // The panel typed in the row names the interviewer (the transcript only knows the team account's label).
  const panel = t.get(r, PANEL_NAME_COL);
  if (panel) res.ev.interviewer = titleName(panel);
  const { html } = render(res.ev);
  const pdf = await printPdf(html);
  const folder = await subFolder(process.env.INTERVIEW_ROUNDS_DRIVE_FOLDER?.trim() || "Interview Round Scorecards");
  const file = await uploadFile(`${reportTitle(res.ev)}.pdf`, "application/pdf", pdf, folder);
  await shareViewOnly(file.id);
  console.log(`[interview-reports] ${round.round} ${name}: ${res.ev.final} ${res.ev.verdict} (${res.model}${res.problems.length ? `, ${res.problems.length} checker notes` : ""})`);
  return [
    set(`${round.round} Scorecard`, `https://drive.google.com/file/d/${file.id}/view`),
    set(`${round.round} Rating (/10)`, res.ev.final ?? 0),
    set(`${round.round} Verdict`, res.ev.verdict ?? ""),
    set("Meeting Status", ST.ready),
    set("Note", `Interview ${date} · ${res.model}`.slice(0, 300)),
  ];
}

/** Reports that are due, one at a time, for up to ~12 minutes per run. */
export async function interviewReportsTick(now = new Date()): Promise<void> {
  if (!sheetId()) return;
  const started = Date.now();
  for (const round of ROUNDS) {
    const t = (await readTabs([round.tab])).get(round.tab);
    if (!t) continue;
    const due: number[] = [];
    for (let r = 0; r < t.rows.length; r++) {
      if (!REPORT_DUE.has(t.get(r, "Meeting Status")) || t.get(r, `${round.round} Scorecard`)) continue;
      const nextTry = Date.parse(t.get(r, "Next Try"));
      if (Number.isFinite(nextTry) && nextTry > now.getTime()) continue;
      due.push(r);
    }
    // Three reports at a time (the model calls wait on the network; the PDFs are printed one by one).
    let next = 0;
    const worker = async () => {
      while (next < due.length && Date.now() - started < 12 * 60_000) {
        const r = due[next++];
        await reportRow(round, t, r);
      }
    };
    await Promise.all(Array.from({ length: Math.min(REPORTS_AT_ONCE, due.length) }, worker));
  }
}

const REPORTS_AT_ONCE = 3;
let pdfQueue: Promise<unknown> = Promise.resolve();
/** One Chromium print at a time (the free instance has little memory). */
function printPdf(html: string): Promise<Buffer> {
  const run = pdfQueue.then(() => htmlToPdf(html, { singlePage: false, cssPage: true }));
  pdfQueue = run.catch(() => undefined);
  return run;
}

async function reportRow(round: RoundTab, t: Table, r: number): Promise<void> {
  const eventId = t.get(r, "Event ID");
  let writes: CellWrite[];
  try {
    writes = await makeReport(round, t, r);
  } catch (err) {
    const attempts = Number(t.get(r, "Attempts")) + 1 || 1;
    const wait = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)];
    console.warn(`[interview-reports] ${round.round} row ${t.rowNo(r)} attempt ${attempts}:`, short(err));
    writes = [
      { table: t, row: r, header: "Attempts", value: attempts },
      { table: t, row: r, header: "Next Try", value: new Date(Date.now() + wait * 60_000).toISOString() },
      { table: t, row: r, header: "Meeting Status", value: ST.queued },
      { table: t, row: r, header: "Note", value: `${err instanceof ModelsBusyError ? "AI busy" : "Will retry"}: ${short(err)}`.slice(0, 300) },
    ];
  }
  // The row may have moved while the report was made: write to wherever its Event ID is now.
  const fresh = (await readTabs([round.tab])).get(round.tab)!;
  const at = eventId ? fresh.rows.findIndex((_, i) => fresh.get(i, "Event ID") === eventId) : r;
  if (at < 0) return;
  await writeCells(writes.map((x) => ({ ...x, table: fresh, row: at })));
}
