/**
 * Which AI keys a test script may use. Tests run on the FREE Gemini keys (then Mistral) unless `--paid` is given, so a
 * test can't spend the paid key's daily limit by accident (the user's rule, 2026-12-14; on 2026-12-13 tests used up all
 * of it and the chat answered "AI busy"). `--paid` costs real money: only with the user's approval for that one run.
 *
 *   import { loadTestEnv } from "./test-keys";
 *   const PAID = loadTestEnv();     // before anything from src/ is imported
 *
 * Every paid call checks GEMINI_PAID_DAILY_USD first (src/lib/gemini-keys.ts paidAllowed), and 0 switches the paid key off.
 * The paid keys stay configured, so they are still kept out of the free pool.
 */
export function loadTestEnv(): boolean {
  try {
    process.loadEnvFile(".env.local");
  } catch {
    /* keys from the shell */
  }
  const at = process.argv.indexOf("--paid");
  const paid = at >= 0;
  // taken out, so scripts that read their arguments by position don't trip over it
  if (paid) {
    process.argv.splice(at, 1);
    // .env.local keeps the paid key off on this computer: this one run gets the normal limit back
    if (!(Number(process.env.GEMINI_PAID_DAILY_USD) > 0)) process.env.GEMINI_PAID_DAILY_USD = "8";
    process.env.CHAT_PAID_KEY = "on";
    delete process.env.GEMINI_PAID_FEATURES;
  }
  else process.env.GEMINI_PAID_DAILY_USD = "0";
  console.error(paid ? "AI keys: PAID key first (--paid): this run costs money." : "AI keys: free only.");
  return paid;
}
