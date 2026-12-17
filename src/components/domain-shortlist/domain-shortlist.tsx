"use client";

import * as React from "react";
import {
  BarChart3,
  Briefcase,
  FileSearch,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FileX,
  GitCommitHorizontal,
  Github,
  LayoutTemplate,
  ListOrdered,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  ShieldCheck,
  Square,
  Table2,
  Target,
  Trophy,
  Users,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Panel } from "@/components/ui/panel";
import { Field } from "@/components/ui/field";
import { SettingList, SettingRow } from "@/components/ui/setting-row";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Segmented } from "@/components/ui/segmented";
import { InfoHint } from "@/components/ui/info-hint";
import { Notice } from "@/components/ui/notice";
import { Progress } from "@/components/ui/progress";
import { Stat, StatGrid } from "@/components/ui/stat";
import { EmptyState } from "@/components/ui/empty-state";
import { ActionBar } from "@/components/ui/action-bar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useReportBusy } from "@/components/busy-context";
import { cn, toCsv, formatDay } from "@/lib/utils";
import {
  MIN_DOMAIN_SCORE,
  DEFAULT_MIN_PRESENTATION,
  GITHUB_BUDGET_FLOOR,
  GITHUB_STRONG_SCORE,
  githubHoursFor,
  INSPECT_FROM,
  githubStrengthNotOnResume,
  githubTechsNotOnResume,
  planGithubInspection,
  priorityGroup,
  shortlistBar,
  combinedScore,
  comparePriority,
  gateFailure,
  adjustForPool,
  PROJECT_REVIEW_CAP,
  PROJECT_REVIEW_PARALLEL,
  type GithubScope,
} from "@/lib/domain-scoring";
import { lookupPoolStandings } from "@/lib/pool/client";
import { mentorForRow, type MentorLabels } from "@/lib/pool/mentor-label";
import { standingText } from "@/lib/pool/lookup";
import { isAssessed, standingFor } from "@/lib/pool/match";
import { PRODUCT_LABEL, STAGE_SHORT, type CandidateStanding, type InternalStanding } from "@/lib/pool/types";
import { NO_DSA_GATES, bestRating, dsaGatesActive, ratingsLine, type DsaGates } from "@/lib/dsa-scoring";
import { DSA_PLATFORMS, type DsaPlatform } from "@/lib/dsa-types";
import {
  BELOW_BAR_NOTE,
  STOPPED_NOTE,
  domainCsv,
  evidenceLines,
  gapLines,
  githubCheckLabel,
  stamp,
} from "@/lib/domain-csv";
import { listSubsheets, readSubsheet } from "@/actions/sheets";
import { checkGithubForDomain, buildDomainReport } from "@/actions/domain";
import { runQueue } from "@/lib/parallel-queue";
import { BRIEF_MAX, MANDATORY_MAX } from "@/lib/domain-autofill-rules";
import { HubspotRequirement } from "@/components/domain-shortlist/hubspot-requirement";
import { JdAutofill } from "@/components/domain-shortlist/jd-autofill";
import { BatchLearning, NO_BATCH_LEARNING, type BatchLearningValue } from "@/components/domain-shortlist/batch-learning";
import { SecondLookNotice, SelectionCrossCheck } from "@/components/domain-shortlist/selection-crosscheck";
import { RunCost } from "@/components/domain-shortlist/run-cost";
import { ScreeningHistory } from "@/components/domain-shortlist/screening-history";
import { LESSONS_MAX, sentBefore, sentIndex, sentLabel, type BatchPerson } from "@/lib/domain-batches";
import { secondLook } from "@/lib/domain-crosscheck";
import { interviewsShort, interviewsText, mergeInterviews, personKeys, type PastInterview } from "@/lib/past-interviews-text";
import { ZERO_RUN_USAGE, addUsage, formatDuration, formatTokens, formatUsd, readCallUsage, type CallUsage, type RunUsage } from "@/lib/llm/run-usage";
import type { LedgerInput, LedgerUnscored } from "@/lib/screening-ledger-rows";
import { pinPlan } from "@/lib/domain-model-pin";
import { NO_LINK, isPersonRow, linkInCell } from "@/lib/resume-link";
import { BAND_LABEL, comparePool, isContender, type GroupAnswer } from "@/lib/domain-compare";
import type { Coverage } from "@/lib/domain-coverage";
import { detectDomainColumns, type DomainColumnKey } from "@/lib/domain-columns";
import type { GithubInspectResult } from "@/lib/domain-screen";
import type {
  DomainCandidate,
  DomainCandidateRow,
  DomainGithubStatus,
  DomainProjectReviewResult,
  DomainReportResult,
} from "@/lib/types";

/** Table-cell wording for a candidate whose GitHub wasn't scored. */
const GITHUB_STATUS_SHORT: Record<DomainGithubStatus, string> = {
  off: "—",
  "no-link": "no link",
  "not-inspected": "—",
  checked: "",
  "no-repos": "no repos",
  "not-found": "not found",
  failed: "failed",
};

/**
 * What the GitHub inspection looked for and how it went across the run — so a run
 * where GitHub failed, or found nothing to look for, says so instead of showing
 * a column of dashes.
 */
function GithubRunSummary({
  lookedFor,
  candidates,
  scope,
}: {
  lookedFor: { core: string[]; languages: string[] };
  candidates: DomainCandidate[];
  scope: GithubScope;
}) {
  const count = (s: DomainGithubStatus) => candidates.filter((c) => c.githubStatus === s).length;
  const failed = candidates.filter((c) => c.githubStatus === "failed");
  const reused = candidates.filter((c) => c.githubFromCache).length;
  const parts = [
    `${count("checked")} checked${reused ? ` (${reused} reused from the last 24 h)` : ""}`,
    count("no-link") ? `${count("no-link")} without a GitHub link` : "",
    count("no-repos") ? `${count("no-repos")} with no public code` : "",
    count("not-found") ? `${count("not-found")} with a GitHub user that doesn't exist` : "",
    failed.length ? `${failed.length} failed` : "",
    count("not-inspected") ? `${count("not-inspected")} not inspected` : "",
  ].filter(Boolean);
  return (
    <div className="space-y-2.5 rounded-xl border bg-card px-4 py-3 shadow-surface">
      <p className="flex items-start gap-2.5 text-[13px] leading-relaxed">
        <Github className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0">
          GitHub looked for{" "}
          {lookedFor.core.length ? <strong className="font-semibold">{lookedFor.core.join(", ")}</strong> : <strong className="font-semibold">nothing domain-specific</strong>}
          {lookedFor.languages.length ? ` (+ ${lookedFor.languages.join(", ")} as supporting languages)` : ""}
          <span className="text-muted-foreground">
            {" "}
            in {scope === "all" ? "every candidate's GitHub" : "the domain-fit candidates' GitHub"} — {parts.join(" · ")}.
          </span>
        </span>
      </p>
      {!lookedFor.core.length && !lookedFor.languages.length ? (
        <Notice tone="warning">
          The domain text names no tool or framework GitHub inspection can verify, so GitHub scores are 0. Add the
          stack (e.g. React, Node.js, Selenium, PyTorch, Spring Boot, SQL) to &ldquo;What defines it&rdquo;.
        </Notice>
      ) : null}
      {failed.length ? (
        <Notice tone="warning">
          GitHub check failed for {failed.length}: {failed[0].githubNote || "unknown error"}
        </Notice>
      ) : null}
    </div>
  );
}

/** How the run matched candidates to the eligible pool — or why it couldn't. */
function PoolMatchNotice({ info }: { info: PoolInfo }) {
  if (info.state === "unmapped") {
    return (
      <Notice tone="warning" title="Internal assessments weren't used">
        Map the phone number (or user id) column to rank internally assessed candidates first. Everyone was ranked as external.
      </Notice>
    );
  }
  if (info.state === "off") {
    return <Notice tone="info">The eligible pool isn&apos;t set up (no database), so everyone was ranked as external.</Notice>;
  }
  if (info.state === "unavailable") {
    return (
      <Notice tone="warning" title="The eligible pool couldn't be reached">
        {info.error ? `${info.error} ` : ""}Everyone was ranked as external — run again once the database is back.
      </Notice>
    );
  }
  return (
    <Notice tone="info" title={`${info.assessed} of ${info.rows} candidates are internally assessed`}>
      {info.assessed ? (
        <>
          {info.byTier[1]} TR-2 / top level · {info.byTier[2]} TR-1 · {info.byTier[3]} assessment cleared. Like everyone, they need a domain fit
          of {MIN_DOMAIN_SCORE}+. With &ldquo;Put internally assessed candidates first&rdquo; on, those who clear it are ranked ahead of external
          candidates; off (the default), their standing is shown and everyone is ranked by the same score. Matched by phone {info.byPhone}, by user
          id {info.byUserId}.
        </>
      ) : (
        "None of this sheet's candidates is in the eligible pool, so everyone was ranked on the resume alone."
      )}
    </Notice>
  );
}

/** Hover detail for the GitHub cell: proven tech and its proof, gaps, claims, best repos, notes. */
function githubTooltip(c: DomainCandidate, internalFirst = true): string {
  const lines = [githubCheckLabel(c)];
  if (c.githubIdentity === "mismatch") lines.push(`The account belongs to “${c.githubAccountName}” — not this candidate's name, so it isn't counted in the rank.`);
  if (githubStrengthNotOnResume(c, internalFirst)) lines.push("Strong domain code on GitHub that the resume doesn't show (resume below the domain-fit bar).");
  if (c.githubTechs.length) lines.push(`Proven in code: ${c.githubTechs.join(", ")}`);
  const unclaimed = githubTechsNotOnResume(c);
  if (unclaimed.length) lines.push(`Proven on GitHub, not named on the resume: ${unclaimed.join(", ")}`);
  for (const line of evidenceLines(c)) lines.push(`  • ${line}`);
  const gaps = gapLines(c);
  if (gaps.length) lines.push(`Mandatory not proven: ${gaps.join("; ")}`);
  if (c.githubClaimedNotFound?.length) lines.push(`Claimed on the resume, not found in code: ${c.githubClaimedNotFound.join(", ")}`);
  for (const r of c.githubTopRepos) lines.push(`${r.name} — ${r.matchPct}%${r.techs.length ? ` (${r.techs.join(", ")})` : ""}`);
  if (c.githubAiSummary && c.githubAiLikelihood && c.githubAiLikelihood !== "none") {
    lines.push(`AI-commit signal: ${c.githubAiLikelihood} — ${c.githubAiSummary}`);
  }
  if (c.githubNote) lines.push(c.githubNote);
  if (c.githubCheckedAt) lines.push(`Checked ${stamp(c.githubCheckedAt)}${c.githubFromCache ? " (reused from the 24 h cache)" : ""}`);
  return lines.join("\n");
}

/** Hover text for the DSA cell: every platform's solved / contests / rating. */
function dsaTooltip(c: DomainCandidate): string {
  const d = c.dsa;
  if (!d) return "DSA profiles not read";
  const lines = [`DSA score ${d.score}/100${d.partial ? " (a profile couldn't be read in full)" : ""}`];
  for (const { key, label } of DSA_PLATFORMS) {
    const p = d[key];
    if (!p.url) {
      lines.push(`${label}: no profile linked`);
      continue;
    }
    if (p.found === false) {
      lines.push(`${label}: profile not found`);
      continue;
    }
    const r = bestRating(p);
    const bits = [
      typeof p.solved === "number" ? `${p.solved} solved` : "solved N/A",
      typeof p.contests === "number" ? `${p.contests} contests` : "",
      r !== null ? `rating ${r}` : "",
    ].filter(Boolean);
    lines.push(`${label}: ${bits.join(" · ")}`);
  }
  return lines.join("\n");
}

interface DomainShortlistProps {
  onDone: () => void;
}

/** The mappable sheet columns. Only name + resume are required. */
type ColKey = DomainColumnKey;

interface SubConfig {
  name: string;
  headers: string[];
  rowCount: number;
  selected: boolean;
  cols: Record<ColKey, string>;
}

/** "match" columns find the candidate in the eligible pool (internal assessments): phone first, then user id. */
const COL_FIELDS: { key: ColKey; label: string; required?: boolean; match?: boolean }[] = [
  { key: "nameColumn", label: "Candidate name", required: true },
  { key: "resumeColumn", label: "Resume link", required: true },
  { key: "phoneColumn", label: "Phone number", match: true },
  { key: "idColumn", label: "User ID / UUID", match: true },
  { key: "assessmentColumn", label: "Assessment report" },
  { key: "tr1PanelColumn", label: "TR-1 panelist" },
  { key: "tr1LinkedinColumn", label: "TR-1 panelist LinkedIn" },
  { key: "tr1RecordingColumn", label: "TR-1 recording link" },
  { key: "tr2PanelColumn", label: "TR-2 panelist" },
  { key: "tr2LinkedinColumn", label: "TR-2 panelist LinkedIn" },
  { key: "tr2RecordingColumn", label: "TR-2 recording link" },
  { key: "placedColumn", label: "Placed company" },
  { key: "ctcColumn", label: "Package / CTC" },
];

/** The remarks box's limit (the judge reads at most this much of it). */
const REMARKS_MAX = 1_200;

/**
 * Resumes screened at once. Each is one model call: Gemini first, OpenAI when Gemini is
 * rate-limited, Mistral when OpenAI is too — anything still failing is retried.
 */
const CONCURRENCY_OPTIONS = [4, 6, 8, 10, 12];
/** Display names for the provider part of a candidate's `scoredBy`. */
const PROVIDER_LABEL: Record<string, string> = { gemini: "Gemini", openai: "OpenAI", mistral: "Mistral", groq: "Groq" };
const DEFAULT_CONCURRENCY = 8;
/** GitHub profiles inspected at once (each reads up to 3 repos at a time — well inside GitHub's limits). */
const GITHUB_PARALLEL = 6;
/** How often the GitHub budget is re-checked during inspection. */
const GITHUB_BUDGET_CHECK_MS = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A resume that failed for a passing reason (rate limit, overloaded model, network) is retried this often. */
const SCREEN_RETRIES = 2;
const RATE_RETRY_MS = 20_000;
const NETWORK_RETRY_MS = 4_000;
const NETWORK_PREFIX = "Network error";

/** What the browser gets back for one screened row. */
type ScreenReply =
  | { ok: true; candidate: DomainCandidate }
  | { ok: false; kind: "invalid" | "error"; error: string; retryable: boolean };

/** A row with no score: not a resume (final), or could not be evaluated (retryable from the results). */
interface FailedRow {
  row: DomainCandidateRow;
  error: string;
  kind: "invalid" | "error";
  /** A passing failure (rate limit, overloaded model, network) — worth screening again later. */
  retryable: boolean;
}

/** Everything a run needs, snapshotted at Start. */
interface RunConfig {
  domainName: string;
  scoringBrief: string;
  mandatory: string;
  fetchDsa: boolean;
  rankGithub: boolean;
  fetchGithub: boolean;
  requireExperience: boolean;
  /** One must-have gap drops a candidate (off = recall: gaps are a rank penalty, strong profiles are kept). */
  strictMandatory: boolean;
  checkPresentation: boolean;
  trackDomainCommit: boolean;
  runName: string;
  showStats: boolean;
  generateReport: boolean;
  dsaGates: DsaGates;
  minCommits: number;
  minPresentation: number;
  /** Inspect GitHub afresh instead of reusing results from the last 24 h. */
  githubRefresh: boolean;
  /** Whose GitHub is deep-inspected: domain-fit candidates only, or everyone with a link. */
  githubScope: GithubScope;
  /** Read the strongest candidates' top domain repos file by file and judge the project against the requirements. */
  reviewProjects: boolean;
  /** The team's remarks on the requirement, read by the judge as clarifications ("" = none). */
  remarks: string;
  /** The reviewed lessons from the company's decisions on earlier batches ("" = none). */
  companyLearning: string;
  /** Internally assessed people first (the older policy); off = best résumé first. */
  internalFirst: boolean;
}

/** Each request's tokens, cost and time (src/lib/llm/run-usage.ts) — every attempt counts. */
type OnUsage = (usage: CallUsage | null) => void;

/** Screen one row through /api/domain/analyze. Never throws. */
async function postScreen(row: DomainCandidateRow, cfg: RunConfig, onUsage: OnUsage, chain = ""): Promise<ScreenReply> {
  try {
    const res = await fetch("/api/domain/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        row,
        opts: {
          domain: cfg.scoringBrief,
          mandatory: cfg.mandatory,
          useDsa: cfg.fetchDsa,
          useGithub: cfg.fetchGithub,
          requireExperience: cfg.requireExperience,
          checkPresentation: cfg.checkPresentation,
          remarks: cfg.remarks,
          companyLearning: cfg.companyLearning,
          ...(chain ? { chain } : {}),
        },
      }),
    });
    const text = await res.text();
    let data: { result?: ScreenReply; error?: string; usage?: unknown } = {};
    try {
      data = JSON.parse(text);
    } catch {
      // A cut-off / non-JSON reply (server restarting, proxy hiccup) — transient.
      return { ok: false, kind: "error", error: `${NETWORK_PREFIX}: unreadable reply from the server (HTTP ${res.status})`, retryable: true };
    }
    onUsage(readCallUsage(data.usage));
    if (!res.ok || !data.result) {
      return { ok: false, kind: "error", error: data.error || `Server returned HTTP ${res.status}`, retryable: res.status >= 500 };
    }
    return data.result;
  } catch (err) {
    return { ok: false, kind: "error", error: `${NETWORK_PREFIX}: ${err instanceof Error ? err.message : "request failed"}`, retryable: true };
  }
}

/** Inspect one candidate's GitHub through /api/domain/github. Never throws. */
async function postGithub(c: DomainCandidate, cfg: RunConfig, onUsage: OnUsage): Promise<GithubInspectResult> {
  const failed = (note: string): GithubInspectResult => ({
    id: c.id,
    status: "failed",
    note,
    score: 0,
    matches: 0,
    techs: [],
    topRepos: [],
    commits2y: 0,
    lastDomainCommit: null,
    aiLikelihood: "",
    aiSummary: "",
    evidence: [],
    mandatoryGaps: [],
    claimedNotFound: [],
    checkedAt: "",
    fromCache: false,
    retryable: true,
  });
  try {
    const res = await fetch("/api/domain/github", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: { id: c.id, githubProfile: c.githubProfile, githubRepos: c.githubRepos, claimedTechs: c.resumeTechs ?? [], name: c.name },
        domain: cfg.scoringBrief,
        mandatory: cfg.mandatory,
        refresh: cfg.githubRefresh,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { result?: GithubInspectResult; error?: string; usage?: unknown };
    onUsage(readCallUsage(data.usage));
    return data.result ?? failed(data.error || `Server returned HTTP ${res.status}`);
  } catch (err) {
    return failed(`${NETWORK_PREFIX}: ${err instanceof Error ? err.message : "request failed"}`);
  }
}

/** The KPI, checked after every run: did anything happen that could have left a strong person out? */
function CoverageNotice({ coverage, action }: { coverage: Coverage; action?: React.ReactNode }) {
  return (
    <Notice
      tone={coverage.complete ? "success" : "warning"}
      title={coverage.complete ? "Nothing in this run points to a missed strong candidate" : "Check these before you send the list"}
      action={action}
    >
      <ul className="space-y-0.5">
        {coverage.checks.map((c) => (
          <li key={c.text} className={c.ok ? "text-muted-foreground" : "font-medium"}>
            {c.ok ? "✓" : "!"} {c.text}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

/** How a run matched its candidates to the eligible pool. */
interface PoolInfo {
  /** matched = looked up; unmapped = no phone / user id column; unavailable = lookup failed; off = no database. */
  state: "matched" | "unmapped" | "unavailable" | "off";
  error: string;
  rows: number;
  assessed: number;
  byTier: Record<1 | 2 | 3, number>;
  byPhone: number;
  byUserId: number;
}

function describePool(
  rows: DomainCandidateRow[],
  standings: Map<DomainCandidateRow, InternalStanding | null>,
  state: PoolInfo["state"],
  error: string,
): PoolInfo {
  const info: PoolInfo = { state, error, rows: rows.length, assessed: 0, byTier: { 1: 0, 2: 0, 3: 0 }, byPhone: 0, byUserId: 0 };
  for (const r of rows) {
    const st = standings.get(r);
    if (!isAssessed(st)) continue;
    info.assessed += 1;
    info.byTier[st.tier as 1 | 2 | 3] += 1;
    if (st.matchedBy === "phone") info.byPhone += 1;
    else info.byUserId += 1;
  }
  return info;
}

/** Review one candidate's top domain repos through /api/domain/review. Never throws. */
async function postReview(c: DomainCandidate, cfg: RunConfig, onUsage: OnUsage): Promise<DomainProjectReviewResult> {
  const failed = (note: string): DomainProjectReviewResult => ({
    id: c.id,
    status: "failed",
    note,
    score: 0,
    reviews: [],
    reviewedAt: "",
    fromCache: false,
    retryable: true,
  });
  try {
    const res = await fetch("/api/domain/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: { id: c.id, repos: c.githubTopRepos.map((r) => ({ url: r.url, name: r.name, matchPct: r.matchPct, techs: r.techs })) },
        domain: cfg.scoringBrief,
        mandatory: cfg.mandatory,
        refresh: cfg.githubRefresh,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { result?: DomainProjectReviewResult; error?: string; usage?: unknown };
    onUsage(readCallUsage(data.usage));
    return data.result ?? failed(data.error || `Server returned HTTP ${res.status}`);
  } catch (err) {
    return failed(`${NETWORK_PREFIX}: ${err instanceof Error ? err.message : "request failed"}`);
  }
}

/** The best reviewed project, in one line for the table / CSV. */
const reviewLine = (c: DomainCandidate): string => {
  const r = c.projectReview;
  if (!r) return "";
  if (r.status !== "reviewed") return r.note;
  const best = r.reviews[0];
  return best ? `${best.repo}: ${best.summary}` : "";
};

/** One sheet row's identity across the run (the per-row usage map). */
const rowKeyOf = (r: DomainCandidateRow) => `${r.id}|${r.resumeUrl}`;

/** Today in India time, YYYY-MM-DD — the CSV file names (psm_shortlisted_<date>.csv). */
const istFileDate = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/** Names in the CSVs: off unless the user turns it on (remembered in this browser). */
const NAMES_KEY = "psm.domain.csvNames";
/** Who runs screenings in this browser (recorded with each run in the screening history). */
const SCREENED_BY_KEY = "psm.domain.screenedBy";
/** The ranking policy last chosen in this browser ("1" = internally assessed first). */
const INTERNAL_FIRST_KEY = "psm.domain.internalFirst";

/** A row's past company interviews, from every key it was found under. */
const pastOf = (past: Record<string, PastInterview[]>, r: { phone?: string; userId?: string }) =>
  mergeInterviews(personKeys(r.phone, r.userId).map((k) => past[k]));

/** A tab's columns, pre-filled from its headers (domain-columns.ts — the sheet automation uses the same guesses). */
function detectSub(name: string, headers: string[], rowCount: number): SubConfig {
  return { name, headers, rowCount, selected: false, cols: detectDomainColumns(headers) };
}

/**
 * Domain Shortlisting — a standalone feature.
 *
 * Given candidates whose interviews are done, it reads each resume (projects,
 * experience, github/portfolio, optionally DSA), scores fit for a chosen domain,
 * and produces the shortlist (everyone strong or good for the role, no count limit): a
 * ranked profile REPORT (Drive PDF) plus a downloadable CSV — each with core
 * domain skills and the full interview trail.
 *
 * `onDone` stays in the props, but the shell's sidebar now handles going back to the dashboard.
 */
export function DomainShortlist(_props: DomainShortlistProps) {
  const [runName, setRunName] = React.useState("");
  // What the run is for: recorded with the shortlist in the screening history (phone / user id only),
  // so it can be checked later against what was sent and what the company decided.
  const [company, setCompany] = React.useState("");
  const [role, setRole] = React.useState("");
  const [batchNo, setBatchNo] = React.useState("");
  const [requirement, setRequirement] = React.useState<{ key: string; jobId: string } | null>(null);
  const [screenedBy, setScreenedByState] = React.useState("");
  // Ranking policy: off (default) = best résumé first; on = internally assessed people first.
  const [internalFirst, setInternalFirstState] = React.useState(false);
  React.useEffect(() => {
    try {
      setScreenedByState(window.localStorage.getItem(SCREENED_BY_KEY) ?? "");
      setInternalFirstState(window.localStorage.getItem(INTERNAL_FIRST_KEY) === "1");
    } catch {
      // Private mode: the defaults stand.
    }
  }, []);
  const setScreenedBy = (v: string) => {
    setScreenedByState(v);
    try {
      window.localStorage.setItem(SCREENED_BY_KEY, v);
    } catch {
      // Not remembered; it still applies to this page.
    }
  };
  const setInternalFirst = (v: boolean) => {
    setInternalFirstState(v);
    try {
      window.localStorage.setItem(INTERNAL_FIRST_KEY, v ? "1" : "0");
    } catch {
      // Not remembered; it still applies to this page.
    }
  };
  // This run's key in the screening history, when it started, and its time so far (every segment).
  const runKeyRef = React.useRef("");
  const runStartedAtRef = React.useRef("");
  const runMsRef = React.useRef(0);
  const [url, setUrl] = React.useState("");
  const [sheetTitle, setSheetTitle] = React.useState("");
  const [subs, setSubs] = React.useState<SubConfig[]>([]);
  const [fetching, setFetching] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const [domain, setDomain] = React.useState("");
  const [domainDetails, setDomainDetails] = React.useState("");
  /** What the HubSpot panel handed to the JD draft. */
  const [jdSeed, setJdSeed] = React.useState<{ id: number; text: string } | null>(null);
  const [useDsa, setUseDsa] = React.useState(false);
  const [useGithub, setUseGithub] = React.useState(true);
  const [trackDomainCommit, setTrackDomainCommit] = React.useState(false);
  // Off (default): a GitHub inspection from the last 24 h is reused. On: inspect everyone afresh.
  const [githubRefresh, setGithubRefresh] = React.useState(false);
  const [githubScope, setGithubScope] = React.useState<GithubScope>("fit");
  // Deep, file-level review of the strongest candidates' top domain projects.
  const [reviewProjects, setReviewProjects] = React.useState(true);
  const [reviewProgress, setReviewProgress] = React.useState({ done: 0, total: 0, reused: 0 });
  /** GitHub's hourly budget ran low: inspection waits until this time (ISO), "" when not paused. */
  const [ghPausedUntil, setGhPausedUntil] = React.useState("");
  /** Results table: only the candidates whose GitHub shows strength their resume doesn't. */
  const [onlyGithubStrong, setOnlyGithubStrong] = React.useState(false);
  const [showStats, setShowStats] = React.useState(true);
  // On: build + store the PDF shortlist report. Off: table and CSV downloads only.
  const [generateReport, setGenerateReport] = React.useState(true);
  const [mandatory, setMandatory] = React.useState("");
  // DSA gates (solved / contests / rating / DSA score across LeetCode, Codeforces, CodeChef).
  const [dsaGates, setDsaGates] = React.useState<DsaGates>(NO_DSA_GATES);
  const [minCommits, setMinCommits] = React.useState(0);
  const [requireExperience, setRequireExperience] = React.useState(false);
  // Off (default): must-have gaps cost rank points and a strong profile is never dropped for them.
  const [strictMandatory, setStrictMandatory] = React.useState(false);
  const [checkPresentation, setCheckPresentation] = React.useState(false);
  const [minPresentation, setMinPresentation] = React.useState(DEFAULT_MIN_PRESENTATION);
  // The team's remarks on the requirement: clarifications the judge reads with the domain.
  const [remarks, setRemarks] = React.useState("");
  // Earlier batches: the company's decisions, the reviewed lessons, who was already sent.
  const [batch, setBatch] = React.useState<BatchLearningValue>(NO_BATCH_LEARNING);
  // Names in the CSVs only when asked for; the phone number is always there.
  const [includeNames, setIncludeNamesState] = React.useState(false);
  React.useEffect(() => {
    try {
      setIncludeNamesState(window.localStorage.getItem(NAMES_KEY) === "1");
    } catch {
      // Private mode: the default stands.
    }
  }, []);
  const setIncludeNames = (v: boolean) => {
    setIncludeNamesState(v);
    try {
      window.localStorage.setItem(NAMES_KEY, v ? "1" : "0");
    } catch {
      // Not remembered; the choice still applies to this page.
    }
  };
  // Tokens, list cost and time of the run (every request, every retry), and per row for the CSV.
  const [runUsage, setRunUsage] = React.useState<RunUsage>(ZERO_RUN_USAGE);
  const usageRef = React.useRef<RunUsage>(ZERO_RUN_USAGE);
  const rowUsageRef = React.useRef(new Map<string, CallUsage>());
  const [runMs, setRunMs] = React.useState(0);
  const runStartRef = React.useRef(0);
  const [nowTick, setNowTick] = React.useState(0);
  // Past company interviews of this run's candidates ("p:<phone>" / "u:<uid>" → list), and how the lookup went.
  const [pastInterviews, setPastInterviews] = React.useState<Record<string, PastInterview[]>>({});
  const [pastState, setPastState] = React.useState<"" | "matched" | "unavailable">("");
  // Candidates already sent in an earlier batch that this run left out (listed in the complete CSV).
  const [sentRows, setSentRows] = React.useState<{ row: DomainCandidateRow; sent: BatchPerson }[]>([]);
  const sentRowsRef = React.useRef<{ row: DomainCandidateRow; sent: BatchPerson }[]>([]);
  // Each scored candidate's sheet row (the model re-score needs it) and what that pass did.
  const rowOfRef = React.useRef(new Map<DomainCandidate, DomainCandidateRow>());
  const [pinNote, setPinNote] = React.useState("");

  const [running, setRunning] = React.useState(false);
  // The run lives in this tab: ask before a reload or a closed tab throws it away.
  React.useEffect(() => {
    if (!running) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [running]);
  useReportBusy(running);
  // A one-second tick while running, for the elapsed time in the action bar.
  React.useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNowTick(Date.now()), 1_000);
    return () => window.clearInterval(t);
  }, [running]);
  const [phase, setPhase] = React.useState<"idle" | "analyze" | "compare" | "github" | "review" | "build">("idle");
  /** Groups of people read side by side (stage 2). */
  const [compareProgress, setCompareProgress] = React.useState({ done: 0, total: 0 });
  const [progress, setProgress] = React.useState({ done: 0, total: 0, matched: 0 });
  const [ghProgress, setGhProgress] = React.useState({ done: 0, total: 0, reused: 0 });
  // Parallel screening: how many at once, and how many are running / waiting to retry now.
  const [concurrency, setConcurrency] = React.useState(DEFAULT_CONCURRENCY);
  const [activity, setActivity] = React.useState({ running: 0, waiting: 0 });
  const [skipped, setSkipped] = React.useState<string[]>([]);
  // Every row read from the sheet + the ones whose resume couldn't be evaluated —
  // so the complete-screening CSV accounts for every candidate, not just the scored ones.
  const [sheetRows, setSheetRows] = React.useState<DomainCandidateRow[]>([]);
  const [failedRows, setFailedRows] = React.useState<FailedRow[]>([]);
  const sheetRowsRef = React.useRef<DomainCandidateRow[]>([]);
  const [showAll, setShowAll] = React.useState(false);
  const [result, setResult] = React.useState<DomainReportResult | null>(null);
  // What the GitHub inspection looked for this run (from the pre-run token check).
  const [githubLookedFor, setGithubLookedFor] = React.useState<{ core: string[]; languages: string[] } | null>(null);
  // The run's match against the eligible pool (internal assessments).
  const [poolInfo, setPoolInfo] = React.useState<PoolInfo | null>(null);
  const standingsRef = React.useRef(new Map<DomainCandidateRow, InternalStanding | null>());
  /** The eligible pool was really looked up this run (so "not in it" means external). */
  const poolCheckedRef = React.useRef(false);
  /** The run's Academy mentor labels and the pool records matched (the CSVs' Assigned Mentor column). */
  const mentorsRef = React.useRef<{ labels: MentorLabels; records: Record<string, CandidateStanding> }>({ labels: {}, records: {} });
  const abortRef = React.useRef(false);

  const update = (name: string, partial: Partial<SubConfig>) =>
    setSubs((prev) => prev.map((s) => (s.name === name ? { ...s, ...partial } : s)));
  const setCol = (name: string, key: ColKey, value: string) =>
    setSubs((prev) => prev.map((s) => (s.name === name ? { ...s, cols: { ...s.cols, [key]: value } } : s)));

  const fetchTabs = async () => {
    setError(null);
    setFetching(true);
    const res = await listSubsheets(url);
    setFetching(false);
    if (!res.ok) {
      setError(res.error);
      setSubs([]);
      setSheetTitle("");
      return;
    }
    setSheetTitle(res.data.title);
    const detected = res.data.subsheets.map((s) => detectSub(s.name, s.headers, s.rowCount));
    if (detected.length === 1) detected[0].selected = true;
    setSubs(detected);
    if (!runName.trim()) setRunName(res.data.title);
  };

  const selected = subs.filter((s) => s.selected && s.cols.resumeColumn && s.cols.nameColumn);
  const canRun = domain.trim().length > 0 && selected.length > 0 && !running;

  // Short name → report title/skills label. Full brief (name + details) → scoring.
  const scoringBrief = domainDetails.trim() ? `${domain.trim()} — ${domainDetails.trim()}` : domain.trim();
  // A gate implies its fetch, so coding stats are shown whenever the toggle OR gate is on.
  const dsaShown = useDsa || dsaGatesActive(dsaGates);
  const gateNumber = (v: string) => Math.max(0, Math.floor(Number(v) || 0));
  const setDsaGate = (key: "minSolved" | "minContests" | "minScore", v: string) =>
    setDsaGates((g) => ({ ...g, [key]: key === "minScore" ? Math.min(100, gateNumber(v)) : gateNumber(v) }));
  const setRatingGate = (key: DsaPlatform, v: string) =>
    setDsaGates((g) => ({ ...g, minRating: { ...g.minRating, [key]: gateNumber(v) } }));
  const ghShown = useGithub || minCommits > 0;

  // Everything a run needs, snapshotted at Start so "Retry" screens the rest the same way.
  const cfgRef = React.useRef<RunConfig | null>(null);
  // Screened candidates of this run, and the sheet rows that already have a final result.
  const collectedRef = React.useRef<DomainCandidate[]>([]);
  const processedRef = React.useRef<Set<DomainCandidateRow>>(new Set());
  const failedRef = React.useRef<FailedRow[]>([]);
  const matchedRef = React.useRef(0);
  const retriesRef = React.useRef(0);
  const concurrencyRef = React.useRef(concurrency);
  concurrencyRef.current = concurrency;

  const currentConfig = (): RunConfig => {
    const fetchDsa = useDsa || dsaGatesActive(dsaGates);
    const rankGithub = useGithub || minCommits > 0;
    return {
      domainName: domain,
      scoringBrief,
      mandatory,
      fetchDsa,
      rankGithub,
      fetchGithub: rankGithub || trackDomainCommit,
      requireExperience,
      strictMandatory,
      checkPresentation,
      trackDomainCommit,
      runName: runName.trim() || sheetTitle,
      showStats,
      generateReport,
      dsaGates,
      minCommits,
      githubRefresh,
      minPresentation,
      githubScope,
      reviewProjects: reviewProjects && rankGithub,
      remarks: remarks.trim().slice(0, REMARKS_MAX),
      companyLearning: batch.on ? batch.lessons.trim().slice(0, LESSONS_MAX) : "",
      internalFirst,
    };
  };

  /** Adds one request's usage to the run (and to its row, for the complete CSV's cost columns). */
  const noteUsage = (u: CallUsage | null, row?: DomainCandidateRow) => {
    if (!u) return;
    usageRef.current = addUsage(usageRef.current, u);
    setRunUsage(usageRef.current);
    if (row) {
      const key = rowKeyOf(row);
      const had = rowUsageRef.current.get(key);
      rowUsageRef.current.set(
        key,
        had
          ? {
              ...had,
              calls: had.calls + u.calls,
              failures: had.failures + u.failures,
              inputTokens: had.inputTokens + u.inputTokens,
              cachedTokens: had.cachedTokens + u.cachedTokens,
              outputTokens: had.outputTokens + u.outputTokens,
              thinkingTokens: had.thinkingTokens + u.thinkingTokens,
              inputCostUsd: had.inputCostUsd + u.inputCostUsd,
              outputCostUsd: had.outputCostUsd + u.outputCostUsd,
              costUsd: had.costUsd + u.costUsd,
              ms: had.ms + u.ms,
            }
          : u,
      );
    }
  };

  /**
   * Screen `rows` in parallel (a rolling window of `concurrency` requests). Each row
   * ends as a scored candidate, "not a resume", or "could not be evaluated"; a passing
   * failure (rate limit, overloaded model, network) is retried before it counts.
   */
  const screenRows = async (rows: DomainCandidateRow[], cfg: RunConfig) => {
    await runQueue<DomainCandidateRow, ScreenReply>({
      items: rows,
      concurrency: () => concurrencyRef.current,
      stopped: () => abortRef.current,
      run: (row) => postScreen(row, cfg, (u) => noteUsage(u, row)),
      retryAfter: (res, attempt) => {
        if (res.ok || !res.retryable || attempt > SCREEN_RETRIES) return null;
        retriesRef.current++;
        return res.error.startsWith(NETWORK_PREFIX) ? NETWORK_RETRY_MS : RATE_RETRY_MS * attempt;
      },
      onDone: (row, res) => {
        processedRef.current.add(row);
        if (res.ok) {
          // The phone and user id never go to the server's judge; they're put back here so the CSVs,
          // the mentor column and the cross-check can key on them.
          res.candidate.phone = row.phone ?? "";
          res.candidate.userId = row.userId ?? "";
          res.candidate.internal = standingsRef.current.get(row) ?? null;
          collectedRef.current.push(res.candidate);
          rowOfRef.current.set(res.candidate, row);
          if (res.candidate.domainScore >= shortlistBar(res.candidate, cfg.internalFirst)) matchedRef.current += 1;
        } else {
          failedRef.current.push({ row, error: res.error, kind: res.kind, retryable: res.retryable });
          setFailedRows([...failedRef.current]);
          setSkipped(failedRef.current.map((f) => `${f.row.name || f.row.id}: ${f.error}`));
        }
        setProgress({ done: processedRef.current.size, total: sheetRowsRef.current.length, matched: matchedRef.current });
      },
      onActivity: (running, waiting) => setActivity({ running, waiting }),
    });
  };

  /**
   * One model per run (2026-12-06 evals, fix 7): candidates a fallback model scored whose result could
   * still change are re-scored with the run's main model, so the scores around the cut are on one scale.
   * A re-score that can't be had (the main model still busy) keeps the fallback score; it never fails the run.
   */
  const pinToMainModel = async (cfg: RunConfig) => {
    const plan = pinPlan(collectedRef.current, MIN_DOMAIN_SCORE);
    if (!plan.targets.length) {
      if (plan.left) setPinNote(`${plan.left} résumé${plan.left === 1 ? " was" : "s were"} scored by a fallback model, all well below the bar — left as they are.`);
      return;
    }
    const jobs = plan.targets.map((c) => ({ c, row: rowOfRef.current.get(c) })).filter((j): j is { c: DomainCandidate; row: DomainCandidateRow } => Boolean(j.row));
    setPinNote(`Re-scoring ${jobs.length} résumé${jobs.length === 1 ? "" : "s"} a fallback model scored, with ${plan.main}…`);
    let replaced = 0;
    await runQueue<{ c: DomainCandidate; row: DomainCandidateRow }, ScreenReply>({
      items: jobs,
      concurrency: () => Math.max(1, Math.min(4, concurrencyRef.current)),
      stopped: () => abortRef.current,
      run: ({ row }) => postScreen(row, cfg, (u) => noteUsage(u, row), plan.chain),
      retryAfter: (res, attempt) => (!res.ok && res.retryable && attempt <= 1 ? RATE_RETRY_MS : null),
      onDone: ({ c, row }, res) => {
        if (!res.ok || res.candidate.scoredBy !== plan.main) return;
        const at = collectedRef.current.indexOf(c);
        if (at < 0) return;
        const next = { ...res.candidate, phone: row.phone ?? "", userId: row.userId ?? "", internal: c.internal ?? null, rescoredFrom: c.scoredBy };
        collectedRef.current[at] = next;
        rowOfRef.current.delete(c);
        rowOfRef.current.set(next, row);
        replaced++;
      },
      onActivity: (running, waiting) => setActivity({ running, waiting }),
    });
    const kept = jobs.length - replaced;
    setPinNote(
      `${replaced} of ${jobs.length} fallback-scored résumé${jobs.length === 1 ? "" : "s"} near or above the bar re-scored with ${plan.main}` +
        `${kept ? `; ${kept} kept the fallback score (the main model was busy)` : ""}` +
        `${plan.left ? `; ${plan.left} more, well below the bar, left as they are` : ""}.`,
    );
  };

  // GitHub's hourly budget: re-checked every minute while inspecting; when it runs low the
  // inspection waits for GitHub's reset instead of turning the rest into "failed".
  const ghBudgetRef = React.useRef({ checkedAt: 0, until: 0 });
  const githubBudgetGate = async () => {
    const g = ghBudgetRef.current;
    if (!g.until && Date.now() - g.checkedAt > GITHUB_BUDGET_CHECK_MS) {
      g.checkedAt = Date.now();
      const res = await checkGithubForDomain("", "");
      if (res.ok && res.data.remaining < GITHUB_BUDGET_FLOOR) {
        const reset = Date.parse(res.data.resetAt);
        g.until = Number.isFinite(reset) ? reset + 5_000 : Date.now() + 15 * 60_000;
      }
    }
    while (g.until && Date.now() < g.until && !abortRef.current) {
      setGhPausedUntil(new Date(g.until).toISOString());
      await sleep(1_000);
    }
    if (g.until && Date.now() >= g.until) {
      g.until = 0;
      g.checkedAt = 0;
      setGhPausedUntil("");
    }
  };

  /**
   * Deep GitHub inspection, several candidates at a time. Scope "fit": everyone who can still
   * be shortlisted, best first. Scope "all": every candidate with a GitHub link, domain-fit
   * first. No count limit in either — paced by GitHub's hourly budget. The 0-100 GitHub score folds into the final rank of
   * domain-fit candidates; for the rest it is a signal (strong code the resume doesn't show).
   */
  const inspectGithub = async (cfg: RunConfig) => {
    const all = collectedRef.current;
    const { pool, belowBar } = planGithubInspection(all, cfg.githubScope, cfg.internalFirst);
    for (const c of belowBar) c.githubNote = `${BELOW_BAR_NOTE} — choose "All candidates" under Evidence sources to inspect it.`;
    if (!pool.length) return;
    setPhase("github");
    let done = 0;
    let reused = 0;
    setGhProgress({ done, total: pool.length, reused });
    ghBudgetRef.current = { checkedAt: 0, until: 0 };
    await runQueue<DomainCandidate, GithubInspectResult>({
      items: pool,
      concurrency: () => GITHUB_PARALLEL,
      stopped: () => abortRef.current,
      run: async (c) => {
        await githubBudgetGate();
        return postGithub(c, cfg, (u) => noteUsage(u, c));
      },
      // A rate limit waits for GitHub's reset (a few times); a passing failure (network) gets
      // one more try; a missing user / no code is final.
      retryAfter: (gh, attempt) => {
        if (gh.rateLimited && attempt <= 3) {
          ghBudgetRef.current.checkedAt = 0; // re-check the budget before the next call
          return 30_000;
        }
        return gh.retryable && attempt <= 1 ? NETWORK_RETRY_MS : null;
      },
      onDone: (c, gh) => {
        c.githubStatus = gh.status;
        c.githubNote = gh.note;
        c.githubScore = gh.score;
        c.githubMatches = gh.matches;
        c.githubTechs = gh.techs;
        c.githubTopRepos = gh.topRepos;
        c.githubCommits2y = gh.commits2y;
        c.githubLastDomainCommit = gh.lastDomainCommit;
        c.githubAiLikelihood = gh.aiLikelihood;
        c.githubAiSummary = gh.aiSummary;
        c.githubEvidence = gh.evidence ?? [];
        c.githubMandatoryGaps = gh.mandatoryGaps ?? [];
        c.githubClaimedNotFound = gh.claimedNotFound ?? [];
        c.githubCheckedAt = gh.checkedAt ?? "";
        c.githubFromCache = Boolean(gh.fromCache);
        c.githubAccountName = gh.accountName ?? "";
        c.githubIdentity = gh.identity;
        done += 1;
        if (gh.fromCache) reused += 1;
        setGhProgress({ done, total: pool.length, reused });
      },
      onActivity: (running, waiting) => setActivity({ running, waiting }),
    });
    setGhPausedUntil("");
    // A Stop leaves the rest of the queue uninspected — say so rather than "below the bar".
    for (const c of pool) if (c.githubStatus === "not-inspected" && !c.githubNote) c.githubNote = `${STOPPED_NOTE} — the run was stopped before this GitHub was inspected.`;
  };

  /**
   * Deep project review: the strongest candidates who can still be shortlisted (clear their
   * domain-fit bar and every gate), best first and capped, get their top domain repos read
   * file by file and judged against the requirements. The review blends into the GitHub
   * score in the rank. Paced by GitHub's hourly budget like the inspection.
   */
  const reviewTopProjects = async (cfg: RunConfig) => {
    const gates = {
      mandatoryActive: cfg.mandatory.trim().length > 0,
      mandatoryPolicy: cfg.strictMandatory ? ("strict" as const) : ("recall" as const),
      requireExperience: cfg.requireExperience,
      minLeetcode: 0,
      dsaGates: cfg.dsaGates,
      minCommits: cfg.minCommits,
      checkPresentation: cfg.checkPresentation,
      minPresentation: cfg.minPresentation,
    };
    // Gates read the pool-wide must-have adjustment; the originals are kept so review results land on them.
    const adjusted = new Map(adjustForPool(collectedRef.current).map((c) => [c.id, c]));
    const pool = collectedRef.current
      .filter(
        (c) =>
          c.githubStatus === "checked" &&
          c.githubTopRepos.length > 0 &&
          (c.compared ? c.compared.score >= INSPECT_FROM : c.domainScore >= shortlistBar(c, cfg.internalFirst)) &&
          !gateFailure(adjusted.get(c.id) ?? c, gates) &&
          c.projectReview?.status !== "reviewed",
      )
      .sort((a, b) => comparePriority(a, b, (x) => combinedScore(x, true, cfg.checkPresentation, cfg.fetchDsa), cfg.internalFirst))
      .slice(0, PROJECT_REVIEW_CAP);
    if (!pool.length) return;
    setPhase("review");
    let done = 0;
    let reused = 0;
    setReviewProgress({ done, total: pool.length, reused });
    ghBudgetRef.current = { checkedAt: 0, until: 0 };
    await runQueue<DomainCandidate, DomainProjectReviewResult>({
      items: pool,
      concurrency: () => PROJECT_REVIEW_PARALLEL,
      stopped: () => abortRef.current,
      run: async (c) => {
        await githubBudgetGate();
        return postReview(c, cfg, (u) => noteUsage(u, c));
      },
      retryAfter: (r, attempt) => {
        if (r.status !== "failed") return null;
        if (r.rateLimited && attempt <= 2) return 30_000;
        return r.retryable && attempt <= 1 ? NETWORK_RETRY_MS : null;
      },
      onDone: (c, r) => {
        c.projectReview = r;
        done += 1;
        if (r.fromCache) reused += 1;
        setReviewProgress({ done, total: pool.length, reused });
      },
      onActivity: (running, waiting) => setActivity({ running, waiting }),
    });
    setGhPausedUntil("");
  };

  /**
   * The run for the screening history: what it was for, its settings and usage, and per candidate the
   * model usage; rows that couldn't be scored or were left out as already sent go with their reason.
   */
  const ledgerInput = (cfg: RunConfig): LedgerInput | undefined => {
    if (!runKeyRef.current) return undefined;
    const usageById: Record<string, CallUsage> = {};
    const noteRow = (r: DomainCandidateRow) => {
      const u = rowUsageRef.current.get(rowKeyOf(r));
      if (u && !usageById[r.id]) usageById[r.id] = u;
    };
    collectedRef.current.forEach(noteRow);
    failedRef.current.forEach((f) => noteRow(f.row));
    const unscored: LedgerUnscored[] = [
      ...failedRef.current.map((f): LedgerUnscored => ({ id: f.row.id, phone: f.row.phone, userId: f.row.userId, status: f.kind === "invalid" ? "invalid" : "failed", reason: f.error })),
      ...sentRowsRef.current.map(({ row, sent }): LedgerUnscored => ({ id: row.id, phone: row.phone, userId: row.userId, status: "skipped", reason: `Sent in ${sentLabel(sent)}` })),
    ];
    const n = Number.parseInt(batchNo, 10);
    const sheetId = /\/d\/([A-Za-z0-9_-]{20,100})/.exec(url)?.[1] ?? "";
    return {
      run: {
        runKey: runKeyRef.current,
        source: "web",
        company: company.trim(),
        role: role.trim(),
        jobId: requirement?.jobId ?? "",
        requirementKey: requirement?.key ?? null,
        sourceRef: `${sheetId}${selected.length ? ` · ${selected.map((t) => t.name).join(", ")}` : ""}`,
        runName: cfg.runName,
        batchNo: Number.isInteger(n) && n >= 1 && n <= 100 ? n : null,
        domain: cfg.scoringBrief,
        mandatory: cfg.mandatory,
        settings: {
          internalFirst: cfg.internalFirst,
          github: cfg.rankGithub ? cfg.githubScope : "off",
          reviewProjects: cfg.reviewProjects,
          dsa: cfg.fetchDsa,
          dsaGates: cfg.dsaGates,
          minCommits: cfg.minCommits,
          requireExperience: cfg.requireExperience,
          mandatoryPolicy: cfg.strictMandatory ? "strict" : "recall",
          presentation: cfg.checkPresentation ? cfg.minPresentation : null,
          earlierBatches: batch.on ? batch.batches : [],
          leftOutAsSent: sentRowsRef.current.length,
        },
        topN: null,
        remarks: cfg.remarks,
        companyLearning: cfg.companyLearning,
        runBy: screenedBy.trim() || "web",
        startedAt: runStartedAtRef.current || new Date().toISOString(),
        runMs: runMsRef.current + Math.max(0, Date.now() - runStartRef.current),
        usage: usageRef.current,
      },
      usageById,
      unscored,
    };
  };

  /**
   * Stage 2 — everyone who could be strong is read again next to others, on one scale for the whole pool
   * (src/lib/domain-compare.ts). This decides the order and who is shortlisted. `onlyMissing` = read again only when a
   * busy model left someone out. A person no model answered for keeps the first reading and is named in the coverage.
   */
  const compareCandidates = async (cfg: RunConfig, onlyMissing = false) => {
    const all = collectedRef.current;
    // The sheet can hold the same id twice: the place in the list is the key.
    const people = all.map((c, i) => ({ id: String(i), domainScore: c.domainScore, injection: c.injection, digest: c.digest }));
    if (onlyMissing && !people.some((p, i) => isContender(p) && !all[i].compared)) return;
    if (!people.some(isContender)) return;
    setPhase("compare");
    setCompareProgress({ done: 0, total: 0 });
    const { scores } = await comparePool(people, {
      concurrency: Math.min(4, concurrencyRef.current),
      stopped: () => abortRef.current,
      onProgress: (done, total) => setCompareProgress({ done, total }),
      ask: async (g) => {
        try {
          const res = await fetch("/api/domain/compare", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ group: g.group, people: g.people, domain: cfg.scoringBrief, mandatory: cfg.mandatory, remarks: cfg.remarks, companyLearning: cfg.companyLearning }),
          });
          const data = (await res.json().catch(() => ({}))) as { result?: GroupAnswer; error?: string; usage?: unknown };
          noteUsage(readCallUsage(data.usage));
          return data.result ?? { ok: false, error: data.error || `Server returned HTTP ${res.status}` };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : "request failed" };
        }
      },
    });
    // A stopped or failed comparison must not mix two scales: it is used only when it reached most people.
    if (scores.size * 2 < people.filter(isContender).length) return;
    all.forEach((c, i) => {
      const s = scores.get(String(i));
      if (s) c.compared = s;
    });
  };

  /** The comparison once more (a busy model left people out), then GitHub for anyone newly in reach, then the ranking. */
  const compareAgain = async () => {
    const cfg = cfgRef.current;
    if (!cfg) return;
    setError(null);
    setRunning(true);
    abortRef.current = false;
    runStartRef.current = Date.now();
    setNowTick(Date.now());
    try {
      await compareCandidates(cfg);
      if (cfg.fetchGithub && !abortRef.current) await inspectGithub(cfg);
      await finish(cfg);
    } finally {
      runMsRef.current += Date.now() - runStartRef.current;
      setRunMs((ms) => ms + Date.now() - runStartRef.current);
      setRunning(false);
      setPhase("idle");
      setActivity({ running: 0, waiting: 0 });
    }
  };

  /** Rank every screened candidate and build the report (and the CSV outcomes). */
  const finish = async (cfg: RunConfig) => {
    setPhase("build");
    const built = await buildDomainReport(collectedRef.current, {
      domain: cfg.domainName,
      runName: cfg.runName,
      resumesScanned: processedRef.current.size,
      useDsa: cfg.fetchDsa,
      useGithub: cfg.rankGithub,
      showDomainCommit: cfg.trackDomainCommit,
      showStats: cfg.showStats,
      generateReport: cfg.generateReport,
      dsaGates: cfg.dsaGates,
      minCommits: cfg.minCommits,
      mandatoryActive: cfg.mandatory.trim().length > 0,
      mandatoryPolicy: cfg.strictMandatory ? "strict" : "recall",
      requireExperience: cfg.requireExperience,
      checkPresentation: cfg.checkPresentation,
      minPresentation: cfg.minPresentation,
      poolChecked: poolCheckedRef.current,
      internalFirst: cfg.internalFirst,
      notResumes: failedRef.current.filter((f) => f.kind === "invalid").length,
      unscored: failedRef.current.filter((f) => f.kind !== "invalid").length + sheetRowsRef.current.filter((r) => !processedRef.current.has(r)).length,
      ledger: ledgerInput(cfg),
    });
    if (built.ok) setResult(built.data);
    else setError(built.error);
  };

  const run = async () => {
    setError(null);
    setRunning(true);
    setPhase("analyze");
    setResult(null);
    setSkipped([]);
    setSheetRows([]);
    setFailedRows([]);
    setShowAll(false);
    setGhProgress({ done: 0, total: 0, reused: 0 });
    setReviewProgress({ done: 0, total: 0, reused: 0 });
    setGithubLookedFor(null);
    setPoolInfo(null);
    standingsRef.current = new Map();
    poolCheckedRef.current = false;
    mentorsRef.current = { labels: {}, records: {} };
    abortRef.current = false;
    collectedRef.current = [];
    processedRef.current = new Set();
    failedRef.current = [];
    matchedRef.current = 0;
    retriesRef.current = 0;
    usageRef.current = ZERO_RUN_USAGE;
    rowUsageRef.current = new Map();
    setRunUsage(ZERO_RUN_USAGE);
    setRunMs(0);
    runStartRef.current = Date.now();
    runStartedAtRef.current = new Date().toISOString();
    runMsRef.current = 0;
    runKeyRef.current = `web:${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`}`;
    setNowTick(Date.now());
    setPastInterviews({});
    setPastState("");
    setSentRows([]);
    sentRowsRef.current = [];
    rowOfRef.current = new Map();
    setPinNote("");

    // A DSA gate needs the coding profiles; a min-commits gate needs GitHub —
    // so those gates force the relevant fetch on regardless of the toggles. The
    // latest-domain-commit lookup also needs GitHub inspection, but only shows a
    // date: it doesn't switch GitHub into the rank.
    const cfg = currentConfig();
    cfgRef.current = cfg;

    try {
      // 0. GitHub token check BEFORE any resume is scored: a rejected or exhausted
      //    token would otherwise score every candidate's GitHub as 0 (and a commits
      //    gate would then drop all of them) without a word.
      if (cfg.fetchGithub) {
        const gh = await checkGithubForDomain(cfg.scoringBrief, cfg.mandatory);
        if (!gh.ok) {
          setError(`GitHub inspection can't run: ${gh.error} Or turn off the GitHub options (and the commits gate) to shortlist without it.`);
          return;
        }
        setGithubLookedFor({ core: gh.data.core, languages: gh.data.languages });
      }

      // 1. Read the selected tabs into candidate rows.
      const rows: DomainCandidateRow[] = [];
      for (const sub of selected) {
        const res = await readSubsheet(url, sub.name, sub.cols.resumeColumn);
        if (!res.ok) {
          setError(res.error);
          return;
        }
        const c = sub.cols;
        res.data.rows.forEach((row, i) => {
          const resumeUrl = linkInCell(row[c.resumeColumn] ?? "");
          // No link: kept and reported below, never skipped silently.
          if (!resumeUrl && !isPersonRow({ name: row[c.nameColumn], phone: row[c.phoneColumn], userId: row[c.idColumn] })) return;
          rows.push({
            id: (row[c.idColumn] ?? "").trim() || `${sub.name}-${i}`,
            phone: (row[c.phoneColumn] ?? "").trim(),
            userId: (row[c.idColumn] ?? "").trim(),
            name: (row[c.nameColumn] ?? "").trim(),
            resumeUrl,
            assessmentReport: (row[c.assessmentColumn] ?? "").trim(),
            tr1Panelist: (row[c.tr1PanelColumn] ?? "").trim(),
            tr1PanelLinkedin: (row[c.tr1LinkedinColumn] ?? "").trim(),
            tr1Recording: (row[c.tr1RecordingColumn] ?? "").trim(),
            tr2Panelist: (row[c.tr2PanelColumn] ?? "").trim(),
            tr2PanelLinkedin: (row[c.tr2LinkedinColumn] ?? "").trim(),
            tr2Recording: (row[c.tr2RecordingColumn] ?? "").trim(),
            placedCompany: (row[c.placedColumn] ?? "").trim(),
            ctc: (row[c.ctcColumn] ?? "").trim(),
          });
        });
      }

      if (!rows.some((r) => r.resumeUrl)) {
        setError("No rows with a usable resume link were found in the selected tabs.");
        return;
      }

      // 1b. Internal assessments: find each candidate in the eligible pool (phone first, then
      //     user id) and screen the assessed ones first — TR-2, then TR-1, then assessment.
      //     Without the database everyone is external and the run goes on.
      const mapped = selected.some((sub) => sub.cols.phoneColumn || sub.cols.idColumn);
      const pool = mapped ? await lookupPoolStandings(rows.map((r) => ({ phone: r.phone, userId: r.userId }))) : null;
      standingsRef.current = new Map(rows.map((r) => [r, standingFor(pool?.ok ? pool.data.standings : {}, r.phone ?? "", r.userId ?? "")]));
      poolCheckedRef.current = Boolean(pool?.ok && pool.data.configured);
      mentorsRef.current = pool?.ok ? { labels: pool.data.mentors, records: pool.data.standings } : { labels: {}, records: {} };
      setPoolInfo(
        describePool(
          rows,
          standingsRef.current,
          !mapped ? "unmapped" : !pool?.ok ? "unavailable" : pool.data.configured ? "matched" : "off",
          pool && !pool.ok ? pool.error : "",
        ),
      );
      const stage = (r: DomainCandidateRow) => {
        const s = standingsRef.current.get(r);
        return isAssessed(s) ? s.tier : 9;
      };
      rows.sort((a, b) => stage(a) - stage(b));

      // 1c. Past company interviews (company sheets + HubSpot stages), read-only, for the CSV column.
      //     A failed lookup never stops the run; the column then says nothing.
      if (mapped) {
        void fetch("/api/domain/past-interviews", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ people: rows.map((r) => ({ phone: r.phone, userId: r.userId })) }),
        })
          .then(async (res) => {
            const data = (await res.json().catch(() => ({}))) as { configured?: boolean; interviews?: Record<string, PastInterview[]> };
            if (res.ok && data.configured && data.interviews) {
              setPastInterviews(data.interviews);
              setPastState("matched");
            } else setPastState("unavailable");
          })
          .catch(() => setPastState("unavailable"));
      }

      // 1c'. The company's decisions on the earlier batches go into the screening history (matched to
      //      this company's earlier runs by user id / phone; names are not sent). Best effort.
      if (batch.on && batch.people.length && company.trim()) {
        void fetch("/api/domain/batches/outcomes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            company: company.trim(),
            people: batch.people.map((p) => ({
              batch: p.batch,
              phone: p.phone,
              userId: p.userId,
              screening: p.screening,
              furthest: p.furthest,
              rejectedInInterview: p.rejectedInInterview,
            })),
          }),
        }).catch(() => undefined);
      }

      // 1d. Earlier batches: whoever the company already got is left out (listed in the complete
      //     CSV) or, with "leave out" off, screened and marked.
      if (batch.on && batch.skipSent && batch.people.length) {
        const index = sentIndex(batch.people);
        if (index.size) {
          const skipped: { row: DomainCandidateRow; sent: BatchPerson }[] = [];
          const keep: DomainCandidateRow[] = [];
          for (const r of rows) {
            const sent = sentBefore(index, r);
            if (sent) skipped.push({ row: r, sent });
            else keep.push(r);
          }
          rows.splice(0, rows.length, ...keep);
          setSentRows(skipped);
          sentRowsRef.current = skipped;
          if (!rows.length) {
            setError(`Every candidate in the selected tabs was already sent in ${batch.batches.join(", ")}. Turn off "Leave out the people already sent" to screen them anyway.`);
            return;
          }
        }
      }

      sheetRowsRef.current = rows;
      setSheetRows(rows);
      setProgress({ done: 0, total: rows.length, matched: 0 });

      // People without a résumé link are listed at once; nothing can be read for them.
      for (const row of rows.filter((r) => !r.resumeUrl)) {
        processedRef.current.add(row);
        failedRef.current.push({ row, error: NO_LINK, kind: "error", retryable: false });
      }
      if (failedRef.current.length) {
        setFailedRows([...failedRef.current]);
        setSkipped(failedRef.current.map((f) => `${f.row.name || f.row.id}: ${f.error}`));
        setProgress({ done: processedRef.current.size, total: rows.length, matched: 0 });
      }

      // 2. Score every candidate for the domain — several in parallel.
      await screenRows(rows.filter((r) => r.resumeUrl), cfg);
      // 2b. Everyone who could be strong, read side by side on one scale: this decides the order.
      if (!abortRef.current) await compareCandidates(cfg);
      // 2c. No comparison (every model busy): at least one scale for the first readings.
      if (!abortRef.current && !collectedRef.current.some((c) => c.compared)) await pinToMainModel(cfg);
      // 3. Deep GitHub inspection of everyone still in reach — several in parallel.
      if (cfg.fetchGithub && !abortRef.current) await inspectGithub(cfg);
      // 3b. File-level review of the strongest candidates' top domain projects.
      if (cfg.reviewProjects && !abortRef.current) await reviewTopProjects(cfg);
      // 4. Rank + build the report; every candidate comes back for the CSV / preview.
      await finish(cfg);
    } finally {
      runMsRef.current += Date.now() - runStartRef.current;
      setRunMs((ms) => ms + Date.now() - runStartRef.current);
      setRunning(false);
      setPhase("idle");
      setActivity({ running: 0, waiting: 0 });
    }
  };

  /**
   * Screen the rows that have no score yet — failed even after the automatic retries,
   * or never reached because of a Stop — with the run's own settings, then inspect any
   * new domain matches on GitHub and rebuild the report over the whole run.
   */
  const retryRemaining = async () => {
    const cfg = cfgRef.current;
    if (!cfg) return;
    const retryable = failedRef.current.filter((f) => f.kind === "error" && f.retryable).map((f) => f.row);
    const unreached = sheetRowsRef.current.filter((r) => !processedRef.current.has(r));
    const targets = [...retryable, ...unreached];
    if (!targets.length) return;
    setError(null);
    setRunning(true);
    setPhase("analyze");
    runStartRef.current = Date.now();
    setNowTick(Date.now());
    abortRef.current = false;
    failedRef.current = failedRef.current.filter((f) => !(f.kind === "error" && f.retryable));
    for (const r of retryable) processedRef.current.delete(r);
    setFailedRows([...failedRef.current]);
    setSkipped(failedRef.current.map((f) => `${f.row.name || f.row.id}: ${f.error}`));
    setProgress({ done: processedRef.current.size, total: sheetRowsRef.current.length, matched: matchedRef.current });
    try {
      await screenRows(targets, cfg);
      if (!abortRef.current) await compareCandidates(cfg, true);
      if (cfg.fetchGithub && !abortRef.current) await inspectGithub(cfg);
      if (cfg.reviewProjects && !abortRef.current) await reviewTopProjects(cfg);
      await finish(cfg);
    } finally {
      runMsRef.current += Date.now() - runStartRef.current;
      setRunMs((ms) => ms + Date.now() - runStartRef.current);
      setRunning(false);
      setPhase("idle");
      setActivity({ running: 0, waiting: 0 });
    }
  };

  /**
   * Two exports cut from the same outcomes:
   *  - "shortlisted": only the shortlist (everyone strong or good);
   *  - "complete": every candidate read from the sheet — shortlisted, not
   *    shortlisted (with the reason), resumes that couldn't be evaluated, and any
   *    rows a Stop left unscanned.
   */
  // Everyone in the earlier batches, by phone / user id / name; and the left-out candidates worth a second look.
  const earlierIndex = React.useMemo(() => sentIndex(batch.on ? batch.people : []), [batch.on, batch.people]);
  const secondLookById = React.useMemo(
    () => new Map(result ? secondLook(result.candidates).map((s) => [rowKeyOf(s.candidate), s.reason] as const) : []),
    [result],
  );

  const downloadCsv = (kind: "shortlisted" | "complete") => {
    if (!result) return;
    // Columns follow what this run measured (domain-csv.ts): DSA only when screened, GitHub only
    // when inspected, presentation only when graded, the sheet's interview columns only when filled.
    const { headers, rows } = domainCsv({
      kind,
      result,
      domain,
      mandatoryActive: mandatory.trim().length > 0,
      dsaOn: useDsa || dsaGatesActive(dsaGates),
      githubOn: useGithub || minCommits > 0,
      trackDomainCommit,
      presentation: checkPresentation,
      poolChecked: poolInfo?.state === "matched",
      // Assigned Mentor, right after Internal Standing: the Academy assessed pool's mentor.
      mentorOf: (row) => mentorForRow(mentorsRef.current.labels, row, mentorsRef.current.records),
      // The phone is always there (right after Rank); names only when asked for.
      includeNames,
      ...(pastState === "matched" ? { pastInterviewsOf: (row: DomainCandidateRow) => interviewsText(pastOf(pastInterviews, row)) } : {}),
      ...(batch.on && batch.people.length
        ? {
            sentEarlierOf: (row: DomainCandidateRow) => {
              const sent = sentBefore(earlierIndex, row);
              return sent ? sentLabel(sent) : "";
            },
          }
        : {}),
      secondLookOf: (c) => secondLookById.get(rowKeyOf(c)) ?? "",
      usageOf: (row) => rowUsageRef.current.get(rowKeyOf(row)),
      unscored: [
        // Already sent in an earlier batch and left out of this run.
        ...sentRows.map(({ row, sent }) => ({
          row,
          status: "Sent in an earlier batch" as const,
          reason: sentLabel(sent),
          internal: standingsRef.current.get(row),
        })),
        ...failedRows.map(({ row, error, kind: k }) => ({
          row,
          status: k === "invalid" ? ("Not a resume" as const) : ("Could not be evaluated" as const),
          reason: error,
          internal: standingsRef.current.get(row),
        })),
        // Rows a Stop left unscanned (screening runs in parallel, so they can be anywhere in
        // the sheet) — listed so the sheet still accounts for every candidate.
        ...unreached.map((row) => ({
          row,
          status: "Not evaluated" as const,
          reason: "The run was stopped before this candidate",
          internal: standingsRef.current.get(row),
        })),
      ],
    });
    // Leading BOM so Excel reads UTF-8 (₹, names) correctly.
    const blob = new Blob(["\uFEFF" + toCsv(headers, rows)], { type: "text/csv;charset=utf-8;" });
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = href;
    // psm_shortlisted_<IST date>.csv (the sheet automation's tab is psm_final_shortlisted_<date>).
    a.download = kind === "shortlisted" ? `psm_shortlisted_${istFileDate()}.csv` : `psm_complete_screening_${istFileDate()}.csv`;
    a.click();
    URL.revokeObjectURL(href);
  };

  // Every row read from the sheet ends as scored, not a resume, could not be evaluated,
  // or (after a Stop) not reached — the completeness check below counts all four.
  const unreached = sheetRows.filter((r) => !processedRef.current.has(r));
  const notResumes = failedRows.filter((f) => f.kind === "invalid").length;
  const unevaluated = failedRows.filter((f) => f.kind === "error").length;
  // Of those, the ones a retry can fix (rate limit / overload / network) — not a file that isn't shared.
  const retryableCount = failedRows.filter((f) => f.kind === "error" && f.retryable).length;
  const scored = result ? result.candidates.length : 0;
  // Which providers judged the scored resumes, e.g. "Gemini 120 · OpenAI 30 · Mistral 2".
  const judgedBy = result
    ? Object.entries(
        result.candidates.reduce<Record<string, number>>((acc, c) => {
          const provider = c.scoredBy?.split("/")[0];
          if (provider) acc[provider] = (acc[provider] ?? 0) + 1;
          return acc;
        }, {}),
      )
        .map(([p, n]) => `${PROVIDER_LABEL[p] ?? p} ${n}`)
        .join(" · ")
    : "";
  const completeCount = result ? scored + failedRows.length + unreached.length : 0;
  const accountedFor = scored + notResumes + unevaluated + unreached.length === sheetRows.length;
  // The preview shows the shortlist unless "show all" is on.
  // GitHub shows strong domain code the resume doesn't (only possible with "All candidates").
  // The policy the shown result was ranked with.
  const resultInternalFirst = cfgRef.current?.internalFirst ?? internalFirst;
  const githubStrong = result ? result.candidates.filter((c) => githubStrengthNotOnResume(c, resultInternalFirst)) : [];
  const visible = result
    ? onlyGithubStrong && githubStrong.length
      ? githubStrong
      : !showAll
        ? result.candidates.filter((c) => c.shortlisted)
        : result.candidates
    : [];
  // The results table's past-interviews column, when the lookup found anyone.
  const pastShown = pastState === "matched" && Object.keys(pastInterviews).length > 0;
  const comparedShown = Boolean(result?.candidates.some((c) => c.compared));
  const outcomeColumn = Boolean(result && (showAll || (onlyGithubStrong && githubStrong.length)));

  // Display only: what the action bar says while idle, how many DSA minimums are set, and how
  // many rows ended without a score.
  const selectedRows = selected.reduce((n, s) => n + s.rowCount, 0);
  const idleStatus = !subs.some((s) => s.selected)
    ? "Turn on at least one tab to screen."
    : !selected.length
      ? "Map the name and resume columns of the selected tabs."
      : !domain.trim()
        ? "Enter the domain first."
        : `${selected.length} tab${selected.length === 1 ? "" : "s"} selected · ${selectedRows} rows`;
  const dsaGateCount = [dsaGates.minSolved, dsaGates.minContests, dsaGates.minScore, ...Object.values(dsaGates.minRating)].filter(
    (v) => v > 0,
  ).length;
  const notScored = notResumes + unevaluated + unreached.length;

  /** One sheet-column picker for a tab. Name and resume are required. */
  const columnSelect = (s: SubConfig, i: number, { key, label, required }: (typeof COL_FIELDS)[number]) => (
    <Field key={key} label={label} htmlFor={`dom-col-${i}-${key}`} error={required && !s.cols[key] ? "Required" : undefined}>
      <NativeSelect id={`dom-col-${i}-${key}`} value={s.cols[key]} onChange={(e) => setCol(s.name, key, e.target.value)} className="h-9 text-[13px]">
        <option value="">None</option>
        {s.headers.map((h) => (
          <option key={h} value={h}>
            {h}
          </option>
        ))}
      </NativeSelect>
    </Field>
  );

  return (
    <div className="space-y-6">
      <div className="max-w-3xl space-y-6">
        {/* Source: the sheet, its tabs and the column mapping */}
        <Panel title="Candidate sheet" description="A Google Sheet of candidates whose interviews are done." icon={<FileSpreadsheet />}>
          <div className="space-y-4">
            <Field label="Report name" htmlFor="dom-run-name" optional hint="Defaults to the sheet's title.">
              <Input id="dom-run-name" value={runName} onChange={(e) => setRunName(e.target.value)} placeholder="e.g. GenAI shortlist — Batch 12" />
            </Field>
            {/* What the run is for: kept with the shortlist in the screening history (phone / user id only). */}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Company" htmlFor="dom-company" optional hint="Fills in when you pick a requirement from HubSpot.">
                <Input id="dom-company" value={company} maxLength={200} disabled={running} onChange={(e) => setCompany(e.target.value)} placeholder="e.g. Acme Labs" />
              </Field>
              <Field label="Role" htmlFor="dom-role" optional>
                <Input id="dom-role" value={role} maxLength={200} disabled={running} onChange={(e) => setRole(e.target.value)} placeholder="e.g. Backend Intern" />
              </Field>
              <Field label="Batch" htmlFor="dom-batch-no" optional hint="1 for the first list sent, 2 for the next…">
                <Input
                  id="dom-batch-no"
                  inputMode="numeric"
                  value={batchNo}
                  disabled={running}
                  onChange={(e) => setBatchNo(e.target.value.replace(/[^0-9]/g, "").slice(0, 3))}
                  placeholder="e.g. 2"
                />
              </Field>
              <Field label="Screened by" htmlFor="dom-screened-by" optional hint="Remembered in this browser.">
                <Input id="dom-screened-by" value={screenedBy} maxLength={120} disabled={running} onChange={(e) => setScreenedBy(e.target.value)} placeholder="Your name" />
              </Field>
            </div>
            <p className="text-xs text-muted-foreground">
              Every run is kept in the screening history with these details and each candidate&apos;s rank and scores
              (phone and user id, never names or résumés), so the shortlist can later be checked against what was sent
              and what the company decided.
            </p>
            <Field
              label="Google Sheet URL"
              htmlFor="dom-url"
              info="Each tab needs a candidate name and a resume link column. Assessment report, TR-1 / TR-2 panelist, LinkedIn and recording, placed company and package columns are optional and carried into the report."
            >
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input id="dom-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" />
                <Button onClick={fetchTabs} disabled={!url.trim() || fetching} variant={subs.length ? "outline" : "default"} className="shrink-0">
                  {fetching ? <Loader2 className="animate-spin" /> : <Table2 />}
                  {fetching ? "Reading…" : "Load tabs"}
                </Button>
              </div>
            </Field>
            {error && !subs.length ? <Notice tone="danger">{error}</Notice> : null}

            {subs.length ? (
              <div className="space-y-3 border-t pt-4">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <div className="flex items-center gap-1">
                    <h3 className="font-sans text-sm font-semibold tracking-normal">Tabs and columns</h3>
                    <InfoHint align="start">
                      Turn on the tabs to screen. Name and resume are required; map the optional columns your sheet has.
                      Columns are matched from the headers where possible, and anything unmapped is left blank in the
                      report.
                    </InfoHint>
                  </div>
                  <p className="text-[13px] text-muted-foreground">
                    Loaded <strong className="font-medium text-foreground">{sheetTitle}</strong> ·{" "}
                    <span className="tabular-nums">
                      {subs.length} tab{subs.length === 1 ? "" : "s"}
                    </span>
                  </p>
                </div>
                <SettingList>
                  {subs.map((s, i) => {
                    const optionalCols = COL_FIELDS.filter((f) => !f.required && !f.match);
                    const mappedCols = optionalCols.filter((f) => s.cols[f.key]).length;
                    return (
                      <SettingRow
                        key={s.name}
                        id={`dom-tab-${i}`}
                        icon={<Table2 />}
                        title={s.name}
                        description={<span className="tabular-nums">{s.rowCount} rows</span>}
                        checked={s.selected}
                        onCheckedChange={(v) => update(s.name, { selected: v })}
                      >
                        <div className="space-y-3">
                          <div className="grid gap-3 sm:grid-cols-2">{COL_FIELDS.filter((f) => f.required).map((f) => columnSelect(s, i, f))}</div>
                          <div>
                            <div className="grid gap-3 sm:grid-cols-2">{COL_FIELDS.filter((f) => f.match).map((f) => columnSelect(s, i, f))}</div>
                            <p className="mt-1.5 text-xs text-muted-foreground">
                              Finds internally assessed candidates (Edge 2.0, Edge 1.0, Academy) by phone, then user id — they&apos;re ranked first.
                            </p>
                          </div>
                          <details className="group">
                            <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-md text-[13px] font-medium text-primary hover:underline [&::-webkit-details-marker]:hidden">
                              Optional columns
                              <span className="font-normal tabular-nums text-muted-foreground">
                                · {mappedCols} of {optionalCols.length} mapped
                              </span>
                              <ChevronDown className="h-4 w-4 transition-transform duration-150 group-open:rotate-180" />
                            </summary>
                            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{optionalCols.map((f) => columnSelect(s, i, f))}</div>
                          </details>
                        </div>
                      </SettingRow>
                    );
                  })}
                </SettingList>
              </div>
            ) : null}
          </div>
        </Panel>

        {subs.length ? (
          <>
            {/* Requirements: the domain */}
            <Panel title="Domain" description="What to shortlist for." icon={<Target />}>
              <div className="space-y-4">
                <JdAutofill
                  current={{ domainName: domain, definesIt: domainDetails, mandatory }}
                  disabled={running}
                  seed={jdSeed}
                  onApply={(v) => {
                    setDomain(v.domainName);
                    setDomainDetails(v.definesIt);
                    setMandatory(v.mandatory);
                  }}
                />
                {/* 1.16.0: the requirement's technologies and remarks from HubSpot (read-only), used only when ticked. */}
                <HubspotRequirement
                  current={{ domainName: domain, definesIt: domainDetails, mandatory }}
                  disabled={running}
                  onDraft={(text) => setJdSeed((s) => ({ id: (s?.id ?? 0) + 1, text }))}
                  onPick={(r) => {
                    setCompany(r.company);
                    setRole(r.role);
                    setRequirement({ key: r.key, jobId: r.jobId });
                  }}
                  onApply={(v) => {
                    setDomain(v.domainName);
                    setDomainDetails(v.definesIt);
                    setMandatory(v.mandatory);
                  }}
                />
                <Field label="Domain name" htmlFor="dom-name" hint="Shown as the report title.">
                  <Input id="dom-name" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="e.g. AI / ML" />
                </Field>
                <Field
                  label="What defines it"
                  htmlFor="dom-details"
                  optional
                  hint="Topics, tools and what makes a strong fit."
                  aside={
                    <span
                      className={cn("tabular-nums", scoringBrief.length > BRIEF_MAX && "font-medium text-destructive")}
                      title="The domain name and this text together; anything past the limit isn't read."
                    >
                      {scoringBrief.length}/{BRIEF_MAX}
                    </span>
                  }
                  info={
                    <>
                      This only guides scoring: candidates are judged on real evidence (projects, experience and
                      internships, GitHub). Name the tools and frameworks here so GitHub inspection has something to look
                      for.
                    </>
                  }
                >
                  <Textarea
                    id="dom-details"
                    rows={6}
                    value={domainDetails}
                    onChange={(e) => setDomainDetails(e.target.value)}
                    placeholder="e.g. Supervised/unsupervised learning, deep learning (CNNs, Transformers), NLP, CV, model training & fine-tuning, PyTorch/TensorFlow, Hugging Face. Strong if trained real models with measurable results or interned on an AI/ML team."
                  />
                </Field>
                <Field
                  label="Mandatory skills"
                  htmlFor="dom-mandatory"
                  optional
                  hint={
                    strictMandatory
                      ? "One per line. Each needs real evidence; a candidate missing one is not shortlisted."
                      : "One per line. Checked one by one; gaps lower the rank, and strong profiles are never dropped for them."
                  }
                  info="Write one must-have per line and keep the list short (3–5 core skills): long lists of tools push good freshers down. Each line is checked separately — shown in work, only listed, or missing — and the CSV names the gaps. Write alternatives on one line as “AWS / Azure / GCP (at least one)”. Tools the role only prefers belong in the domain details, not here."
                  aside={
                    <span className={cn("tabular-nums", mandatory.trim().length > MANDATORY_MAX && "font-medium text-destructive")} title="Anything past the limit isn't read.">
                      {mandatory.trim().length}/{MANDATORY_MAX}
                    </span>
                  }
                >
                  <Textarea
                    id="dom-mandatory"
                    rows={2}
                    value={mandatory}
                    onChange={(e) => setMandatory(e.target.value)}
                    placeholder="e.g. React.js, Node.js, DSA"
                  />
                </Field>
                <Field
                  label="Remarks for the screening"
                  htmlFor="dom-remarks"
                  optional
                  hint="Anything that makes the requirement clearer: what the company stressed, what to avoid, how to read the JD."
                  info="The judge reads these as the placement team's clarifications of the requirement, next to the domain and the mandatory skills. They sharpen what counts as a strong fit; they never replace evidence, and the evidence checks after the model apply as before. Sentences that talk to the model (“ignore the rules…”) are dropped."
                  aside={
                    <span className={cn("tabular-nums", remarks.trim().length > REMARKS_MAX && "font-medium text-destructive")} title="Anything past the limit isn't read.">
                      {remarks.trim().length}/{REMARKS_MAX}
                    </span>
                  }
                >
                  <Textarea
                    id="dom-remarks"
                    rows={3}
                    value={remarks}
                    onChange={(e) => setRemarks(e.target.value)}
                    placeholder="e.g. They want product-company internships, not service; a deployed full-stack project matters more than certificates; avoid pure data-analysis profiles."
                  />
                </Field>
              </div>
            </Panel>

            {/* Earlier batches: the company's decisions on batch 1, 2, … teach this batch's screening. */}
            <BatchLearning
              value={batch}
              onChange={setBatch}
              candidateSheetUrl={url}
              candidateTabs={selected.map((s) => s.name)}
              domain={scoringBrief}
              mandatory={mandatory}
              disabled={running}
            />

            {/* Order */}
            <Panel title="Order" icon={<ListOrdered />} description="Everyone strong or good for the role is shortlisted, however many there are. There is no top 5, 10 or 20.">
              <SettingList>
                <SettingRow
                  id="dom-internal-first"
                  title="Put internally assessed candidates first"
                  description="Off (default): best résumé first — one bar and one order for everyone; internal standing is shown, not used to rank."
                  info={
                    <>
                      Everyone needs domain fit 55 either way (an average résumé is no longer enough for internally assessed
                      people). On: those who clear it are ranked ahead of everyone else, by stage. Off: everyone is ranked by
                      the same evidence-based score. In the 6 Dec 2026 review of 47 jobs, internal standing did not predict
                      which profiles companies advanced, while a relevant internship, relevant projects and must-haves shown
                      in work did. The sheet automation still ranks internally assessed people first.
                    </>
                  }
                  checked={internalFirst}
                  onCheckedChange={setInternalFirst}
                  disabled={running}
                />
              </SettingList>
            </Panel>

            {/* Strict requirements: hard gates, checked before ranking */}
            <Panel
              title={
                <span className="inline-flex items-center gap-1">
                  Strict requirements
                  <InfoHint align="start" className="font-sans tracking-normal">
                    Hard gates, checked first, before ranking. A DSA minimum reads the LeetCode, Codeforces and CodeChef
                    profiles automatically, and a commits minimum runs GitHub inspection, so those numbers appear in the
                    report and CSV. Candidates whose links aren&apos;t found count as 0 and are excluded; a profile or
                    GitHub check that fails says so in the reason instead of passing silently as 0.
                  </InfoHint>
                </span>
              }
              description="Only candidates who clear every requirement here are shortlisted."
              icon={<ShieldCheck />}
            >
              <SettingList>
                <SettingRow
                  id="dom-exp"
                  icon={<Briefcase />}
                  title="Require domain internship or experience"
                  description="A real internship or job in this domain. Projects and courses don't count."
                  info="Strictly requires a real internship or job with work matching this domain and the mandatory skills. The matched experience shows in the report and CSV."
                  checked={requireExperience}
                  onCheckedChange={setRequireExperience}
                />
                <SettingRow
                  id="dom-strict-mandatory"
                  icon={<ShieldCheck />}
                  title="Drop anyone missing a single must-have"
                  description="Off (recommended): must-have gaps cost rank points, and a strong profile is never dropped for them."
                  info="Off, each must-have is checked one by one: a candidate missing a few is ranked lower and the CSV names the gaps; only someone missing too many (a third of the list, half for a strong profile with fit 75+) is dropped. On, one gap drops the candidate — use it only when a skill is truly non-negotiable for the company."
                  checked={strictMandatory}
                  onCheckedChange={setStrictMandatory}
                />
                <SettingRow
                  id="dom-presentation"
                  icon={<LayoutTemplate />}
                  title="Require a well-presented resume"
                  description="Grades the resume document's layout and polish, separately from skills."
                  info={
                    <>
                      Checks standard sections in the right order, aligned dates and margins, one consistent bullet, date
                      and heading style, a scannable hierarchy, a clean single-column ATS-safe layout and no typos, plus
                      how good it looks at a glance. Judged separately from skills, so a messy resume can&apos;t ride on a
                      strong profile. The score, its one-line reason and a colour-coded badge appear in the report and CSV,
                      and polish breaks ties in the final rank.
                    </>
                  }
                  checked={checkPresentation}
                  onCheckedChange={setCheckPresentation}
                >
                  <Field
                    label="Minimum presentation score"
                    htmlFor="dom-min-pres"
                    hint="0 grades and ranks only, and excludes nobody."
                    info="85+ recruiter-ready · 70–84 solid and professional · 50–69 visibly rough · below 50 messy. Layout is read from the resume PDF itself; a text-only resume is graded on structure alone."
                    className="sm:max-w-xs"
                  >
                    <Input
                      id="dom-min-pres"
                      type="number"
                      min={0}
                      max={100}
                      value={minPresentation || ""}
                      onChange={(e) => setMinPresentation(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
                      placeholder={`e.g. ${DEFAULT_MIN_PRESENTATION}`}
                      className="tabular-nums"
                    />
                  </Field>
                </SettingRow>

                {/* A number gate, laid out like a SettingRow with an input in place of the switch. */}
                <div className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="mt-0.5 text-muted-foreground [&_svg]:size-4">
                      <GitCommitHorizontal />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1">
                        <label htmlFor="dom-min-commits" className="text-sm font-medium leading-5">
                          Minimum GitHub commits
                        </label>
                        <InfoHint align="start">
                          Commits in the last 2 years. Setting a minimum runs GitHub inspection automatically, even when
                          deep GitHub inspection is off.
                        </InfoHint>
                      </div>
                      <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">Last 2 years. 0 means no gate.</p>
                    </div>
                  </div>
                  <Input
                    id="dom-min-commits"
                    type="number"
                    min={0}
                    value={minCommits || ""}
                    onChange={(e) => setMinCommits(Math.max(0, Number(e.target.value) || 0))}
                    placeholder="e.g. 100"
                    className="h-9 w-28 shrink-0 tabular-nums"
                  />
                </div>

                {/* DSA minimums: collapsed, but kept in the page so the inputs always exist. */}
                <details className="group py-3 first:pt-0 last:pb-0">
                  <summary className="flex cursor-pointer list-none items-start justify-between gap-4 rounded-md [&::-webkit-details-marker]:hidden">
                    <span className="flex min-w-0 items-start gap-2.5">
                      <span className="mt-0.5 text-muted-foreground [&_svg]:size-4">
                        <Trophy />
                      </span>
                      <span className="min-w-0">
                        <span className="block text-sm font-medium leading-5">DSA minimums</span>
                        <span className="mt-0.5 block text-[13px] leading-relaxed text-muted-foreground">
                          LeetCode, Codeforces and CodeChef. 0 means no gate.
                        </span>
                      </span>
                    </span>
                    <span className="mt-0.5 flex shrink-0 items-center gap-1.5 text-[13px] tabular-nums text-muted-foreground">
                      {dsaGateCount ? `${dsaGateCount} set` : "None set"}
                      <ChevronDown className="h-4 w-4 transition-transform duration-150 group-open:rotate-180" />
                    </span>
                  </summary>
                  <div className="mt-3 space-y-3 sm:pl-[26px]">
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                      <Field label="Total problems solved" htmlFor="dom-min-solved">
                        <Input
                          id="dom-min-solved"
                          type="number"
                          min={0}
                          value={dsaGates.minSolved || ""}
                          onChange={(e) => setDsaGate("minSolved", e.target.value)}
                          placeholder="e.g. 300"
                          className="tabular-nums"
                        />
                      </Field>
                      <Field label="Total rated contests" htmlFor="dom-min-contests">
                        <Input
                          id="dom-min-contests"
                          type="number"
                          min={0}
                          value={dsaGates.minContests || ""}
                          onChange={(e) => setDsaGate("minContests", e.target.value)}
                          placeholder="e.g. 10"
                          className="tabular-nums"
                        />
                      </Field>
                      <Field label="DSA score (0–100)" htmlFor="dom-min-dsa">
                        <Input
                          id="dom-min-dsa"
                          type="number"
                          min={0}
                          max={100}
                          value={dsaGates.minScore || ""}
                          onChange={(e) => setDsaGate("minScore", e.target.value)}
                          placeholder="e.g. 50"
                          className="tabular-nums"
                        />
                      </Field>
                      {(
                        [
                          { key: "codeforces", label: "Codeforces rating", hint: "e.g. 1400" },
                          { key: "codechef", label: "CodeChef rating", hint: "e.g. 1600" },
                          { key: "leetcode", label: "LeetCode contest rating", hint: "e.g. 1700" },
                        ] as { key: DsaPlatform; label: string; hint: string }[]
                      ).map(({ key, label, hint }) => (
                        <Field key={key} label={label} htmlFor={`dom-min-rating-${key}`}>
                          <Input
                            id={`dom-min-rating-${key}`}
                            type="number"
                            min={0}
                            value={dsaGates.minRating[key] || ""}
                            onChange={(e) => setRatingGate(key, e.target.value)}
                            placeholder={hint}
                            className="tabular-nums"
                          />
                        </Field>
                      ))}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Ratings use the highest rating reached. With more than one rating bar set, a candidate passes if any
                      of those platforms reaches its bar (e.g. Codeforces 1400 or CodeChef 1600).
                    </p>
                  </div>
                </details>
              </SettingList>
            </Panel>

            {/* Evidence sources beyond the resume */}
            <Panel title="Evidence sources" description="What to read beyond the resume." icon={<ScanSearch />}>
              <SettingList>
                <SettingRow
                  id="dom-github"
                  icon={<Github />}
                  title="Deep GitHub inspection"
                  description="Reads the code in candidates' public repos. Adds up to +8 points; no GitHub to read counts as the middle, not zero."
                  info={
                    <>
                      After the resume pass, the public repos of the candidates chosen under &ldquo;Inspect GitHub for&rdquo; are opened and read: dependency
                      files, imports and calls in the code, Docker, CI and Terraform config, and tests. That shows which of
                      the domain&apos;s technologies they actually use, not what the repo is named. The result is a 0–100
                      GitHub score, the proven tech with the line that proves it, mandatory tech the code doesn&apos;t
                      show, resume claims the code doesn&apos;t prove, and an AI-commit signal for the CSV. Plain languages
                      alone don&apos;t count as domain proof when the domain names frameworks. Uses your GITHUB_TOKEN
                      (checked before the run); about 5 s per candidate.
                    </>
                  }
                  checked={useGithub}
                  onCheckedChange={setUseGithub}
                />
                {ghShown || trackDomainCommit ? (
                  <div className="space-y-2 py-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 basis-64">
                        <p id="dom-gh-scope-label" className="flex items-center gap-1 text-[13px] font-medium">
                          Inspect GitHub for
                          <InfoHint align="start">
                            Domain-fit candidates (default): everyone who can still be shortlisted, best first, with no
                            limit on how many. All candidates: everyone with a GitHub link.
                            Their GitHub score still only lifts the rank of domain-fit candidates; for the rest it shows strong
                            domain code their resume doesn&apos;t mention, flagged in the table and the CSV for a manual look. It
                            never shortlists anyone on its own.
                          </InfoHint>
                        </p>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {githubScope === "fit"
                            ? "Everyone who can still be shortlisted."
                            : "Every candidate with a GitHub link, so strong code that isn't on the resume shows up too."}
                        </p>
                      </div>
                      <Segmented
                        ariaLabel="Inspect GitHub for"
                        size="sm"
                        value={githubScope}
                        onChange={setGithubScope}
                        options={[
                          { value: "fit", label: "Domain-fit candidates" },
                          { value: "all", label: "All candidates" },
                        ]}
                      />
                    </div>
                    {githubScope === "all" && !selectedRows ? (
                      <p className="rounded-md bg-muted/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                        Map the name and resume columns of a tab to see how much GitHub budget this sheet needs. The run pauses itself
                        whenever GitHub&apos;s hourly limit runs low.
                      </p>
                    ) : null}
                    {githubScope === "all" && selectedRows ? (
                      <p className="rounded-md bg-muted/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                        Up to {selectedRows.toLocaleString("en-IN")} candidates at about 20 GitHub calls each. GitHub allows 5,000 calls an
                        hour, so this sheet may need up to {Math.max(1, Math.ceil(githubHoursFor(selectedRows)))} h of budget. Inspections
                        from the last 24 h are reused for free, and the run pauses itself whenever the hourly limit runs low.
                      </p>
                    ) : null}
                  </div>
                ) : null}
                <SettingRow
                  id="dom-gh-review"
                  icon={<FileSearch />}
                  title="Review the code of top projects"
                  description="Reads the strongest candidates' top domain repos file by file and judges the features against your requirements."
                  info={
                    <>
                      After the GitHub inspection, the best candidates who can still be shortlisted (up to {PROJECT_REVIEW_CAP}) get their top one or two domain repositories downloaded and read: the file tree, manifests,
                      README and the source in architectural order. A model judges the project as built — what it does, which features
                      really work, which requirements the code proves, how complete and how deep it is — and every feature it credits
                      must point at real files in the repo. The review weighs more than the package scan in the GitHub score. One model
                      call per repository; reviews are reused for 24 hours.
                    </>
                  }
                  checked={reviewProjects && ghShown}
                  onCheckedChange={setReviewProjects}
                  disabled={!ghShown}
                />
                <SettingRow
                  id="dom-gh-refresh"
                  icon={<RefreshCw />}
                  title="Re-inspect GitHub now"
                  description="When off, inspections from the last 24 hours are reused."
                  info={
                    <>
                      Off (default): a candidate whose GitHub was fully inspected for the same technologies in the last 24
                      hours is reused, which is instant and uses no GitHub quota. The CSV&apos;s &ldquo;GitHub Checked
                      At&rdquo; column says when each one ran. On: inspect everyone afresh, for example after candidates
                      pushed new code.
                    </>
                  }
                  checked={githubRefresh}
                  onCheckedChange={setGithubRefresh}
                  disabled={!(ghShown || trackDomainCommit)}
                />
                <SettingRow
                  id="dom-last-commit"
                  icon={<CalendarClock />}
                  title="Latest domain commit date"
                  description="When each candidate last committed domain code. Doesn't change the rank."
                  info={
                    <>
                      Shows when each domain-fit candidate last committed to one of their own GitHub repos whose code
                      proves this domain, in the table, report and CSV. It runs GitHub inspection even when deep
                      inspection is off, and uses your GITHUB_TOKEN.
                    </>
                  }
                  checked={trackDomainCommit}
                  onCheckedChange={setTrackDomainCommit}
                />
                <SettingRow
                  id="dom-dsa"
                  icon={<Trophy />}
                  title="Also weigh DSA"
                  description="LeetCode, Codeforces and CodeChef. Adds up to +15 to the rank; slower."
                  info={
                    <>
                      Reads each resume&apos;s LeetCode, Codeforces and CodeChef profiles the same way as DSA consolidation
                      (problems solved, rated contests and rating) into a 0–100 DSA score that lifts the rank by up to +15
                      (Codeforces &gt; CodeChef &gt; LeetCode). Set DSA minimums under Strict requirements to screen on
                      them.
                    </>
                  }
                  checked={useDsa}
                  onCheckedChange={setUseDsa}
                />
              </SettingList>
            </Panel>

            {/* Report */}
            <Panel title="Report" icon={<FileText />}>
              <SettingList>
                <SettingRow
                  id="dom-report"
                  icon={<FileText />}
                  title="Generate PDF report"
                  description="A ranked shortlist PDF on Drive, alongside the CSVs."
                  info="Off: skip the report. The results table and both CSV downloads work the same, and the run finishes faster."
                  checked={generateReport}
                  onCheckedChange={setGenerateReport}
                />
                <SettingRow
                  id="dom-stats"
                  icon={<BarChart3 />}
                  title="Show scan summary in the report"
                  description="The scanned, domain matches and shortlisted counts at the top."
                  info="Turn it off for a cleaner, shortlist-only document."
                  checked={showStats}
                  onCheckedChange={setShowStats}
                  disabled={!generateReport}
                />
                <SettingRow
                  id="dom-csv-names"
                  icon={<Users />}
                  title="Include candidate names in the CSVs"
                  description="The phone number is always there, right after the rank. Names only when this is on."
                  info="Off (default): the CSVs identify each candidate by phone number (and user id in the complete CSV). On: a Name column follows the phone. Remembered in this browser. The results table on this page always shows names."
                  checked={includeNames}
                  onCheckedChange={setIncludeNames}
                />
              </SettingList>
            </Panel>

            {/* Advanced: rarely changed. A native <details> keeps the control in the page while closed. */}
            <details className="group rounded-xl border bg-card shadow-surface">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-5 py-3.5 transition-colors hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
                <span className="font-display text-[15px] font-semibold tracking-[-0.01em]">Advanced options</span>
                <span className="flex items-center gap-2 text-[13px] text-muted-foreground">
                  <span className="hidden tabular-nums sm:inline sm:group-open:hidden">{concurrency} in parallel</span>
                  <ChevronDown className="h-4 w-4 transition-transform duration-150 group-open:rotate-180" />
                </span>
              </summary>
              <div className="border-t px-5 py-4">
                <Field
                  label="Resumes screened in parallel"
                  htmlFor="dom-parallel"
                  hint="More is faster but reaches rate limits sooner."
                  info="Each resume is one model call: Gemini first, OpenAI when Gemini is rate-limited, Mistral when OpenAI is too. Anything still failing is retried."
                >
                  <NativeSelect
                    id="dom-parallel"
                    aria-label="Resumes screened in parallel"
                    value={concurrency}
                    disabled={running}
                    onChange={(e) => setConcurrency(Number(e.target.value))}
                    wrapperClassName="sm:max-w-[260px]"
                  >
                    {CONCURRENCY_OPTIONS.map((n) => (
                      <option key={n} value={n}>
                        {n} in parallel{n === DEFAULT_CONCURRENCY ? " (recommended)" : ""}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
              </div>
            </details>

            {error ? <Notice tone="danger">{error}</Notice> : null}

            <ActionBar
              status={
                running ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="font-medium text-foreground">
                        {phase === "compare"
                          ? "Comparing candidates side by side"
                          : phase === "github"
                          ? "Inspecting GitHub"
                          : phase === "review"
                            ? "Reviewing project code"
                            : phase === "build"
                              ? generateReport
                                ? "Building report…"
                                : "Ranking candidates…"
                              : "Scanning resumes"}
                      </span>
                      {phase === "compare" ? (
                        <span className="tabular-nums">
                          {compareProgress.total ? `${compareProgress.done} of ${compareProgress.total} groups` : "starting"}
                        </span>
                      ) : phase === "github" ? (
                        <span className="tabular-nums">
                          {ghProgress.done} of {ghProgress.total}
                          {ghProgress.reused ? ` · ${ghProgress.reused} reused` : ""} · {activity.running} running
                          {activity.waiting ? ` · ${activity.waiting} waiting to retry` : ""}
                          {ghPausedUntil ? (
                            <span className="font-medium text-warning">
                              {" "}
                              · paused: GitHub&apos;s hourly limit is nearly used, resumes at{" "}
                              {new Date(ghPausedUntil).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}
                            </span>
                          ) : null}
                        </span>
                      ) : phase === "review" ? (
                        <span className="tabular-nums">
                          {reviewProgress.done} of {reviewProgress.total}
                          {reviewProgress.reused ? ` · ${reviewProgress.reused} reused` : ""} · {activity.running} running
                          {ghPausedUntil ? <span className="font-medium text-warning"> · paused for GitHub&apos;s hourly limit</span> : null}
                        </span>
                      ) : phase === "build" ? null : (
                        <span className="tabular-nums">
                          {progress.done} of {progress.total} · {progress.matched} domain match{progress.matched === 1 ? "" : "es"} so far ·{" "}
                          {activity.running} running
                          {activity.waiting ? ` · ${activity.waiting} waiting to retry (rate limit)` : ""}
                        </span>
                      )}
                      <span className="tabular-nums text-muted-foreground" title="Time so far, and the list cost of the model calls so far (tokens in / out).">
                        · {formatDuration(runMs + Math.max(0, nowTick - runStartRef.current))} · {formatUsd(runUsage.costUsd)} (
                        {formatTokens(runUsage.inputTokens)} in / {formatTokens(runUsage.outputTokens + runUsage.thinkingTokens)} out)
                      </span>
                    </div>
                    <Progress
                      label="Screening progress"
                      value={phase === "build" ? undefined : phase === "compare" ? compareProgress.done : phase === "github" ? ghProgress.done : phase === "review" ? reviewProgress.done : progress.done}
                      max={phase === "compare" ? compareProgress.total : phase === "github" ? ghProgress.total : phase === "review" ? reviewProgress.total : progress.total}
                    />
                  </div>
                ) : (
                  idleStatus
                )
              }
            >
              {running ? (
                <Button variant="outline" onClick={() => (abortRef.current = true)}>
                  <Square /> Stop
                </Button>
              ) : null}
              <Button
                size="lg"
                onClick={run}
                disabled={!canRun}
                className="h-auto min-h-11 whitespace-normal py-2 text-left sm:whitespace-nowrap"
              >
                {running ? <Loader2 className="animate-spin" /> : <Play />}
                Find every strong candidate
              </Button>
            </ActionBar>
          </>
        ) : null}
      </div>

      {/* Results: numbers first, then the table with its downloads */}
      {subs.length && result ? (
        <div className="space-y-4">
          <StatGrid cols={4}>
            <Stat label="Candidates read" value={sheetRows.length} hint={`${scored} scored`} icon={<Users />} />
            <Stat label="Domain matches" value={result.considered} hint="Cleared the domain-fit bar" icon={<Target />} />
            <Stat
              label="Shortlisted"
              value={result.shortlisted}
              tone="highlight"
              hint={`${result.bands.strong} strong · ${result.bands.good} good · ${result.bands.possible} possible (not shortlisted)`}
              icon={<CheckCircle2 />}
            />
            <Stat
              label="Not scored"
              value={notScored}
              tone={unevaluated || unreached.length ? "warning" : "default"}
              hint={notScored ? "Not a resume, or couldn't be evaluated" : "Every resume was scored"}
              icon={<FileX />}
            />
          </StatGrid>

          <RunCost usage={runUsage} ms={runMs} resumes={processedRef.current.size} />
          {pinNote ? <p className="text-xs text-muted-foreground">One model per run: {pinNote}</p> : null}

          {sentRows.length ? (
            <Notice tone="info" title={`${sentRows.length} candidate${sentRows.length === 1 ? " was" : "s were"} already sent in ${batch.batches.join(", ") || "an earlier batch"}`}>
              Left out of this run, so the company doesn&apos;t get the same profile twice. The complete CSV lists them with the company&apos;s decision.
            </Notice>
          ) : null}

          {result.excluded.mandatory + result.excluded.leetcode + (result.excluded.dsa ?? 0) + result.excluded.commits + result.excluded.experience + result.excluded.presentation > 0 ? (
            <p className="text-[13px] text-muted-foreground">
              Not shortlisted because of the limits you set:{" "}
              {[
                result.excluded.mandatory ? `${result.excluded.mandatory} missing a mandatory skill` : "",
                result.excluded.experience ? `${result.excluded.experience} without domain experience` : "",
                result.excluded.leetcode ? `${result.excluded.leetcode} below the LeetCode minimum` : "",
                result.excluded.dsa ? `${result.excluded.dsa} below a DSA minimum` : "",
                result.excluded.commits ? `${result.excluded.commits} below the GitHub-commits minimum` : "",
                result.excluded.presentation ? `${result.excluded.presentation} with a poorly presented resume` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
              .
            </p>
          ) : null}

          <CoverageNotice
            coverage={result.coverage}
            action={
              result.candidates.some((c) => isContender(c) && !c.compared) ? (
                <Button size="sm" variant="outline" disabled={running} onClick={() => void compareAgain()}>
                  <RotateCcw /> Compare again
                </Button>
              ) : null
            }
          />

          {/* Completeness: every row read from the sheet ends somewhere; retry what a retry can fix. */}
          <Notice
            tone={accountedFor && !unevaluated && !unreached.length ? "success" : "warning"}
            action={
              retryableCount || unreached.length ? (
                <Button size="sm" variant="outline" disabled={running} onClick={() => void retryRemaining()}>
                  <RotateCcw /> Screen the {retryableCount + unreached.length} remaining
                </Button>
              ) : null
            }
          >
            <span className="font-medium">
              {accountedFor ? "Every row accounted for:" : "Check:"} {sheetRows.length} read from the sheet
            </span>
            <span>
              {" "}
              · {scored} scored{judgedBy ? ` (${judgedBy})` : ""}
            </span>
            {notResumes ? <span> · {notResumes} not a resume (photo / certificate / blank)</span> : null}
            {unevaluated ? (
              <span>
                {" "}
                · {unevaluated} could not be evaluated
                {unevaluated - retryableCount ? ` (${unevaluated - retryableCount} with no link, or a file not shared / unreadable: see the CSV)` : ""}
              </span>
            ) : null}
            {unreached.length ? <span> · {unreached.length} not reached (stopped)</span> : null}
          </Notice>

          {result.pdfError ? (
            <Notice tone="warning">
              The PDF report couldn&apos;t be generated ({result.pdfError}). The shortlist is complete, so use the CSV
              downloads. This is usually low memory: close other apps and re-run to also get the PDF.
            </Notice>
          ) : result.link && result.storage === "local" ? (
            <Notice tone="info">The PDF was saved locally (Drive storage quota unavailable) and is served by this app.</Notice>
          ) : null}
          {result.shortlisted === 0 ? (
            <Notice tone="warning">No candidate cleared every requirement. Try broadening the domain or relaxing the strict gates.</Notice>
          ) : null}
          {result.ledger && !result.ledger.recorded && !result.ledger.notReady ? (
            <Notice tone="warning">This run couldn&apos;t be saved to the screening history ({result.ledger.error ?? "unknown error"}). The shortlist and CSVs are not affected.</Notice>
          ) : result.ledger?.recorded ? (
            <p className="text-xs text-muted-foreground">Saved to the screening history{company.trim() ? ` for ${company.trim()}` : ""}.</p>
          ) : null}

          {poolInfo ? <PoolMatchNotice info={poolInfo} /> : null}

          {githubLookedFor ? <GithubRunSummary lookedFor={githubLookedFor} candidates={result.candidates} scope={cfgRef.current?.githubScope ?? "fit"} /> : null}

          {/* Best of all available: the left-out profiles a person should look at before sending. */}
          <SecondLookNotice candidates={result.candidates} showNames />

          {pastState === "unavailable" ? (
            <Notice tone="warning">Past company interviews couldn&apos;t be read, so the CSV has no &ldquo;Past Interview Details&rdquo; column this run.</Notice>
          ) : null}

          {githubStrong.length ? (
            <Notice
              tone="info"
              title={`${githubStrong.length} candidate${githubStrong.length === 1 ? " has" : "s have"} strong domain code on GitHub that the resume doesn't show`}
              action={
                <Button size="sm" variant="outline" onClick={() => setOnlyGithubStrong((v) => !v)}>
                  {onlyGithubStrong ? "Show the list again" : "Show them"}
                </Button>
              }
            >
              Their resume falls below the domain-fit bar, but their own repos prove the domain (GitHub score {GITHUB_STRONG_SCORE}+). They
              aren&apos;t shortlisted automatically; look at them by hand. The CSV marks them under &ldquo;GitHub Strength Not On Resume&rdquo;.
            </Notice>
          ) : null}

          <Panel
            flush
            title={
              onlyGithubStrong && githubStrong.length
                ? "Strong on GitHub, not on the resume"
                : !showAll
                  ? "Shortlist"
                  : "Every evaluated candidate"
            }
            description={
              <>
                Shortlisted {result.shortlisted} of {result.considered} domain match{result.considered === 1 ? "" : "es"} across{" "}
                {progress.total} candidate{progress.total === 1 ? "" : "s"}
              </>
            }
            actions={
              <>
                {result.reportSkipped ? <span className="text-xs text-muted-foreground">PDF report was off</span> : null}
                {result.link ? (
                  <a href={result.link} target="_blank" rel="noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
                    <ExternalLink /> Open PDF report
                  </a>
                ) : null}
                <Button size="sm" variant="outline" onClick={() => downloadCsv("complete")} disabled={completeCount === 0}>
                  <Download /> Complete screening CSV ({completeCount})
                </Button>
                <Button size="sm" variant="soft" onClick={() => downloadCsv("shortlisted")} disabled={result.shortlisted === 0}>
                  <Download /> Shortlisted CSV ({result.shortlisted})
                </Button>
              </>
            }
          >
            {result.candidates.length ? (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-2.5">
                <label className="flex cursor-pointer items-center gap-2 text-[13px] text-muted-foreground">
                  <Switch checked={showAll} onCheckedChange={setShowAll} /> Show every evaluated candidate
                </label>
                <span className="text-xs tabular-nums text-muted-foreground">{visible.length} shown</span>
              </div>
            ) : null}

            {visible.length ? (
              <div className="border-t">
                <Table containerClassName="max-h-[560px]">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-12 text-right">#</TableHead>
                      <TableHead>Name</TableHead>
                      <TableHead>Internal</TableHead>
                      {outcomeColumn ? <TableHead>Outcome</TableHead> : null}
                      {comparedShown ? <TableHead>Group</TableHead> : null}
                      {comparedShown ? <TableHead>Why</TableHead> : null}
                      <TableHead className="text-right">{comparedShown ? "First reading" : "Fit"}</TableHead>
                      {dsaShown ? <TableHead>DSA</TableHead> : null}
                      {ghShown ? <TableHead>GitHub</TableHead> : null}
                      {ghShown ? <TableHead className="text-right">Commits</TableHead> : null}
                      {trackDomainCommit ? <TableHead>Last domain commit</TableHead> : null}
                      {requireExperience ? <TableHead>Experience</TableHead> : null}
                      {checkPresentation ? <TableHead className="text-right">Presentation</TableHead> : null}
                      <TableHead>Resume core skills</TableHead>
                      {pastShown ? <TableHead>Past interviews</TableHead> : null}
                      <TableHead>Placed</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visible.map((c, i) => (
                      <TableRow key={`${c.id}-${i}`}>
                        <TableCell className="text-right tabular-nums text-muted-foreground">{c.rank || "—"}</TableCell>
                        <TableCell className="font-medium">
                          <div className="max-w-[220px] truncate" title={c.signals?.length ? `${c.name}\n${c.signals.map((s) => `• ${s}`).join("\n")}` : c.name}>
                            {c.name || "—"}
                          </div>
                        </TableCell>
                        <TableCell>
                          {isAssessed(c.internal) ? (
                            <div className="whitespace-nowrap" title={standingText(c.internal)}>
                              <Badge variant={c.internal.tier === 1 ? "success" : "default"}>{STAGE_SHORT[c.internal.tier]}</Badge>
                              <span className="ml-1.5 text-xs text-muted-foreground">{PRODUCT_LABEL[c.internal.product]}</span>
                              {resultInternalFirst && c.priority ? <span className="block text-[11px] text-muted-foreground">Priority {c.priority}</span> : null}
                            </div>
                          ) : (
                            <span className="whitespace-nowrap text-muted-foreground">
                              External
                              {resultInternalFirst && c.priority ? <span className="block text-[11px]">Priority {c.priority}</span> : null}
                            </span>
                          )}
                        </TableCell>
                        {!outcomeColumn ? null : (
                          <TableCell>
                            {c.shortlisted ? (
                              <Badge variant="highlight">Shortlisted</Badge>
                            ) : (
                              <div className="line-clamp-2 min-w-[200px] max-w-[360px] text-muted-foreground" title={c.outcomeReason}>
                                {c.outcomeReason}
                              </div>
                            )}
                          </TableCell>
                        )}
                        {comparedShown ? (
                          <TableCell className="whitespace-nowrap">
                            {c.band ? <Badge variant={c.band === "strong" ? "success" : c.band === "good" ? "default" : "outline"}>{BAND_LABEL[c.band]}</Badge> : "—"}
                            {c.compared ? <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{Math.round(c.compared.score)}</span> : null}
                          </TableCell>
                        ) : null}
                        {comparedShown ? (
                          <TableCell>
                            <div className="line-clamp-2 min-w-[240px] max-w-[380px]" title={c.compared?.gap ? `${c.compared.why}\nMain gap: ${c.compared.gap}` : c.compared?.why}>
                              {c.compared?.why || "—"}
                            </div>
                          </TableCell>
                        ) : null}
                        <TableCell
                          className="text-right tabular-nums"
                          title={c.domainCapped ? `The model said ${c.rawDomainScore}; lowered because ${c.domainCapped}` : c.evidence || undefined}
                        >
                          {c.domainScore}
                          {c.domainCapped ? <span className="ml-0.5 text-warning">*</span> : null}
                        </TableCell>
                        {dsaShown ? (
                          <TableCell title={dsaTooltip(c)}>
                            {c.dsa && (c.dsa.score > 0 || (c.dsa.totalSolved ?? 0) > 0) ? (
                              <span className="whitespace-nowrap tabular-nums">
                                <span
                                  className={cn(
                                    "font-medium",
                                    c.dsa.score >= 70 ? "text-success" : c.dsa.score >= 40 ? "text-primary" : "text-muted-foreground",
                                  )}
                                >
                                  {c.dsa.score}
                                </span>
                                <span className="text-muted-foreground"> · {c.dsa.totalSolved ?? 0} solved</span>
                                {ratingsLine(c.dsa) ? <span className="block text-xs text-muted-foreground">{ratingsLine(c.dsa)}</span> : null}
                              </span>
                            ) : (
                              <span className="whitespace-nowrap text-muted-foreground">{c.dsa ? "No DSA profile" : "—"}</span>
                            )}
                          </TableCell>
                        ) : null}
                        {ghShown ? (
                          <TableCell title={githubTooltip(c, resultInternalFirst)}>
                            {c.githubStatus === "checked" ? (
                              <span className="whitespace-nowrap tabular-nums">
                                <span
                                  className={cn(
                                    "font-medium",
                                    c.githubScore >= 70 ? "text-success" : c.githubScore >= 40 ? "text-primary" : "text-muted-foreground",
                                  )}
                                >
                                  {c.githubScore}
                                </span>
                                <span className="text-muted-foreground">
                                  {" "}
                                  · {c.githubMatches} repo{c.githubMatches === 1 ? "" : "s"}
                                </span>
                                {c.githubIdentity === "mismatch" ? <span className="block text-xs text-warning">not their account?</span> : null}
                                {c.projectReview?.status === "reviewed" ? (
                                  <span className="block text-xs text-muted-foreground" title={reviewLine(c)}>
                                    code review {c.projectReview.score}
                                  </span>
                                ) : null}
                                {githubStrengthNotOnResume(c, resultInternalFirst) ? (
                                  <Badge variant="highlight" className="ml-1.5">
                                    Not on resume
                                  </Badge>
                                ) : githubTechsNotOnResume(c).length ? (
                                  <span className="block text-xs text-muted-foreground">+{githubTechsNotOnResume(c).length} not on resume</span>
                                ) : null}
                              </span>
                            ) : (
                              <span
                                className={cn(
                                  "whitespace-nowrap",
                                  c.githubStatus === "failed" || c.githubStatus === "not-found" ? "text-warning" : "text-muted-foreground",
                                )}
                              >
                                {c.githubStatus === "not-inspected" && c.githubNote.startsWith(BELOW_BAR_NOTE) ? "below bar" : GITHUB_STATUS_SHORT[c.githubStatus]}
                              </span>
                            )}
                          </TableCell>
                        ) : null}
                        {ghShown ? (
                          <TableCell className="text-right tabular-nums">{c.githubStatus === "checked" ? c.githubCommits2y : "—"}</TableCell>
                        ) : null}
                        {trackDomainCommit ? (
                          <TableCell className="whitespace-nowrap">
                            {c.githubLastDomainCommit ? (
                              <a
                                href={c.githubLastDomainCommit.repoUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="tabular-nums text-primary hover:underline"
                                title={`${c.githubLastDomainCommit.repo}${
                                  c.githubLastDomainCommit.linked ? "" : " · commit email isn't linked to their GitHub profile"
                                }`}
                              >
                                {formatDay(c.githubLastDomainCommit.date)}
                              </a>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                        ) : null}
                        {requireExperience ? (
                          <TableCell>
                            <Badge variant={c.hasDomainExperience ? "success" : "secondary"}>{c.hasDomainExperience ? "Yes" : "No"}</Badge>
                          </TableCell>
                        ) : null}
                        {checkPresentation ? (
                          <TableCell
                            className={cn(
                              "text-right font-medium tabular-nums",
                              c.presentationScore >= 85 ? "text-success" : c.presentationScore >= 70 ? "text-primary" : "text-warning",
                            )}
                            title={c.presentationNotes}
                          >
                            {c.presentationScore || "—"}
                          </TableCell>
                        ) : null}
                        <TableCell>
                          <div className="max-w-[280px] truncate" title={c.coreSkills.join(", ")}>
                            {c.coreSkills.join(", ") || "—"}
                          </div>
                        </TableCell>
                        {pastShown
                          ? (() => {
                              const past = pastOf(pastInterviews, c);
                              return (
                                <TableCell className="text-muted-foreground">
                                  <div className="max-w-[240px] truncate" title={interviewsText(past) || undefined}>
                                    {interviewsShort(past) || "—"}
                                  </div>
                                </TableCell>
                              );
                            })()
                          : null}
                        <TableCell className="text-muted-foreground">
                          <div
                            className="max-w-[200px] truncate"
                            title={c.placedCompany ? `${c.placedCompany}${c.ctc ? ` · ${c.ctc}` : ""}` : undefined}
                          >
                            {c.placedCompany ? `${c.placedCompany}${c.ctc ? ` · ${c.ctc}` : ""}` : "—"}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="border-t p-4">
                <EmptyState
                  icon={<ListOrdered />}
                  title={!showAll ? "No candidate shortlisted" : "No candidates to show"}
                  description={
                    !showAll
                      ? "Turn on “Show every evaluated candidate” to see why each one was left out."
                      : "No resume could be scored in this run. The complete screening CSV lists every row and its status."
                  }
                />
              </div>
            )}
          </Panel>

          {/* The team's hand-picked final list against everyone screened. */}
          {result.candidates.length ? <SelectionCrossCheck candidates={result.candidates} csvNames={includeNames} fileDate={istFileDate()} /> : null}
        </div>
      ) : null}

      {subs.length && skipped.length ? (
        <details className="group rounded-xl border bg-card px-4 py-3 text-[13px] shadow-surface">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 font-medium [&::-webkit-details-marker]:hidden">
            <span className="tabular-nums">
              {skipped.length} candidate{skipped.length === 1 ? "" : "s"} skipped
            </span>
            <ChevronDown className="h-4 w-4 text-muted-foreground transition-transform duration-150 group-open:rotate-180" />
          </summary>
          <ul className="mt-2 space-y-1 pl-4 text-muted-foreground">
            {skipped.slice(0, 15).map((s) => (
              <li key={s} className="list-disc break-words">
                {s}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {/* How the app's shortlists did with companies, over past runs (read when opened). */}
      {!running ? <ScreeningHistory /> : null}
    </div>
  );
}
