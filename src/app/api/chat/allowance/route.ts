import { FREE_ANSWER_MODELS } from "@/lib/chat/answer";
import { askedToday } from "@/lib/chat/log";
import { allowance } from "@/lib/chat/stats";
import { geminiKeysReady } from "@/lib/gemini-keys";
import { loadChatSpend } from "@/lib/llm/usage";

/** "Ask the pool": the small "messages left today" line under the question box. Shared by the whole team, like the cap. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const [asked] = await Promise.all([askedToday(), loadChatSpend()]);
  return Response.json({ asked, ...allowance(geminiKeysReady(FREE_ANSWER_MODELS)) }, { headers: { "Cache-Control": "no-store" } });
}
