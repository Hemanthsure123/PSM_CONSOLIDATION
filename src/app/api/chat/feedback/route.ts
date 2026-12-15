import { recordFeedback } from "@/lib/chat/stats";
import { logFeedback } from "@/lib/chat/log";

/** 👍 / 👎 on one answer (by the id in its "done" event): in memory, and in chat.messages once migration 031 is applied. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; value?: unknown };
  const id = String(body.id ?? "").slice(0, 64);
  const value = body.value === "up" || body.value === "down" ? body.value : null;
  if (!id || !value) return Response.json({ error: "id and value (up | down) are required" }, { status: 400 });
  const kept = await logFeedback(id, value); // chat.messages (migration 031), so 👎 answers can be reviewed later
  return Response.json({ ok: recordFeedback(id, value) || kept });
}
