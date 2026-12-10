import { NextResponse } from "next/server";
import { fail, withUser } from "@/lib/mobile/http";
import { NO_STORE_HEADERS } from "@/lib/mobile/http-cache";
import { jobWithTask } from "@/lib/mobile/jobs";
import { listRoster, matchMentor } from "@/lib/mobile/roster";
import { jobShortlist } from "@/lib/mobile/shortlist";
import { canSee } from "@/lib/mobile/tasks";

/**
 * GET /jobs/{jobId}/shortlist (1.15.0): the delivered shortlist as the sheet has it — shortlisted
 * candidates by rank, then the others with why they weren't shortlisted. Same access as the job.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser<{ jobId: string }>(async (_req, { user }, { jobId }) => {
  const found = await jobWithTask(jobId);
  if (!found) return fail(404, "This screening no longer exists.", "not_found");
  const assignee = found.task?.mentor ? matchMentor(found.task.mentor, await listRoster()) : null;
  if (!canSee(user, assignee)) return fail(404, "This screening isn't one of yours.", "not_found");
  return NextResponse.json(await jobShortlist(found.job), { headers: NO_STORE_HEADERS });
});
