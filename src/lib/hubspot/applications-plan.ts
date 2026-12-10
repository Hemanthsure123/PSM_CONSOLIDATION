import { dayOf } from "@/lib/mobile/preps/parse";
import { parseCrpMonth } from "@/lib/mobile/pool/shares";

/**
 * Which HubSpot job deals the hourly applications run lists, and in what order (PSM 1.20.0). Pure:
 * the I/O is in applications.ts; tested in scripts/hubspot-applications-selftest.ts.
 *
 * Since 1.20.0 HubSpot is the only source of application facts in the app (actively applying, a
 * candidate's applications, who applied, the funnel's Applied stage), so every requirement with a deal
 * is listed at least once, this CRP month's first:
 *  - "month": this CRP month's requirements, whatever their status: again every hour;
 *  - "open": open requirements listed in the last 75 days (the 1.17.0 scope): every hour;
 *  - "previous": last CRP month's other requirements: once a day (results still come in);
 *  - "history": every other requirement: once (a closed drive's applications don't change), so a
 *    candidate's older applications are there too. A deal whose listing failed is tried again daily.
 * Never-listed deals first within a tier, then the oldest listing.
 */

export type DealTier = "month" | "open" | "previous" | "history";
const TIER_ORDER: DealTier[] = ["month", "open", "previous", "history"];

export const HOURLY_MS = 50 * 60_000; // a little under the hour, so an hourly run always finds them due
export const DAILY_MS = 24 * 3_600_000;
const OPEN_WINDOW_MS = 75 * DAILY_MS;

export interface PlanRequirement {
  dealId: string | null;
  crpMonth: string;
  crpYear: number | null;
  finalStatus: string;
  stage: string;
  /** coalesce(first_listed_at, listed_at). */
  listedAt: Date | null;
}

export interface PlanScan {
  lastScannedAt: Date | null;
  error: string | null;
}

export interface PlannedDeal {
  dealId: string;
  tier: DealTier;
  lastScannedAt: Date | null;
}

const DEAL_RE = /^\d{3,20}$/;

/** The CRPs master's open test, as the 1.17.0 run had it. */
export const requirementOpen = (r: Pick<PlanRequirement, "finalStatus" | "stage">) =>
  ["", "Process in Progress"].includes((r.finalStatus ?? "").trim()) && !["Requirement Closed", "Hold"].includes((r.stage ?? "").trim());

/** This CRP month (IST) and the one before, as { year, month (0-based) }. */
export function crpMonths(now: number): { current: { year: number; month: number }; previous: { year: number; month: number } } {
  const day = dayOf(now);
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7)) - 1;
  return { current: { year, month }, previous: month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 } };
}

/** Whether a requirement's CRP month is [ym]. */
export function inCrpMonth(r: Pick<PlanRequirement, "crpMonth" | "crpYear">, ym: { year: number; month: number }): boolean {
  const m = parseCrpMonth(r.crpMonth ?? "");
  return m !== null && m.month === ym.month && (m.year ?? r.crpYear) === ym.year;
}

/** The deal's tier: the most urgent of its requirements'. */
export function tierOf(r: PlanRequirement, now: number): DealTier {
  const { current, previous } = crpMonths(now);
  if (inCrpMonth(r, current)) return "month";
  if (requirementOpen(r) && r.listedAt && now - r.listedAt.getTime() < OPEN_WINDOW_MS) return "open";
  if (inCrpMonth(r, previous)) return "previous";
  return "history";
}

/** Whether a deal of [tier] is due for another listing. */
export function dealDue(tier: DealTier, scan: PlanScan | undefined, now: number): boolean {
  if (!scan?.lastScannedAt) return true;
  const age = now - scan.lastScannedAt.getTime();
  if (scan.error) return age >= (tier === "month" || tier === "open" ? HOURLY_MS : DAILY_MS);
  if (tier === "month" || tier === "open") return age >= HOURLY_MS;
  if (tier === "previous") return age >= DAILY_MS;
  return false; // history: listed once
}

/** The deals to list this run, most urgent first, at most [limit]. */
export function planJobScans(reqs: PlanRequirement[], scans: Map<string, PlanScan>, now: number, limit: number): PlannedDeal[] {
  const tierByDeal = new Map<string, DealTier>();
  for (const r of reqs) {
    const d = (r.dealId ?? "").trim();
    if (!DEAL_RE.test(d)) continue;
    const t = tierOf(r, now);
    const cur = tierByDeal.get(d);
    if (!cur || TIER_ORDER.indexOf(t) < TIER_ORDER.indexOf(cur)) tierByDeal.set(d, t);
  }
  const due: PlannedDeal[] = [];
  for (const [dealId, tier] of tierByDeal) {
    const scan = scans.get(dealId);
    if (dealDue(tier, scan, now)) due.push({ dealId, tier, lastScannedAt: scan?.lastScannedAt ?? null });
  }
  due.sort(
    (a, b) =>
      TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) ||
      Number(a.lastScannedAt !== null) - Number(b.lastScannedAt !== null) ||
      (a.lastScannedAt?.getTime() ?? 0) - (b.lastScannedAt?.getTime() ?? 0) ||
      a.dealId.localeCompare(b.dealId),
  );
  return due.slice(0, Math.max(0, limit));
}

/** The deals whose unread applications are read first and whose Academy applications' stages are kept fresh: every tier but history. */
export function hotDeals(reqs: PlanRequirement[], now: number): string[] {
  const out = new Set<string>();
  for (const r of reqs) {
    const d = (r.dealId ?? "").trim();
    if (DEAL_RE.test(d) && tierOf(r, now) !== "history") out.add(d);
  }
  return [...out];
}

/** Rows in chunks of [size] (one database statement per chunk). */
export function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += Math.max(1, size)) out.push(list.slice(i, i + Math.max(1, size)));
  return out;
}

/** A user id / phone / email → the pool uid it matches (uid first, then phone, then email); null when none. */
export function matchPoolCandidate(
  p: { userId: string | null; phone: string | null; email: string | null },
  pool: { byUid: Map<string, string>; byPhone: Map<string, string>; byEmail: Map<string, string> },
): { uid: string; by: "uid" | "phone" | "email" } | null {
  const userId = (p.userId ?? "").trim().toLowerCase();
  if (userId && pool.byUid.has(userId)) return { uid: pool.byUid.get(userId)!, by: "uid" };
  const phone = phoneDigits(p.phone);
  if (phone.length === 10 && pool.byPhone.has(phone)) return { uid: pool.byPhone.get(phone)!, by: "phone" };
  const email = (p.email ?? "").trim().toLowerCase();
  if (email && pool.byEmail.has(email)) return { uid: pool.byEmail.get(email)!, by: "email" };
  return null;
}

/** A phone's 10 digits (country code / leading 0 dropped). */
export const phoneDigits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
