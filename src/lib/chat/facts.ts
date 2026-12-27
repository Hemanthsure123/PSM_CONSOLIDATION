/**
 * "Ask the pool" — facts the raw tables don't state, worked out with the SAME rules the team's app uses
 * (src/lib/mobile/pool): a chat answer must never disagree with the app.
 *
 *  1. The REAL status of a share. A company sheet often keeps "Shared" for months after the requirement closed.
 *     The app shows such a person as closed / on hold (effectiveStatus), so the chat does too. Before this,
 *     "still in process" counted about 600 profiles whose requirement was already over.
 *  2. COMPANY interviews: one row per person × company × round. The date, time and prep come from the interview schedule
 *     (the EDGE drill-down, read live); the result comes from the company sheet's round columns, which the
 *     team keeps up to date. Internal Academy assessments are never part of this.
 *  3. The month somebody was hired: when we saw the result, else the month that company's interview drive ended (CRP).
 *
 * Pure: no network, no database (tested in scripts/chat-selftest.ts). context.ts loads the inputs and keeps the result
 * in memory; semantic-model.ts sends it to Postgres as small literal tables inside the query.
 */
import { addDays, interviewVerdict, sameCompany, upcomingInterview, type InterviewFact } from "@/lib/mobile/pool/companies-model";
import { combinedState, effectiveStatus, isApplicationsTab, parseCrpMonth, pickRequirement, requirementState, type MasterState, type ShareStatus } from "@/lib/mobile/pool/shares";

/** Tabs that hold people who APPLIED, not profiles we sent: the app's own rule, so both always agree. */
export { APPLICATIONS_TAB_WORDS as APPLICANT_TAB_WORDS } from "@/lib/mobile/pool/shares";
export const isApplicantTab = isApplicationsTab;

export interface FactShare {
  id: number;
  uid: string;
  sheetId: string;
  tab: string;
  company: string;
  role: string;
  status: ShareStatus;
  rounds: Array<{ name: string; value: string }>;
  changedAt: number;
  /** YYYY-MM-DD (IST) the result was first seen, when we saw it change. */
  outcomeOn: string | null;
}

export interface FactRequirement {
  key: string;
  sheetId: string | null;
  role: string;
  jobId: string;
  crpMonth: string;
  finalStatus: string;
  stage: string;
  idStatus: string;
  idMonth: string;
  idYear: number | null;
}

/** One row of the interview schedule that belongs to a pool person. */
export interface FactSchedule {
  uid: string;
  company: string;
  jobId: string;
  round: string;
  entryDay: string | null;
  day: string | null;
  time: string;
  state: InterviewFact["state"];
  prep: string;
  prepBy: string;
}

/** upcoming · to_be_scheduled · result_awaited · cleared · rejected · no_show · on_hold · closed · cancelled · not_recorded */
export type InterviewResult = "upcoming" | "to_be_scheduled" | "result_awaited" | "cleared" | "rejected" | "no_show" | "on_hold" | "closed" | "cancelled" | "not_recorded";

export interface InterviewRow {
  shareId: number | null;
  uid: string;
  company: string;
  round: string;
  type: "interview" | "test" | "assignment";
  result: InterviewResult;
  on: string | null;
  time: string;
  prep: string;
  prepBy: string;
}

export interface Facts {
  /** Shares whose real status differs from the sheet's: status → share ids. */
  statusOverride: Partial<Record<ShareStatus, number[]>>;
  /** Shares of a sheet that serves several requirements: requirement key → share ids. */
  requirementOf: Record<string, number[]>;
  hiredMonth: Array<[number, string]>;
  /** Rejected shares: the round it ended at. */
  dropStage: Array<[number, string]>;
  interviews: InterviewRow[];
}

export const EMPTY_FACTS: Facts = { statusOverride: {}, requirementOf: {}, hiredMonth: [], dropStage: [], interviews: [] };

/** How long a past interview without a result counts as "result awaited"; older ones are "not recorded". */
export const AWAIT_DAYS = 30;

/** A round's name in one spelling, its kind and its place in the process. Null = not a round of the interview process. */
export function canonicalInterview(raw: string): { round: string; type: InterviewRow["type"]; order: number } | null {
  const s = raw.toLowerCase().replace(/\s+/g, " ").trim();
  if (/pre[- ]?placement|\bppt\b|pre assignment session|availab/.test(s)) return null;
  if (/tele?ph?onic|telephone|phone/.test(s)) return { round: "Telephonic round", type: "interview", order: 2 };
  if (/resume|screening|skill profile/.test(s)) return null; // the company reading the resume: shares.drop_stage has it
  if (/assignment|project/.test(s)) return { round: "Assignment", type: "assignment", order: 4 };
  if (/assessment|written|coding|\boa\b|\btest\b/.test(s)) return { round: "Online assessment", type: "test", order: 3 };
  if (/offline drive/.test(s)) return { round: "Offline drive", type: "interview", order: 5 };
  const tr = s.match(/\b(?:tr|technical)\s*(?:round)?\s*-?\s*(\d)?/);
  if (tr) {
    const n = Math.min(Math.max(Number(tr[1] ?? 1), 1), 5);
    return { round: `Technical round ${n}`, type: "interview", order: 5 + n };
  }
  if (/\bmr\b|managerial/.test(s)) return { round: "Managerial round", type: "interview", order: 12 };
  if (/culture/.test(s)) return { round: "Culture fit round", type: "interview", order: 13 };
  if (/\bhr\b/.test(s)) return { round: "HR round", type: "interview", order: 14 };
  if (/final/.test(s)) return { round: "Final round", type: "interview", order: 15 };
  if (!s || /interview/.test(s)) return { round: "Interview (round not recorded)", type: "interview", order: 6 };
  return null;
}

/** Round cells that say nothing about the round: "Not reached", "Yes - Available", "NA", "-". */
const NOTHING = /not reached|availab|^n\/?a$|^-+$/;
/** A round cell with something written in it (a result, a time, a note), not blank and not one that says nothing. */
export const says = (value: string): boolean => {
  const s = String(value ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  return !!s && !NOTHING.test(s);
};

/** A round cell of a company sheet → its result; null = the cell says nothing ("Not reached", "Yes - Available"). */
export function roundResult(value: string): InterviewResult | null {
  const s = value.toLowerCase().replace(/\s+/g, " ").trim();
  if (!s || NOTHING.test(s)) return null;
  if (/requirement closed|position closed/.test(s)) return "closed";
  if (/no.?show|absent|not attend|didn.?t (attend|join)|did not (attend|join)/.test(s)) return "no_show";
  if (/reject|not selected|not cleared|not shortlisted|fail/.test(s)) return "rejected";
  if (/cancel/.test(s)) return "cancelled";
  if (/yet to|to be|resched|not schedul/.test(s)) return "to_be_scheduled";
  if (/complet|waiting|await|attended|^done\b/.test(s)) return "result_awaited";
  if (/hold/.test(s)) return "on_hold";
  if (/select|clear|pass|hired|shortlisted|offer/.test(s)) return "cleared";
  if (/schedul/.test(s)) return "to_be_scheduled";
  return null;
}

const PENDING: InterviewResult[] = ["upcoming", "to_be_scheduled", "result_awaited", "on_hold"];
const MONTH_NO = (name: string, year: number | null): string | null => {
  const m = parseCrpMonth(name);
  const y = m?.year ?? year;
  return m && y ? `${y}-${String(m.month + 1).padStart(2, "0")}` : null;
};

function fromSchedule(s: FactSchedule, today: string): InterviewResult | null {
  const upcoming = s.day !== null && upcomingInterview({ day: s.day, state: s.state }, today);
  if (upcoming) return "upcoming";
  switch (s.state) {
    case "next_round":
    case "selected":
      return "cleared";
    case "rejected":
      return "rejected";
    case "no_show":
      return "no_show";
    case "hold":
      return "on_hold";
    case "cancelled":
      return "cancelled";
    case "completed":
      return "result_awaited";
    case "rescheduled":
      return "to_be_scheduled";
    default:
      return s.day === null ? "to_be_scheduled" : "result_awaited";
  }
}

export function buildFacts(input: { shares: FactShare[]; requirements: FactRequirement[]; schedule: FactSchedule[]; today: string }): Facts {
  const { today } = input;
  const reqsBySheet = new Map<string, FactRequirement[]>();
  const sheetOfJob = new Map<string, string>();
  for (const r of input.requirements) {
    if (!r.sheetId) continue;
    reqsBySheet.set(r.sheetId, [...(reqsBySheet.get(r.sheetId) ?? []), r]);
    if (r.jobId) sheetOfJob.set(r.jobId.toLowerCase(), r.sheetId);
  }
  const stateOf = (r: FactRequirement): MasterState => requirementState(r.finalStatus, r.stage, r.idStatus);
  const schedByUid = new Map<string, FactSchedule[]>();
  for (const s of input.schedule) schedByUid.set(s.uid, [...(schedByUid.get(s.uid) ?? []), s]);

  // Which share does a scheduled interview belong to? The job id's sheet, else the same company; the newest activity first.
  const shareOf = new Map<FactSchedule, FactShare>();
  const sharesByUid = new Map<string, FactShare[]>();
  for (const s of input.shares) if (!isApplicantTab(s.tab)) sharesByUid.set(s.uid, [...(sharesByUid.get(s.uid) ?? []), s]);
  for (const iv of input.schedule) {
    const mine = sharesByUid.get(iv.uid) ?? [];
    const sheet = iv.jobId ? sheetOfJob.get(iv.jobId.toLowerCase()) : undefined;
    const hits = mine.filter((s) => sheet && s.sheetId === sheet);
    const pool = hits.length ? hits : mine.filter((s) => sameCompany(s.company, iv.company));
    const best = [...pool].sort((a, b) => b.rounds.length - a.rounds.length || b.changedAt - a.changedAt)[0];
    if (best) shareOf.set(iv, best);
  }

  const out: Facts = { statusOverride: {}, requirementOf: {}, hiredMonth: [], dropStage: [], interviews: [] };
  const schedOfShare = new Map<number, FactSchedule[]>();
  for (const [iv, s] of shareOf) schedOfShare.set(s.id, [...(schedOfShare.get(s.id) ?? []), iv]);

  for (const s of input.shares) {
    if (isApplicantTab(s.tab)) continue;
    const reqs = reqsBySheet.get(s.sheetId) ?? [];
    const req = pickRequirement({ tab: s.tab, role: s.role }, reqs);
    if (reqs.length > 1 && req) (out.requirementOf[req.key] ??= []).push(s.id);
    let status = effectiveStatus(s.status, "shared", req ? stateOf(req) : combinedState(reqs.map(stateOf)));

    // The schedule is often ahead of the sheet: a newer interview decides (same rule as the app's company screen).
    const ivs = (schedOfShare.get(s.id) ?? []).slice().sort((a, b) => (a.day ?? "9999").localeCompare(b.day ?? "9999"));
    for (const iv of ivs) {
      if (iv.day === null) continue;
      const v = interviewVerdict({ day: iv.day, state: iv.state, round: iv.round }, today);
      if (v && Date.parse(`${iv.day}T00:00:00+05:30`) > s.changedAt && !["selected", "rejected"].includes(s.status)) status = v.status;
    }
    if (status !== s.status) (out.statusOverride[status] ??= []).push(s.id);

    if (status === "selected") {
      const pool = req ? [req, ...reqs.filter((r) => r !== req)] : reqs;
      const drive = pool.find((r) => r.idMonth && /closed from nxtwave/i.test(r.finalStatus)) ?? pool.find((r) => r.idMonth);
      const month = s.outcomeOn?.slice(0, 7) ?? (drive ? MONTH_NO(drive.idMonth, drive.idYear) : null);
      if (month) out.hiredMonth.push([s.id, month]);
    }

    // Company rounds: the sheet's results, with the schedule's date and prep.
    const rows = new Map<string, InterviewRow & { order: number }>();
    // the rounds the schedule dates for this profile: such a round took place, whatever the sheet's column order says
    const booked = new Set(ivs.filter((iv) => iv.day !== null).map((iv) => canonicalInterview(iv.round)?.round));
    // a hired profile's round cell with something written and no result word ("Final Round: today 7PM"), by its place in the sheet
    const silent: Array<{ c: NonNullable<ReturnType<typeof canonicalInterview>>; at: number }> = [];
    let lastWritten = -1;
    let lost = false;
    for (const [at, r] of s.rounds.entries()) {
      const c = canonicalInterview(r.name);
      let result = c && roundResult(r.value);
      // 2026-12-27: a column that holds a step's STATUS ("Offline Drive Status: Attended", "Interview status: Done", "Assessment
      // Status: Received") says the person attended or the step was done, not that they cleared a round: Rapyuta's drive
      // attendance became a cleared round for the hired people only (5 rounds for someone the sheet gives 4), and Deccan AI's
      // "Interview status: Done" next to "TR Round 1: Selected" a second interview. Only a decision in it counts.
      if (/\bstatus\b/i.test(r.name) && result !== "cleared" && result !== "rejected") continue;
      if (c && says(r.value)) lastWritten = at;
      // rejected once, then "Rejected" typed into the columns after it: those rounds never took place. Unless the schedule dates
      // that round (2026-12-27: a BankSathi profile rejected at the assignment had its TR2 on 6 Oct, and the sheet's "TR Round 2:
      // Rejected" was dropped as a copy)
      if (lost && result !== "cleared" && !(c && booked.has(c.round))) continue;
      if (result === "rejected") lost = true;
      if (c && !result && status === "selected" && says(r.value)) silent.push({ c, at });
      if (!c || !result) continue;
      if (PENDING.includes(result) && (status === "closed" || status === "on_hold")) result = status;
      if (PENDING.includes(result) && (status === "rejected" || status === "no_show")) continue; // over: this round never happens
      rows.set(c.round, { shareId: s.id, uid: s.uid, company: s.company, round: c.round, type: c.type, order: c.order, result, on: null, time: "", prep: "", prepBy: "" });
    }
    // A hired profile's LAST round, written with no result word: they were hired, so they cleared it. Another such round counts
    // when the schedule dates it (below). 2026-12-27: Documentation.AI's "Final Round: today 7PM" / "today 4PM" for two hired
    // people; the schedule calls those interviews TR2, and both the sheet's final and the schedule's TR2 were lost.
    const silentRow = (x: (typeof silent)[number], dated?: Pick<InterviewRow, "on" | "time" | "prep" | "prepBy">) => ({
      shareId: s.id, uid: s.uid, company: s.company, round: x.c.round, type: x.c.type, order: x.c.order, result: "cleared" as InterviewResult,
      on: null as string | null, time: "", prep: "", prepBy: "", ...dated,
    });
    for (const x of silent) if (x.at === lastWritten && !rows.has(x.c.round)) rows.set(x.c.round, silentRow(x));
    const lastDone = Math.max(0, ...[...rows.values()].filter((r) => ["cleared", "rejected", "result_awaited"].includes(r.result)).map((r) => r.order));
    for (const iv of ivs) {
      const c = canonicalInterview(iv.round);
      if (!c) continue;
      const own = fromSchedule(iv, today);
      if (!own) continue;
      const dated = { on: iv.day, time: iv.time, prep: iv.prep, prepBy: iv.prepBy };
      const cur = rows.get(c.round);
      if (cur) {
        // the sheet's result stays; only a pending round takes what the schedule knows
        if (own === "upcoming") {
          if (!PENDING.includes(cur.result)) continue; // the sheet already has this round's result
          cur.result = "upcoming";
        }
        else if ((cur.result === "to_be_scheduled" || cur.result === "result_awaited") && ["rejected", "cleared", "no_show"].includes(own)) cur.result = own;
        else if (cur.result === "to_be_scheduled" && own === "result_awaited") cur.result = "result_awaited";
        Object.assign(cur, dated.on ? dated : { prep: dated.prep || cur.prep, prepBy: dated.prepBy || cur.prepBy });
        continue;
      }
      // the hired profile's round written with no result word, dated by the schedule under the same name: cleared on that day
      const same = dated.on && own !== "upcoming" ? silent.find((x) => x.c.round === c.round) : undefined;
      if (same) {
        rows.set(c.round, silentRow(same, dated));
        continue;
      }
      // A held schedule round the sheet has no column for, once the sheet has decided rounds for this profile (a later round, or a
      // final result): the same round under the schedule's own name, not one more interview. It gives its day, time and prep to
      // the first undated sheet round of its kind instead (2026-12-26: Rapyuta's schedule calls its rounds "Offline drive", "TR3"
      // and "TR4", the sheet TR1, TR2, Managerial and HR, so a hired person counted 7 cleared interviews where the sheet has 4)
      if (lastDone > 0 && own !== "upcoming" && own !== "to_be_scheduled" && (c.order < lastDone || status === "selected" || status === "rejected")) {
        const free = [...rows.values()].filter((r) => r.type === c.type && !r.on).sort((a, b) => a.order - b.order)[0];
        // or a hired profile's round written with no result word that no row holds yet (the schedule dates it, so it was held)
        const spare = silent.filter((x) => x.c.type === c.type && !rows.has(x.c.round)).sort((a, b) => a.c.order - b.c.order)[0];
        if (spare && dated.on && (!free || spare.c.order < free.order)) rows.set(spare.c.round, silentRow(spare, dated));
        else if (free && dated.on) Object.assign(free, dated);
        continue;
      }
      let result: InterviewResult = own;
      if (own === "upcoming") {
        // rejected in the sheet after this row was typed: the interview won't happen
        if (s.status === "rejected" && s.changedAt > Date.parse(`${iv.entryDay ?? iv.day}T00:00:00+05:30`)) continue;
      } else if (own === "to_be_scheduled") {
        if (iv.entryDay === null || iv.entryDay < addDays(today, -AWAIT_DAYS) || !["in_process", "awaiting", "shared"].includes(status)) continue;
      } else if (own === "result_awaited") {
        if (c.order < lastDone || status === "selected") result = "cleared";
        else if (status === "rejected") continue; // the sheet rejected them at another round: this one wasn't held, or isn't recorded
        else if (status === "closed" || status === "on_hold") result = status;
        else if ((iv.day ?? "") < addDays(today, -AWAIT_DAYS)) result = "not_recorded";
      }
      rows.set(c.round, { shareId: s.id, uid: s.uid, company: s.company, round: c.round, type: c.type, order: c.order, result, ...dated });
    }
    const ordered = [...rows.values()].sort((a, b) => a.order - b.order);
    const last = status === "rejected" ? ordered.filter((r) => r.result === "rejected").pop() : undefined;
    if (last) out.dropStage.push([s.id, last.round]);
    // a later round is held or fixed → the company let them through this one, even if nobody wrote it down yet
    const reached = Math.max(0, ...ordered.filter((r) => ["upcoming", "result_awaited", "cleared", "rejected"].includes(r.result)).map((r) => r.order));
    for (const r of ordered) {
      const { order, ...row } = r;
      if (row.result === "result_awaited" && (order < reached || status === "selected")) row.result = "cleared";
      out.interviews.push(row);
    }
  }

  // Interviews at a company whose sheet doesn't list the person (yet).
  for (const iv of input.schedule) {
    if (shareOf.has(iv)) continue;
    const c = canonicalInterview(iv.round);
    let result = c && fromSchedule(iv, today);
    if (!c || !result) continue;
    const old = (iv.day ?? iv.entryDay ?? "") < addDays(today, -AWAIT_DAYS);
    if (result === "to_be_scheduled" && old) continue;
    if (result === "result_awaited" && old) result = "not_recorded";
    out.interviews.push({ shareId: null, uid: iv.uid, company: iv.company, round: c.round, type: c.type, result, on: iv.day, time: iv.time, prep: iv.prep, prepBy: iv.prepBy });
  }
  return out;
}
