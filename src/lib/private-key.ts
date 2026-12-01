import { createPrivateKey } from "node:crypto";

/**
 * The Google service-account private key as the Google SDK needs it (a PEM with real line breaks),
 * from however it was pasted into .env.local or a host's settings. Copies of .env.local passed
 * around the team (chat apps, editors, other terminals) mangle the key in a few typical ways, and
 * any of them made every Google call fail with "error:1E08010C:DECODER routines::unsupported":
 *  - "\n" written as text (the usual single-line form), or doubled to "\\n" by a second escaping;
 *  - real line breaks, Windows line breaks, or the line breaks turned into spaces;
 *  - wrapping quotes, one or more layers, or stray quotes and spaces around it;
 *  - the whole JSON key file pasted in, or the key base64-encoded.
 * The key's base64 body has no spaces, quotes or backslashes, so the PEM is rebuilt from it: the
 * same key comes out whichever way it was pasted. Pure (no I/O), tested in scripts/private-key-selftest.ts.
 */

const PEM = /-----BEGIN ((?:RSA |EC |ENCRYPTED )?PRIVATE KEY)-----([\s\S]*?)-----END \1-----/;
const BS = String.fromCharCode(92);

/** The text with every escaped line break ("\n", "\\n", "\r\n" as text) made a real one. */
function unescapeBreaks(s: string): string {
  let out = s;
  // Doubled escapes first, so "\\n" never leaves a stray backslash or a letter n behind.
  for (const seq of [`${BS}${BS}r${BS}${BS}n`, `${BS}${BS}n`, `${BS}r${BS}n`, `${BS}n`]) out = out.split(seq).join("\n");
  return out.replace(/\r\n?/g, "\n");
}

function stripQuotes(s: string): string {
  let k = s.trim();
  while (k.length > 1 && /^["'`]/.test(k) && /["'`]$/.test(k)) k = k.slice(1, -1).trim();
  return k;
}

export function normalizePrivateKey(raw: string | undefined | null): string {
  let k = stripQuotes(String(raw ?? ""));
  if (!k) return "";
  // The whole JSON key file (or a quoted copy of it).
  if (k.startsWith("{")) {
    try {
      const parsed = JSON.parse(k) as { private_key?: unknown };
      if (typeof parsed.private_key === "string") k = parsed.private_key;
    } catch {
      /* not JSON after all: read as a key */
    }
  }
  k = unescapeBreaks(stripQuotes(k));
  // A base64-encoded PEM (no markers in sight, only base64 characters).
  if (!k.includes("-----BEGIN") && /^[A-Za-z0-9+/=\s]+$/.test(k)) {
    const decoded = Buffer.from(k.replace(/\s+/g, ""), "base64").toString("utf8");
    if (decoded.includes("-----BEGIN")) k = unescapeBreaks(decoded);
  }
  const m = k.match(PEM);
  if (!m) return k;
  const body = m[2].replace(/[^A-Za-z0-9+/=]/g, "");
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${m[1]}-----\n${lines.join("\n")}\n-----END ${m[1]}-----\n`;
}

/** Why the key can't be used, in words for the team ("" when it loads). */
export function privateKeyProblem(raw: string | undefined | null): string {
  const key = normalizePrivateKey(raw);
  if (!key) return "GCP_SERVICE_ACCOUNT_PRIVATE_KEY is empty.";
  if (!PEM.test(key)) return "GCP_SERVICE_ACCOUNT_PRIVATE_KEY isn't a private key (no BEGIN / END PRIVATE KEY lines).";
  try {
    createPrivateKey(key);
    return "";
  } catch (err) {
    return `GCP_SERVICE_ACCOUNT_PRIVATE_KEY can't be read (${err instanceof Error ? err.message : String(err)}): part of it was lost when it was copied. Copy "private_key" again from the service account's JSON key file.`;
  }
}
