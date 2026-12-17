import type { CallUsage, RunUsage } from "@/lib/llm/run-usage";
import { phoneKey, uidKey } from "@/lib/pool/mentor-label";
import type { DomainCandidateOutcome } from "@/lib/types";

/**
 * The screening ledger's rows (automation.screening_runs / screening_results, migration 027), built
 * from a ranked run. Pure and client-safe: the browser builds the run's description, the server
 * (src/lib/screening-ledger.ts) writes it. Only phone / uid identify a person — never a name, resume
 * text or link.
 */

/** What the run was for and how it was set up — sent with the report request. */
export interface LedgerRun {
  /** Unique per run (web: a random id made when the run starts; automation: "job:<job id>"). */
  runKey: string;
  source: "web" | "automation";
  automationJobId?: string | null;
  company: string;
  role: string;
  /** The platform job id ("" = unknown). */
  jobId: string;
  /** The CRPs requirement picked in "From HubSpot" (24 hex), when one was. */
  requirementKey?: string | null;
  companySheetId?: string | null;
  /** The candidates' sheet id and tabs, or the automation's source title. */
  sourceRef: string;
  runName: string;
  batchNo?: number | null;
  domain: string;
  mandatory: string;
  /** Gates and toggles (shape changes per release). */
  settings: Record<string, unknown>;
  topN?: number | null;
  remarks?: string;
  companyLearning?: string;
  /** Who ran it ("web" when nobody said). */
  runBy: string;
  startedAt: string;
  runMs: number;
  /** The whole run's model usage (every request incl. GitHub / project review); null = add up the rows. */
  usage?: RunUsage | null;
}

/** A row the run read but couldn't rank (not a resume, failed, left out as already sent). */
export interface LedgerUnscored {
  id: string;
  phone?: string;
  userId?: string;
  status: "failed" | "invalid" | "skipped" | "duplicate";
  reason: string;
}

/** How recording a run went (returned with the report). */
export interface LedgerStatus {
  recorded: boolean;
  runId?: string;
  /** The ledger tables aren't there yet (migration 027 not applied). */
  notReady?: boolean;
  error?: string;
}

/** Everything the report request carries for the ledger (serialisable: a server action argument). */
export interface LedgerInput {
  run: LedgerRun;
  /** Per candidate id: that row's model usage (screening + GitHub + review requests). */
  usageById?: Record<string, CallUsage>;
  unscored?: LedgerUnscored[];
}

export interface LedgerResultRow {
  candidate_key: string;
  phone: string | null;
  uid: string | null;
  internal_tier: number | null;
  internal_label: string | null;
  status: "screened" | "failed" | "invalid" | "skipped" | "duplicate";
  priority_group: number | null;
  rank: number | null;
  rank_score: number | null;
  domain_score: number | null;
  raw_domain_score: number | null;
  github_score: number | null;
  meets_mandatory: boolean | null;
  has_domain_experience: boolean | null;
  shortlisted: boolean;
  excluded_reason: string;
  scored_by: string;
  llm_calls: number;
  llm_failures: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  input_cost_usd: number;
  output_cost_usd: number;
  screen_ms: number;
  detail: Record<string, unknown> | null;
}

const clip = (s: unknown, max: number): string => String(s ?? "").slice(0, max);
const int = (n: unknown, lo = 0, hi = 2_147_483_647): number => {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
};
const score100 = (n: unknown): number | null => (Number.isFinite(Number(n)) ? int(n, 0, 100) : null);
const usd = (n: unknown): number => {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 1e6) / 1e6 : 0;
};

/** A run key the ledger accepts: 8–80 characters of letters, digits and - _ : . */
export function ledgerKeyOk(key: unknown): key is string {
  return typeof key === "string" && /^[A-Za-z0-9_:.-]{8,80}$/.test(key);
}

function usageCols(u: CallUsage | null | undefined) {
  return {
    llm_calls: int(u?.calls),
    llm_failures: int(u?.failures),
    input_tokens: int(u?.inputTokens),
    cached_tokens: int(u?.cachedTokens),
    output_tokens: int(u?.outputTokens),
    thinking_tokens: int(u?.thinkingTokens),
    input_cost_usd: usd(u?.inputCostUsd),
    output_cost_usd: usd(u?.outputCostUsd),
    screen_ms: int(u?.ms),
  };
}

/** One ledger row per ranked candidate, then one per unscored row (ids already present are skipped). */
export function ledgerRows(outcomes: DomainCandidateOutcome[], input: Pick<LedgerInput, "usageById" | "unscored">): LedgerResultRow[] {
  const seen = new Set<string>();
  const rows: LedgerResultRow[] = [];
  for (const c of outcomes) {
    const key = clip(c.id, 120);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const tier = c.internal && c.internal.tier >= 1 && c.internal.tier <= 4 ? c.internal.tier : null;
    const sources = [...new Set((c.domainProofs ?? []).map((p) => p.source))];
    const detail: Record<string, unknown> = {};
    if (sources.length) detail.proofSources = sources;
    if (c.domainCapped) detail.capped = clip(c.domainCapped, 200);
    if (c.mandatoryOverruled?.length) detail.mandatoryOverruled = c.mandatoryOverruled.slice(0, 10).map((t) => clip(t, 60));
    if (c.secondOpinion) detail.secondOpinion = { scoredBy: clip(c.secondOpinion.scoredBy, 80), domainScore: score100(c.secondOpinion.domainScore), agrees: c.secondOpinion.agrees };
    if (c.githubIdentity === "mismatch") detail.githubMismatch = true;
    if (c.rescoredFrom) detail.rescoredFrom = clip(c.rescoredFrom, 80);
    // Recall evals (2026-12-15): which must-haves were missing, integrity findings, and the second reading.
    if (c.mandatoryTotal) {
      detail.mustHaves = {
        total: int(c.mandatoryTotal),
        missing: (c.mandatoryMissing ?? []).slice(0, 15).map((t) => clip(t, 60)),
        listed: (c.mandatoryListed ?? []).slice(0, 15).map((t) => clip(t, 60)),
      };
    }
    if (c.injection) detail.injection = true;
    // Flags only, never the résumé's words (the ledger keeps no résumé text).
    if (c.integrityFlags?.length) detail.keywordDump = c.integrityFlags.some((t) => t.startsWith("Hidden keyword dump"));
    if (c.recallPass) {
      detail.recallPass = {
        trigger: clip(c.recallPass.trigger, 120),
        first: score100(c.recallPass.first),
        second: c.recallPass.second < 0 ? null : score100(c.recallPass.second),
        scoredBy: clip(c.recallPass.scoredBy, 80),
        adopted: c.recallPass.adopted,
      };
    }
    rows.push({
      candidate_key: key,
      phone: phoneKey(c.phone),
      uid: uidKey(c.userId),
      internal_tier: tier,
      internal_label: tier && c.internal ? clip(c.internal.label, 80) || null : null,
      status: "screened",
      priority_group: c.priority && c.priority >= 1 && c.priority <= 3 ? c.priority : null,
      rank: c.rank > 0 ? int(c.rank, 1) : null,
      rank_score: Number.isFinite(Number(c.rankScore)) ? Math.round(Number(c.rankScore) * 100) / 100 : null,
      domain_score: score100(c.domainScore),
      raw_domain_score: c.rawDomainScore === undefined ? null : score100(c.rawDomainScore),
      github_score: c.githubStatus === "checked" ? score100(c.githubScore) : null,
      meets_mandatory: Boolean(c.meetsMandatory),
      has_domain_experience: Boolean(c.hasDomainExperience),
      shortlisted: Boolean(c.shortlisted) && c.rank > 0,
      excluded_reason: clip(c.outcomeReason, 300),
      scored_by: clip(c.scoredBy, 120),
      ...usageCols(input.usageById?.[c.id]),
      detail: Object.keys(detail).length ? detail : null,
    });
  }
  for (const u of input.unscored ?? []) {
    const key = clip(u.id, 120);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push({
      candidate_key: key,
      phone: phoneKey(u.phone),
      uid: uidKey(u.userId),
      internal_tier: null,
      internal_label: null,
      status: u.status,
      priority_group: null,
      rank: null,
      rank_score: null,
      domain_score: null,
      raw_domain_score: null,
      github_score: null,
      meets_mandatory: null,
      has_domain_experience: null,
      shortlisted: false,
      excluded_reason: clip(u.reason, 300),
      scored_by: "",
      ...usageCols(input.usageById?.[u.id]),
      detail: null,
    });
  }
  return rows;
}

/** The run's totals: the run-level usage when the browser measured it, else the rows added up. */
export function ledgerTotals(rows: LedgerResultRow[], usage?: RunUsage | null) {
  const sum = (k: keyof LedgerResultRow) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  const u = usage ?? null;
  return {
    candidates_total: rows.length,
    screened: rows.filter((r) => r.status === "screened").length,
    failed: rows.filter((r) => r.status === "failed").length,
    meets_mandatory: rows.filter((r) => r.meets_mandatory === true).length,
    shortlisted: rows.filter((r) => r.shortlisted).length,
    llm_calls: u ? int(u.calls) : sum("llm_calls"),
    llm_failures: u ? int(u.failures) : sum("llm_failures"),
    input_tokens: u ? int(u.inputTokens, 0, Number.MAX_SAFE_INTEGER) : sum("input_tokens"),
    cached_tokens: u ? int(u.cachedTokens, 0, Number.MAX_SAFE_INTEGER) : sum("cached_tokens"),
    output_tokens: u ? int(u.outputTokens, 0, Number.MAX_SAFE_INTEGER) : sum("output_tokens"),
    thinking_tokens: u ? int(u.thinkingTokens, 0, Number.MAX_SAFE_INTEGER) : sum("thinking_tokens"),
    input_cost_usd: u ? usd(u.inputCostUsd) : usd(sum("input_cost_usd")),
    output_cost_usd: u ? usd(u.outputCostUsd) : usd(sum("output_cost_usd")),
  };
}
