/**
 * "Ask the pool" — the data's codes in plain words. The database says "result_awaited" and "no_response"; people read
 * "waiting for the result" and "did not pick up our prep call". The writer model gets the plain words (so a code can't
 * leak into an answer) and the screen shows the same ones in tables and charts. Pure; also used in the browser.
 */

const STATUS: Record<string, string> = {
  shared: "Profile sent, waiting",
  in_process: "In company rounds",
  awaiting: "Waiting for the result",
  on_hold: "On hold",
  closed: "Role closed before a result",
  selected: "Hired",
  rejected: "Rejected",
  no_show: "Did not attend",
};

const RESULT: Record<string, string> = {
  upcoming: "Upcoming",
  to_be_scheduled: "Date not fixed yet",
  result_awaited: "Waiting for the result",
  cleared: "Cleared",
  rejected: "Rejected",
  no_show: "Did not attend",
  on_hold: "On hold",
  closed: "Role closed before a result",
  cancelled: "Cancelled",
  not_recorded: "Result not recorded",
};

const PREP: Record<string, string> = {
  done: "Prep done",
  pending: "Prep pending",
  no_response: "Did not pick up our prep call",
  missed: "Prep missed",
  not_needed: "Prep not needed",
  not_informed: "We were told too late for prep",
  rescheduled: "Prep moved to a new time",
  cancelled: "Prep cancelled",
};

const STATE: Record<string, string> = { open: "Open", on_hold: "On hold", closed: "Closed", unknown: "Not recorded" };

const BY_COLUMN: Record<string, Record<string, string>> = { status: STATUS, share_status: STATUS, result: RESULT, prep: PREP, state: STATE };
const ANY: Record<string, string> = { ...PREP, ...STATUS, ...RESULT };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A coded cell in plain words, or null when the value is ordinary text. */
export function plainWord(column: string, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const map = BY_COLUMN[column];
  if (map?.[value]) return map[value];
  if (/_(month|on)$|^month$/.test(column)) return plainDate(value);
  return null;
}

/** "2026-11" → "Nov 2026", "2026-12-07" → "7 Dec 2026"; null when it isn't a date. */
export function plainDate(v: string): string | null {
  let m = /^(\d{4})-(\d{2})$/.exec(v);
  if (m) return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}` : null;
}

/** A group value as a chart label ("in_process" → "In company rounds", "2026-12-07" → "7 Dec", "" → "Not recorded"). */
export function plainLabel(v: unknown, column = ""): string {
  const s = String(v ?? "").trim();
  if (!s) return "Not recorded";
  const word = plainWord(column, s) ?? ANY[s];
  if (word) return word;
  const d = plainDate(s);
  if (d) return /^\d{4}-\d{2}-\d{2}/.test(s) ? d.replace(/ \d{4}$/, "") : d;
  return /^[a-z0-9]+(_[a-z0-9]+)+$/.test(s) ? s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : s;
}

const HEADERS: Record<string, string> = {
  uid: "User ID",
  yog: "Graduation year",
  ctc_min: "CTC from (LPA)",
  ctc_max: "CTC to (LPA)",
  ctc_text: "CTC",
  interview_on: "Interview date",
  interview_time: "Time",
  shared_on: "Sent on",
  shared_month: "Month sent",
  applied_on: "Applied on",
  last_update_on: "Last update",
  outcome_on: "Result date",
  hired_month: "Hired in",
  last_round: "Latest round",
  drop_stage: "Rejected at",
  match_pct: "Match %",
  academy_sent: "Profiles sent",
  internal_score: "Internal score",
  status: "Where it stands",
  share_status: "Where it stands",
  person_tech_stack: "Their tech stack",
  primary_reason: "Reason",
  crp_month: "CRP month",
  // columns a code head reads, said plainly when the code writer or a table shows them (2026-12-27: "9 academy sent crps
  // master", "259 candidate dropped out", "5 past applied")
  academy_sent_crps_master: "Academy profiles sent (CRPs master)",
  sheet_rows_read: "Company-sheet rows read",
  candidate_left: "Profiles where the candidate left",
  candidate_dropped_out: "Profiles where the candidate dropped out",
  past_applied: "Past the Applied stage",
};

/** A column name as a table header ("avg_role_pay_lpa" → "Average role pay LPA", 2026-12-27: it read "avg role pay lpa"). */
export function plainHeader(column: string): string {
  return HEADERS[column] ?? column.replace(/_pct$/, " %").replace(/_/g, " ").replace(/\bavg\b/g, "average").replace(/\b(?:lpa|ctc|crp|dsa|hr)\b/g, (w) => w.toUpperCase()).replace(/^./, (c) => c.toUpperCase());
}
/** A header inside a sentence: "average role pay LPA", "user ID"; a short form that starts it stays in capitals ("CTC from"). */
export function headerWords(column: string): string {
  // a product or a sheet's own name keeps its capital ("Academy profiles sent", "Edge 2.0 people")
  const h = plainHeader(column);
  return /^(?:Academy|Edge|HubSpot|CRPs?)\b/.test(h) ? h : h.replace(/^[A-Z](?![A-Z])/, (c) => c.toLowerCase());
}
