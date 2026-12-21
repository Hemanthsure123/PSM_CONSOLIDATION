/**
 * One pass of the résumé refinement loop by hand (the server runs it every 10 minutes):
 *   npx tsx scripts/resume-loop-pass.ts            — sheets only (no documents)
 *   npx tsx scripts/resume-loop-pass.ts --docs     — with documents (needs the team account)
 * Needs RESUME_LOOP_SHEET_ID (and RESUME_LOOP_TRACKER_ID, RESUME_LOOP_DOCS_FOLDER_ID) in the environment.
 */
import "./server-only-shim";
try { process.loadEnvFile(".env.local") } catch {}
(async () => {
  const { resumeLoopPass } = await import("@/lib/resume-loop/pass");
  const r = await resumeLoopPass({ docs: process.argv.includes("--docs"), log: (s) => console.log("·", s) });
  console.log(JSON.stringify(r, null, 2));
  process.exit(0);
})().catch((e) => { console.error("ERR", e instanceof Error ? e.message : e); process.exit(1); });
