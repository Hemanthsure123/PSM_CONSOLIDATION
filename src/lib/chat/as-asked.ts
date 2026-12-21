/**
 * "Ask the pool" — the plan answers what was asked, nothing narrower. A planner model sometimes adds a limit the person never
 * mentioned: "why are our people not shortlisted" became "for roles of 8 LPA or more" (876 instead of 945 reviews), "how many
 * cleared TR1" became "from 1 Jan 2026" (26 instead of 43: interviews without a date fell out). Every number was then "right" for
 * the wrong question, which no check of the answer can notice (2026-12-14). Pure (selftested).
 */
import type { Plan, PlanCall } from "./planner";

/** The question (or the chat before it) speaks of pay. */
const PAY = /\b(?:lpa|ctc|lakhs?|lacs?|salar(?:y|ies)|packages?|pay(?:ing|s)?|paid|compensation|stipend|crores?)\b|\d\s*(?:lpa|l)\b|[₹]/i;
/** … or of time, in any way ("latest", "this week", "since Monday", "15 Dec"). */
const TIME = /\b(?:today|tonight|tom+or+ow|tmrw|yesterday|days?|weeks?|weekends?|months?|monthly|weekly|daily|years?|quarters?|20\d\d|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|recent(?:ly)?|latest|newest|new|last|past|previous|since|until|till|before|after|ago|next|upcoming|coming|soon|current(?:ly)?|now|early|earlier|late(?:r)?|old(?:est|er)?|long(?:est|er)?|trends?|dates?|when|period|season|stale|pending|idle|\d{1,2}(?:st|nd|rd|th)|\d{1,2}[/-]\d{1,2})\b/i;

const PAY_FIELD = /^ctc_(?:min|max)$/;
const TIME_FIELD = /(?:_on|_month|_at)$/;
const RANGE = new Set(["eq", "in", "gt", "gte", "lt", "lte", "between"]);

type F = { field?: string; op?: string; value?: unknown; values?: unknown[] };

/** Takes out pay and date limits that neither the question nor the chat before it mentions. Returns the plan and what was removed. */
export function asAsked(p: Plan, question: string, earlier = ""): { plan: Plan; removed: string[] } {
  // "which OTHER roles need a business analyst" became: role contains "Business Analyst" and role is not "Business Analyst"
  const against = (c: PlanCall) => (c.filters ?? []).filter((f) => f?.op === "neq" && c.filters!.some((g) => g?.field === f.field && g.op === "contains" && String(g.value).toLowerCase() === String(f.value).toLowerCase()));
  if (p.calls.some((c) => against(c).length)) p = { ...p, calls: p.calls.map((c) => ({ ...c, filters: c.filters?.filter((f) => !against(c).includes(f)) })) };
  const said = `${question}\n${earlier}`;
  const [pay, time, state] = [PAY.test(said), TIME.test(said), /\b(?:clos\w*|on hold|active|open|still|current\w*|status|alive|running)\b/i.test(said)];
  if (pay && time && state) return { plan: p, removed: [] };
  const removed: string[] = [];
  const keep = (f: F, entity?: string, list = false) => {
    // "most profiles sent" counts every profile we sent, also for roles that closed later
    const leftOut = !state && entity === "shares" && f?.field === "status" && (f.op === "neq" || f.op === "not_in") && [f.value, ...(f.values ?? [])].filter(Boolean).every((v) => v === "closed" || v === "on_hold");
    // the same, written as a list of every other status
    const allButClosed = !state && entity === "shares" && f?.field === "status" && f.op === "in" && ["shared", "in_process", "selected", "rejected"].every((v) => f.values?.includes(v));
    // "which roles need a business analyst": all of them, each with its state, not only the open ones
    const onlyOpen = !state && list && entity === "requirements" && f?.field === "state" && f.op === "eq" && f.value === "open" && !/\b(?:hir\w+|available|vacan\w+|openings?|now|send|apply)\b/i.test(said);
    const extra = leftOut || allButClosed || onlyOpen || f && RANGE.has(String(f.op)) && ((!pay && PAY_FIELD.test(String(f.field))) || (!time && TIME_FIELD.test(String(f.field))));
    if (extra) removed.push(`${f.field} ${f.op} ${String(f.value ?? (f.values ?? []).join(", "))}`);
    return !extra;
  };
  const calls = p.calls.map((c) => {
    const call = { ...c } as PlanCall;
    const before = removed.length;
    if (call.filters?.length) call.filters = call.filters.filter((f) => keep(f as F, call.entity, !call.measures?.length));
    if (call.measures?.length) call.measures = call.measures.map((m) => (m?.where?.length ? { ...m, where: m.where.filter((f) => keep(f as F)) } : m));
    if (call.tool === "interviews") {
      if (!pay && call.ctc_min) {
        removed.push(`ctc_min gte ${call.ctc_min}`);
        delete call.ctc_min;
      }
      // the calendar ("schedule") needs its days; counts and results are about all interviews unless a period was asked for
      if (!time && call.focus !== "schedule" && (call.from || call.to)) {
        removed.push(`from ${call.from ?? "?"} to ${call.to ?? "?"}`);
        delete call.from;
        delete call.to;
      }
    }
    // the title is shown and read by the writer: it must not keep the limit that is gone
    if (removed.length > before && call.title) call.title = call.title.replace(/\s*\([^)]*\)/g, "").replace(/\s*(?:for |at |in |from )?(?:roles? of |companies of )?\d+(?:\.\d+)?\s*\+?\s*LPA\s*\+?(?: and above| or more)?(?: roles| companies| jobs)?/gi, "").trim() || "Result";
    return call;
  });
  return { plan: removed.length ? { ...p, calls } : p, removed };
}

/** "At which round do most rejections happen?" needs the rounds: a plan that only counts statuses can't answer it. */
export function roundsAsked(call: PlanCall, question: string): void {
  if (call.tool !== "query" || call.entity !== "shares" || !call.measures?.length) return;
  if (!/\b(?:which|what|where)\b[^?]*\b(?:rounds?|stages?)\b|\b(?:rounds?|stages?)[- ]wise\b/i.test(question) || !/\breject|\bdrop/i.test(question)) return;
  const groups = call.group_by ?? [];
  if (groups.some((g) => g === "drop_stage" || g === "last_round")) return;
  if (groups.length && !groups.every((g) => g === "status")) return;
  call.group_by = ["drop_stage"];
  const filters = ((call.filters ?? []) as F[]).filter((f) => f?.field !== "status");
  call.filters = [...filters, { field: "status", op: "eq", value: "rejected" }] as PlanCall["filters"];
  call.measures = [{ fn: "count", as: "rejections" }];
  call.order_by = [{ by: "rejections", dir: "desc" }];
  delete call.having;
}

/** "In process" / "in interviews" = in the company's rounds. A profile that was only sent, with no answer yet, is not (20 people instead of 7, 2026-12-14). */
export function inProcess(call: PlanCall, question: string): void {
  if (call.entity !== "shares" || !/\bin (?:the )?(?:process|progress|rounds|interviews?|pipeline)\b|\bin (?:the )?(?:company|companies|company's)(?:'s)? rounds\b/i.test(question) || /\b(?:sent|shared|waiting|response|active|pending)\b/i.test(question)) return;
  const fix = (f: F) => (f?.field === "status" && f.op === "in" && f.values?.includes("shared") && f.values.includes("in_process") ? { ...f, values: f.values.filter((v) => v !== "shared") } : f);
  if (call.filters?.length) call.filters = (call.filters as F[]).map(fix) as PlanCall["filters"];
  if (call.measures?.length) call.measures = call.measures.map((m) => (m?.where?.length ? { ...m, where: (m.where as F[]).map(fix) as typeof m.where } : m));
}

/**
 * Profiles and applications come with the number of DIFFERENT people behind them: a manager reads people ("150 people were
 * rejected at least once"), and a big count of rows says little on its own (2026-12-14, the owner's ask). The answer leads
 * with people and gives profiles in brackets.
 */
export function withPeople(call: PlanCall): void {
  if (call.tool !== "query" || call.entity !== "shares" || !call.measures?.length || call.having?.length) return;
  if (call.measures.some((m) => m?.fn === "count_distinct" && m.field === "uid") || call.group_by?.some((g) => g === "uid" || g === "name")) return;
  // a rate is a share of profiles ("23 of 1,100"): people next to it would make "23 of 256" look like the same thing
  if (call.measures.some((m) => m?.fn === "pct")) return;
  const counts = call.measures.filter((m) => m?.fn === "count" && !m.field);
  if (!counts.length || counts.length > 3 || call.measures.length + counts.length > 9) return;
  const alias = (m: (typeof counts)[number], i: number) => (counts.length === 1 ? "different_people" : `people_${String(m.as ?? `count_${i}`).replace(/^(?:profiles?|shares?|count)_?/, "") || `group_${i}`}`);
  call.measures = [...call.measures, ...counts.map((m, i) => ({ fn: "count_distinct" as const, field: "uid", as: alias(m, i), ...(m.where?.length ? { where: m.where } : {}) }))];
}

/** "Open roles with no profile sent": the CRPs count is often updated late, so the company sheet must also have none (glossary; 38 → 32, 2026-12-15). */
export function noProfileSent(call: PlanCall): void {
  if (call.entity !== "requirements") return;
  const f = (call.filters ?? []) as F[];
  const zero = f.some((x) => x?.field === "academy_sent" && ((x.op === "eq" && Number(x.value) === 0) || (x.op === "lte" && Number(x.value) === 0) || (x.op === "lt" && Number(x.value) === 1)));
  if (zero && !f.some((x) => x?.field === "profiles_in_sheet")) call.filters = [...f, { field: "profiles_in_sheet", op: "eq", value: 0 }] as PlanCall["filters"];
}

/** A count of requirement rows is a number of ROLES; "openings" is the sum of the column of that name (45 roles, 132 openings). */
export function rolesNotOpenings(call: PlanCall): void {
  if (call.tool !== "query" || call.entity !== "requirements" || !call.measures?.length) return;
  const taken = new Set(call.measures.map((m) => m?.as));
  const names = new Map<string, string>();
  call.measures = call.measures.map((m) => {
    if (m?.fn !== "count" || m.field || !/opening|vacanc|position/i.test(m.as ?? "")) return m;
    let as = (m.as ?? "").replace(/openings?|vacanc(?:y|ies)|positions?/gi, "roles");
    if (taken.has(as)) as = `${as}_count`;
    names.set(m.as!, as);
    return { ...m, as };
  });
  if (names.size) call.order_by = call.order_by?.map((o) => (o && names.has(o.by) ? { ...o, by: names.get(o.by)! } : o));
}

/** "Who are our strongest people for the AI role at Acme": the people our matching found, whatever else the plan brings. */
export function bestForRole(p: Plan, question: string, companies: string[]): Plan {
  if (companies.length !== 1 || !/\b(?:strong(?:est)?|best|top|suitable|right|good|fit|fits|match(?:es|ing)?)\b/i.test(question) || !/\bfor\b/i.test(question)) return p;
  if (!/\b(?:who|people|persons?|candidates?|students?|anyone|academy|profiles?)\b/i.test(question)) return p;
  if (p.intent === "clarify" || p.calls.some((c) => c.entity === "job_matches" || c.tool === "person")) return p;
  const call = { tool: "query", title: `Best matches for ${companies[0]}`, entity: "job_matches", select: ["name", "uid", "role", "match_pct", "matched_skills", "missing_skills", "internal_score", "mentor"], filters: [{ field: "company", op: "eq", value: companies[0] }], order_by: [{ by: "match_pct", dir: "desc" }], limit: 15 } as PlanCall;
  // a search for who FITS looks at everyone, not at the people already sent there ("no one in our pool has AI projects" when none were sent)
  return { ...p, calls: [call, ...p.calls.map((c) => (c.tool === "search" && c.company ? { ...c, company: undefined } : c))] };
}
