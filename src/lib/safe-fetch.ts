import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Fetching a link someone typed or pasted (a resume, a job description): only public web addresses,
 * every redirect checked the same way, and a size cap — so a link can't make the server read its own
 * network (cloud metadata, localhost, private ranges) or a file large enough to exhaust its memory.
 */

export class UnsafeUrlError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

/** A private, loopback, link-local or otherwise non-public address (IPv4 or IPv6). Pure. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) || // link-local, cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true;
}

const BLOCKED_HOSTS = /^(localhost|metadata(\.google\.internal)?|.*\.internal|.*\.local)$/i;

/** Throws UnsafeUrlError unless [url] is http(s) to a public host (every address it resolves to). */
export async function assertPublicUrl(url: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UnsafeUrlError("not a link");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new UnsafeUrlError("only http(s) links");
  if (u.username || u.password) throw new UnsafeUrlError("links with a user name or password aren't allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTS.test(host)) throw new UnsafeUrlError("not a public address");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new UnsafeUrlError("not a public address");
  return u;
}

export interface SafeFetchResult {
  status: number;
  headers: Headers;
  body: Buffer;
  url: string;
}

/**
 * GET [url] following at most [maxRedirects] redirects, each one checked; the body is read up to
 * [maxBytes] (larger → an error). Network / timeout errors are thrown as fetch would throw them.
 */
export async function safeFetch(url: string, opts: { timeoutMs: number; maxBytes: number; maxRedirects?: number }): Promise<SafeFetchResult> {
  const deadline = AbortSignal.timeout(opts.timeoutMs);
  let current = url;
  for (let hop = 0; hop <= (opts.maxRedirects ?? 5); hop++) {
    await assertPublicUrl(current);
    const res = await fetch(current, { signal: deadline, redirect: "manual", cache: "no-store" });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current).toString();
      await res.body?.cancel().catch(() => undefined);
      continue;
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > opts.maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error(`the file is too large (${Math.round(declared / 1048576)} MB)`), { status: 413 });
    }
    const chunks: Buffer[] = [];
    let size = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > opts.maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw Object.assign(new Error(`the file is too large (over ${Math.round(opts.maxBytes / 1048576)} MB)`), { status: 413 });
        }
        chunks.push(Buffer.from(value));
      }
    }
    return { status: res.status, headers: res.headers, body: Buffer.concat(chunks), url: current };
  }
  throw new UnsafeUrlError("too many redirects");
}
