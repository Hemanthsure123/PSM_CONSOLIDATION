import "server-only";
import { query } from "@/lib/db/client";
import { hubspotConfigured, hubspotGet } from "@/lib/hubspot/client";
import { linkOf } from "@/lib/mobile/pool/shares";

/**
 * HubSpot deals linked from the CRPs master (PSM 1.12.0; 1.16.0 facts): each requirement's Jobs
 * Pipeline deal — its JD link, Nurturing Team Remarks, Profiling & Shortlisting Remarks and the
 * Mandatory / Optional / Other Technologies Required — for Companies, its Excel export, the Domain
 * shortlisting form and the app's screening form.
 *
 * Read-only: every request goes through src/lib/hubspot/client.ts (GET only, allowed paths only; the
 * only place the token is read). One deal by id, the properties named below; at most MAX_PER_RUN per
 * sync run, and a deal is read again at most every FRESH_MS (a failed one after 6 hours).
 */

export { hubspotConfigured };

const PROPERTIES = [
  "dealname",
  "jd_link",
  "job_description_link",
  "jd_shortened_link",
  "nurturing_team_remarks",
  "profiling___shortlisting_remarks",
  "technologies_required",
  "optional_technologies_required",
  "other_technologies_required",
];
export const HUBSPOT_MAX_PER_RUN = 150;
const FRESH_MS = 12 * 3_600_000;
const RETRY_FAILED_MS = 6 * 3_600_000;
const REMARKS_MAX = 10_000;
const TECH_MAX = 60;

export interface HubspotDeal {
  dealName: string;
  jdUrl: string | null;
  /** Nurturing Team Remarks. */
  remarks: string | null;
  /** 1.16.0: Profiling & Shortlisting Remarks. */
  shortlistingRemarks: string | null;
  /** 1.16.0: Mandatory Technologies Required (HubSpot's checkbox values, in its order). */
  mandatoryTech: string[];
  /** 1.16.0: Optional Technologies Required. */
  optionalTech: string[];
  /** 1.16.0: Other Technologies Required (free text). */
  otherTech: string;
}

const cleanText = (v: string, max: number) => {
  const t = v.normalize("NFKC").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return t ? t.slice(0, max) : null;
};

/** A HubSpot multiple-checkbox value ("Python;LLM;RAG") as a clean list (no blanks, no repeats). */
export function checkboxValues(v: string): string[] {
  const out: string[] = [];
  for (const x of v.split(";").map((s) => s.normalize("NFKC").replace(/\s+/g, " ").trim()).filter(Boolean)) {
    if (!out.some((o) => o.toLowerCase() === x.toLowerCase())) out.push(x.slice(0, 80));
  }
  return out.slice(0, TECH_MAX);
}

/** The deal's facts from its properties. Pure. */
export function dealFacts(props: Record<string, unknown>): HubspotDeal {
  const text = (k: string) => (typeof props[k] === "string" ? (props[k] as string) : "");
  const jdUrl = linkOf(text("jd_link")) ?? linkOf(text("job_description_link")) ?? linkOf(text("jd_shortened_link"));
  return {
    dealName: text("dealname").slice(0, 300),
    jdUrl,
    remarks: cleanText(text("nurturing_team_remarks"), REMARKS_MAX),
    shortlistingRemarks: cleanText(text("profiling___shortlisting_remarks"), REMARKS_MAX),
    mandatoryTech: checkboxValues(text("technologies_required")),
    optionalTech: checkboxValues(text("optional_technologies_required")),
    otherTech: (cleanText(text("other_technologies_required"), 1000) ?? "").replace(/\s*\n\s*/g, ", "),
  };
}

/** Migration 025's columns exist (checked once a minute). */
const gf = globalThis as unknown as { __hubspotFacts?: { at: number; ok: boolean } };
export async function hubspotFactsReady(): Promise<boolean> {
  const hit = gf.__hubspotFacts;
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  const rows = await query<{ n: number }>(
    "select count(*)::int as n from information_schema.columns where table_schema = 'app' and table_name = 'hubspot_deals' and column_name in ('shortlisting_remarks', 'mandatory_tech', 'optional_tech', 'other_tech')",
  ).catch(() => [{ n: 0 }]);
  const ok = (rows[0]?.n ?? 0) === 4;
  gf.__hubspotFacts = { at: Date.now(), ok };
  return ok;
}

type Fetched = { ok: true; deal: HubspotDeal } | { ok: false; status: number; error: string };

/** GET one deal (read-only client). */
export async function getDeal(dealId: string): Promise<Fetched> {
  if (!/^\d{3,20}$/.test(dealId)) return { ok: false, status: 400, error: "Not a deal id." };
  const r = await hubspotGet<{ properties?: Record<string, unknown> }>(`/crm/v3/objects/deals/${dealId}?properties=${PROPERTIES.join(",")}&archived=false`);
  if (!r.ok) return r;
  if (!r.body?.properties) return { ok: false, status: r.status, error: "HubSpot sent an unreadable answer." };
  return { ok: true, deal: dealFacts(r.body.properties) };
}

/**
 * Reads the deals that are missing, more than a day old, or failed more than 6 hours ago (at most
 * HUBSPOT_MAX_PER_RUN, never-read first). Never throws; returns how many were read and failed.
 */
export async function refreshHubspotDeals(dealIds: string[]): Promise<{ read: number; failed: number; skipped: boolean }> {
  const ids = [...new Set(dealIds.filter((d) => /^\d{3,20}$/.test(d)))];
  if (!hubspotConfigured() || !ids.length) return { read: 0, failed: 0, skipped: true };
  try {
    const known = await query<{ deal_id: string; fetched_at: Date; error: string | null }>(
      "select deal_id, fetched_at, error from app.hubspot_deals where deal_id = any($1::text[])",
      [ids],
    );
    const byId = new Map(known.map((k) => [k.deal_id, k]));
    const now = Date.now();
    const due = ids
      .map((id) => ({ id, k: byId.get(id) }))
      .filter(({ k }) => !k || now - k.fetched_at.getTime() >= (k.error ? RETRY_FAILED_MS : FRESH_MS))
      .sort((a, b) => (a.k?.fetched_at.getTime() ?? 0) - (b.k?.fetched_at.getTime() ?? 0))
      .slice(0, HUBSPOT_MAX_PER_RUN);
    let read = 0;
    let failed = 0;
    const facts = await hubspotFactsReady();
    for (const { id } of due) {
      const r = await getDeal(id);
      if (r.ok) {
        read++;
        await saveDeal(id, r.deal, facts);
      } else {
        failed++;
        // A failed read keeps what was read before (a busy HubSpot doesn't blank a JD link).
        await query(
          `insert into app.hubspot_deals (deal_id, http_status, error, fetched_at) values ($1, $2, $3, now())
           on conflict (deal_id) do update set http_status = excluded.http_status, error = excluded.error, fetched_at = now()`,
          [id, r.status, r.error.slice(0, 300)],
        );
        if (r.status === 401 || r.status === 403) break; // the token is wrong: stop for this run
      }
    }
    if (read || failed) console.log(`[hubspot] deals read: ${read}, failed: ${failed} (GET only)`);
    return { read, failed, skipped: false };
  } catch (err) {
    console.warn("[hubspot] deal refresh failed:", err instanceof Error ? err.message.slice(0, 200) : err);
    return { read: 0, failed: 0, skipped: false };
  }
}

/** Stores one deal's facts (the 1.16.0 ones only once migration 025 exists). */
export async function saveDeal(id: string, d: HubspotDeal, facts: boolean): Promise<void> {
  if (facts) {
    await query(
      `insert into app.hubspot_deals (deal_id, deal_name, jd_url, remarks, shortlisting_remarks, mandatory_tech, optional_tech, other_tech, http_status, error, fetched_at)
       values ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8, 200, null, now())
       on conflict (deal_id) do update set deal_name = excluded.deal_name, jd_url = excluded.jd_url, remarks = excluded.remarks,
         shortlisting_remarks = excluded.shortlisting_remarks, mandatory_tech = excluded.mandatory_tech, optional_tech = excluded.optional_tech,
         other_tech = excluded.other_tech, http_status = 200, error = null, fetched_at = now()`,
      [id, d.dealName, d.jdUrl, d.remarks, d.shortlistingRemarks, d.mandatoryTech, d.optionalTech, d.otherTech],
    );
    return;
  }
  await query(
    `insert into app.hubspot_deals (deal_id, deal_name, jd_url, remarks, http_status, error, fetched_at) values ($1, $2, $3, $4, 200, null, now())
     on conflict (deal_id) do update set deal_name = excluded.deal_name, jd_url = excluded.jd_url, remarks = excluded.remarks,
       http_status = 200, error = null, fetched_at = now()`,
    [id, d.dealName, d.jdUrl, d.remarks],
  );
}
