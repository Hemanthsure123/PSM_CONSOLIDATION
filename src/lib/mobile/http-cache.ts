import { createHash } from "node:crypto";

/**
 * HTTP revalidation for the mobile API's GET answers (docs/mobile-api.yaml, "Caching").
 *
 * Every answer built here carries an ETag; a request whose If-None-Match names it gets
 * 304 Not Modified with no body, so an unchanged list costs a few bytes instead of the whole JSON.
 * Use it inside withUser(): the access token and the roster are checked first, so a 304 is never
 * given to someone who may not see the answer. The ETag is per answer (what this caller was sent),
 * so nothing is shared between people.
 *
 *  - Answers with candidates' names, phones or emails: "Cache-Control: private, no-store". The
 *    phone must not write them to disk; it may keep them in memory and still revalidate with
 *    If-None-Match.
 *  - Everything else: "Cache-Control: private, no-cache" (a phone may store it, never a shared cache,
 *    and asks the server before reusing it).
 *
 * Pure (no database, no "server-only"), so scripts/perf-selftest.ts tests it directly.
 */

export const CACHE_PRIVATE_NO_STORE = "private, no-store";
export const CACHE_PRIVATE_REVALIDATE = "private, no-cache";

/** For answers that aren't built here but carry candidate data (files, PATCH / POST results). */
export const NO_STORE_HEADERS = { "Cache-Control": CACHE_PRIVATE_NO_STORE } as const;

/** A strong ETag for these exact bytes: sha-256, 32 hex characters, quoted. */
export function strongEtag(text: string): string {
  return `"${createHash("sha256").update(text).digest("hex").slice(0, 32)}"`;
}

/** If-None-Match against [etag] (RFC 9110 weak comparison: W/ is ignored; "*" or a list may be sent). */
export function etagMatches(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const want = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((part) => {
    const t = part.trim();
    return t === "*" || t.replace(/^W\//, "") === want;
  });
}

export interface CachedJsonOptions {
  /** Candidate names / phones / emails in the body: private, no-store (else private, no-cache). */
  pii?: boolean;
  /**
   * An ETag the caller already computed (e.g. over the list without its read time, so a re-read that
   * changed nothing still answers 304). Default: a strong ETag of the JSON sent.
   */
  etag?: string;
  status?: number;
  headers?: Record<string, string>;
}

/**
 * The mobile API's default: an answer that didn't choose its own Cache-Control gets "private, no-store"
 * (withUser / publicRoute call this on every answer). Signed-in answers are per person and many name
 * candidates; sign-in answers carry tokens. Only routes built with cachedJson opt into revalidation.
 * A Response whose headers can't be changed (Response.redirect, a fetched one) is copied.
 */
export function withDefaultNoStore(res: Response): Response {
  if (res.headers.has("cache-control")) return res;
  try {
    res.headers.set("Cache-Control", CACHE_PRIVATE_NO_STORE);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", CACHE_PRIVATE_NO_STORE);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

/** The JSON answer, or 304 when the caller already has it. Only GET / HEAD ever answer 304. */
export function cachedJson(req: Request, body: unknown, opts: CachedJsonOptions = {}): Response {
  const text = JSON.stringify(body);
  const etag = opts.etag ?? strongEtag(text);
  const headers: Record<string, string> = {
    ...(opts.headers ?? {}),
    ETag: etag,
    "Cache-Control": opts.pii ? CACHE_PRIVATE_NO_STORE : CACHE_PRIVATE_REVALIDATE,
  };
  const status = opts.status ?? 200;
  const safe = req.method === "GET" || req.method === "HEAD";
  if (safe && status === 200 && etagMatches(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(text, { status, headers: { ...headers, "Content-Type": "application/json" } });
}
