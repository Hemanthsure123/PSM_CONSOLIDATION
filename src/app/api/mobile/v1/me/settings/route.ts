import { NextResponse } from "next/server";
import { fail, readJson, withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";
import { saveSettings, settingsFor } from "@/lib/mobile/user-settings";

/**
 * GET /me/settings: this person's settings (1.19.0). ETag-aware: unchanged → 304.
 * PUT /me/settings { copyMentorNotifications: boolean }: admins switch copies of mentors' notifications on or off.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser(async (req, { user }) => {
  return cachedJson(req, await settingsFor(user));
});

export const PUT = withUser(async (req, { user }) => {
  const body = await readJson<{ copyMentorNotifications?: unknown }>(req);
  if (!body) return fail(400, "Send a JSON body.", "invalid_body");
  return NextResponse.json(await saveSettings(user, body));
});
