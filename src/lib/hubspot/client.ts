import "server-only";

/**
 * The ONLY module that reads HUBSPOT_API_KEY or talks to HubSpot. HubSpot belongs to another team,
 * so this is strictly read-only by construction:
 *  - one function, [hubspotGet], and it can only send GET (there is no method parameter);
 *  - only to https://api.hubapi.com, and only to the read paths in ALLOWED (a deal by id, a deal's
 *    associated deals, a deal pipeline's stages); anything else throws before a request is made;
 *  - the token is sent only in the Authorization header of those requests. It is never logged,
 *    never returned, never put in an error message (any echo of it is masked), and never reaches
 *    the browser or the app: this file is server-only, the variable has no NEXT_PUBLIC_ prefix, and
 *    scripts/hubspot-selftest.ts fails if HUBSPOT_API_KEY is read anywhere else in the code.
 * Calls are paced (MAX_PER_SECOND across the process) and retried on 429 / 5xx; HubSpot's daily
 * quota is shared with the team's production integrations.
 */

const HOST = "api.hubapi.com";
const MAX_PER_SECOND = 4;
const TIMEOUT_MS = 10_000;

/** The read paths this server may call (query strings are checked separately). */
const ALLOWED: RegExp[] = [
  /^\/crm\/v3\/objects\/deals\/\d{3,20}$/,
  /^\/crm\/v4\/objects\/deals\/\d{3,20}\/associations\/deals$/,
  // 1.17.0: one deal pipeline (its stage names), so an application's stage reads as words.
  /^\/crm\/v3\/pipelines\/deals\/\d{3,20}$/,
];
/** Query parameters a read may carry. */
const ALLOWED_QUERY = new Set(["properties", "archived", "limit", "after", "associations"]);

export class HubspotRequestRefused extends Error {}

export const hubspotConfigured = () => Boolean(token());

function token(): string {
  return (process.env.HUBSPOT_API_KEY ?? "").trim().replace(/^["']|["']$/g, "");
}

/** Throws unless [url] is one of the allowed reads. Exported for the self-test. */
export function assertReadOnlyUrl(url: URL): void {
  if (url.protocol !== "https:" || url.host !== HOST) throw new HubspotRequestRefused(`HubSpot: only https://${HOST} is allowed.`);
  if (!ALLOWED.some((re) => re.test(url.pathname))) throw new HubspotRequestRefused(`HubSpot: ${url.pathname} is not an allowed read.`);
  for (const k of url.searchParams.keys()) if (!ALLOWED_QUERY.has(k)) throw new HubspotRequestRefused(`HubSpot: query parameter "${k}" is not allowed.`);
  if (url.username || url.password) throw new HubspotRequestRefused("HubSpot: credentials in the URL are not allowed.");
}

/** Removes the token from any text (an error body could echo a header). */
export function maskToken(text: string): string {
  const t = token();
  return t.length >= 8 ? text.split(t).join("***") : text;
}

const g = globalThis as unknown as { __hubspotNext?: number };

async function pace(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, g.__hubspotNext ?? 0);
  g.__hubspotNext = at + 1000 / MAX_PER_SECOND;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

export type HubspotResult<T> = { ok: true; status: number; body: T } | { ok: false; status: number; error: string };

/** One read-only GET to HubSpot, paced and retried. Never throws for HTTP failures; throws HubspotRequestRefused for a disallowed URL. */
export async function hubspotGet<T = unknown>(pathAndQuery: string): Promise<HubspotResult<T>> {
  const url = new URL(pathAndQuery, `https://${HOST}`);
  assertReadOnlyUrl(url);
  const t = token();
  if (!t) return { ok: false, status: 0, error: "HubSpot isn't connected on this server." };
  const method = "GET" as const;
  for (let attempt = 0; attempt < 3; attempt++) {
    await pace();
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${t}`, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
        redirect: "error",
      });
    } catch (err) {
      if (attempt < 2) continue;
      return { ok: false, status: 0, error: `HubSpot didn't answer (${err instanceof Error ? err.name : "error"}).` };
    }
    if (res.status === 429 || res.status >= 500) {
      if (attempt < 2) {
        const after = Number(res.headers.get("retry-after"));
        await new Promise((r) => setTimeout(r, Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 2_000 * (attempt + 1)));
        continue;
      }
      return { ok: false, status: res.status, error: `HubSpot is busy (${res.status}).` };
    }
    if (res.status === 404) return { ok: false, status: 404, error: "Not in HubSpot (deleted or merged)." };
    if (res.status === 401 || res.status === 403) return { ok: false, status: res.status, error: "HubSpot refused the token." };
    if (!res.ok) return { ok: false, status: res.status, error: maskToken(`HubSpot answered ${res.status}.`) };
    const body = (await res.json().catch(() => null)) as T | null;
    if (body === null) return { ok: false, status: res.status, error: "HubSpot sent an unreadable answer." };
    return { ok: true, status: res.status, body };
  }
  return { ok: false, status: 0, error: "HubSpot didn't answer." };
}
