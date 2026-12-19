/**
 * One-time (and safe to re-run) setup of the interview-rounds sheet:
 *   INTERVIEW_ROUNDS_SHEET_ID=<id> npx tsx scripts/interview-rounds-setup.ts
 * Creates the "Assessment Cleared", "TR-1 Cleared" and "TR-2 Cleared" tabs when missing, adds any
 * missing header, and puts a dropdown on the tracker's empty "Assessment Result" column. The server
 * runs the same setup on its first tick, so this is only to see the tabs before a deploy.
 */
import "./server-only-shim";
try { process.loadEnvFile(".env.local") } catch {}
(async () => {
  if (!process.env.INTERVIEW_ROUNDS_SHEET_ID) throw new Error("Set INTERVIEW_ROUNDS_SHEET_ID");
  const { ensureSetup } = await import("@/lib/interview-rounds/setup");
  console.log(await ensureSetup());
})().catch((e) => { console.error("ERR", e instanceof Error ? e.message : e); process.exit(1); });
