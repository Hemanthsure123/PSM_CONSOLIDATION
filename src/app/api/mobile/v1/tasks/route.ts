import { syncAssignments } from "@/lib/mobile/assignments";
import { withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";
import { listTasks, type TaskScope } from "@/lib/mobile/tasks";

/**
 * GET /tasks?scope=mine|team|unassigned: the rows in the coordination sheet whose Mentor is me,
 * everyone's (leads/admins), or the rows nobody has taken yet (anyone signed in). ETag-aware: an
 * unchanged list answers 304. Each refresh also runs one pass of the assignment/reminder sync in
 * the background.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser(async (req, { user }) => {
  const url = new URL(req.url);
  const asked = url.searchParams.get("scope");
  const scope: TaskScope = asked === "team" || asked === "unassigned" ? asked : "mine";
  const { tasks, syncedAt, etag, snapshot } = await listTasks(user, scope, url.searchParams.get("fresh") === "1");
  void syncAssignments(snapshot).catch((err) => console.warn("[mobile] sync after refresh failed:", err instanceof Error ? err.message : err));
  // The ETag covers the tasks, not syncedAt: a re-read that changed nothing still answers 304.
  return cachedJson(req, { tasks, syncedAt }, { etag });
});
