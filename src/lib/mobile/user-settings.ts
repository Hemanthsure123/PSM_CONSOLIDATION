import "server-only";
import { query } from "@/lib/db/client";
import { UserError } from "@/lib/mobile/http";
import type { RosterUser } from "@/lib/mobile/roster";

/**
 * Per-person settings (PSM 1.19.0, migration 028). Today one: an admin's copies of every notification a
 * mentor gets. Before the migration the table doesn't exist: reads say "off" and saving is refused with
 * a clear message, so code deployed first keeps working.
 */

export interface UserSettings {
  /** Admins only: a copy of every notification a mentor (member or lead) gets. */
  copyMentorNotifications: boolean;
  /** Whether this person may change copyMentorNotifications (admins). */
  canCopyMentorNotifications: boolean;
}

const g = globalThis as unknown as { __copySubscribers?: { at: number; emails: Promise<Set<string>> } };
const TTL_MS = 60_000;

/** Postgres "undefined table" (migration 028 not applied yet). */
const missingTable = (err: unknown) => (err as { code?: string } | null)?.code === "42P01";

/** Roster emails with copies switched on. Cached a minute; an empty set when the table doesn't exist yet. */
export async function copySubscribers(): Promise<Set<string>> {
  const hit = g.__copySubscribers;
  if (hit && Date.now() - hit.at < TTL_MS) return hit.emails;
  const entry = {
    at: Date.now(),
    emails: query<{ user_email: string }>("select user_email from app.user_settings where copy_mentor_notifications")
      .then((rows) => new Set(rows.map((r) => r.user_email.trim().toLowerCase())))
      .catch((err) => {
        if (!missingTable(err)) console.warn("[settings] copy subscribers not read:", err instanceof Error ? err.message.slice(0, 160) : err);
        return new Set<string>();
      }),
  };
  g.__copySubscribers = entry;
  return entry.emails;
}

export async function settingsFor(user: RosterUser): Promise<UserSettings> {
  const admin = user.role === "admin";
  if (!admin) return { copyMentorNotifications: false, canCopyMentorNotifications: false };
  const subs = await copySubscribers();
  return { copyMentorNotifications: subs.has(user.email.toLowerCase()), canCopyMentorNotifications: true };
}

export async function saveSettings(user: RosterUser, input: { copyMentorNotifications?: unknown }): Promise<UserSettings> {
  if (typeof input.copyMentorNotifications !== "boolean") throw new UserError(400, "Send copyMentorNotifications as true or false.", "invalid_body");
  if (user.role !== "admin") throw new UserError(403, "Only admins get copies of mentors' notifications.", "admin_only");
  try {
    await query(
      `insert into app.user_settings (user_email, copy_mentor_notifications, updated_at, updated_by) values ($1, $2, now(), $1)
       on conflict (user_email) do update set copy_mentor_notifications = excluded.copy_mentor_notifications, updated_at = now(), updated_by = excluded.updated_by`,
      [user.email, input.copyMentorNotifications],
    );
  } catch (err) {
    if (missingTable(err)) throw new UserError(503, "This setting arrives with the next server update. Try again later.", "not_ready");
    throw err;
  }
  g.__copySubscribers = undefined;
  return settingsFor(user);
}
