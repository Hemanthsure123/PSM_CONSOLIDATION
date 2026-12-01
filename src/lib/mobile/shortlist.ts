import "server-only";
import { withSheetsRetry } from "@/lib/automation/control-sheet";
import { destinationTabName } from "@/lib/automation/instructions";
import type { JobRow } from "@/lib/automation/store";
import { UserError } from "@/lib/mobile/http";
import { getSheetsWriter } from "@/lib/sheets";

/**
 * The delivered shortlist in the app (PSM 1.15.0): the rows this job wrote to its
 * psm_final_shortlisted_<date> tab, read back by column name, so the mentor reviews the shortlist
 * on the phone exactly as the sheet has it (shortlisted first by rank, then the others with the
 * reason they weren't shortlisted). The sheet stays the source of truth; nothing here writes.
 */

export interface ShortlistCandidateDto {
  rank: number | null;
  name: string;
  phone: string;
  shortlisted: boolean;
  priority: string;
  rankScore: number | null;
  domainScore: number | null;
  meetsMandatory: boolean | null;
  experience: string;
  coreSkills: string[];
  signals: string[];
  flags: string[];
  /** Not shortlisted: why. */
  reason: string;
  resumeUrl: string | null;
  githubUrl: string | null;
  githubFit: number | null;
  internalStanding: string;
  mentor: string;
  sourceTab: string;
}

export interface ShortlistDto {
  jobId: string;
  company: string;
  tab: string;
  tabUrl: string | null;
  deliveredAt: string;
  shortlisted: ShortlistCandidateDto[];
  /** The others (complete screening), best first; at most 100. */
  others: ShortlistCandidateDto[];
  othersTotal: number;
}

const q = (tab: string) => `'${tab.replace(/'/g, "''")}'`;
const num = (s: string) => {
  const n = Number(String(s).replace(/[^0-9.-]/g, ""));
  return s.trim() && Number.isFinite(n) ? n : null;
};
const lines = (s: string) =>
  s
    .split(/\n+/)
    .map((x) => x.replace(/^\s*[•\-*]\s*/, "").trim())
    .filter(Boolean);
const link = (s: string) => s.match(/https?:\/\/\S+/)?.[0] ?? null;
const OTHERS_MAX = 100;

/** The rows of [jobId] in a delivered tab (header + rows as read), by column name. Pure: tested in scripts/shortlist-selftest.ts. */
export function shortlistRows(values: string[][], jobId: string): { shortlisted: ShortlistCandidateDto[]; others: ShortlistCandidateDto[]; deliveredAt: string } {
  const header = (values[0] ?? []).map((h) => String(h ?? "").trim());
  const col = (name: string) => header.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const at = {
    job: col("Job ID"),
    delivered: col("Delivered At"),
    phone: col("Mobile Number"),
    rank: col("Rank"),
    name: col("Name"),
    status: col("Status"),
    reason: col("Not Shortlisted Because"),
    flags: col("Review Flags"),
    source: col("Source Tab"),
    priority: col("Priority"),
    rankScore: col("Rank Score"),
    domainScore: col("Domain Score"),
    mandatory: col("Meets Mandatory"),
    experience: col("Domain Experience"),
    skills: col("Resume Core Skills"),
    signals: col("Signals"),
    resume: col("Resume"),
    github: col("GitHub Profile"),
    githubFit: col("GitHub Fit Score"),
    standing: col("Internal Standing"),
    mentor: col("Mentor"),
  };
  if (at.job < 0 || at.name < 0) return { shortlisted: [], others: [], deliveredAt: "" };
  const cell = (r: string[], i: number) => (i >= 0 ? String(r[i] ?? "").trim() : "");
  let deliveredAt = "";
  const rows = values
    .slice(1)
    .filter((r) => cell(r, at.job) === jobId && cell(r, at.name))
    .map((r): ShortlistCandidateDto => {
      deliveredAt ||= cell(r, at.delivered);
      const mandatory = cell(r, at.mandatory).toLowerCase();
      return {
        rank: num(cell(r, at.rank)),
        name: cell(r, at.name),
        phone: cell(r, at.phone),
        shortlisted: cell(r, at.status).toLowerCase() === "shortlisted",
        priority: cell(r, at.priority),
        rankScore: num(cell(r, at.rankScore)),
        domainScore: num(cell(r, at.domainScore)),
        meetsMandatory: mandatory === "yes" ? true : mandatory === "no" ? false : null,
        experience: cell(r, at.experience).slice(0, 600),
        coreSkills: cell(r, at.skills)
          .split(/,\s*/)
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 15),
        signals: lines(cell(r, at.signals)).slice(0, 8),
        flags: lines(cell(r, at.flags)).slice(0, 8),
        reason: cell(r, at.reason).slice(0, 400),
        resumeUrl: link(cell(r, at.resume)),
        githubUrl: link(cell(r, at.github)),
        githubFit: num(cell(r, at.githubFit)),
        internalStanding: cell(r, at.standing).slice(0, 200),
        mentor: cell(r, at.mentor),
        sourceTab: cell(r, at.source),
      };
    });
  const byRank = (a: ShortlistCandidateDto, b: ShortlistCandidateDto) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || (b.rankScore ?? -1) - (a.rankScore ?? -1) || (b.domainScore ?? -1) - (a.domainScore ?? -1);
  return {
    shortlisted: rows.filter((r) => r.shortlisted).sort(byRank),
    others: rows.filter((r) => !r.shortlisted).sort(byRank),
    deliveredAt,
  };
}

/** GET /jobs/{jobId}/shortlist: the delivered rows, read from the job's tab. 409 before anything was delivered. */
export async function jobShortlist(job: JobRow): Promise<ShortlistDto> {
  const result = job.result;
  // The early shortlist is written before the job has a result: its tab is named by the run date.
  const tab = result?.destinationTab || (job.runDate ? destinationTabName(job.runDate) : "");
  const spreadsheetId = job.plan?.sourceSpreadsheetId ?? "";
  if (!tab || !spreadsheetId) throw new UserError(409, "Nothing has been delivered for this screening yet.", "not_delivered");
  const res = await withSheetsRetry(() => getSheetsWriter().spreadsheets.values.get({ spreadsheetId, range: q(tab) })).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    // A tab renamed or deleted in the sheet is gone for good, not a passing failure.
    if (/unable to parse range/i.test(message)) throw new UserError(404, `The tab "${tab}" isn't in the sheet any more (renamed or deleted).`, "tab_missing");
    throw new UserError(503, `The shortlist tab can't be read right now (${message.slice(0, 120)}).`, "sheets_unavailable");
  });
  const values = ((res.data.values ?? []) as unknown[][]).map((r) => r.map((c) => String(c ?? "")));
  const rows = shortlistRows(values, job.id);
  // Nothing of this job in the tab: someone cleared or rewrote it (never "nobody shortlisted").
  if (!rows.shortlisted.length && !rows.others.length) {
    throw new UserError(404, `This screening's rows aren't in the tab "${tab}" any more (it was edited). Open the sheet to check.`, "not_in_tab");
  }
  return {
    jobId: job.id,
    company: job.companyName,
    tab,
    tabUrl: result?.destinationUrl ?? null,
    deliveredAt: rows.deliveredAt,
    shortlisted: rows.shortlisted,
    others: rows.others.slice(0, OTHERS_MAX),
    othersTotal: rows.others.length,
  };
}
