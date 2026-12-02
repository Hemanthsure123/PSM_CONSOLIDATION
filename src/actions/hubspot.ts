"use server";

import { hubspotConfigured } from "@/lib/hubspot/client";
import { hubspotRequirement, hubspotRequirementList, type HubspotRequirementDto } from "@/lib/hubspot/requirements";
import type { ActionResult } from "@/lib/types";

/**
 * The website's "From HubSpot" panel (Domain shortlisting, 1.16.0): pick a recent CRPs requirement
 * and see what HubSpot says it needs. Read-only: the server reads HubSpot with GET only and never
 * sends the token to the browser — these actions return only the requirement's facts.
 */

export async function listHubspotRequirements(q = ""): Promise<ActionResult<{ configured: boolean; items: { key: string; company: string; role: string; crpMonth: string | null }[] }>> {
  try {
    return { ok: true, data: { configured: hubspotConfigured(), items: await hubspotRequirementList(String(q).slice(0, 80)) } };
  } catch (err) {
    console.error("[hubspot] list failed:", err instanceof Error ? err.message.slice(0, 200) : err);
    return { ok: false, error: "The requirements couldn't be read right now. Try again." };
  }
}

export async function getHubspotRequirement(key: string): Promise<ActionResult<HubspotRequirementDto>> {
  try {
    const r = await hubspotRequirement(String(key));
    if (!r) return { ok: false, error: "This requirement has no HubSpot deal in the CRPs sheet." };
    return { ok: true, data: r };
  } catch (err) {
    console.error("[hubspot] requirement failed:", err instanceof Error ? err.message.slice(0, 200) : err);
    return { ok: false, error: "HubSpot couldn't be read right now. Try again." };
  }
}
