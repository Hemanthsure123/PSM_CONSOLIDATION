import "server-only";
import { createHash } from "node:crypto";
import { query, transaction } from "@/lib/db/client";
import { UserError } from "@/lib/mobile/http";
import { dayOf, normRound, type PrepRow } from "@/lib/mobile/preps/parse";
import { readPrepSnapshot } from "@/lib/mobile/preps/sheet";
import { listRoster, matchMentor, type RosterUser } from "@/lib/mobile/roster";
import {
  cleanTags,
  isPoolTrack,
  isPriority,
  POOL_TRACKS,
  type PoolTrack,
  type Priority,
  TRACK_LABEL,
} from "@/lib/mobile/pool/parse";
import { bestOutcome, bestStatus, isActiveStatus, type ShareDto, type ShareOutcome, type ShareStatus, STATUS_RANK } from "@/lib/mobile/pool/shares";
import { lastSharesSync, type ShareRow, sharesByUid } from "@/lib/mobile/pool/shares-store";
import { groupKeyOf, type PoolGroupDto, poolGroups, poolSummary, type PoolSummaryDto } from "@/lib/mobile/pool/summary";
import { lastPoolSync } from "@/lib/mobile/pool/sync";
import { assessmentInfo, type AssessmentScore } from "@/lib/pool/scores/catalogue";
import { scoresFor } from "@/lib/pool/scores/queries";
import { rsaDocumentsForPhone } from "@/lib/rsa/list";
import { feedbackDocsForDetail } from "@/lib/feedback-docs/docs";
import { type AppliedCompany, appliedCompaniesByUid, applicationsOf, applyingFor } from "@/lib/mobile/pool/applying";
import { sameCompany } from "@/lib/mobile/pool/companies-model";
import { candidateCompanies } from "@/lib/mobile/pool/candidate-companies";
import { companyRefs } from "@/lib/mobile/pool/companies";
import type { ApplyingDto } from "@/lib/mobile/pool/applying-model";

/**
 * Academy priority pool — what the app reads and what mentors change.
 *
 * Who sees whom (1.10.0): everyone signed in sees every Academy assessed candidate, assigned or
 * not. Changes (priority, track, tags, resumes, contact log, meetings) are allowed to the assigned
 * mentor (the MENTOR cell names them: roster name or alias), leads and admins; the server enforces
 * it (403 not_your_candidate), the app only hides the buttons. The mentor is matched when read, so
 * a mentor added to the team later gets their candidates at once.
 *
 * Joined at read time, never copied: assessment marks (placement.*, by UID then phone), interviews
 * (the EDGE drill-down tab, by phone; cached 30 s by the preps code) and company shares
 * (app.company_shares, synced hourly from the company sheets: shares-sync.ts).
 */

const canEditAll = (u: RosterUser) => u.role === "admin" || u.role === "lead";

/** The user may change this candidate: their own (assigned) candidate, or they are a lead / admin. */
export const canEditCandidate = (u: RosterUser, mentor: RosterUser | null) => canEditAll(u) || (mentor !== null && mentor.email === u.email);

interface CandidateRow {
  uid: string;
  name: string;
  email: string | null;
  phone: string | null;
  yog: number | null;
  location: string | null;
  college: string | null;
  course: string | null;
  specialization: string | null;
  sheet_tech_stack: string | null;
  sheet_track: PoolTrack | null;
  mentor_name: string;
  track: PoolTrack | null;
  priority: Priority | null;
  tags: string[] | null;
  version: number | null;
  state_updated_at: Date | null;
  state_updated_by: string | null;
  candidate_id: string | null;
  standing: string | null;
  tier: number | null;
  resumes: number;
  best_resumes: number;
  last_contact_at: Date | null;
  last_contact_action: string | null;
  last_contact_by: string | null;
  updated_at: Date;
}

const SELECT_CANDIDATES = `
  select p.uid, p.name, p.email, p.phone, p.yog, p.location, p.college, p.course, p.specialization,
         p.sheet_tech_stack, p.sheet_track, p.mentor_name, p.updated_at,
         s.track, s.priority, s.tags, s.version, s.updated_at as state_updated_at, s.updated_by as state_updated_by,
         link.candidate_id, ar.stage_label as standing, ar.tier,
         coalesce(r.n, 0)::int as resumes, coalesce(r.best, 0)::int as best_resumes,
         lc.at as last_contact_at, lc.action as last_contact_action, lc.actor_email as last_contact_by
    from app.pool_candidates p
    left join app.pool_state s on s.uid = p.uid
    left join lateral (
      select c.id as candidate_id from placement.candidates c
       where c.user_id = p.uid or (p.phone is not null and c.phone = p.phone)
       order by (c.user_id = p.uid) desc limit 1
    ) link on true
    left join placement.academy_records ar on ar.candidate_id = link.candidate_id
    left join lateral (
      select count(*) as n, count(*) filter (where best) as best from app.pool_resumes x where x.uid = p.uid and x.deleted_at is null
    ) r on true
    left join lateral (
      select e.at, e.action, e.actor_email from app.pool_events e
       where e.uid = p.uid and e.action in ('call', 'whatsapp', 'email', 'meeting')
       order by e.at desc limit 1
    ) lc on true`;

type Candidate = CandidateRow & { mentor: RosterUser | null; canEdit: boolean; mine: boolean };

/** The pool's candidates (removed rows excluded), mentor matched to the roster, with what [user] may do. */
async function visibleCandidates(user: RosterUser, roster: RosterUser[], uids?: string[]): Promise<Candidate[]> {
  const rows = uids
    ? await query<CandidateRow>(`${SELECT_CANDIDATES} where p.removed_at is null and p.uid = any($1::text[])`, [uids])
    : await query<CandidateRow>(`${SELECT_CANDIDATES} where p.removed_at is null`);
  return rows.map((r) => {
    const mentor = r.mentor_name ? matchMentor(r.mentor_name, roster) : null;
    return { ...r, mentor, mine: mentor?.email === user.email, canEdit: canEditCandidate(user, mentor) };
  });
}

/** One candidate (everyone may view), or a 404. */
async function visibleCandidate(user: RosterUser, uid: string, roster?: RosterUser[]) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/.test(uid)) throw new UserError(404, "This candidate isn't in the pool.", "not_found");
  const r = roster ?? (await listRoster());
  const [row] = await visibleCandidates(user, r, [uid]);
  if (!row) throw new UserError(404, "This candidate isn't in the pool.", "not_found");
  return row;
}

const notYours = (r: Candidate) =>
  new UserError(
    403,
    r.mentor || r.mentor_name
      ? `Only ${r.mentor?.name ?? r.mentor_name} (the assigned mentor), leads and admins can change this candidate.`
      : "This candidate has no mentor yet. Only leads and admins can change them.",
    "not_your_candidate",
  );

/** One candidate the user may change (their own, or they are a lead / admin): 404 / 403 otherwise. */
async function editableCandidate(user: RosterUser, uid: string, roster?: RosterUser[]) {
  const r = await visibleCandidate(user, uid, roster);
  if (!r.canEdit) throw notYours(r);
  return r;
}

/** Access check for viewing one candidate (404 when not in the pool); returns their name. */
export async function assertPoolView(user: RosterUser, uid: string): Promise<{ name: string }> {
  const r = await visibleCandidate(user, uid);
  return { name: r.name };
}

/** Access check for changing one candidate (404 / 403 not_your_candidate); returns their name. */
export async function assertPoolEdit(user: RosterUser, uid: string): Promise<{ name: string }> {
  const r = await editableCandidate(user, uid);
  return { name: r.name };
}

export interface PoolCandidateAccess {
  uid: string;
  name: string;
  phone: string | null;
  email: string | null;
  /** The MENTOR cell as typed ("" = unassigned). */
  mentorName: string;
  /** The mentor matched to the roster (null: unassigned, or a name the roster doesn't know). */
  mentor: RosterUser | null;
  assigned: boolean;
  canEdit: boolean;
  /** Why [canEdit] is false, as the 403 says it. */
  notYours: string | null;
}

/** One candidate (404 when not in the pool) with what [user] may do (1.13.0 feedback documents). */
export async function poolCandidateAccess(user: RosterUser, uid: string, roster?: RosterUser[]): Promise<PoolCandidateAccess> {
  const r = await visibleCandidate(user, uid, roster);
  return {
    uid: r.uid,
    name: r.name,
    phone: r.phone,
    email: r.email,
    mentorName: r.mentor_name.trim(),
    mentor: r.mentor,
    assigned: Boolean(r.mentor_name.trim()),
    canEdit: r.canEdit,
    notYours: r.canEdit ? null : notYours(r).message,
  };
}

// ── Interviews (EDGE drill-down, by phone) ──────────────────────────────────

export interface PoolInterviewDto {
  prepId: string;
  company: string;
  round: string;
  /** YYYY-MM-DD (IST), null when the sheet has no date yet. */
  day: string | null;
  /** "4:00 PM – 5:00 PM" as read, or the cell's text. */
  time: string;
  status: string;
  state: PrepRow["interviewState"];
  prepStatus: PrepRow["prepStatus"];
  prepBy: string[];
}

const clock = (m: number) => {
  const h = Math.floor(m / 60) % 24;
  const mm = String(m % 60).padStart(2, "0");
  return `${h % 12 || 12}:${mm} ${h < 12 ? "AM" : "PM"}`;
};

function interviewOf(p: PrepRow): PoolInterviewDto {
  return {
    prepId: p.key,
    company: p.company,
    round: normRound(p.round),
    day: p.interviewDay,
    time: p.interviewTime ? [clock(p.interviewTime.start), p.interviewTime.end != null ? clock(p.interviewTime.end) : null].filter(Boolean).join(" – ") : p.interviewTimeText,
    status: p.candidateStatus,
    state: p.interviewState,
    prepStatus: p.prepStatus,
    prepBy: p.prepBy,
  };
}

/** Newest first; undated rows last. */
const byDayDesc = (a: PoolInterviewDto, b: PoolInterviewDto) => (b.day ?? "").localeCompare(a.day ?? "");

/** Interviews per phone. Null when the drill-down tab can't be read right now (shown as such). */
async function interviewsByPhone(phones: string[]): Promise<Map<string, PoolInterviewDto[]> | null> {
  const wanted = new Set(phones.filter(Boolean));
  if (!wanted.size) return new Map();
  try {
    const snap = await readPrepSnapshot();
    const out = new Map<string, PoolInterviewDto[]>();
    for (const p of snap.preps) {
      if (!wanted.has(p.phone)) continue;
      const list = out.get(p.phone) ?? [];
      list.push(interviewOf(p));
      out.set(p.phone, list);
    }
    for (const list of out.values()) list.sort(byDayDesc);
    return out;
  } catch (err) {
    console.warn("[pool] interviews unavailable:", err instanceof Error ? err.message.slice(0, 160) : err);
    return null;
  }
}

// ── Assessments (placement.*, by UID then phone) ────────────────────────────

export interface PoolScoreDto {
  key: string;
  label: string;
  kind: "exam" | "interview";
  score: number;
  maxScore: number;
  /** 0–100, rounded. */
  percent: number;
  takenOn: string | null;
  result: string;
  passed: boolean | null;
  recordingUrl: string | null;
  attempt: string;
}

function scoreDto(s: AssessmentScore): PoolScoreDto {
  const info = assessmentInfo(s.assessment);
  return {
    key: s.assessment,
    label: info.label,
    kind: info.kind,
    score: s.score,
    maxScore: s.maxScore,
    percent: s.maxScore > 0 ? Math.round((s.score / s.maxScore) * 100) : 0,
    takenOn: s.takenOn,
    result: s.result,
    passed: s.passed,
    recordingUrl: s.recordingUrl,
    attempt: s.attempt,
  };
}

/** The latest attempt of each assessment (catalogue order: interviews and exams as the team reads them). */
function latestPerAssessment(scores: AssessmentScore[]): PoolScoreDto[] {
  const latest = new Map<string, AssessmentScore>();
  for (const s of scores) {
    const prev = latest.get(s.assessment);
    if (!prev || (s.takenOn ?? "") >= (prev.takenOn ?? "")) latest.set(s.assessment, s);
  }
  return [...latest.values()].map(scoreDto);
}

/** Interviews first (competency, then bucket rounds), strongest first: the "headline" marks of a card. */
function highlights(latest: PoolScoreDto[]): PoolScoreDto[] {
  return [...latest].sort((a, b) => (a.kind === b.kind ? b.percent - a.percent : a.kind === "interview" ? -1 : 1)).slice(0, 3);
}

/** The average of the latest attempts, as a percentage (the "Score" sort). Null: never assessed. */
const averagePercent = (latest: PoolScoreDto[]) => (latest.length ? Math.round(latest.reduce((n, s) => n + s.percent, 0) / latest.length) : null);

// ── List ────────────────────────────────────────────────────────────────────

/** The mentor as the app shows it: roster name and email, the sheet's name when not on the roster, "" when unassigned. */
const mentorDto = (r: Pick<Candidate, "mentor" | "mentor_name">): PoolMentorDto => ({ name: r.mentor?.name ?? r.mentor_name.trim(), email: r.mentor?.email ?? null });

export interface PoolMentorDto {
  name: string;
  email: string | null;
}

export interface PoolItemDto {
  uid: string;
  name: string;
  phone: string | null;
  email: string | null;
  yog: number | null;
  location: string | null;
  college: string | null;
  /** { name: "", email: null } when unassigned. */
  mentor: PoolMentorDto;
  /** Assigned to the caller. */
  mine: boolean;
  /** The caller may change this candidate (their own; leads and admins: all). */
  canEdit: boolean;
  /** The group this candidate is listed under (GET /pool groups[].key). */
  groupKey: string;
  /** The track the candidate is on: the mentor's choice, else the sheet's TechStack. */
  track: PoolTrack | null;
  sheetTrack: PoolTrack | null;
  sheetTechStack: string | null;
  priority: Priority | null;
  tags: string[];
  version: number;
  standing: string | null;
  scorePercent: number | null;
  assessments: number;
  topScores: PoolScoreDto[];
  /** last = the newest interview; next = the nearest one still to come (scheduled, today or later). */
  interviews: { count: number; upcoming: number; last: PoolInterviewDto | null; next: PoolInterviewDto | null } | null;
  resumes: number;
  bestResumes: number;
  lastContact: { at: string; channel: string; by: string } | null;
  /**
   * Company sheets the candidate is in (null: the shares were never synced). 1.12.0: count / active
   * count profiles we shared only. applied: companies the candidate applied to and wasn't shared with,
   * from HubSpot only since 1.20.0 (before: applications-tab rows).
   */
  shares: { count: number; active: number; applied: number; companies: string[]; latest: ShareDto | null; best: ShareDto | null } | null;
  /** The most advanced outcome across companies (1.10 enum); null when never shared. */
  stage: ShareOutcome | null;
  /** 1.12.0: the most advanced status across companies (shared rows, else HubSpot applications since 1.20.0); null when neither. */
  status: ShareStatus | null;
  /** 1.14.0: actively applying this month (applied to ≥ 50% of this month's companies they could apply to); null before migration 023. */
  applying: Omit<ApplyingDto, "appliedTo"> | null;
  updatedAt: string;
}

export interface PoolListDto {
  items: PoolItemDto[];
  /** Admins: mentor names in the sheet that nobody on the team matches (add them in Team). */
  unmatchedMentors: { name: string; candidates: number }[];
  mentors: PoolMentorDto[];
  tagSuggestions: string[];
  tracks: { key: PoolTrack; label: string }[];
  /** Always "all" since 1.10.0 (everyone sees every assessed candidate). */
  scope: "all";
  syncedAt: string | null;
  interviewsAvailable: boolean;
  summary: PoolSummaryDto;
  groups: PoolGroupDto[];
  /** When the company sheets were last synced (null: never). */
  sharesSyncedAt: string | null;
  /** 1.14.0: the month the applying tags are about and how many of the listed candidates are in each (null before migration 023). */
  applying: { month: string; monthLabel: string; active: number; inactive: number; unknown: number } | null;
}

/** A row counts as shared when it is a profile tab, or an applications tab with a round filled in. */
const isSharedRow = (r: ShareRow) => r.dto.kind === "shared" || r.own !== "shared";

/**
 * The list card's share summary: shared rows (count, still active), applications, up to 5 companies
 * (newest first, shared ones before applications), the latest share. 1.20.0: applications are
 * HubSpot's only ([applied], one per company, newest first); an applications-tab row with no round is
 * no longer read as one (with a round it is a shared row, as before).
 */
function shareSummary(rows: ShareRow[], applied: AppliedCompany[]): NonNullable<PoolItemDto["shares"]> {
  const shared = rows.filter(isSharedRow);
  const companies: string[] = [];
  for (const name of [...shared.map((r) => r.dto.company), ...applied.map((a) => a.company)]) {
    if (companies.length < 5 && !companies.some((c) => c.toLowerCase() === name.toLowerCase() || sameCompany(c, name))) companies.push(name);
  }
  // Counted per company, not per tab: one sheet with "Applied Users" and "Academy Applied" is one company.
  const companyOf = (r: ShareRow) => r.dto.company.trim().toLowerCase();
  const sharedCos = new Set(shared.map(companyOf));
  const activeCos = new Set(shared.filter((r) => isActiveStatus(r.dto.status)).map(companyOf));
  const appliedOnly = applied.filter((a) => !shared.some((r) => companyOf(r) === a.company.trim().toLowerCase() || sameCompany(r.dto.company, a.company)));
  // The row that holds the candidate's best status (what the card's chip shows), newest first on ties.
  let best: ShareRow | null = null;
  for (const r of shared) if (!best || STATUS_RANK[r.dto.status] > STATUS_RANK[best.dto.status]) best = r;
  return {
    count: sharedCos.size,
    active: activeCos.size,
    applied: appliedOnly.length,
    companies,
    latest: shared[0]?.dto ?? null,
    best: best?.dto ?? null,
  };
}

/** The candidate's best status: across shared rows when any, else (1.20.0) across HubSpot applications. */
function candidateStatus(rows: ShareRow[], applied: AppliedCompany[]): ShareStatus | null {
  const shared = rows.filter(isSharedRow);
  return shared.length ? bestStatus(shared.map((r) => r.dto.status)) : bestStatus(applied.map((a) => a.status));
}

export async function listPool(user: RosterUser): Promise<{ body: PoolListDto; etag: string }> {
  const roster = await listRoster();
  const [rows, synced, allMentorNames, tagRows, shares, sharesSyncedAt] = await Promise.all([
    visibleCandidates(user, roster),
    lastPoolSync(),
    canEditAll(user)
      ? query<{ mentor_name: string; n: number }>("select mentor_name, count(*)::int n from app.pool_candidates where removed_at is null group by mentor_name")
      : Promise.resolve([]),
    query<{ tag: string }>("select distinct unnest(tags) as tag from app.pool_state order by 1 limit 200"),
    sharesByUid(),
    lastSharesSync(),
  ]);
  const ids = rows.map((r) => Number(r.candidate_id)).filter((n) => n > 0);
  const [scores, interviews, applying, appliedCos] = await Promise.all([
    scoresFor(ids),
    interviewsByPhone(rows.map((r) => r.phone ?? "")),
    applyingFor(rows.map((r) => ({ uid: r.uid, yog: r.yog })), { all: true }).catch((err) => {
      console.warn("[pool] applying tags unavailable:", err instanceof Error ? err.message.slice(0, 160) : err);
      return null;
    }),
    // 1.20.0: "Applied to N" is HubSpot's (every matched application; the pool is everyone's since 1.10.0).
    appliedCompaniesByUid().catch((err) => {
      console.warn("[pool] HubSpot applications unavailable:", err instanceof Error ? err.message.slice(0, 160) : err);
      return null;
    }),
  ]);
  const today = dayOf(new Date());
  const roster2 = new Map(roster.map((u) => [u.email, u]));
  const items: PoolItemDto[] = rows.map((r) => {
    const latest = latestPerAssessment(r.candidate_id ? scores[Number(r.candidate_id)] ?? [] : []);
    const ivs = interviews ? interviews.get(r.phone ?? "") ?? [] : null;
    const mentor = mentorDto(r);
    const own = shares ? shares.get(r.uid) ?? [] : null;
    return {
      uid: r.uid,
      name: r.name,
      phone: r.phone,
      email: r.email,
      yog: r.yog,
      location: r.location,
      college: r.college,
      mentor,
      mine: r.mine,
      canEdit: r.canEdit,
      groupKey: groupKeyOf(mentor),
      track: r.track ?? r.sheet_track,
      sheetTrack: r.sheet_track,
      sheetTechStack: r.sheet_tech_stack,
      priority: r.priority,
      tags: r.tags ?? [],
      version: r.version ?? 0,
      standing: r.standing,
      scorePercent: averagePercent(latest),
      assessments: latest.length,
      topScores: highlights(latest),
      interviews: ivs
        ? (() => {
            const coming = ivs.filter((i) => i.day && i.day >= today && i.state === "scheduled").sort((x, y) => (x.day ?? "").localeCompare(y.day ?? ""));
            return { count: ivs.length, upcoming: coming.length, last: ivs[0] ?? null, next: coming[0] ?? null };
          })()
        : null,
      resumes: r.resumes,
      bestResumes: r.best_resumes,
      lastContact: r.last_contact_at
        ? { at: r.last_contact_at.toISOString(), channel: r.last_contact_action ?? "", by: roster2.get(r.last_contact_by ?? "")?.name ?? r.last_contact_by ?? "" }
        : null,
      shares: own ? shareSummary(own, appliedCos?.get(r.uid) ?? []) : null,
      stage: own ? bestOutcome(own.filter(isSharedRow).map((x) => x.dto.outcome)) : null,
      status: own ? candidateStatus(own, appliedCos?.get(r.uid) ?? []) : null,
      // The company names stay in the detail: the list carries the numbers only.
      applying: (() => {
        const a = applying?.get(r.uid);
        if (!a) return null;
        const { appliedTo: _names, ...summary } = a;
        return summary;
      })(),
      updatedAt: (r.state_updated_at && r.state_updated_at > r.updated_at ? r.state_updated_at : r.updated_at).toISOString(),
    };
  });
  const unmatchedMentors = allMentorNames
    .filter((m) => m.mentor_name.trim() && !matchMentor(m.mentor_name, roster))
    .map((m) => ({ name: m.mentor_name.trim(), candidates: m.n }))
    .sort((a, b) => b.candidates - a.candidates);
  const mentors = [...new Map(items.filter((i) => i.mentor.name).map((i) => [i.groupKey, i.mentor])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const summaryItems = items.map((i) => ({
    mentor: i.mentor,
    mine: i.mine,
    sharesCount: i.shares ? i.shares.count : null,
    stage: i.stage,
    status: i.status,
    upcomingInterviews: i.interviews?.upcoming ?? 0,
  }));
  const body: PoolListDto = {
    items,
    unmatchedMentors,
    mentors,
    tagSuggestions: tagRows.map((t) => t.tag),
    tracks: POOL_TRACKS.map((key) => ({ key, label: TRACK_LABEL[key] })),
    scope: "all",
    syncedAt: synced?.toISOString() ?? null,
    interviewsAvailable: interviews !== null,
    summary: poolSummary(summaryItems),
    groups: poolGroups(summaryItems),
    sharesSyncedAt: sharesSyncedAt?.toISOString() ?? null,
    applying: (() => {
      const first = items.find((i) => i.applying)?.applying;
      if (!first) return null;
      const count = (st: string) => items.filter((i) => i.applying?.status === st).length;
      return { month: first.month, monthLabel: first.monthLabel, active: count("active"), inactive: count("inactive"), unknown: count("unknown") };
    })(),
  };
  // Day-bucketed so "upcoming" counts roll over at midnight even when nothing else changed.
  const etag = `"${createHash("sha1").update(JSON.stringify(body)).update(today).digest("hex").slice(0, 32)}"`;
  return { body, etag };
}

// ── Detail ──────────────────────────────────────────────────────────────────

export interface PoolResumeDto {
  id: string;
  stack: string;
  best: boolean;
  fileName: string;
  mime: string;
  sizeBytes: number;
  note: string | null;
  uploadedBy: string;
  uploadedByName: string;
  createdAt: string;
}

export interface PoolEventDto {
  at: string;
  action: string;
  value: string;
  by: string;
  byName: string;
}

interface ResumeRow {
  id: string;
  stack: string;
  best: boolean;
  file_name: string;
  mime: string;
  size_bytes: number;
  note: string | null;
  uploaded_by: string;
  created_at: Date;
}

export function resumeDto(r: ResumeRow, roster: RosterUser[]): PoolResumeDto {
  return {
    id: r.id,
    stack: r.stack,
    best: r.best,
    fileName: r.file_name,
    mime: r.mime,
    sizeBytes: r.size_bytes,
    note: r.note,
    uploadedBy: r.uploaded_by,
    uploadedByName: roster.find((u) => u.email === r.uploaded_by)?.name ?? r.uploaded_by,
    createdAt: r.created_at.toISOString(),
  };
}

export async function poolDetail(user: RosterUser, uid: string) {
  const roster = await listRoster();
  const r = await visibleCandidate(user, uid, roster);
  const candidateId = Number(r.candidate_id);
  const [scores, interviews, resumes, events, meetings, rsaDocuments, shares, feedbackDocuments, applying, applications, refs] = await Promise.all([
    candidateId > 0 ? scoresFor([candidateId]) : Promise.resolve({} as Record<number, AssessmentScore[]>),
    interviewsByPhone([r.phone ?? ""]),
    query<ResumeRow>(
      "select id, stack, best, file_name, mime, size_bytes, note, uploaded_by, created_at from app.pool_resumes where uid = $1 and deleted_at is null order by best desc, created_at desc",
      [uid],
    ),
    query<{ at: Date; action: string; value: string; actor_email: string }>(
      "select at, action, value, actor_email from app.pool_events where uid = $1 order by at desc limit 50",
      [uid],
    ),
    query<{ id: string; kind: string; title: string; starts_at: Date; ends_at: Date; status: string; meet_url: string | null; created_by: string }>(
      "select id, kind, title, starts_at, ends_at, status, meet_url, created_by from app.meetings where $1 = any(pool_uids) order by starts_at desc limit 30",
      [uid],
    ),
    rsaDocumentsForPhone(r.phone ?? "").catch(() => []),
    sharesByUid([uid]),
    feedbackDocsForDetail(user, uid, r.canEdit && Boolean(r.mentor_name.trim()), roster).catch(() => []),
    applyingFor([{ uid, yog: r.yog }]).catch(() => null),
    applicationsOf(uid).catch(() => []),
    companyRefs().catch(() => []),
  ]);
  const all = (candidateId > 0 ? scores[candidateId] ?? [] : []).map(scoreDto);
  const latest = latestPerAssessment(candidateId > 0 ? scores[candidateId] ?? [] : []);
  const name = (email: string) => roster.find((u) => u.email === email)?.name ?? email;
  return {
    uid: r.uid,
    name: r.name,
    phone: r.phone,
    email: r.email,
    yog: r.yog,
    location: r.location,
    college: r.college,
    course: r.course,
    specialization: r.specialization,
    mentor: mentorDto(r),
    mine: r.mine,
    canEdit: r.canEdit,
    track: r.track ?? r.sheet_track,
    sheetTrack: r.sheet_track,
    sheetTechStack: r.sheet_tech_stack,
    priority: r.priority,
    tags: r.tags ?? [],
    version: r.version ?? 0,
    standing: r.standing,
    scorePercent: averagePercent(latest),
    /** Every attempt, newest first within each assessment. */
    assessments: all.sort((a, b) => a.label.localeCompare(b.label) || (b.takenOn ?? "").localeCompare(a.takenOn ?? "")),
    latestAssessments: latest,
    interviews: interviews ? interviews.get(r.phone ?? "") ?? [] : null,
    /** Past RSA documents (empty: the app shows no RSA section). */
    rsaDocuments,
    /** Every company sheet the candidate is in, newest activity first (empty when never shared or never synced). */
    shares: (shares?.get(uid) ?? []).map((x) => x.dto),
    /** 1.13.0: the candidate's feedback documents, newest period first (at most 5). */
    feedbackDocuments,
    /** 1.14.0: actively applying this month (null before migration 023). */
    applying: applying?.get(uid) ?? null,
    /** 1.14.0: every company where the candidate applied, newest first (at most 300). */
    applications,
    /** 1.15.0: the candidate's companies: active, the last 10 applied to, every other one (each links to its drive). */
    companies: candidateCompanies({
      shares: (shares?.get(uid) ?? []).map((x) => x.dto),
      applications,
      interviews: interviews?.get(r.phone ?? "") ?? [],
      companies: refs,
    }),
    resumes: resumes.map((x) => resumeDto(x, roster)),
    meetings: meetings.map((m) => ({
      id: m.id,
      kind: m.kind,
      title: m.title,
      startsAt: m.starts_at.toISOString(),
      endsAt: m.ends_at.toISOString(),
      status: m.status,
      meetUrl: m.meet_url,
      createdByName: name(m.created_by),
    })),
    history: events.map((e): PoolEventDto => ({ at: e.at.toISOString(), action: e.action, value: e.value, by: e.actor_email, byName: name(e.actor_email) })),
    updatedBy: r.state_updated_by ? name(r.state_updated_by) : null,
    updatedAt: r.state_updated_at?.toISOString() ?? null,
  };
}

// ── Mentors' edits ──────────────────────────────────────────────────────────

export interface PoolUpdateInput {
  version?: unknown;
  priority?: unknown;
  track?: unknown;
  tags?: unknown;
}

/**
 * Sets priority / track / tags (only the fields sent; null clears priority or track). [version] is
 * the version the app last saw: someone else's newer change is never overwritten silently (409).
 */
export async function updatePoolCandidate(user: RosterUser, uid: string, input: PoolUpdateInput) {
  await editableCandidate(user, uid);
  const has = (k: keyof PoolUpdateInput) => Object.prototype.hasOwnProperty.call(input, k);
  if (!has("priority") && !has("track") && !has("tags")) throw new UserError(422, "Nothing to change.", "invalid_body");
  if (has("priority") && input.priority !== null && !isPriority(input.priority)) throw new UserError(422, "Priority is P0, P1, P2 or P3.", "invalid_priority");
  if (has("track") && input.track !== null && !isPoolTrack(input.track)) throw new UserError(422, "Track is Frontend, Backend, Full Stack or AI/ML.", "invalid_track");
  const tags = has("tags") ? cleanTags(input.tags) : null;
  if (has("tags") && tags === null) throw new UserError(422, "Up to 20 tech stack tags, 40 characters each.", "invalid_tags");
  const version = Number(input.version ?? 0);
  if (!Number.isInteger(version) || version < 0) throw new UserError(422, "version is required.", "invalid_body");

  await transaction(async (tx) => {
    const cur = (
      await tx.query<{ track: PoolTrack | null; priority: Priority | null; tags: string[]; version: number }>(
        "select track, priority, tags, version from app.pool_state where uid = $1 for update",
        [uid],
      )
    ).rows[0];
    if ((cur?.version ?? 0) !== version) {
      throw new UserError(409, "Someone else changed this candidate just now. Their change is shown; make yours again.", "version_conflict");
    }
    const next = {
      track: has("track") ? (input.track as PoolTrack | null) : cur?.track ?? null,
      priority: has("priority") ? (input.priority as Priority | null) : cur?.priority ?? null,
      tags: tags ?? cur?.tags ?? [],
    };
    await tx.query(
      `insert into app.pool_state (uid, track, priority, tags, version, updated_by) values ($1, $2, $3, $4, 1, $5)
       on conflict (uid) do update set track = excluded.track, priority = excluded.priority, tags = excluded.tags,
         version = app.pool_state.version + 1, updated_by = excluded.updated_by, updated_at = now()`,
      [uid, next.track, next.priority, next.tags, user.email],
    );
    const events: [string, string][] = [];
    if (has("priority") && next.priority !== (cur?.priority ?? null)) events.push(["priority", next.priority ? next.priority.toUpperCase() : "cleared"]);
    if (has("track") && next.track !== (cur?.track ?? null)) events.push(["track", next.track ? TRACK_LABEL[next.track] : "cleared"]);
    if (tags && JSON.stringify(tags) !== JSON.stringify(cur?.tags ?? [])) events.push(["tags", tags.join(", ").slice(0, 500) || "cleared"]);
    if (events.length) {
      await tx.query("insert into app.pool_events (uid, actor_email, action, value) select $1, $2, a, v from unnest($3::text[], $4::text[]) as x(a, v)", [
        uid,
        user.email,
        events.map((e) => e[0]),
        events.map((e) => e[1]),
      ]);
    }
  });
  return poolDetail(user, uid);
}

/** The person called / messaged the candidate from the app (for "last contacted" and the history). */
export async function logPoolContact(user: RosterUser, uid: string, channel: unknown): Promise<void> {
  if (channel !== "call" && channel !== "whatsapp" && channel !== "email") throw new UserError(422, "channel is call, whatsapp or email.", "invalid_body");
  await editableCandidate(user, uid);
  // A double tap logs once.
  await query(
    `insert into app.pool_events (uid, actor_email, action)
     select $1, $2, $3 where not exists (
       select 1 from app.pool_events where uid = $1 and actor_email = $2 and action = $3 and at > now() - interval '1 minute')`,
    [uid, user.email, channel],
  );
}

// ── Meetings (mock interview / guidance meet) ───────────────────────────────

export interface PoolMember {
  uid: string;
  name: string;
  email: string | null;
  phone: string | null;
  track: PoolTrack | null;
  mentor: string;
}

/** The pool candidates of a meeting: every id must be one the user may change (at most 100). */
export async function poolMembersFor(user: RosterUser, raw: unknown): Promise<PoolMember[]> {
  if (!Array.isArray(raw) || !raw.length) return [];
  const ids = [...new Set(raw.map((x) => String(x ?? "").trim()).filter(Boolean))];
  if (ids.length > 100) throw new UserError(422, "A meeting can have at most 100 candidates.", "invalid_meeting");
  const roster = await listRoster();
  const rows = await visibleCandidates(user, roster, ids);
  if (rows.length !== ids.length) throw new UserError(404, "Some of these candidates aren't in the pool any more. Refresh and pick again.", "not_found");
  const notMine = rows.find((r) => !r.canEdit);
  if (notMine) {
    const owner = notMine.mentor?.name ?? notMine.mentor_name;
    throw new UserError(
      403,
      owner
        ? `${notMine.name || "A candidate"} is ${owner}'s candidate. You can schedule meetings for your own candidates.`
        : `${notMine.name || "A candidate"} has no mentor yet. Only leads and admins can schedule a meeting for them.`,
      "not_your_candidate",
    );
  }
  const order = new Map(ids.map((id, i) => [id, i]));
  return rows
    .sort((a, b) => (order.get(a.uid) ?? 0) - (order.get(b.uid) ?? 0))
    .map((r) => ({ uid: r.uid, name: r.name, email: r.email, phone: r.phone, track: r.track ?? r.sheet_track, mentor: r.mentor?.name ?? r.mentor_name }));
}

/** History lines for a scheduled meeting (one per candidate). */
export async function logPoolMeeting(user: RosterUser, uids: string[], what: string): Promise<void> {
  if (!uids.length) return;
  await query(
    "insert into app.pool_events (uid, actor_email, action, value) select u, $2, 'meeting', $3 from unnest($1::text[]) u",
    [uids, user.email, what.slice(0, 500)],
  );
}
