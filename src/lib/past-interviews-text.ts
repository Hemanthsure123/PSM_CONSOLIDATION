/**
 * A candidate's past company interviews, as the Domain shortlisting CSV's "Past Interview Details"
 * column (pure, client-safe; tested in scripts/domain-batches-selftest.ts). The rows come from
 * /api/domain/past-interviews (src/lib/past-interviews.ts): the company sheets we shared the
 * candidate on (app.company_shares, round by round) and the HubSpot application stages
 * (app.hubspot_applications, read-only copy).
 */

export interface PastRound {
  name: string;
  value: string;
}

export interface PastInterview {
  company: string;
  role: string;
  /** The company's rounds in order, e.g. Screening Round · Selected, TR Round 1 · Rejected. */
  rounds: PastRound[];
  /** selected / rejected / in_process / no_show / closed / unknown (company sheets), or the HubSpot stage. */
  outcome: string;
  /** YYYY-MM-DD: when we first saw the share / the application. */
  at: string;
  source: "company sheet" | "HubSpot";
}

/** "p:<10-digit phone>" / "u:<user id>": the keys the lookup answers under. */
export function personKeys(phone: string | undefined, userId: string | undefined): string[] {
  const d = String(phone ?? "").replace(/\D/g, "");
  const ten = d.length === 12 && d.startsWith("91") ? d.slice(2) : d.length === 11 && d.startsWith("0") ? d.slice(1) : d;
  const uid = String(userId ?? "").trim().toLowerCase();
  return [...(/^\d{10}$/.test(ten) ? [`p:${ten}`] : []), ...(uid && /^[a-z0-9_-]{1,64}$/.test(uid) ? [`u:${uid}`] : [])];
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** One person's interviews from every key they were found under: newest first, one per company + role. */
export function mergeInterviews(lists: (PastInterview[] | undefined)[]): PastInterview[] {
  const seen = new Map<string, PastInterview>();
  for (const list of lists) {
    for (const p of list ?? []) {
      const key = `${squash(p.company)}|${squash(p.role)}`;
      const had = seen.get(key);
      // The company sheet has the rounds; HubSpot only the stage — keep the richer one.
      if (!had || (had.source === "HubSpot" && p.source === "company sheet") || (had.source === p.source && p.rounds.length > had.rounds.length)) {
        seen.set(key, p);
      }
    }
  }
  return [...seen.values()].sort((a, b) => b.at.localeCompare(a.at));
}

const OUTCOME_LABEL: Record<string, string> = {
  selected: "Selected",
  rejected: "Rejected",
  in_process: "In process",
  no_show: "No-show",
  closed: "Requirement closed",
};

/** "Calix — Business Analyst (2026-11-12): Screening Round Selected → TR Round 1 Rejected". */
export function interviewLine(p: PastInterview): string {
  const head = `${p.company || "Unknown company"}${p.role ? ` — ${p.role}` : ""}${p.at ? ` (${p.at})` : ""}`;
  const rounds = p.rounds.filter((r) => r.value.trim()).map((r) => `${r.name.trim()} ${r.value.trim()}`.trim());
  const outcome = OUTCOME_LABEL[p.outcome] ?? "";
  const body = rounds.length ? rounds.join(" → ") : outcome || "Shared, no result yet";
  // The final outcome is only added when the rounds don't already end on it.
  const lastRound = rounds[rounds.length - 1]?.toLowerCase() ?? "";
  const tail = rounds.length && outcome && !lastRound.includes(outcome.split(" ")[0].toLowerCase()) ? ` [${outcome}]` : "";
  return `${head}: ${body}${tail}${p.source === "HubSpot" ? " (HubSpot)" : ""}`;
}

/** The CSV cell: newest first, at most [max] lines, then "+N more". "" when there are none. */
export function interviewsText(list: PastInterview[], max = 8): string {
  if (!list.length) return "";
  const lines = list.slice(0, max).map(interviewLine);
  if (list.length > max) lines.push(`+${list.length - max} more`);
  return lines.join("\n");
}

/** "3 companies · last: Calix TR Round 1 Rejected" — the results table's short form. */
export function interviewsShort(list: PastInterview[]): string {
  if (!list.length) return "";
  const last = list[0];
  const lastRound = [...last.rounds].reverse().find((r) => r.value.trim());
  const what = lastRound ? `${lastRound.name} ${lastRound.value}` : OUTCOME_LABEL[last.outcome] ?? last.outcome;
  return `${list.length} compan${list.length === 1 ? "y" : "ies"} · last: ${last.company} ${what}`.trim();
}
