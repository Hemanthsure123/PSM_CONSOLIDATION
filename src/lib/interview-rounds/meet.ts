import "server-only";
import { createHash } from "node:crypto";
import { google, type calendar_v3 } from "googleapis";
import { enableArtifacts, meetFetch } from "@/lib/team/meetings";
import { withTeam } from "@/lib/team/google";

/**
 * Calendar events and Meet files for the interview rounds, all as the team account
 * (mockinterviews2): the event goes on its primary calendar with the candidate (and panel) as
 * guests — Google emails them the invite — and the Meet is open to anyone with the link, with auto
 * recording and auto transcript on. Event ids are derived from the sheet row, so a retry can never
 * make a second meeting for the same candidate and round.
 */

export interface Guest {
  email: string;
  name?: string;
}

export interface CreatedInterview {
  eventId: string;
  meetUrl: string;
  recordingOn: boolean;
  open: boolean;
}

/** A Calendar event id (base32hex: 0-9 a-v) from the sheet, tab and candidate. */
export function eventIdFor(seed: string): string {
  return `ir${createHash("sha1").update(seed).digest("hex").slice(0, 30)}`;
}

export const meetCodeOf = (url: string) => url.match(/meet\.google\.com\/([a-z]{3,4}-[a-z]{4}-[a-z]{3,4})/i)?.[1] ?? null;

const cal = (auth: Parameters<Parameters<typeof withTeam>[0]>[0]) => google.calendar({ version: "v3", auth });

export async function createInterview(o: {
  seed: string;
  title: string;
  description: string;
  start: Date;
  end: Date;
  guests: Guest[];
}): Promise<CreatedInterview> {
  return withTeam(async (auth) => {
    const c = cal(auth);
    const body = (id: string): calendar_v3.Schema$Event => ({
      id,
      summary: o.title,
      description: o.description,
      start: { dateTime: o.start.toISOString(), timeZone: "Asia/Kolkata" },
      end: { dateTime: o.end.toISOString(), timeZone: "Asia/Kolkata" },
      attendees: o.guests.map((g) => ({ email: g.email, displayName: g.name || undefined })),
      guestsCanInviteOthers: false,
      guestsCanSeeOtherGuests: true,
      conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: "hangoutsMeet" } } },
      reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 10 }] },
    });
    let id = eventIdFor(o.seed);
    let event: calendar_v3.Schema$Event | null = null;
    try {
      event = (await c.events.insert({ calendarId: "primary", conferenceDataVersion: 1, sendUpdates: "all", requestBody: body(id) })).data;
    } catch (err) {
      if (!/already exists|duplicate|409/i.test(String(err))) throw err;
      const old = (await c.events.get({ calendarId: "primary", eventId: id })).data;
      if (old.status !== "cancelled" && (old.hangoutLink || old.conferenceData)) event = old;
      else {
        // The earlier event was deleted: a fresh id for the new one.
        id = eventIdFor(`${o.seed}|${Date.now()}`);
        event = (await c.events.insert({ calendarId: "primary", conferenceDataVersion: 1, sendUpdates: "all", requestBody: body(id) })).data;
      }
    }
    for (let i = 0; i < 6 && !event.hangoutLink && event.conferenceData?.createRequest?.status?.statusCode === "pending"; i++) {
      await new Promise((r) => setTimeout(r, 800));
      event = (await c.events.get({ calendarId: "primary", eventId: event.id! })).data;
    }
    const meetUrl = event.hangoutLink ?? event.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri ?? "";
    const code = event.conferenceData?.conferenceId ?? meetCodeOf(meetUrl);
    if (!meetUrl || !code) throw new Error("Google didn't create a Meet link yet");
    const art = await enableArtifacts(auth, code, true, { open: true });
    return { eventId: event.id!, meetUrl, recordingOn: art.on, open: Boolean(art.open) };
  });
}

/** Moves the event (same event, same Meet link); Google tells the guests. */
export async function moveInterview(eventId: string, start: Date, end: Date): Promise<void> {
  await withTeam((auth) =>
    cal(auth).events.patch({
      calendarId: "primary",
      eventId,
      sendUpdates: "all",
      requestBody: { start: { dateTime: start.toISOString(), timeZone: "Asia/Kolkata" }, end: { dateTime: end.toISOString(), timeZone: "Asia/Kolkata" } },
    }),
  );
}

/** Replaces the guest list (a corrected email, a new panel member); Google tells the guests. */
export async function setGuests(eventId: string, guests: Guest[]): Promise<void> {
  await withTeam((auth) =>
    cal(auth).events.patch({
      calendarId: "primary",
      eventId,
      sendUpdates: "all",
      requestBody: { attendees: guests.map((g) => ({ email: g.email, displayName: g.name || undefined })) },
    }),
  );
}

interface ConferenceRecord {
  name: string;
  startTime?: string;
  endTime?: string;
}
interface Artifact {
  name: string;
  state?: string;
  driveDestination?: { file?: string; exportUri?: string };
  docsDestination?: { document?: string; exportUri?: string };
}

export type MeetState =
  | { kind: "none" }
  | { kind: "live" }
  | { kind: "pending"; endedAt: Date }
  | { kind: "no_transcript"; endedAt: Date; recordingFiles: string[] }
  | { kind: "ready"; startedAt: Date; endedAt: Date; transcriptDocs: string[]; recordingFiles: string[]; recordingPending: boolean };

/** Where the meeting is: nobody joined yet, in progress, files being made, or the transcript is ready. */
export async function meetState(meetCode: string): Promise<MeetState> {
  return withTeam(async (auth) => {
    const space = (await meetFetch<{ name: string }>(auth, `spaces/${encodeURIComponent(meetCode)}`)).name;
    const list = await meetFetch<{ conferenceRecords?: ConferenceRecord[] }>(auth, `conferenceRecords?filter=${encodeURIComponent(`space.name="${space}"`)}`);
    const records = (list.conferenceRecords ?? []).filter((c) => c.startTime).sort((a, b) => Date.parse(a.startTime!) - Date.parse(b.startTime!));
    if (!records.length) return { kind: "none" };
    if (records.some((c) => !c.endTime)) return { kind: "live" };
    const recordings: Artifact[] = [];
    const transcripts: Artifact[] = [];
    for (const c of records) {
      recordings.push(...((await meetFetch<{ recordings?: Artifact[] }>(auth, `${c.name}/recordings`)).recordings ?? []));
      transcripts.push(...((await meetFetch<{ transcripts?: Artifact[] }>(auth, `${c.name}/transcripts`)).transcripts ?? []));
    }
    const endedAt = new Date(Math.max(...records.map((c) => Date.parse(c.endTime!))));
    const recordingFiles = recordings.filter((a) => a.state === "FILE_GENERATED" && a.driveDestination?.file).map((a) => a.driveDestination!.file!);
    if (!transcripts.length) return { kind: "no_transcript", endedAt, recordingFiles };
    if (transcripts.some((a) => a.state !== "FILE_GENERATED")) return { kind: "pending", endedAt };
    return {
      kind: "ready",
      startedAt: new Date(records[0].startTime!),
      endedAt,
      transcriptDocs: transcripts.filter((a) => a.docsDestination?.document).map((a) => a.docsDestination!.document!),
      recordingFiles,
      recordingPending: recordings.some((a) => a.state !== "FILE_GENERATED"),
    };
  });
}

/**
 * The files Meet attaches to the calendar event once a call is over: "Notes by Gemini" / transcript
 * docs (the transcript is a tab of the notes doc) and recordings. Read through Calendar, because the
 * Meet API's conference records are only visible for spaces the app made itself (meetings.space.created),
 * and these spaces are made by Calendar.
 */
export async function eventArtifacts(eventId: string): Promise<{ docs: string[]; recordings: string[] }> {
  return withTeam(async (auth) => {
    const ev = (await cal(auth).events.get({ calendarId: "primary", eventId, fields: "attachments" })).data;
    const docs: string[] = [];
    const recordings: string[] = [];
    for (const a of ev.attachments ?? []) {
      const id = a.fileId || idFromUrl(a.fileUrl ?? "");
      if (!id) continue;
      const title = a.title ?? "";
      if (a.mimeType === "application/vnd.google-apps.document" || /Notes by Gemini|- Transcript/i.test(title)) {
        if (!docs.includes(id)) docs.push(id);
      } else if ((a.mimeType ?? "").startsWith("video/") || /- Recording( \d+)?$/i.test(title)) {
        if (!recordings.includes(id)) recordings.push(id);
      }
    }
    return { docs, recordings };
  });
}

export const docUrl = (id: string) => `https://docs.google.com/document/d/${id}/edit`;
export const fileUrl = (id: string) => `https://drive.google.com/file/d/${id}/view`;
export const idFromUrl = (url: string) => url.match(/\/d\/([\w-]{20,})/)?.[1] ?? null;
