import "server-only";

/**
 * Round-robin pool of GitHub personal access tokens.
 *
 * Tokens come from .env.local (all optional, de-duplicated, placeholders ignored):
 *   GITHUB_TOKENS        comma / newline separated list
 *   GITHUB_TOKEN, GITHUB_TOKEN_1 … GITHUB_TOKEN_20
 *   GITHUB_PAT_TOKEN, GITHUB_PAT_TOKEN_1 … GITHUB_PAT_TOKEN_20
 *
 * Every call to nextGithubToken() moves the cursor, so consecutive requests use
 * consecutive tokens and the hourly limit (5,000 REST / token) is spread evenly.
 * After each response, noteGithubResponse() parks a token that GitHub refused:
 *  - 401              → parked for 6 hours (expired or revoked token)
 *  - rate limit hit   → parked until x-ratelimit-reset (or Retry-After / 60 s)
 *  - nearly exhausted → parked until reset once fewer than LOW_WATER calls remain
 * A parked token is skipped while any other token is usable. State lives on
 * globalThis so it survives across server actions in one process.
 */

const DEAD_PARK_MS = 6 * 60 * 60 * 1000;
const DEFAULT_PARK_MS = 60_000;
const LOW_WATER = 25;
const MAX_INDEXED = 20;

interface PoolToken {
  token: string;
  parkedUntil: number;
  reason: string;
  remaining: number | null;
  resetAt: number | null;
}

interface Pool {
  signature: string;
  tokens: PoolToken[];
  cursor: number;
}

const g = globalThis as unknown as { __githubTokenPool?: Pool };

function isReal(t: string): boolean {
  return Boolean(t) && !/^(ghp|github_pat)_REPLACE/i.test(t) && !/^your[_-]/i.test(t);
}

/** Every configured token, in a stable order (GITHUB_TOKEN first). */
export function githubTokens(): string[] {
  const e = process.env;
  const raw: string[] = [];
  raw.push(e.GITHUB_TOKEN ?? "");
  for (const k of ["GITHUB_TOKENS"]) raw.push(...(e[k] ?? "").split(/[\s,]+/));
  for (const base of ["GITHUB_TOKEN", "GITHUB_PAT_TOKEN"]) {
    raw.push(e[base] ?? "");
    for (let i = 1; i <= MAX_INDEXED; i++) raw.push(e[`${base}_${i}`] ?? "");
  }
  return [...new Set(raw.map((t) => t.trim()).filter(isReal))];
}

function pool(): Pool {
  const tokens = githubTokens();
  const signature = tokens.join("|");
  if (!g.__githubTokenPool || g.__githubTokenPool.signature !== signature) {
    g.__githubTokenPool = {
      signature,
      tokens: tokens.map((token) => ({ token, parkedUntil: 0, reason: "", remaining: null, resetAt: null })),
      cursor: 0,
    };
  }
  return g.__githubTokenPool;
}

/** Number of configured tokens. */
export function githubTokenCount(): number {
  return pool().tokens.length;
}

/**
 * The next token in round-robin order, skipping parked ones. When every token is
 * parked it returns the one that frees up first (callers then see GitHub's own
 * rate-limit answer). Null only when no token is configured.
 */
export function nextGithubToken(): string | null {
  const p = pool();
  if (p.tokens.length === 0) return null;
  const now = Date.now();
  for (let i = 0; i < p.tokens.length; i++) {
    const t = p.tokens[(p.cursor + i) % p.tokens.length];
    if (t.parkedUntil <= now) {
      p.cursor = (p.cursor + i + 1) % p.tokens.length;
      return t.token;
    }
  }
  const soonest = [...p.tokens].sort((a, b) => a.parkedUntil - b.parkedUntil)[0];
  return soonest.token;
}

/** True when another token than `token` is usable right now (worth one retry). */
export function hasOtherGithubToken(token: string): boolean {
  const now = Date.now();
  return pool().tokens.some((t) => t.token !== token && t.parkedUntil <= now);
}

/** Park a token until `untilMs` (epoch ms). */
export function parkGithubToken(token: string, untilMs: number, reason: string): void {
  const t = pool().tokens.find((x) => x.token === token);
  if (!t) return;
  t.parkedUntil = Math.max(t.parkedUntil, untilMs);
  t.reason = reason;
}

/**
 * Record what GitHub said about a token. Returns true when the response was a
 * rate-limit / auth refusal (the caller may retry once with nextGithubToken()).
 */
export function noteGithubResponse(token: string, res: Response): boolean {
  const t = pool().tokens.find((x) => x.token === token);
  const remaining = Number(res.headers.get("x-ratelimit-remaining"));
  const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
  if (t) {
    if (Number.isFinite(remaining)) t.remaining = remaining;
    if (Number.isFinite(reset) && reset > 0) t.resetAt = reset;
  }
  if (res.status === 401) {
    parkGithubToken(token, Date.now() + DEAD_PARK_MS, "401 bad credentials");
    return true;
  }
  const retryAfter = Number(res.headers.get("retry-after")) * 1000;
  const limited = res.status === 429 || (res.status === 403 && (remaining === 0 || Number.isFinite(retryAfter) && retryAfter > 0));
  if (limited) {
    const until = Number.isFinite(reset) && reset > Date.now() ? reset : Date.now() + (retryAfter > 0 ? retryAfter : DEFAULT_PARK_MS);
    parkGithubToken(token, until, `rate limited (HTTP ${res.status})`);
    return true;
  }
  if (Number.isFinite(remaining) && remaining < LOW_WATER && Number.isFinite(reset) && reset > Date.now() && githubTokenCount() > 1) {
    parkGithubToken(token, reset, `only ${remaining} calls left this hour`);
  }
  return false;
}

/** Status of every token (no secrets): for the status page and logs. */
export function githubTokenStatus(): { index: number; parked: boolean; reason: string; remaining: number | null; resetAt: string | null }[] {
  const now = Date.now();
  return pool().tokens.map((t, index) => ({
    index: index + 1,
    parked: t.parkedUntil > now,
    reason: t.parkedUntil > now ? t.reason : "",
    remaining: t.remaining,
    resetAt: t.resetAt ? new Date(t.resetAt).toISOString() : null,
  }));
}
