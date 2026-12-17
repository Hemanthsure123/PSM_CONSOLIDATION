"use server";

import { coverageOf } from "@/lib/domain-coverage";
import { htmlToPdf } from "@/lib/pdf";
import { buildDomainReportHtml, type DomainCardInput } from "@/lib/domain-report-template";
import { storePdf } from "@/lib/report-storage";
import { buildJdTechSpec, checkGithubAccess, describeJdTechSpec } from "@/lib/github-analysis";
import { mapWithConcurrency } from "@/lib/rate-limit";
import { GITHUB_BATCH_SIZE, combinedScore, githubEvidenceScore, type MandatoryPolicy } from "@/lib/domain-scoring";
import { rankCandidates, rankedOutcomes } from "@/lib/domain-ranking";
import { candidateKeywordSignals, candidateSignals } from "@/lib/domain-signals";
import { isAssessed } from "@/lib/pool/match";
import type { InternalStanding } from "@/lib/pool/types";
import { bestRating, type DsaGates } from "@/lib/dsa-scoring";
import {
  inspectDomainGithub,
  screenDomainCandidate,
  type DomainScreenOptions,
  type GithubInspectInput,
  type GithubInspectResult,
} from "@/lib/domain-screen";
import { recordScreeningRun, type LedgerStatus } from "@/lib/screening-ledger";
import type { LedgerInput } from "@/lib/screening-ledger-rows";
import { slugify } from "@/lib/utils";
import type { ActionResult, DomainCandidate, DomainCandidateOutcome, DomainCandidateRow, DomainReportResult } from "@/lib/types";

/**
 * Assess ONE candidate's fit for `domain`. The browser now screens candidates in
 * parallel through /api/domain/analyze (server actions from one page run one at a
 * time); this action stays for callers that still use it. See domain-screen.ts.
 */
export async function analyzeDomainCandidate(
  row: DomainCandidateRow,
  opts: DomainScreenOptions,
): Promise<ActionResult<DomainCandidate>> {
  const res = await screenDomainCandidate(row, opts);
  return res.ok ? { ok: true, data: res.candidate } : { ok: false, error: res.error };
}

/**
 * Before a run that inspects GitHub: is the token usable, how much quota is left, and
 * which technologies will the deep inspection look for? A rejected or exhausted token
 * fails the run up front with a clear message — instead of every candidate silently
 * scoring 0 on GitHub (and a commits gate then dropping all of them).
 */
export async function checkGithubForDomain(
  domain: string,
  mandatory: string,
): Promise<ActionResult<{ remaining: number; limit: number; resetAt: string; core: string[]; languages: string[] }>> {
  const access = await checkGithubAccess();
  if (!access.ok) return { ok: false, error: access.message };
  const techs = describeJdTechSpec(buildJdTechSpec(mandatory, domain, { modelledOnly: true }));
  return { ok: true, data: { remaining: access.remaining, limit: access.limit, resetAt: access.resetAt, ...techs } };
}

/**
 * Deep-inspect a small batch of domain-fit candidates concurrently. The browser now
 * inspects in parallel through /api/domain/github; this action stays for callers that
 * still use it.
 */
export async function inspectGithubBatch(
  inputs: GithubInspectInput[],
  domain: string,
  mandatory: string,
): Promise<ActionResult<GithubInspectResult[]>> {
  try {
    const results = await mapWithConcurrency(inputs, GITHUB_BATCH_SIZE, (input) => inspectDomainGithub(input, domain, mandatory));
    return { ok: true, data: results };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "GitHub inspection failed." };
  }
}

/**
 * Keep the candidates who fit, rank them, shortlist everyone strong or good (no count limit), render the
 * shortlist report and store it (Drive, falling back to a local file). The returned `candidates` feed the
 * CSV + preview table: every scanned candidate with its outcome.
 */
export async function buildDomainReport(
  candidates: DomainCandidate[],
  opts: {
    domain: string;
    runName: string;
    resumesScanned: number;
    useDsa: boolean;
    useGithub: boolean;
    /** Show each candidate's latest domain commit date (looked up during GitHub inspection). */
    showDomainCommit: boolean;
    /** Show the scan-summary stat strip in the report. */
    showStats: boolean;
    /** Build and store the PDF report. Off = rank and return the outcomes only (table + CSVs). Default on. */
    generateReport?: boolean;
    /** Strict gates. 0 disables a numeric gate; the *Active flags gate on booleans. */
    /** @deprecated LeetCode-only gate of older clients — use `dsaGates.minSolved`. */
    minLeetcode?: number;
    /** DSA gates (solved / contests / rating / DSA score across LeetCode, Codeforces, CodeChef). */
    dsaGates?: DsaGates;
    minCommits: number;
    mandatoryActive: boolean;
    /** "recall" (default): must-have gaps are a rank penalty and strong profiles are never dropped for them; "strict": one gap drops. */
    mandatoryPolicy?: MandatoryPolicy;
    requireExperience: boolean;
    /** Resume presentation was graded (shows the score in the report/CSV). */
    checkPresentation: boolean;
    /** Presentation gate; 0 = grade and rank on it, but exclude nobody. */
    minPresentation: number;
    /** The eligible pool was looked up (a phone / user id column was mapped) — for the Signals. */
    poolChecked?: boolean;
    /**
     * Internally assessed people first, with the 40 bar for them (absent = yes: the sheet automation's
     * policy). Off = best résumé first: one bar and one order by the rank score for everyone.
     */
    internalFirst?: boolean;
    /** Résumés that couldn't be read or scored (they count against the run's coverage). */
    unscored?: number;
    /** Links that open a photo, a certificate or a blank file. */
    notResumes?: number;
    /** Record the run in the screening ledger (migration 027) — best effort, never fails the report. */
    ledger?: LedgerInput;
  },
): Promise<ActionResult<DomainReportResult>> {
  const { domain, runName, resumesScanned, useDsa, useGithub, showDomainCommit, showStats, minCommits, mandatoryActive, requireExperience, checkPresentation, minPresentation } = opts;
  const internalFirst = opts.internalFirst !== false;
  const gates = {
    mandatoryActive,
    mandatoryPolicy: opts.mandatoryPolicy ?? ("recall" as const),
    requireExperience,
    minLeetcode: opts.minLeetcode ?? 0,
    dsaGates: opts.dsaGates,
    minCommits,
    checkPresentation,
    minPresentation,
  };

  // Domain-fit floor, the strict gates and the order (src/lib/domain-ranking.ts — shared with the golden-set eval).
  const rankOpts = { gates, useGithub, checkPresentation, useDsa, internalFirst };
  const rankResult = rankCandidates(candidates, rankOpts);
  const { matches, ranked, excluded } = rankResult;
  const considered = matches.length;

  // GitHub shown on a card only when it counted: an account that clearly belongs to someone else doesn't.
  const ghShown = (c: DomainCandidate) => useGithub && c.githubIdentity !== "mismatch";
  const cards: DomainCardInput[] = ranked.map((c, i) => ({
    rank: i + 1,
    name: c.name,
    coreSkills: c.coreSkills,
    evidence: c.evidence,
    experience: c.experience,
    resumeUrl: c.resumeUrl,
    assessmentReport: c.assessmentReport,
    tr1Panelist: c.tr1Panelist,
    tr1PanelLinkedin: c.tr1PanelLinkedin,
    tr1Recording: c.tr1Recording,
    tr2Panelist: c.tr2Panelist,
    tr2PanelLinkedin: c.tr2PanelLinkedin,
    tr2Recording: c.tr2Recording,
    placedCompany: c.placedCompany,
    ctc: c.ctc,
    githubProfile: c.githubProfile,
    githubMatches: ghShown(c) ? c.githubMatches : 0,
    githubScore: ghShown(c) ? githubEvidenceScore(c) : 0,
    githubTechs: ghShown(c) ? c.githubTechs : [],
    projectReview:
      ghShown(c) && c.projectReview?.status === "reviewed" && c.projectReview.reviews[0]
        ? {
            repo: c.projectReview.reviews[0].repo,
            repoUrl: c.projectReview.reviews[0].repoUrl,
            summary: c.projectReview.reviews[0].summary,
            features: c.projectReview.reviews[0].features.map((f) => f.name).slice(0, 5),
          }
        : undefined,
    githubTopRepos: ghShown(c) ? c.githubTopRepos : [],
    // Presentation shown only when it was actually graded this run.
    presentationScore: checkPresentation ? c.presentationScore : 0,
    presentationNotes: checkPresentation ? c.presentationNotes : "",
    showPresentation: checkPresentation,
    // Coding stats shown only when the relevant fetch was enabled.
    leetcodeSolved: useDsa ? c.leetcodeSolved : 0,
    codeforcesSolved: useDsa ? c.codeforcesSolved : 0,
    codechefSolved: useDsa ? (c.dsa?.codechef.solved ?? 0) : 0,
    dsaScore: useDsa ? (c.dsa?.score ?? 0) : 0,
    ratings: useDsa && c.dsa
      ? { codeforces: bestRating(c.dsa.codeforces), codechef: bestRating(c.dsa.codechef), leetcode: bestRating(c.dsa.leetcode) }
      : { codeforces: null, codechef: null, leetcode: null },
    githubCommits2y: ghShown(c) ? c.githubCommits2y : 0,
    lastDomainCommit: showDomainCommit ? c.githubLastDomainCommit : null,
    assessedLine: assessedLine(c.internal),
    showCoding: useDsa || useGithub || showDomainCommit,
  }));

  // Every evaluated candidate gets an outcome (the shortlist CSV and the
  // complete-screening CSV are both cut from this on the client):
  //   1. the shortlist, best first — rank = position;
  //   2. those who cleared every gate but are only "possible" — their rank continues;
  //   3. everyone a gate or the domain-fit bar dropped — strongest first, with the reason.
  const outcomes: DomainCandidateOutcome[] = rankedOutcomes(rankResult, rankOpts);
  // The rank score and, line by line, why each candidate is where they are (the CSV's Signals).
  const signalCtx = {
    useGithub,
    githubChecked: useGithub || minCommits > 0 || showDomainCommit,
    useDsa,
    checkPresentation,
    mandatoryActive,
    requireExperience,
    shortlisted: ranked.length,
    poolChecked: Boolean(opts.poolChecked),
    internalFirst,
  };
  for (const o of outcomes) {
    o.rankScore = combinedScore(o, useGithub, checkPresentation, useDsa);
    o.signals = candidateSignals(o, signalCtx);
    o.signalsUsed = candidateKeywordSignals(o, signalCtx);
  }
  const inBand = (b: string) => outcomes.filter((o) => o.band === b).length;
  const base = {
    shortlisted: cards.length,
    considered,
    candidates: outcomes,
    excluded,
    bands: { strong: inBand("strong"), good: inBand("good"), possible: inBand("possible") },
    coverage: coverageOf(outcomes, { unscored: opts.unscored ?? 0, notResumes: opts.notResumes, useGithub }),
  };
  // The screening ledger: best effort (bounded wait), never fails the report.
  const ledger = async (link = ""): Promise<{ ledger?: LedgerStatus }> => (opts.ledger ? { ledger: await recordScreeningRun(outcomes, opts.ledger, link) } : {});

  // Report switched off: same ranking and outcomes, just no PDF render / upload.
  if (opts.generateReport === false) {
    return { ok: true, data: { link: "", storage: "local", ...base, reportSkipped: true, ...(await ledger()) } };
  }

  try {
    const html = buildDomainReportHtml({
      runName,
      domain: domain.trim(),
      resumesScanned,
      candidatesConsidered: considered,
      candidates: cards,
      showStats,
    });
    // Multi-page: ten cards will not fit on one A4 and must not be clipped.
    const pdf = await htmlToPdf(html, { singlePage: false });
    const fileName = `Domain-${slugify(domain || "shortlist")}-shortlisted${cards.length}.pdf`;
    const stored = await storePdf(pdf, fileName);
    return { ok: true, data: { link: stored.link, storage: stored.storage, ...base, ...(await ledger(stored.storage === "drive" ? stored.link : "")) } };
  } catch (err) {
    // The PDF failed (commonly Chromium can't start under memory pressure) — but
    // the analysis is done, so return the ranked shortlist anyway. The client
    // still shows the table and offers the CSV; only the PDF link is missing.
    const message = err instanceof Error ? err.message : "Unknown error.";
    console.error("[buildDomainReport] pdf/store failed (shortlist preserved):", message);
    return { ok: true, data: { link: "", storage: "local", ...base, pdfError: message, ...(await ledger()) } };
  }
}

/**
 * The company-facing line for an internally assessed candidate — what they cleared, in
 * plain words (internal product names stay internal). "" = external.
 */
function assessedLine(internal: InternalStanding | null | undefined): string {
  if (!isAssessed(internal)) return "";
  if (internal.tier === 1) return "Cleared NxtWave's top-level technical interview";
  if (internal.tier === 2) return "Cleared NxtWave's first-round technical interview";
  return "Cleared NxtWave's coding assessment";
}
