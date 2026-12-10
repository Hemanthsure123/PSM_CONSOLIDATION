import "server-only";
import { NextResponse } from "next/server";
import { databaseConfigured, describeDbError } from "@/lib/db/client";
import { env } from "@/lib/env";
import { withDefaultNoStore } from "@/lib/mobile/http-cache";
import { type AccessClaims, verifyAccessToken } from "@/lib/mobile/jwt";
import type { RosterUser } from "@/lib/mobile/roster";
import { TeamAccountError } from "@/lib/team/google";

/** Every error the app sees: a sentence for the user and a machine code (docs/mobile-api.yaml). */
export function fail(status: number, error: string, code?: string, headers?: HeadersInit): NextResponse {
  return NextResponse.json(code ? { error, code } : { error }, { status, headers });
}

export interface MobileRequestContext {
  user: RosterUser;
  claims: AccessClaims;
}

type Handler<P> = (req: Request, ctx: MobileRequestContext, params: P) => Promise<Response>;

/**
 * Wraps a route: checks the Bearer access token, loads the user from the roster (an account
 * removed or deactivated since sign-in is refused at once), and turns thrown errors into the
 * contract's error shape without leaking internals.
 */
/** Requests slower than this are logged (with failures), so slow screens can be traced. */
const SLOW_MS = 8_000;

/** "[api] POST /api/mobile/v1/preps/contacts 200 9.4s" for failures and slow answers only. */
function logRequest(req: Request, status: number, startedAt: number): void {
  const ms = Date.now() - startedAt;
  if (status < 500 && ms < SLOW_MS) return;
  let path = "";
  try {
    path = new URL(req.url).pathname;
  } catch {
    path = "?";
  }
  console.warn(`[api] ${req.method} ${path} ${status} ${(ms / 1000).toFixed(1)}s`);
}

export function withUser<P = Record<string, string>>(handler: Handler<P>, opts: { admin?: boolean } = {}) {
  const inner = withUserInner(handler, opts);
  return async (req: Request, route: { params: P | Promise<P> }): Promise<Response> => {
    const startedAt = Date.now();
    const res = await inner(req, route);
    logRequest(req, res.status, startedAt);
    // private, no-store unless the route chose otherwise (cachedJson): never cached on disk or shared.
    return withDefaultNoStore(res);
  };
}

function withUserInner<P = Record<string, string>>(handler: Handler<P>, opts: { admin?: boolean } = {}) {
  return async (req: Request, route: { params: P | Promise<P> }): Promise<Response> => {
    if (!databaseConfigured()) return fail(503, "The server's database isn't configured.", "db_unavailable");
    const header = req.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const claims = token ? verifyAccessToken(token, env.mobile.jwtSecret) : null;
    if (!claims) return fail(401, "Your session ended. Sign in again.", "unauthorized");
    try {
      const user = await signedInUser(claims.sub);
      if (!user || !user.active) return fail(401, "Your access was removed. Ask your admin.", "not_on_roster");
      if (opts.admin && user.role !== "admin") return fail(403, "Only admins can do this.", "admin_only");
      return await handler(req, { user, claims }, await route.params);
    } catch (err) {
      return serverError(err);
    }
  };
}

/**
 * The roster person a request's access token names, from the roster cache (roster.ts: one read a
 * minute, dropped at once when this server edits the roster) instead of a query per request. A
 * person removed or deactivated in the app is refused at once; a change made by hand in SQL shows
 * within the cache's minute. Same fields as before (linked sign-in accounts are left out).
 * Imported when first used: roster.ts imports UserError from this file.
 */
async function signedInUser(email: string): Promise<RosterUser | null> {
  const { listRoster } = await import("@/lib/mobile/roster");
  const found = (await listRoster()).find((u) => u.email === email);
  if (!found) return null;
  const { signInEmails: _linked, ...user } = found;
  return user;
}

/** For the routes that run before sign-in. */
export function publicRoute<P = Record<string, string>>(handler: (req: Request, params: P) => Promise<Response>) {
  return async (req: Request, route: { params: P | Promise<P> }): Promise<Response> => {
    if (!databaseConfigured()) return withDefaultNoStore(fail(503, "The server's database isn't configured.", "db_unavailable"));
    try {
      // Sign-in answers carry tokens: private, no-store (RFC 6749 5.1) unless the route chose otherwise.
      return withDefaultNoStore(await handler(req, await route.params));
    } catch (err) {
      return withDefaultNoStore(serverError(err));
    }
  };
}

export class UserError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

function serverError(err: unknown): Response {
  if (err instanceof UserError) return fail(err.status, err.message, err.code);
  // The team Google account isn't connected / was revoked: a sentence the app shows as is.
  if (err instanceof TeamAccountError) return fail(503, err.message, err.code === "broken" ? "team_reconnect" : err.code === "not_configured" ? "team_not_configured" : "team_not_connected");
  const message = err instanceof Error ? err.message : String(err);
  console.error("[mobile] request failed:", message.slice(0, 300));
  if (/database|ECONN|timeout|pool|terminat/i.test(message)) return fail(503, describeDbError(err), "db_unavailable");
  if (/quota|rate|429|503|ETIMEDOUT/i.test(message)) return fail(503, "Google Sheets is busy. Try again in a minute.", "sheets_unavailable");
  return fail(500, "Something went wrong on the server. Try again.", "server_error");
}

export async function readJson<T>(req: Request): Promise<T | null> {
  return (await req.json().catch(() => null)) as T | null;
}
