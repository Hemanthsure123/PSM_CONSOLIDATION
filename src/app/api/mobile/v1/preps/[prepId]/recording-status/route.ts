import { NextResponse } from "next/server";
import { fail, withUser } from "@/lib/mobile/http";
import { setRecordingStatus } from "@/lib/team/recording-requests";

/**
 * POST /preps/{prepId}/recording-status (1.17.0): { state: "not_recorded", reason, note? } stops the
 * prep's recording reminders and records why; { state: "missing" } undoes it. A submitted recording
 * always wins. Answers the prep's PrepRecording.
 */
export const dynamic = "force-dynamic";

export const POST = withUser<{ prepId: string }>(async (req, { user }, { prepId }) => {
  if (!/^[0-9a-f]{24}$/.test(prepId)) return fail(404, "This prep doesn't exist.", "not_found");
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return fail(400, "Send JSON.", "invalid_body");
  return NextResponse.json(await setRecordingStatus(user, prepId, body), { headers: { "Cache-Control": "no-store" } });
});
