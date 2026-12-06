import "server-only";
import { databaseConfigured, query } from "@/lib/db/client";
import { personKeys, type PastInterview, type PastRound } from "@/lib/past-interviews-text";

/**
 * Past company interviews for a batch of people, by phone and user id (read-only):
 *  - app.company_shares: every company sheet we shared the person on, with the company's rounds
 *    (Screening Round, TR Round 1, …) and the outcome the shares sync derived (migration 020);
 *  - app.hubspot_applications: the application's stage in HubSpot when it moved past "Applied"
 *    (e.g. "Resume Screening Round Rejected"), named by the job's CRP row or HubSpot deal (022/025).
 * HubSpot rows carry only a user id, so phones are turned into user ids through placement.candidates.
 * A table that isn't there yet is skipped; the answer says whether anything could be read.
 */

const MAX_PER_PERSON = 20;

interface ShareRow {
  phone: string | null;
  uid: string | null;
  company: string | null;
  role: string | null;
  rounds: unknown;
  outcome: string | null;
  at: string | null;
}

interface HubspotRow {
  uid: string;
  stage: string;
  company: string | null;
  role: string | null;
  deal_name: string | null;
  at: string | null;
}

const rounds = (v: unknown): PastRound[] =>
  Array.isArray(v)
    ? v
        .map((r) => ({ name: String((r as { name?: unknown })?.name ?? "").trim(), value: String((r as { value?: unknown })?.value ?? "").trim() }))
        .filter((r) => r.name || r.value)
        .slice(0, 12)
    : [];

/** "CreditNirvana - Technology Intern ( AI ) - JD 1" → company + role when the CRP row is missing. */
function fromDealName(name: string): { company: string; role: string } {
  const parts = name.split(/\s+-\s+/).map((s) => s.trim()).filter(Boolean);
  return { company: parts[0] ?? name, role: parts.slice(1).filter((p) => !/^jd\s*-?\s*\d+$/i.test(p)).join(" - ") };
}

const tableMissing = (err: unknown) => /does not exist|relation .* not found/i.test(err instanceof Error ? err.message : String(err));

export async function pastInterviewsFor(
  people: { phone?: string; userId?: string }[],
): Promise<{ configured: boolean; interviews: Record<string, PastInterview[]>; sources: string[] }> {
  if (!databaseConfigured()) return { configured: false, interviews: {}, sources: [] };
  const phones = new Set<string>();
  const uids = new Set<string>();
  for (const p of people) {
    for (const k of personKeys(p.phone, p.userId)) (k.startsWith("p:") ? phones : uids).add(k.slice(2));
  }
  const out: Record<string, PastInterview[]> = {};
  const sources: string[] = [];
  const add = (keys: string[], item: PastInterview) => {
    for (const k of keys) {
      const list = (out[k] ??= []);
      if (list.length < MAX_PER_PERSON) list.push(item);
    }
  };
  if (!phones.size && !uids.size) return { configured: true, interviews: out, sources };

  try {
    const shares = await query<ShareRow>(
      `select phone, lower(uid) as uid, company, role, rounds, outcome, to_char(first_seen_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as at
         from app.company_shares
        where phone = any($1::text[]) or lower(uid) = any($2::text[])
        order by first_seen_at desc`,
      [[...phones], [...uids]],
    );
    sources.push("company sheets");
    for (const s of shares) {
      const keys = [
        ...(s.phone && phones.has(s.phone) ? [`p:${s.phone}`] : []),
        ...(s.uid && uids.has(s.uid) ? [`u:${s.uid}`] : []),
      ];
      add(keys, {
        company: (s.company ?? "").trim(),
        role: (s.role ?? "").trim(),
        rounds: rounds(s.rounds),
        outcome: (s.outcome ?? "").trim(),
        at: s.at ?? "",
        source: "company sheet",
      });
    }
  } catch (err) {
    if (!tableMissing(err)) throw err;
  }

  try {
    // Phones → user ids, so HubSpot's uid-only rows are found for people the sheet lists by phone.
    const phoneOf = new Map<string, string>();
    if (phones.size) {
      const ids = await query<{ phone: string; uid: string }>(
        `select phone, lower(user_id) as uid from placement.candidates where phone = any($1::text[]) and user_id is not null`,
        [[...phones]],
      );
      for (const r of ids) phoneOf.set(r.uid, r.phone);
    }
    const all = new Set([...uids, ...phoneOf.keys()]);
    if (all.size) {
      const apps = await query<HubspotRow>(
        `select lower(ha.uid) as uid, ha.stage, cr.company, cr.role, d.deal_name,
                to_char(coalesce(ha.applied_at, ha.first_seen_at) at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as at
           from app.hubspot_applications ha
           left join app.hubspot_deals d on d.deal_id = ha.job_deal_id
           left join lateral (select company, role from app.crp_requirements c where c.job_id = ha.job_id limit 1) cr on true
          where lower(ha.uid) = any($1::text[]) and ha.stage is not null and ha.stage !~* '^\\s*applied\\s*$'
          order by coalesce(ha.applied_at, ha.first_seen_at) desc`,
        [[...all]],
      );
      sources.push("HubSpot");
      for (const a of apps) {
        const named = a.company ? { company: a.company.trim(), role: (a.role ?? "").trim() } : fromDealName(a.deal_name ?? "");
        const keys = [...(uids.has(a.uid) ? [`u:${a.uid}`] : []), ...(phoneOf.has(a.uid) ? [`p:${phoneOf.get(a.uid)}`] : [])];
        add(keys, { ...named, rounds: [{ name: "", value: a.stage.trim() }], outcome: a.stage.trim(), at: a.at ?? "", source: "HubSpot" });
      }
    }
  } catch (err) {
    if (!tableMissing(err)) throw err;
  }
  return { configured: true, interviews: out, sources };
}
