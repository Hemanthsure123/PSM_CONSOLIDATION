import { withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";
import { loadTask, taskDetail } from "@/lib/mobile/tasks";

/** GET /tasks/{taskId}: everything the task screen shows. A task nobody has taken is visible to everyone. ETag-aware: unchanged → 304. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser<{ taskId: string }>(async (req, { user }, { taskId }) => {
  const ctx = await loadTask(user, taskId, true, { unassigned: true });
  return cachedJson(req, await taskDetail(ctx, user));
});
