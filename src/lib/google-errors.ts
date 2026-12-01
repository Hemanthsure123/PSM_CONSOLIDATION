import { privateKeyProblem } from "@/lib/private-key";

/**
 * A Google Sheets / Drive failure in words a mentor can act on. Shared by the sheet readers (Load
 * tabs, Academy bucketing). The sharing message names the service account to share with; a key
 * that can't be read says so instead of OpenSSL's "DECODER routines::unsupported".
 */
export function describeGoogleError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const account = (process.env.GCP_SERVICE_ACCOUNT_CLIENT_EMAIL ?? "").replace(/^["']|["']$/g, "").trim();
  if (/DECODER routines|PEM|asn1|private key|unsupported key|bad base64|error:1E08010C/i.test(message)) {
    const problem = privateKeyProblem(process.env.GCP_SERVICE_ACCOUNT_PRIVATE_KEY);
    return `The server can't sign in to Google: ${problem || "its service-account key can't be read"} Restart the app after fixing .env.local.`;
  }
  if (/permission|forbidden|403|does not have access|caller does not/i.test(message)) {
    return account
      ? `The service account can't open this sheet. Share the Google Sheet with ${account} (Viewer access) and try again.`
      : "The service account can't open this sheet. Share the Google Sheet with the service-account email (Viewer access) and try again.";
  }
  if (/not found|404|unable to parse range/i.test(message)) return "Sheet or tab not found — check the link and that the tab still exists.";
  if (/invalid_grant|invalid.?jwt|account not found/i.test(message)) {
    return "Google authentication failed: the service-account key was revoked or doesn't match GCP_SERVICE_ACCOUNT_CLIENT_EMAIL. Check both in .env.local.";
  }
  if (/premature close|econnreset|socket hang up|fetch failed|timeout/i.test(message)) {
    return "A temporary network glitch occurred while connecting to Google. Please try again in a few moments.";
  }
  return `Could not read the sheet: ${message}`;
}
