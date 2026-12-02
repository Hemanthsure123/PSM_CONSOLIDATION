import { NextResponse } from "next/server";
import { hubspotConfigured } from "@/lib/hubspot/client";
import { hubspotForCompany } from "@/lib/hubspot/requirements";
import { withUser } from "@/lib/mobile/http";
import { loadTask } from "@/lib/mobile/tasks";

/**
 * GET /tasks/{taskId}/hubspot (1.16.0): what HubSpot says the task's company needs — the recent CRPs
 * requirements of that company with a HubSpot deal, newest first, each with the Nurturing Team
 * Remarks, the Profiling & Shortlisting Remarks and the Mandatory / Optional / Other Technologies
 * Required. Offered in the screening form; using them is the mentor's choice. Read-only (GET to
 * HubSpot only, never the token).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser<{ taskId: string }>(async (_req, { user }, { taskId }) => {
  const ctx = await loadTask(user, taskId);
  const requirements = await hubspotForCompany(ctx.task.company);
  return NextResponse.json({ configured: hubspotConfigured(), requirements }, { headers: { "Cache-Control": "no-store" } });
});
