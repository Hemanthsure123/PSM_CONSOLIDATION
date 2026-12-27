import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { emptyTally, withLlmContext, type UsageTally } from "@/lib/llm/context";
import { istDay, loadChatSpend } from "@/lib/llm/usage";
import { embedQueryText, geminiEmbed } from "@/lib/gemini-keys";
import { freshenSchedule, getDataContext, sourcesOf, versionOf, type DataContext, type SourceAge } from "./context";
import { chartFor } from "./chart";
import { wholeList } from "./answer";
import { AnswerGate, withoutHeadCopies } from "./gate";
import { compileQuery, DslError, type Filter, type QuerySpec } from "./dsl";
import { guardSql } from "./sql-guard";
import { runBatch, runEach, type BatchItem, type BatchResult } from "./executor";
import { normalize, resolve, resolveCompanyName, resolvePersonName, type PersonRef, type Resolution } from "./resolver";
import { plan as runPlanner, plannerSystem, type Intent, type Plan, type PlanCall } from "./planner";
import { CHITCHAT_REPLY, DOCUMENT_WORDS, fastPath } from "./router";
import { COMPANY_FOCUS, compileAny, companyQueries, INTERVIEW_FOCUS, interviewQueries, overviewQueries, summaryQueries, undatedQuery, type InterviewFocus, PERSON_FOCUS, personQueries, placementQueries, type AnyToolQuery, type CompanyFocus, type PersonFocus } from "./tools";
import { searchSql, WORDS_COLUMN } from "./search";
import { keyFacts, missingFacts, topLine } from "./key-facts";
import { blankGroupLast, columnsOf, countsOf, cutByLimit, peopleIn, publicBlock, totalsOf, type EvidenceBlock, type PublicEvidence, isGroups, safeLead } from "./evidence";
import { ANSWER_SYSTEM, streamAnswer } from "./answer";
import { afterComplaint, COMPLAINT_OPTIONS, COMPLAINT_REPLY, complaintOf, complaintPart, lastRealQuestion, mentorPlan, overviewPlan, resumePlan, termPlan, vaguePlan } from "./intents";
import { asAsked, bestForRole, inProcess, noProfileSent, withPeople, rolesNotOpenings, roundsAsked } from "./as-asked";
import { isWeakBackup } from "./fallback";
import { verifyAnswer, type Verification } from "./verify";
import { cacheGet, cacheKey, cachePut, chatKeyPreference, planGet, planPut, recordTrace, type Trace } from "./stats";
import { ENTITY_BY_NAME, type EntityName } from "./semantic-model";
import { analyzeAsks, askKind, perEntity, type AskPart } from "./split";
import { DIM_PREFIX, dimensionFacts, dimensionNote, withDimensions } from "./dimensions";
import { composeAnswer } from "./compose";
import { Explainer, plainCodes, withoutRepeats } from "./plain";
import { mistralOnly } from "./fallback";
import { asksCompanyNeed, asksMonthFunnel, informalWords, mergedFollowUp, monthsOf, rankingMode, recipeFacts, recipeHead, recipePlan, spanOf } from "./recipes";
import { periodAsked } from "./periods";
import { answerRules } from "./rules";

/**
 * "Ask the pool" — the engine. Transport-agnostic: ask() yields ChatEvents that the CLI prints and
 * the /api/chat route streams as SSE.
 *
 *   context (memory) → resolve names (memory) → fast path | planner (1 LLM call, 1 repair)
 *   → compile (DSL / guarded SQL / fixed tools) → ONE read-only round trip, one snapshot
 *   → evidence [E1…] (tables go to the UI before any model text) → streamed answer (1 LLM call)
 *   → each sentence checked before it is shown (gate.ts) → done (trace, cost, follow-up state)
 *
 * Answers are cached per data version, so a repeat is instant and never stale.
 */

export interface ChatState {
  people: PersonRef[];
  companies: string[];
  /** People named in the previous answer ("which of them have used Docker?"). */
  listed?: PersonRef[];
  /** Companies the previous answer was about ("what are those companies?", 2026-12-14). */
  listedCompanies?: string[];
}

export interface ChatInput {
  question: string;
  history?: Array<{ q: string; a: string }>;
  state?: ChatState;
  signal?: AbortSignal;
  /** Skip the answer and plan caches (eval runs measure the real path). */
  noCache?: boolean;
  /** Skip only the answer cache (measures a repeat question after a data refresh: plan cache on). */
  noAnswerCache?: boolean;
  /** V1: answer this as asked, without splitting it into its asks (each part of a split question). */
  whole?: boolean;
  /** The message complained about the last answer before asking this: say sorry first (2026-12-26). */
  sorry?: boolean;
}

export interface PlanSummary {
  intent: Intent;
  fastPath: boolean;
  standalone?: string;
  calls: Array<{ id: string; tool: string; title: string; describe: string }>;
  warnings: string[];
  /** V1: the asks a question with several of them was split into, in the order they are answered. */
  parts?: string[];
  /** The fixed plan (recipe) that answered it, if any (agent evals check the plan, 2026-12-25). */
  recipe?: string;
  /** V1: each part's recipe (null = no fixed plan), in the order of `parts` (2026-12-26: a split question showed none). */
  recipes?: Array<string | null>;
}

/**
 * The recipe of a question split into parts: the one recipe its parts used ("improve-chances" when the other part had no
 * fixed plan), else each one in part order ("placements + why-selected"); nothing when no part used one (2026-12-26:
 * the plan of a split question named no recipe, so nobody could tell which fixed plan answered it).
 */
export function partsRecipe(recipes: Array<string | null | undefined>): { recipe?: string; recipes?: Array<string | null> } {
  const list = recipes.map((r) => r || null);
  const used = Array.from(new Set(list.filter((r): r is string => !!r)));
  if (!used.length) return {};
  return { recipe: used.join(" + "), recipes: list };
}

export type ChatEvent =
  | { type: "status"; text: string }
  | { type: "plan"; plan: PlanSummary }
  | { type: "evidence"; blocks: PublicEvidence[] }
  | { type: "clarify"; question: string; options: string[] }
  | { type: "token"; text: string }
  /** Replaces the text shown so far (kept for clients; since gate.ts checks before showing, the engine no longer sends it). */
  | { type: "replace"; text: string; problems?: string[] }
  | { type: "verification"; verification: Verification }
  | {
      type: "done";
      id: string;
      cached: boolean;
      dataVersion: string;
      state: ChatState;
      /** Where the answer's data comes from and when each source was last read. */
      sources?: SourceAge[];
      trace: { ms: Record<string, number>; costUsd: number; model?: string; calls: number; rows: number };
    }
  | { type: "error"; message: string };

/** Changes when the rules the models follow change: a plan or an answer made under older rules is never reused. */
const RULES_VERSION = createHash("sha1").update(plannerSystem({ enums: {}, counts: {} as never })).update(ANSWER_SYSTEM).digest("hex").slice(0, 10);

const MAX_QUESTION = 1200;
/**
 * "What are those companies?" right after an answer about several companies: where we stand with each of them (2026-12-13: it
 * answered about Calix alone). Pure.
 */
export function thoseCompanies(question: string, state?: ChatState): Plan | null {
  const list = state?.listedCompanies ?? [];
  if (list.length < 2 || !/^\W*(?:(?:what|which|who)\s+(?:are|were|r|is)|list|name|show(?: me)?)\s+(?:all\s+)?(?:th(?:o+|e+)s+e?|the|them|that)\s+compan\w*\W*$/i.test(question.trim())) return null;
  const active = { field: "status", op: "in" as const, values: ["in_process", "awaiting"] };
  return {
    intent: "list",
    standalone: `Where do we stand with ${list.join(", ")}?`,
    calls: [
      { tool: "query", title: "Those companies: where our people stand", entity: "shares", measures: [{ fn: "count_distinct", field: "uid", as: "people_in_company_rounds", where: [active] }, { fn: "count", as: "profiles_sent" }, { fn: "count", as: "selected", where: [{ field: "status", op: "eq", value: "selected" }] }, { fn: "count", as: "rejected", where: [{ field: "status", op: "eq", value: "rejected" }] }], group_by: ["company"], filters: [{ field: "company", op: "in", values: list }], order_by: [{ by: "people_in_company_rounds", dir: "desc" }], limit: 30 } as PlanCall,
    ],
  };
}

const MANY_COMPANIES = /\b(?:those|these|the|them|which|what)\s+(?:\w+\s+)?compan(?:y|ies|iess?)\b|\bcompan(?:ies|iess?)\b/i;
const PRONOUN = /\b(he|she|they|him|her|them|his|hers|their|theirs|this (person|candidate|student|company)|that (person|candidate|student|company)|same (person|company)|it|its)\b/i;

const NOT_IN_DATA_REPLY =
  "That isn't recorded in the data I can read. I can answer from: the Academy assessed pool (people, tracks, mentors, eligibility, resumes, internal marks), the companies we sent them to, company interviews and results, HubSpot applications, our shortlisting reviews, company requirements and mentor activity; and which product anyone is from (Academy assessed, Academy non-assessed, Edge 2.0, Edge 1.0) with each product's profiles and rounds company by company. Academy learners with no Academy marks, GitHub code and interview recordings are not included.";

function todayIst(): string {
  const d = new Date(Date.now() + 330 * 60_000);
  return `${istDay()} (${d.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })})`;
}

/** Follow-ups ("what about their TR-2?") reuse the people / companies of the previous answer. */
/** "how many we sent", "were the remaining people bad", "why only 1 profile": the subject of the answer before (2026-12-26) */
// "cross check if those pool ppl were actually weak" after a company's not-sent answer: that company still (2026-12-27, v-r21)
const ELLIPSIS = /\b(?:we (?:sent|send|shared|share)|remaining|the rest|rest of (?:them|the)|only (?:\d+|one) (?:profiles?|people|candidates?)|those (?:pool )?(?:people|ppl|folks|candidates|students|applicants|ones|profiles))\b/i;
function withFollowUp(r: Resolution, question: string, state?: ChatState): Resolution {
  if (!state || !(PRONOUN.test(question) || (ELLIPSIS.test(question) && question.split(/\s+/).length <= 14))) return r;
  const out = { ...r };
  if (!r.people.length && !r.ambiguousPeople.length && state.people.length === 1) {
    out.people = [{ ...state.people[0], score: 1, matched: ["(from the previous answer)"] }];
  }
  // "those companies" are the companies of the last answer, not the one company talked about before
  if (!r.companies.length && state.companies.length === 1 && !out.people.length && !(state.listedCompanies?.length && MANY_COMPANIES.test(question))) out.companies = [...state.companies];
  return out;
}

/**
 * Mentor / team names ("Orrin", "Tamsel") also appear as tokens of candidates' names. A match made ONLY on a
 * team member's name is the team member (filter mentor / actor), not a candidate.
 */
function withoutTeamNames(r: Resolution, ctx: DataContext): Resolution {
  const team = new Set(
    [...(ctx.enums["people.mentor"] ?? []), ...(ctx.enums["events.actor"] ?? [])].flatMap(([v]) => normalize(v).split(" ")).filter((t) => t.length > 2),
  );
  if (!team.size) return r;
  const keep = (m: { matched: string[] }) => !m.matched.length || !m.matched.every((t) => team.has(normalize(t)));
  return { ...r, people: r.people.filter(keep), ambiguousPeople: r.ambiguousPeople.filter(keep) };
}

interface Compiled {
  items: Array<BatchItem & { tool: EvidenceBlock["tool"]; title: string; describe: string; columns: string[]; additive: string[]; fromPlanner: boolean; noChart?: boolean; optional?: boolean }>;
  errors: string[];
  clarify?: { question: string; options: string[] };
  notes: EvidenceBlock[];
  people: PersonRef[];
  companies: string[];
  /** Companies whose full context (company tool) is already in the evidence. */
  companyTool: string[];
}

const enumCache = new WeakMap<DataContext, Record<string, string[]>>();
/** entity.field → its real values (for the DSL's label check). */
function enumValues(ctx: DataContext): Record<string, string[]> {
  let v = enumCache.get(ctx);
  if (!v) {
    v = Object.fromEntries(Object.entries(ctx.enums).map(([k, list]) => [k, list.map(([x]) => x)]));
    enumCache.set(ctx, v);
  }
  return v;
}

const dayOf = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : undefined);

/** The mentor a call names, as spelled in the data. */
function mentorOf(call: PlanCall, ctx: DataContext): string | undefined {
  const who = String(call.mentor ?? "").trim().toLowerCase();
  return who ? enumValues(ctx)["people.mentor"]?.find((m) => m.toLowerCase() === who || m.toLowerCase().startsWith(`${who} `)) : undefined;
}

type AnyFilter = { field?: string; op?: string; value?: unknown; values?: unknown[]; sub_filters?: AnyFilter[] };

/**
 * Company names the planner wrote are snapped to the real company ("claix" → Calix, "neurofin ai" → Neurofin AI
 * Technologies) in every filter, sub-filter and measure filter, so a typo or a short form never returns "no data".
 * Returns the companies a call is about (eq / in filters), for the automatic company context.
 */
function snapCompanies(call: PlanCall, ctx: DataContext): string[] {
  const named: string[] = [];
  const fix = (f: AnyFilter) => {
    if (!f || typeof f !== "object") return;
    if (Array.isArray(f.sub_filters)) f.sub_filters.forEach(fix);
    if (f.field !== "company") return;
    const snap = (v: unknown) => {
      const raw = String(v ?? "").trim();
      const hit = raw ? resolveCompanyName(ctx.index, raw) : undefined;
      return hit ?? raw;
    };
    if (f.op === "contains" || f.op === "starts_with") {
      const hit = resolveCompanyName(ctx.index, String(f.value ?? ""));
      if (hit) {
        f.op = "eq";
        f.value = hit;
      }
    }
    if (f.value != null && f.op !== "is_null" && f.op !== "not_null") f.value = snap(f.value);
    if (Array.isArray(f.values)) f.values = f.values.map(snap);
    if (f.op === "eq" && f.value) named.push(String(f.value));
    if (f.op === "in" && Array.isArray(f.values) && f.values.length === 1) named.push(String(f.values[0]));
  };
  ((call.filters ?? []) as AnyFilter[]).forEach(fix);
  for (const m of (call.measures ?? []) as Array<{ where?: AnyFilter[] }>) (m.where ?? []).forEach(fix);
  return named;
}

/** The query texts of a plan's search calls (embedded before compiling). */
function searchQueries(p: Plan): string[] {
  return Array.from(new Set(p.calls.filter((c) => c.tool === "search").map((c) => String(c.query ?? "").trim()).filter(Boolean)));
}

/** Embeds the search queries (paid key first). A failure only means keyword-only search. */
async function embedSearches(p: Plan, early?: Promise<number[] | null>): Promise<Map<string, number[]>> {
  const qs = searchQueries(p);
  const out = new Map<string, number[]>();
  if (!qs.length) return out;
  const ready = early && qs.length === 1 ? await early : null;
  if (ready) return out.set(qs[0], ready);
  const vectors = await geminiEmbed(qs.map(embedQueryText), "chat").catch(() => null);
  qs.forEach((q, i) => vectors?.[i] && out.set(q, vectors[i]));
  return out;
}

/**
 * "Interviews" are talks with the company. The table also holds the company's online tests and take-home assignments: unless the question is about
 * those (or the plan names a round), they are left out, whatever the planner forgot.
 */
function onlyInterviews(call: PlanCall, question: string): void {
  if (call.entity !== "interviews" || /\b(tests?|assessments?|assignments?|coding|oa)\b/i.test(question)) return;
  // "which rounds do we clear least" is about every round: grouped by round, or asked about rounds / stages / steps, and the word
  // interview not used, the online test and the assignment stay in (2026-12-26 review: the assignment, cleared least, was dropped)
  if (!/\binterview/i.test(question) && (call.group_by?.some((g) => g === "round") || /\b(rounds?|stages?|steps?)\b/i.test(question))) return;
  const filters = (call.filters ?? []) as AnyFilter[];
  if (filters.some((f) => f?.field === "round_type" || f?.field === "round") || call.group_by?.some((g) => g === "round_type")) return;
  call.filters = [...filters, { field: "round_type", op: "eq", value: "interview" }] as PlanCall["filters"];
}

/** A list of interviews at one company, or of named people, also says where each person stands now: "what happened after that" ends with the hire. */
export function withOutcome(call: PlanCall): void {
  if (call.entity !== "interviews" || !call.select?.includes("name") || call.select.includes("share_status")) return;
  const one = ((call.filters ?? []) as AnyFilter[]).some((f) => ["company", "uid", "name"].includes(f?.field ?? "") && ["eq", "in", "in_entity"].includes(f?.op ?? ""));
  if (one) call.select = [...call.select, "share_status"];
}

/**
 * Two definitions the planner may forget on company interviews:
 *  - an interview that "happened" is one that was held (a no-show or a cancelled one was not);
 *  - a clear / reject rate is out of the interviews WITH a result (2026-12-13: "31%" counted open and closed ones as not cleared; it is 41.5%).
 */
function interviewCounts(call: PlanCall, question: string): void {
  if (call.entity !== "interviews" || !call.measures?.length) return;
  // one person has many interviews: the number of people always comes along, so the answer never has to guess it
  const counts = call.measures.filter((m) => m.fn === "count");
  if (counts.length && counts.length <= 2 && !call.measures.some((m) => m.fn === "count_distinct") && !call.group_by?.some((g) => g === "uid" || g === "name"))
    call.measures = [...call.measures, ...counts.map((m, i) => ({ fn: "count_distinct" as const, field: "uid", as: `different_people${counts.length > 1 ? `_${String(m.as ?? i + 1).replace(/^(number_of_)?interviews?_?/, "") || "in_all"}` : ""}`, ...(m.where ? { where: m.where } : {}) }))];
  const filters = (call.filters ?? []) as AnyFilter[];
  if (filters.some((f) => f?.field === "result") || call.group_by?.includes("result")) return;
  const wheres = call.measures.map((m) => (m.where ?? []) as AnyFilter[]);
  const decided = (w: AnyFilter[]) => w.some((f) => f?.field === "result" && f.op === "eq" && (f.value === "cleared" || f.value === "rejected"));
  if (call.measures.some((m, i) => m.fn === "pct" && decided(wheres[i])) && wheres.every((w) => decided(w) || !w.some((f) => f?.field === "result"))) {
    call.filters = [...filters.filter((f) => f?.field !== "held"), { field: "result", op: "in", values: ["cleared", "rejected"] }] as PlanCall["filters"];
  } else if (!filters.some((f) => f?.field === "held") && wheres.every((w) => !w.some((f) => f?.field === "result" || f?.field === "held")) && !/\b(upcoming|schedul\w*|lined|planned|cancel\w*|no.?shows?|next|due|coming)\b/i.test(question)) {
    call.filters = [...filters, { field: "held", op: "eq", value: "true" }] as PlanCall["filters"];
  }
}

/**
 * "How many applied to X" is every application to X: the stage "Applied" is only those still untouched (2026-12-13: 204 such
 * applications were called "204 people applied"; it was 249 applications by 129 people). The number of people comes along too.
 */
export function applicationCounts(call: PlanCall, question: string): void {
  if (call.entity !== "applications" || !call.measures?.length) return;
  if (!/\b(still|only|just|stuck|wait\w*|pending|untouched|stage|status|moved?|no (update|response|reply))\b/i.test(question)) {
    const untouched = (f: AnyFilter) => (f?.field === "stage" || f?.field === "stage_group") && f.op === "eq" && /^applied$/i.test(String(f.value ?? ""));
    call.filters = ((call.filters ?? []) as AnyFilter[]).filter((f) => !untouched(f)) as PlanCall["filters"];
    call.measures = call.measures.map((m) => (m.where?.length ? { ...m, where: (m.where as AnyFilter[]).filter((f) => !untouched(f)) as typeof m.where } : m));
  }
  const counts = call.measures.filter((m) => m.fn === "count");
  if (counts.length === 1 && call.measures.length <= 2 && !call.group_by?.length && !call.measures.some((m) => m.fn === "count_distinct"))
    call.measures = [...call.measures.map((m) => (m === counts[0] && /^(applied|people.*|count|applicants?)$/i.test(String(m.as ?? "")) ? { ...m, as: "applications" } : m)), { fn: "count_distinct", field: "uid", as: "different_people_who_applied", ...(counts[0].where?.length ? { where: counts[0].where } : {}) }];
}

/** The period a planner's interview query asks for, when it lies in the past or is running ("interview_month eq 2026-11"). */
function pastPeriod(filters: AnyFilter[]): { from: string; to?: string; rest: AnyFilter[]; results?: string[] } | null {
  let from = "";
  let to = "";
  const dates = filters.filter((f) => f?.field === "interview_on" || f?.field === "interview_month");
  for (const f of dates) {
    const month = f.field === "interview_month";
    const a = String(f.value ?? f.values?.[0] ?? "");
    const b = String(f.values?.[1] ?? a);
    if (!/^\d{4}-\d{2}/.test(a)) continue;
    const end = (d: string) => (month || d.length === 7 ? new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).toISOString().slice(0, 10) : d);
    const start = (d: string) => (d.length === 7 ? `${d}-01` : d);
    if (["eq", "between", "gte", "gt", "in"].includes(f.op ?? "")) from = start(a);
    if (["eq", "between"].includes(f.op ?? "")) to = end(b);
    if (f.op === "lte" || f.op === "lt") to = end(a);
  }
  if (!from || from === to || from > istDay()) return null;
  const rest = filters.filter((f) => f && !dates.includes(f) && f.field !== "round_type" && f.field !== "result");
  // "upcoming" looks ahead: nothing can be missing from the past
  if (filters.some((f) => f?.field === "result" && [f.value, ...(f.values ?? [])].some((v) => v === "upcoming" || v === "to_be_scheduled"))) return null;
  // the one result asked for ("cleared TR1 in December") is the result of the undated ones too (2026-12-26 review: every result
  // was counted as maybe-December, 8 where 3 were TR1 clears)
  const asked = filters.filter((f) => f?.field === "result" && (f.op === "eq" || f.op === "in"));
  const results = asked.length === 1 ? [asked[0].value, ...(asked[0].values ?? [])].filter((v): v is string => typeof v === "string" && !!v) : undefined;
  return { from, to: to || undefined, rest, ...(results?.length ? { results } : {}) };
}

/** Asked why interviews / TR1 go wrong: resume rejections and our own reasons for not sending a profile explain something else. */
function interviewsAlone(p: Plan, question: string): Plan {
  // "in which interview round do most get rejected" is about interviews: the resume stage is no round (2026-12-13: the answer was "resume screening")
  const byStage = (c: PlanCall) => c.tool === "query" && c.entity === "shares" && !!c.group_by?.some((g) => g === "drop_stage" || g === "last_round");
  if (/\binterview (rounds?|stages?)\b|\b(in|at|during) (the )?(company )?interviews?\b/i.test(question) && !/\b(resumes?|cvs?|profiles?|screening|tests?|assessments?|assignments?|before)\b/i.test(question) && p.calls.length && p.calls.every(byStage)) {
    const of = (f: string) => p.calls[0].filters?.find((x) => x?.field === f && (x.op === "eq" || x.op === "gte"))?.value;
    const [company, mentor, ctc] = [of("company"), of("mentor"), Number(of("ctc_min"))];
    return { ...p, calls: [{ tool: "interviews", title: "Interview results by round", focus: "results", ...(company ? { company: String(company) } : {}), ...(mentor ? { mentor: String(mentor) } : {}), ...(ctc ? { ctc_min: ctc } : {}) } as PlanCall] };
  }
  if (!/\binterview|\btr ?-?\d\b|\btechnical round|\bhr round|\bmanagerial/i.test(question) || /\b(resume|profile|review|sent|send|shared)\b/i.test(question)) return p;
  if (!p.calls.some((c) => c.tool === "interviews" && (c.focus === "why" || c.focus === "results"))) return p;
  const calls = p.calls.filter((c) => !(c.tool === "query" && (c.entity === "reviews" || c.entity === "shares" || c.entity === "feedback")));
  return calls.length === p.calls.length ? p : { ...p, calls };
}

/**
 * "Who has RAG experience and has also organised college events" comes as two searches, and two top-20 lists rarely share a person
 * (2026-12-14: "nobody has both", while 103 people do). Each search then only looks at people who have the other half's words too.
 */
export function otherHalf(p: Plan, call: PlanCall, question: string): string[] | undefined {
  const searches = p.calls.filter((c) => c.tool === "search");
  if (searches.length !== 2 || !searches.every((c) => c.keywords?.length && !c.people?.length) || searches[0].doc_type !== searches[1].doc_type) return undefined;
  if (!/\b(?:and|also|both|as well as|along with|plus|with)\b/i.test(question) || /\b(?:or|either|versus|vs|compare|and (?:who|which|how many))\b/i.test(question)) return undefined;
  return searches.find((c) => c !== call)?.keywords;
}

function compilePlan(p: Plan, ctx: DataContext, opts: { question?: string; companyContext?: string[]; vectors?: Map<string, number[]>; otherThan?: string; earlier?: string } = {}): Compiled {
  if (opts.earlier !== undefined) {
    const asked = asAsked(p, opts.question ?? "", opts.earlier);
    if (asked.removed.length && process.env.CHAT_DEBUG) console.warn(`[chat] limits nobody asked for, taken out: ${asked.removed.join(" · ")}`);
    p = bestForRole(asked.plan, opts.question ?? "", Array.from(new Set(opts.companyContext ?? [])));
  }
  p = interviewsAlone(p, opts.question ?? "");
  const out: Compiled = { items: [], errors: [], notes: [], people: [], companies: [], companyTool: [] };
  const add = (tool: EvidenceBlock["tool"], title: string, sql: string, entities: EntityName[], describe: string, columns: string[], fromPlanner: boolean, additive: string[] = [], countSql?: string, overallSql?: string) => {
    const sources = entities.map((e) => ENTITY_BY_NAME[e].source).filter(Boolean);
    out.items.push({ id: "", sql, countSql, overallSql, entities, tool, title, describe: sources.length ? `${describe} (${sources.join("; ")})` : describe, columns, additive, fromPlanner });
  };
  const addTool = (tool: EvidenceBlock["tool"], queries: AnyToolQuery[], prefix = "") => {
    for (const q of queries) {
      // a DSL spec, or guarded SQL for what the DSL cannot say (the CRPs master's roles each job once, 2026-12-27)
      const c = compileAny(q);
      add(tool, prefix + q.title, c.sql, c.entities, c.describe, c.columns, false, c.additive, c.countSql, c.overallSql);
      if (q.noChart) out.items[out.items.length - 1].noChart = true;
      if (q.optional) out.items[out.items.length - 1].optional = true;
    }
  };
  p.calls.forEach((call: PlanCall, i) => {
    const label = `call ${i + 1} (${call.tool})`;
    try {
      if (call.tool === "query") {
        for (const c of snapCompanies(call, ctx)) if (!out.companies.includes(c)) out.companies.push(c);
        roundsAsked(call, opts.question ?? "");
        inProcess(call, opts.question ?? "");
        rolesNotOpenings(call);
        onlyInterviews(call, opts.question ?? "");
        // "which OTHER roles have BA requirements" after Calix: Calix is left out by the query itself, not by the writer (2026-12-14)
        if (opts.otherThan && /^(requirements|shares|job_matches|applications)$/.test(String(call.entity)) && !call.filters?.some((f) => f?.field === "company")) call.filters = [...(call.filters ?? []), { field: "company", op: "neq", value: opts.otherThan }];
        // a role without its state (open / on hold / closed) misleads: "FirstClub has a BA role" when it closed long ago
        if (call.entity === "requirements" && !call.measures?.length && !call.group_by?.length && call.select?.length && !call.select.includes("state")) call.select = [...call.select, "state"];
        interviewCounts(call, opts.question ?? "");
        withOutcome(call);
        applicationCounts(call, opts.question ?? "");
        withPeople(call);
        noProfileSent(call);
        const c = compileQuery(call as QuerySpec, enumValues(ctx));
        add("query", call.title || c.describe, c.sql, c.entities, c.describe, c.columns, true, c.additive, c.countSql, c.overallSql);
        const span = call.entity === "interviews" ? pastPeriod((call.filters ?? []) as AnyFilter[]) : null;
        if (span) addTool("query", [undatedQuery(span.from, span.to, span.rest as Filter[], span.results)]);
      } else if (call.tool === "sql") {
        const g = guardSql(call.sql ?? "");
        if (!g.ok) throw new DslError(g.error ?? "SQL refused");
        add("sql", call.title || "Custom query", g.sql, g.entities, "custom read-only SQL (shown below)", [], true);
      } else if (call.tool === "person") {
        const name = String(call.name ?? "").trim();
        let person = ctx.index.people.find((x) => x.uid === name);
        if (!person) {
          const r = resolvePersonName(ctx.index, name);
          if (r.match) person = r.match;
          else if (r.candidates.length > 1) {
            out.clarify = { question: `More than one person matches "${name}". Which one do you mean?`, options: r.candidates.slice(0, 4).map((c) => c.name) };
            return;
          } else {
            out.notes.push({ id: "", title: `Person "${name}"`, describe: "name lookup in the pool roster", sql: "", tool: "person", columns: ["result"], rows: [{ result: `No one named "${name}" is in the pool` }], total: 0, truncated: false });
            return;
          }
        }
        out.people.push(person);
        addTool("person", personQueries(person.uid, PERSON_FOCUS.includes(call.focus as PersonFocus) ? (call.focus as PersonFocus) : "overview"), `${person.name}: `);
      } else if (call.tool === "company") {
        const raw = String(call.name ?? "").trim();
        const company = resolveCompanyName(ctx.index, raw) ?? raw;
        if (!company) throw new DslError("company tool needs a name");
        if (!out.companies.includes(company)) out.companies.push(company);
        out.companyTool.push(company);
        addTool("company", companyQueries(company, COMPANY_FOCUS.includes(call.focus as CompanyFocus) ? (call.focus as CompanyFocus) : "overview"));
      } else if (call.tool === "placement") {
        addTool("placement", placementQueries(mentorOf(call, ctx)));
      } else if (call.tool === "overview") {
        addTool("overview", overviewQueries());
      } else if (call.tool === "summary") {
        const from = dayOf(call.from) ?? istDay();
        addTool("summary", summaryQueries(from, dayOf(call.to) ?? from, mentorOf(call, ctx)));
      } else if (call.tool === "interviews") {
        const company = call.company ? (resolveCompanyName(ctx.index, String(call.company)) ?? String(call.company)) : undefined;
        if (company) {
          if (!out.companies.includes(company)) out.companies.push(company);
          out.companyTool.push(company);
        }
        let focus = INTERVIEW_FOCUS.includes(call.focus as InterviewFocus) ? (call.focus as InterviewFocus) : "upcoming";
        // "how many interviews did we do in October": counts of what was held, not the calendar
        if (focus === "schedule" && /\bhow many\b|\bnumber of\b|\bcount\b/i.test(opts.question ?? "") && call.from !== call.to && (dayOf(call.to) ?? "9999") < istDay()) focus = "results";
        addTool("interviews", interviewQueries(focus, { from: dayOf(call.from), to: dayOf(call.to), mentor: mentorOf(call, ctx), company, ctcMin: Number(call.ctc_min) > 0 ? Number(call.ctc_min) : undefined }));
      } else if (call.tool === "search") {
        const q = String(call.query ?? "").trim();
        if (!q) throw new DslError("search needs a query");
        const uids: string[] = [];
        for (const who of call.people ?? []) {
          const w = String(who).trim();
          const hit = ctx.index.people.find((x) => x.uid === w) ?? resolvePersonName(ctx.index, w).match;
          if (hit) {
            uids.push(hit.uid);
            if (!out.people.some((x) => x.uid === hit.uid)) out.people.push(hit);
          }
        }
        if (call.people?.length && !uids.length) throw new DslError(`no one in the pool matches ${call.people.slice(0, 3).join(", ")}; search without "people" or use the exact uid`);
        const company = call.company ? (resolveCompanyName(ctx.index, String(call.company)) ?? String(call.company)) : undefined;
        const docType = ["resume", "rsa", "feedback"].includes(String(call.doc_type)) ? (call.doc_type as "resume" | "rsa" | "feedback") : undefined;
        const also = uids.length ? undefined : otherHalf(p, call, opts.question ?? "");
        const s = searchSql({ query: q, keywords: call.keywords, docType, uids, company, also, limit: also ? 30 : call.limit }, opts.vectors?.get(q) ?? null);
        add("search", call.title || `Documents: ${q.slice(0, 40)}`, s.sql, s.entities, s.describe, s.columns, true);
      } else {
        throw new DslError(`unknown tool "${(call as { tool?: string }).tool}"`);
      }
    } catch (err) {
      out.errors.push(`${label}: ${(err as Error).message}`);
    }
  });
  // A question about ONE company that the planner answered with plain queries also gets what makes the number meaningful:
  // a count gets that company's funnel; a "why" gets the whole explanation. A list stays a list.
  const about = Array.from(new Set([...out.companies, ...(opts.companyContext ?? [])]));
  const wantsWhy = p.intent === "analysis";
  if (about.length === 1 && !p.exact && (wantsWhy || p.intent === "aggregate") && !out.companyTool.length && !out.people.length && !out.clarify && !p.calls.some((c) => c.tool === "search" || /^(interviews|requirements|job_matches|skill_match|documents)$/.test(String(c.entity ?? "")))) {
    addTool("company", companyQueries(about[0], wantsWhy ? "why" : "funnel"));
    out.companyTool.push(about[0]);
  }
  // V1: a split of a total is extra (left out when empty); charts for the first two splits only
  out.items.filter((it) => it.title.startsWith(DIM_PREFIX)).forEach((it, i) => {
    it.optional = true;
    if (i >= 2) it.noChart = true;
  });
  return out;
}

/** V1 is on unless CHAT_V1=off (the switch back to V0's behaviour). */
const v1On = () => process.env.CHAT_V1 !== "off";
/** CHAT_WRITER=code: no model writes the answer; code puts it together from the rows. */
const codeWriter = () => process.env.CHAT_WRITER === "code";

/**
 * Many people at once (V1). At most CHAT_MAX_ACTIVE questions are worked on together (default 8: the free keys are shared);
 * the rest wait their turn in order and are told so. The same question asked by two people at the same moment is worked
 * out once and both get the answer.
 */
const MAX_ACTIVE = Math.max(1, Number(process.env.CHAT_MAX_ACTIVE) || 8);
const shared = globalThis as unknown as { __chatSlots?: { active: number; waiting: Array<() => void> }; __chatInflight?: Map<string, Promise<ChatEvent[]>> };
const slots: { active: number; waiting: Array<() => void> } = (shared.__chatSlots ??= { active: 0, waiting: [] });
const inflight: Map<string, Promise<ChatEvent[]>> = (shared.__chatInflight ??= new Map());

/** A turn to work on a question: at once, or after the ones before it. False when the person stopped while waiting. */
function takeSlot(signal?: AbortSignal): true | Promise<boolean> {
  if (slots.active < MAX_ACTIVE) {
    slots.active++;
    return true;
  }
  return new Promise<boolean>((done) => {
    const go = () => {
      signal?.removeEventListener("abort", stop);
      done(true);
    };
    const stop = () => {
      const i = slots.waiting.indexOf(go);
      if (i >= 0) slots.waiting.splice(i, 1);
      done(false);
    };
    slots.waiting.push(go);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** The turn goes to the next one waiting (the count stays), else it is given back. */
function releaseSlot(): void {
  const next = slots.waiting.shift();
  if (next) next();
  else slots.active = Math.max(0, slots.active - 1);
}

/** Today's busy-ness, for the load test and the health check. */
export function chatLoad(): { active: number; waiting: number; inflight: number; max: number } {
  return { active: slots.active, waiting: slots.waiting.length, inflight: inflight.size, max: MAX_ACTIVE };
}

/** One question → a stream of events. Never throws; failures arrive as an "error" event. */
export async function* ask(input: ChatInput): AsyncGenerator<ChatEvent> {
  // the same question at the same moment (same chat so far): worked out once
  const key = !input.noCache && !input.noAnswerCache && v1On() ? cacheKey(["inflight", normalize(String(input.question ?? "")), (input.history ?? []).slice(-2), input.state ?? null]) : "";
  const same = key ? inflight.get(key) : undefined;
  if (same) {
    yield { type: "status", text: "Someone asked this a moment ago. Sharing that answer…" };
    const events = await same;
    if (events.some((e) => e.type === "done")) {
      for (const e of events) yield e.type === "done" ? { ...e, id: randomUUID(), cached: true } : e;
      return;
    }
  }
  let share: (events: ChatEvent[]) => void = () => {};
  if (key && !same) inflight.set(key, new Promise<ChatEvent[]>((r) => (share = r)));
  const seen: ChatEvent[] = [];
  try {
    for await (const e of answerOne(input)) {
      if (key) seen.push(e);
      yield e;
    }
  } finally {
    if (key && !same) {
      inflight.delete(key);
      share(seen);
    }
  }
}

/** V1: the asks of a question. Several different asks are answered one by one; "tell me about A and B" once per name. */
export async function asksOf(raw: string, history: Array<{ q: string }> = []): Promise<AskPart[] | null> {
  // a complaint ("vague. not readable. try again") is one ask: the last real question, answered again
  if (complaintOf(raw)) return null;
  // "wrong data, blend 360 is wrong, go with only december data, and also …": only what is asked after the complaint
  const cp = complaintPart(raw);
  const after = cp?.rest ?? null;
  const question = after ?? raw;
  const plan = analyzeAsks(question);
  const ctx = await getDataContext();
  // the companies the complaint doubts, with the month asked, get a check of their own first (2026-12-26: they were dropped)
  const doubted = cp ? resolve(ctx.index, cp.complaint).companies : [];
  const month = monthsOf(raw).length === 1 ? monthsOf(raw)[0] : null;
  const trace: AskPart[] = doubted.length && month ? [{ text: `Why ${doubted.length === 1 ? `is ${doubted[0]}` : `are ${doubted.slice(0, -1).join(", ")} and ${doubted[doubted.length - 1]}`} in the ${month.label} data?`, dependsOnPrevious: false }] : [];
  if (plan.mode === "split") {
    // "125 applications to Lokal by 98 people, duplicates? also split by stage, i didn't get your point": the complaint
    // piece is no ask of its own (alone, it would answer the question before this one again)
    const asks = plan.parts.filter((p) => !complaintOf(p.text));
    let parts = asks.length ? asks : plan.parts;
    // "go with only december data" changes the question before; with none before, its month goes to the other asks (2026-12-26)
    const at = lastRealQuestion(history);
    const before = at >= 0 ? history[at].q : "";
    const changed = parts.flatMap((p) => (askKind(p.text) !== "modify" ? [p] : before ? [{ ...p, text: mergedFollowUp(p.text, before) ?? p.text }] : []));
    if (changed.length) parts = changed;
    if (parts.length === 1) return trace.length || parts[0].text !== plan.parts[0]?.text ? [...trace, ...withMonth(question, parts)] : parts;
    if (keepWhole(question, parts)) return after ? [...trace, { text: question, dependsOnPrevious: false }] : null;
    return [...trace, ...withMonth(question, parts)];
  }
  const each = perEntity(question, resolve(ctx.index, question).companies);
  if (each) return [...trace, ...each];
  return after ? [...trace, { text: after, dependsOnPrevious: false }] : null;
}

/**
 * One recipe answers the whole message (2026-12-26): "december how many companies, how many applied, how many we shared, stage
 * wise adding up to 100%" is one month's funnel; "top 10 whose company selection rate is high, whose our screening rate is
 * high, and mix of both, with their resumes" is one ranking. Split, each piece lost the rest (the month, "both", "their").
 * A piece with an ask of its own that the recipe doesn't answer ("and what is TR1") still splits the message.
 */
export function keepWhole(question: string, parts: AskPart[]): boolean {
  if (asksMonthFunnel(question)) return parts.every((p) => !rankingMode(p.text) && !["define", "why"].includes(askKind(p.text)));
  if (rankingMode(question)) return parts.every((p) => !!rankingMode(p.text) || (/\bboth\b|\bmix\b|\bresumes?\b|\bwhose\b|\bwhoose\b|\brates?\b|\bnot (?:just|only)\b|\binternal scores?\b|\bdimensions?\b/i.test(p.text) && askKind(p.text) !== "count") || (p.text.split(/\s+/).length <= 3 && askKind(p.text) === "other"));
  // "what does Riverbed need and how many of our people fit?": the company's needs and our matches, one recipe
  if (asksCompanyNeed(question)) return parts.every((p) => asksCompanyNeed(p.text) || /\bfit\w*|\bmatch\w*|\beligible\b|\bsuit\w*|\bqualif\w*/i.test(p.text));
  return false;
}

/**
 * "in december, how many were placed and how many applied": the one period named goes to every piece that names none
 * (2026-12-26: any period the reader knows, in its words: "in December 2026", "from 1 to 15 December 2026", "since 1 November
 * 2026"; two months named apart, "november vs december", stay where they are).
 */
export function withMonth(question: string, parts: AskPart[]): AskPart[] {
  const per = spanOf(question);
  if (!per || per.kind === "list") return parts;
  return parts.map((p) =>
    periodAsked(p.text) || monthsOf(p.text).length || ["define", "yesno"].includes(askKind(p.text)) || /\bso far\b|\boverall\b|\ball time\b|\btill (?:now|date)\b|\bwho is\b/i.test(p.text)
      ? p
      : { ...p, text: `${p.text.replace(/[?.!\s]+$/, "")} ${per.during}` },
  );
}

async function* answerOne(input: ChatInput): AsyncGenerator<ChatEvent> {
  const queue: ChatEvent[] = [];
  let wake: (() => void) | null = null;
  let finished = false;
  const push = (e: ChatEvent) => {
    queue.push(e);
    wake?.();
  };
  const tally = emptyTally();
  const work = async () => {
    const turn = takeSlot(input.signal);
    if (turn !== true) {
      push({ type: "status", text: "A few people are asking at once. Yours is next…" });
      if (!(await turn)) return;
    }
    try {
      const parts = v1On() && !input.whole ? await asksOf(String(input.question ?? ""), input.history ?? []) : null;
      if (parts && parts.length > 1) await multiPipeline(input, parts, push, tally);
      else if (parts?.length === 1 && parts[0].text !== input.question) await pipeline({ ...input, question: parts[0].text, sorry: !!afterComplaint(String(input.question ?? "")) }, push, tally);
      else await pipeline(input, push, tally);
    } finally {
      releaseSlot();
    }
  };
  const run = withLlmContext({ feature: "chat", automation: false, collector: tally }, work)
    .catch((err) => push({ type: "error", message: friendly(err) }))
    .finally(() => {
      finished = true;
      wake?.();
    });
  while (true) {
    if (queue.length) {
      yield queue.shift()!;
      continue;
    }
    if (finished) break;
    await new Promise<void>((r) => (wake = r));
    wake = null;
  }
  await run;
}

/** A part's evidence ids moved past the parts before it ("[E1]" → "[E4]"), so the parts of one answer never share one. */
export function shiftIds(text: string, by: number): string {
  if (!by) return text;
  return text.replace(/\[([^\]\n]{1,80})\]/g, (m, inner: string) => (/^\s*E\d+(?:\s*[,;]\s*E\d+)*\s*$/.test(inner) ? `[${inner.replace(/E(\d+)/g, (_x, d: string) => `E${Number(d) + by}`)}]` : m));
}
const shiftId = (id: string, by: number) => id.replace(/^E(\d+)$/, (_x, d: string) => `E${Number(d) + by}`);
const NEXT_RE = /\s*(?:\*\*)?you could ask next[\s\S]*$/i;
/** Text held back at the end of a part until it is complete, so its "You could ask next" never flashes on screen. */
const HOLD = 48;

/** A part as its heading: "how many are in the pool" → "How many are in the pool?" */
export function headline(text: string): string {
  const t = text.replace(/\s+/g, " ").trim().replace(/^./, (c) => c.toUpperCase());
  const cut = t.length > 140 ? `${t.slice(0, 137).replace(/\s+\S*$/, "")}…` : t;
  if (!/^(how|what|which|who|whom|whose|why|when|where|is|are|was|were|do|does|did|can|could|should|will|has|have|any)\b/i.test(cut)) return cut.replace(/\?$/, "");
  return /[?.!…]$/.test(cut) ? cut : `${cut}?`;
}

/**
 * The lines code writes before the writer's text: a one-clause sorry on the same line as the answer, the answer written by
 * code from the data (the recipe head), then the reading it used ("How I counted: …", one sentence, in italics).
 * 2026-12-26: the reading used to come first and the sorry was two sentences, so the first two sentences of an answer said
 * how it was counted and never the answer itself.
 */
export function answerLead(sorry: string, head: string | null | undefined, assume?: string): string {
  const s = sorry.trim();
  const h = (head ?? "").trim();
  // a head that opens with a list, a table or a heading keeps its own line
  const sameLine = !!h && !/^(?:[-*•]\s|\||#)/.test(h);
  return `${s ? (sameLine ? `${s} ` : `${s}\n\n`) : ""}${h ? `${h}\n\n` : ""}${assume?.trim() ? `_${assume.trim()}_\n\n` : ""}`;
}

/**
 * V1: a question with several different asks ("how many are in rounds, why do people get rejected, and what is TR1?").
 * Each ask runs the whole pipeline on its own (its own plan, data and checked answer) and all of them start together;
 * the answers are shown in order, each under its own heading, as one message with one set of tables.
 */
async function multiPipeline(input: ChatInput, parts: AskPart[], push: (e: ChatEvent) => void, tally: UsageTally): Promise<void> {
  const t0 = Date.now();
  const last = parts.length - 1;
  const runs = parts.map(() => ({ events: [] as ChatEvent[], done: false }));
  let wake: (() => void) | null = null;
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  const all = parts.map((part, i) =>
    pipeline({ ...input, question: part.text, whole: true }, (e) => {
      runs[i].events.push(e);
      poke();
    }, tally)
      .catch((err) => void runs[i].events.push({ type: "error", message: friendly(err) }))
      .finally(() => {
        runs[i].done = true;
        poke();
      }),
  );

  let offset = 0;
  const evidence: PublicEvidence[] = [];
  const calls: PlanSummary["calls"] = [];
  const warnings: string[] = [];
  const recipes: Array<string | null> = parts.map(() => null);
  let intent: Intent | undefined;
  let fast = true;
  const verifs: Verification[] = [];
  const state: ChatState = { people: [], companies: [] };
  const listed = new Map<string, PersonRef>();
  const listedCompanies = new Set<string>();
  const sources = new Map<string, SourceAge>();
  let model: string | undefined;
  let dataVersion = "";
  let blocksTotal = 0;
  let rows = 0;
  const ms: Record<string, number> = {};
  let shown = "";
  const say = (t: string) => {
    if (!t) return;
    shown += t;
    push({ type: "token", text: t });
  };

  for (let i = 0; i <= last; i++) {
    say(`${i ? "\n\n" : ""}**${i + 1}. ${headline(parts[i].text)}**\n\n`);
    const start = shown;
    let partText = "";
    let sentText = ""; // what of this part is on the screen
    let mine: PublicEvidence[] = [];
    let options: string[] = [];
    const visible = (final: boolean) => {
      const own = withoutRepeats(partText, start);
      const v = i === last ? own : own.replace(NEXT_RE, "").trimEnd();
      return final || i === last ? v : v.slice(0, Math.max(sentText.length, v.length - HOLD));
    };
    const flush = (final: boolean) => {
      const v = visible(final);
      if (v === sentText) return;
      if (v.startsWith(sentText)) {
        if (!ms.firstToken) ms.firstToken = Date.now() - t0;
        say(v.slice(sentText.length));
      } else {
        shown = start + v;
        push({ type: "replace", text: shown });
      }
      sentText = v;
    };
    let k = 0;
    for (;;) {
      const r = runs[i];
      while (k < r.events.length) {
        const e = r.events[k++];
        if (e.type === "status") {
          if (!r.done) push(e); // an old step of a part that is already finished would only flash by
        }
        else if (e.type === "plan") {
          // the intent of the first part that looked at data (a definition first is not what the message is about)
          if (!intent || (!calls.length && e.plan.calls.length)) intent = e.plan.intent;
          fast &&= e.plan.fastPath;
          calls.push(...e.plan.calls.map((c) => ({ ...c, id: shiftId(c.id, offset) })));
          warnings.push(...e.plan.warnings);
          recipes[i] = e.plan.recipe ?? null;
        } else if (e.type === "evidence") {
          mine = e.blocks.map((b) => ({ ...b, id: shiftId(b.id, offset) }));
          push({ type: "evidence", blocks: [...evidence, ...mine] });
          if (!ms.firstContent) ms.firstContent = Date.now() - t0;
        } else if (e.type === "clarify") options = e.options;
        else if (e.type === "token") {
          partText += shiftIds(e.text, offset);
          flush(false);
        } else if (e.type === "replace") {
          partText = shiftIds(e.text, offset);
          flush(false);
        } else if (e.type === "verification") {
          verifs.push({ ...e.verification, citations: e.verification.citations.map((c) => shiftId(c, offset)), badCitations: e.verification.badCitations.map((c) => shiftId(c, offset)) });
        } else if (e.type === "done") {
          dataVersion = e.dataVersion;
          model ??= e.trace.model;
          rows += e.trace.rows;
          for (const p of e.state.people) if (!state.people.some((x) => x.uid === p.uid)) state.people.push(p);
          for (const c of e.state.companies) if (!state.companies.includes(c)) state.companies.push(c);
          for (const p of e.state.listed ?? []) if (listed.size < 30) listed.set(p.uid, p);
          for (const c of e.state.listedCompanies ?? []) if (listedCompanies.size < 30) listedCompanies.add(c);
          for (const x of e.sources ?? []) sources.set(x.source, x);
        } else if (e.type === "error") {
          partText += `${partText ? "\n\n" : ""}I couldn't answer this part: ${e.message}`;
          flush(false);
        }
      }
      if (r.done) break;
      await new Promise<void>((res) => (wake = res));
    }
    if (options.length) partText += `\n\nFor example: ${options.map((o) => `"${o}"`).join(", ")}.`;
    flush(true);
    evidence.push(...mine);
    offset += mine.length;
    blocksTotal += mine.length;
  }
  await Promise.all(all);
  push({ type: "plan", plan: { intent: intent ?? "aggregate", fastPath: fast, calls, warnings, parts: parts.map((p) => p.text), ...partsRecipe(recipes) } });
  if (verifs.length) {
    push({
      type: "verification",
      verification: {
        ok: verifs.every((v) => v.ok),
        numbersChecked: verifs.reduce((n, v) => n + v.numbersChecked, 0),
        unsupported: verifs.flatMap((v) => v.unsupported),
        badCitations: verifs.flatMap((v) => v.badCitations),
        uncitedNumberSentences: verifs.reduce((n, v) => n + v.uncitedNumberSentences, 0),
        citations: verifs.flatMap((v) => v.citations),
        misbound: verifs.flatMap((v) => v.misbound),
      },
    });
  }
  if (listed.size > 1) state.listed = Array.from(listed.values());
  if (listedCompanies.size > 1) state.listedCompanies = Array.from(listedCompanies);
  ms.total = Date.now() - t0;
  push({ type: "done", id: randomUUID(), cached: false, dataVersion, state, sources: Array.from(sources.values()), trace: { ms, costUsd: tally.inputCostUsd + tally.outputCostUsd, model, calls: blocksTotal, rows } });
}

/** The AI service is busy, or its stream broke off ("Failed to parse stream" when the connection is cut). */
const isBusy = (err: unknown) => /every Gemini key|quota|unavailable|\b503\b|overloaded|parse stream|fetch failed|terminated|ECONNRESET|socket/i.test((err as Error)?.message ?? String(err));

/** A busy AI service usually clears within seconds: one quiet second try before the person is told. */
async function onceMore<T>(run: () => Promise<T>, signal?: AbortSignal, onWait?: () => void, mayRetry: () => boolean = () => true): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!isBusy(err) || signal?.aborted || !mayRetry()) throw err;
    if (process.env.CHAT_DEBUG) console.warn(`[chat] busy, second try: ${(err as Error)?.message?.slice(0, 400)}`);
    onWait?.();
    await new Promise((r) => setTimeout(r, 3000));
    if (signal?.aborted) throw err;
    return run();
  }
}

function friendly(err: unknown): string {
  const m = (err as Error)?.message ?? String(err);
  if (/statement timeout|canceling statement/i.test(m)) return "The query took too long. Try a narrower question (a month, a company or a track).";
  if (/every Gemini key|quota|unavailable/i.test(m)) return "The AI service is busy right now. Please try again in a minute.";
  return `Something went wrong: ${m.slice(0, 200)}`;
}

async function pipeline(input: ChatInput, push: (e: ChatEvent) => void, tally: UsageTally): Promise<void> {
  const t0 = Date.now();
  const ms: Record<string, number> = {};
  const mark = (k: string, since: number) => (ms[k] = Date.now() - since);
  const id = randomUUID();
  const typed = String(input.question ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_QUESTION);
  const pastTurns = (input.history ?? []).slice(-6);
  // "this is vague / wrong / I didn't get it": the last real question is answered again, plainer, never from the cache
  // (the app used to greet a complaint with "Hi! I can help you…": 2026-12-25)
  const complaint = complaintOf(typed);
  const back = complaint ? lastRealQuestion(pastTurns) : -1;
  const redo = back >= 0 ? complaint : null;
  const question = back >= 0 ? pastTurns[back].q : typed;
  const history = back >= 0 ? pastTurns.slice(0, back) : pastTurns;
  const trace: Trace = { id, at: new Date().toISOString(), intent: "?", fastPath: false, cached: false, ms, calls: 0, rows: 0, verified: null, unsupported: 0, costUsd: 0 };
  const finish = (state: ChatState, dataVersion: string, extra: Partial<Trace> = {}, sources?: SourceAge[]) => {
    ms.total = Date.now() - t0;
    Object.assign(trace, extra, { costUsd: tally.inputCostUsd + tally.outputCostUsd });
    recordTrace(trace);
    push({ type: "done", id, cached: trace.cached, dataVersion, state, sources, trace: { ms, costUsd: trace.costUsd, model: trace.model, calls: trace.calls, rows: trace.rows } });
  };
  if (!question) {
    push({ type: "error", message: "Please type a question." });
    return;
  }
  push({ type: "status", text: "Reading the pool…" });

  // 1. context + names (memory; the first load after a restart waits ~1 s)
  let s = Date.now();
  const ctx = await getDataContext();
  mark("context", s);
  s = Date.now();
  const resolution = withFollowUp(withoutTeamNames(resolve(ctx.index, question), ctx), question, input.state);
  mark("resolve", s);
  if (complaint && !redo) {
    // nothing asked before it: say sorry and offer the questions it can answer well
    push({ type: "plan", plan: { intent: "chitchat", fastPath: true, calls: [], warnings: [] } });
    push({ type: "clarify", question: COMPLAINT_REPLY, options: COMPLAINT_OPTIONS });
    push({ type: "token", text: COMPLAINT_REPLY });
    ms.firstContent = Date.now() - t0;
    finish(input.state ?? { people: [], companies: [] }, ctx.version);
    return;
  }

  // 2. cache
  // the interview schedule is read live from the sheet: start now, wait for it only when the question uses interviews
  const schedule = freshenSchedule(ctx);
  const oldSchedule = Date.now() - ctx.scheduleAt > 3 * 60_000;
  const key = cacheKey([normalize(question), history.slice(-2).map((h) => normalize(h.q)), input.state ?? null, versionOf(ctx), RULES_VERSION]);
  if (!input.noCache && !input.noAnswerCache && !ctx.outdated && !redo) {
    const hit = cacheGet(key) as ChatEvent[] | null;
    const live = hit?.some((e) => e.type === "done" && e.sources?.some((x) => x.source === "interview schedule"));
    if (hit && !(live && oldSchedule)) {
      for (const e of hit) if (e.type !== "done") push(e);
      trace.cached = true;
      trace.intent = (hit.find((e) => e.type === "plan") as Extract<ChatEvent, { type: "plan" }> | undefined)?.plan.intent ?? "?";
      const last = hit.find((e) => e.type === "done") as Extract<ChatEvent, { type: "done" }> | undefined;
      const st = last?.state ?? { people: [], companies: [] };
      ms.firstContent = Date.now() - t0;
      finish(st, ctx.version, {}, last?.sources);
      return;
    }
  }
  const replay: ChatEvent[] = [];
  const emit = (e: ChatEvent) => {
    replay.push(e);
    push(e);
  };

  // 3. plan: fast path or the planner (+1 repair)
  await loadChatSpend(); // today's paid spend (read at most once a minute), so the rupee cap holds after a restart too
  const prefer = chatKeyPreference();
  const resolvedForPlanner = {
    people: resolution.people.map((p) => ({ uid: p.uid, name: p.name })),
    ambiguous: resolution.ambiguousPeople.map((p) => ({ uid: p.uid, name: p.name })),
    companies: resolution.companies,
  };
  s = Date.now();
  // intents decided by code first (resume links, a manager's overview, questions that need one more word), then the fast path
  const before = history[history.length - 1]?.q;
  const asked0 = before ? { question: before, r: resolve(ctx.index, before) } : undefined;
  const mentors = (ctx.enums["people.mentor"] ?? []).map(([m]) => String(m)).filter((m) => m && m !== "null");
  // recipes (2026-12-25): the same kind of question always gets the same plan and says how it counted
  const resolveAlso = (q: string) => withoutTeamNames(resolve(ctx.index, q), ctx);
  // the code plans read the team's short forms in the words they know ("hows", "ppl", "happend": 2026-12-27); names, the
  // cache and the AI planner keep the words as typed (recipePlan reads them itself)
  const asWords = informalWords(question);
  let thePlan = termPlan(asWords) ?? mentorPlan(asWords, mentors) ?? recipePlan(question, resolution, history.length > 0, input.state, before, mentors, resolveAlso) ?? vaguePlan(asWords, history.length > 0) ?? resumePlan(asWords, resolution, istDay(), ctx.index, asked0) ?? overviewPlan(asWords, resolution, istDay()) ?? fastPath(asWords, resolution) ?? thoseCompanies(asWords, input.state);
  let raw = "";
  let backupPlan = false;
  trace.fastPath = !!thePlan;
  // the plan depends on the words, the resolved names, today and the conversation — not on the data
  const pKey = cacheKey(["plan", RULES_VERSION, normalize(question), resolvedForPlanner, istDay(), history.slice(-2).map((h) => normalize(h.q)), input.state ?? null]);
  if (!thePlan && !input.noCache) {
    const hit = planGet(pKey) as Plan | null;
    if (hit) {
      thePlan = structuredClone(hit);
      trace.planCached = true;
    }
  }
  // A self-contained question about what people have done: its embedding starts together with the planner, so the search
  // doesn't wait for it (as accurate as embedding the planner's wording, see scripts/eval-chat-search.ts).
  const early = !history.length && DOCUMENT_WORDS.test(question) ? geminiEmbed([embedQueryText(question)], "chat").then((v) => v?.[0] ?? null, () => null) : undefined;
  if (!thePlan) {
    push({ type: "status", text: "Planning the query…" });
    const r = await onceMore(() => runPlanner(ctx, { question, todayIst: todayIst(), history, resolved: resolvedForPlanner, listed: input.state?.listed, listedCompanies: input.state?.listedCompanies }, prefer), input.signal);
    thePlan = r.plan;
    raw = r.raw;
    backupPlan = !!r.backup;
  }
  mark("plan", s);
  trace.intent = thePlan.intent;
  // V1: a plan that asks for totals also gets them split by the 2-4 things that explain them (track, mentor, company…)
  if (v1On() && !thePlan.exact) thePlan = withDimensions(thePlan, question);

  const state: ChatState = { people: resolution.people.map(({ uid, name }) => ({ uid, name })), companies: [...resolution.companies] };

  if (thePlan.intent === "chitchat" && !thePlan.calls.length) {
    emit({ type: "plan", plan: { intent: "chitchat", fastPath: trace.fastPath, calls: [], warnings: [] } });
    emit({ type: "token", text: thePlan.reply ?? CHITCHAT_REPLY });
    ms.firstContent = Date.now() - t0;
    if (!redo) cachePut(key, [...replay, { type: "done", id, cached: true, dataVersion: ctx.version, state: input.state ?? state, trace: { ms: {}, costUsd: 0, calls: 0, rows: 0 } }]);
    finish(input.state ?? state, ctx.version);
    return;
  }
  if ((thePlan.intent === "clarify" || (!thePlan.calls.length && thePlan.clarify?.options?.length && thePlan.intent !== "not_in_data")) && thePlan.clarify) {
    const q = thePlan.clarify.question || "Could you say a bit more about what you mean?";
    emit({ type: "plan", plan: { intent: "clarify", fastPath: trace.fastPath, calls: [], warnings: [] } });
    emit({ type: "clarify", question: q, options: (thePlan.clarify.options ?? []).slice(0, 4) });
    emit({ type: "token", text: q });
    ms.firstContent = Date.now() - t0;
    finish(input.state ?? state, ctx.version);
    return;
  }
  if (thePlan.intent === "not_in_data" && !thePlan.calls.length) {
    const reply = thePlan.reply ?? NOT_IN_DATA_REPLY;
    emit({ type: "plan", plan: { intent: "not_in_data", fastPath: false, calls: [], warnings: [] } });
    // what the data CAN show instead, as one-tap questions (transcripts: "not loaded yet", never "there are none")
    if (thePlan.clarify?.options?.length) emit({ type: "clarify", question: reply, options: thePlan.clarify.options.slice(0, 4) });
    emit({ type: "token", text: reply });
    ms.firstContent = Date.now() - t0;
    if (!redo) cachePut(key, [...replay, { type: "done", id, cached: true, dataVersion: ctx.version, state: input.state ?? state, trace: { ms: {}, costUsd: 0, calls: 0, rows: 0 } }]);
    finish(input.state ?? state, ctx.version);
    return;
  }

  // 4. compile (one repair round on validation errors)
  s = Date.now();
  const companyContext = (p: Plan) => (["analysis", "aggregate", "list", "lookup"].includes(p.intent) ? resolution.companies.slice(0, 1).filter(() => resolution.companies.length === 1) : []);
  const usesInterviews = (p: Plan) => p.calls.some((c) => c.tool === "interviews" || c.tool === "summary" || c.tool === "overview" || c.tool === "placement" || c.tool === "person" || c.tool === "company" || c.entity === "interviews" || /\binterviews\b/.test(c.sql ?? ""));
  let vectors = await embedSearches(thePlan, early);
  if (usesInterviews(thePlan)) await schedule;
  const otherThan = /\bother\b/i.test(question) && !resolution.companies.length && input.state?.companies.length === 1 ? input.state.companies[0] : undefined;
  // a ready-made plan (fast path) holds only what the question says; a model's plan is checked against it
  const earlier = trace.fastPath ? undefined : history.slice(-2).map((h) => `${h.q}\n${h.a}`).join("\n");
  let compiled = compilePlan(thePlan, ctx, { question, companyContext: companyContext(thePlan), vectors, otherThan, earlier });
  const warnings: string[] = [];
  if (compiled.errors.length && !trace.fastPath) {
    const repairStart = Date.now();
    if (process.env.CHAT_DEBUG) console.warn(`[chat] plan repaired: ${compiled.errors.join(" · ")}\n${raw}`);
    push({ type: "status", text: "Fixing the query…" });
    try {
      const r = await runPlanner(ctx, { question, todayIst: todayIst(), history, resolved: resolvedForPlanner, listed: input.state?.listed, listedCompanies: input.state?.listedCompanies, repair: { previous: raw, errors: compiled.errors } }, prefer);
      vectors = new Map([...vectors, ...(await embedSearches(r.plan))]);
      const again = compilePlan(v1On() ? withDimensions(r.plan, question) : r.plan, ctx, { question, companyContext: companyContext(r.plan), vectors, otherThan, earlier });
      if (again.items.length || again.clarify) {
        thePlan = v1On() ? withDimensions(r.plan, question) : r.plan;
        raw = r.raw;
        compiled = again;
      }
    } catch {
      /* keep the first plan's valid calls */
    }
    ms.repair = Date.now() - repairStart;
  }
  warnings.push(...compiled.errors);
  mark("compile", s);

  if (compiled.clarify) {
    emit({ type: "plan", plan: { intent: "clarify", fastPath: trace.fastPath, calls: [], warnings } });
    emit({ type: "clarify", question: compiled.clarify.question, options: compiled.clarify.options });
    emit({ type: "token", text: compiled.clarify.question });
    ms.firstContent = Date.now() - t0;
    finish(input.state ?? state, ctx.version, { intent: "clarify" });
    return;
  }

  const planOf = (): PlanSummary => ({
    intent: thePlan!.intent,
    fastPath: trace.fastPath,
    standalone: thePlan!.standalone,
    calls: ran.map((it) => ({ id: it.id, tool: it.tool, title: it.title, describe: it.describe })),
    warnings,
    ...(thePlan!.recipe ? { recipe: thePlan!.recipe } : {}),
  });
  const ran: Compiled["items"] = [];
  const blocks: EvidenceBlock[] = [];
  /** Runs compiled calls in one read-only round trip and appends their blocks (E1, E2, …). */
  const run = async (c: Compiled): Promise<EvidenceBlock[]> => {
    c.items.forEach((it, i) => (it.id = `E${blocks.length + i + 1}`));
    c.notes.forEach((n, i) => (n.id = `E${blocks.length + c.items.length + i + 1}`));
    let results: Record<string, BatchResult | { error: string }> = {};
    if (c.items.length) {
      try {
        results = await runBatch(c.items);
      } catch {
        results = await runEach(c.items);
      }
    }
    const fresh = c.items.map((it): EvidenceBlock => {
      const r = results[it.id];
      if (!r || "error" in r) {
        return { id: it.id, title: it.title, describe: it.describe, sql: it.sql, tool: it.tool, columns: [], rows: [], total: 0, truncated: false, error: r && "error" in r ? r.error : "not run" };
      }
      // the search counts everyone with the exact words: said once, not in every row
      const withWords = it.tool === "search" ? Number(r.rows[0]?.[WORDS_COLUMN]) || 0 : 0;
      if (it.tool === "search") for (const row of r.rows) delete row[WORDS_COLUMN];
      const b: EvidenceBlock = {
        id: it.id,
        title: it.title,
        describe: withWords ? `${it.describe} In all, ${withWords} ${withWords === 1 ? "person has" : "people have"} at least one of these exact words in their documents.` : it.describe,
        sql: it.sql,
        tool: it.tool,
        columns: columnsOf(r.rows, r.rows.length ? Object.keys(r.rows[0]) : it.columns),
        rows: blankGroupLast(r.rows),
        total: r.all?.n ?? r.rows.length,
        // a complete list written in SQL counts its people too (by uid, else name): 25 hires of 24 people are 25 rows, and
        // "(25 people)" over them was wrong (2026-12-27)
        people: r.all ? (r.all.people ?? undefined) : it.tool !== "search" && !r.truncated && !cutByLimit(it.sql, r.rows.length) ? peopleIn(r.rows) : undefined,
        truncated: r.truncated || (/ group by /.test(it.sql) && (r.all ? r.rows.length < r.all.n : r.rows.length > 1 && cutByLimit(it.sql, r.rows.length))),
        totals: (r.rows.length > 1 && r.overall) || totalsOf(r.rows, it.additive, r.truncated || cutByLimit(it.sql, r.rows.length)),
      };
      b.counts = countsOf(b.rows, b.columns, b.total);
      if (b.tool !== "person" && !it.noChart) b.chart = chartFor(b);
      return b;
    });
    // an extra block that came back empty is left out; a split with one group says nothing ("one mentor's people: all in one track")
    const keep = (id: string) => {
      const it = c.items.find((x) => x.id === id);
      const rows = fresh.find((b) => b.id === id)!.rows.length;
      return !it?.optional || rows > (it.title.startsWith(DIM_PREFIX) ? 1 : 0);
    };
    ran.push(...c.items.filter((it) => keep(it.id)));
    blocks.push(...fresh.filter((b) => keep(b.id)), ...c.notes);
    return fresh;
  };
  if (compiled.people.length) state.people = compiled.people;
  if (compiled.companies.length && !compiled.people.length) state.companies = compiled.companies;

  // 5. one read-only round trip
  push({ type: "status", text: "Looking at the data…" });
  s = Date.now();
  const first = await run(compiled);
  mark("db", s);
  if (!trace.fastPath && !trace.planCached && !backupPlan && !warnings.length && first.length && first.every((b) => !b.error)) planPut(pKey, thePlan);

  // Nothing found about ONE company ("anyone in process for FirstClub?"): what we did with that company at all is the answer
  // that matters ("we have not sent anyone yet; the role is open"), not a second guess at the query (2026-12-14).
  const lone = compiled.companies.length === 1 && !compiled.companyTool.length && !compiled.people.length && !thePlan.calls.some((c) => c.entity === "resumes") ? compiled.companies[0] : "";
  if (lone && first.length && first.every((b) => !b.rows.length) && !input.signal?.aborted) {
    try {
      const c = compilePlan({ intent: "lookup", calls: [{ tool: "company", title: lone, name: lone, focus: "overview" } as PlanCall] }, ctx, { question });
      if (c.items.length) await run(c);
    } catch {
      /* the empty result stands */
    }
  }
  // Nothing found at all: look once more, another way (a wrong spelling, the wrong period, the wrong place).
  else if (!trace.fastPath && first.length && first.every((b) => !b.rows.length) && thePlan.calls.every((c) => c.tool === "query" || c.tool === "sql") && !input.signal?.aborted) {
    push({ type: "status", text: "Nothing there. Looking another way…" });
    const again0 = Date.now();
    try {
      const r = await runPlanner(ctx, { question, todayIst: todayIst(), history, resolved: resolvedForPlanner, listed: input.state?.listed, listedCompanies: input.state?.listedCompanies, empty: { previous: raw || JSON.stringify({ calls: thePlan.calls }) } }, prefer);
      if (usesInterviews(r.plan)) await schedule;
      const c = compilePlan(r.plan, ctx, { question, vectors: await embedSearches(r.plan), earlier });
      const before = new Set(ran.map((it) => it.sql));
      c.items = c.items.filter((it) => !before.has(it.sql));
      if (c.items.length && !c.clarify) await run(c);
    } catch {
      /* the first result stands: nothing found */
    }
    ms.secondLook = Date.now() - again0;
  }
  emit({ type: "plan", plan: planOf() });
  trace.calls = blocks.length;
  trace.rows = blocks.reduce((n, b) => n + b.rows.length, 0);
  if (blocks.length) {
    emit({ type: "evidence", blocks: blocks.map(publicBlock) });
    ms.firstContent = Date.now() - t0;
  }
  if (!blocks.length || blocks.every((b) => b.error)) {
    const failed = blocks.length || compiled.errors.length;
    const msg = failed ? "I couldn't work this one out from the data. Please ask it again, or in other words." : NOT_IN_DATA_REPLY;
    emit({ type: "token", text: msg });
    finish(state, ctx.version, { error: failed ? "no query could run" : undefined });
    return;
  }
  const entitiesOf = (ids?: Set<string>) => ran.filter((it) => !ids || ids.has(it.id)).flatMap((it) => it.entities);

  // 6. the answer, streamed sentence by sentence: each one is checked against the evidence before it is shown
  push({ type: "status", text: "Writing the answer…" });
  s = Date.now();
  let text = "";
  let model: string | undefined;
  let quiet = false; // writing again behind the screen (below)
  // the planner's rewording is for follow-ups only: on its own a question is asked in the person's words ("8 LPA+" was added to one)
  const asked = history.length || trace.fastPath ? thePlan.standalone || question : question;
  const write = async (gate: AnswerGate, correction?: { draft: string; problems: string[] }): Promise<string> => {
    let draft = "";
    const explain = new Explainer();
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    // what the writer left out goes in before the suggested questions, or at the end when there are none
    let checked = false;
    const complete = (out: string, last = false): string => {
      if (checked) return out;
      const at = /(?:\*\*)?you could ask next/i.exec(out)?.index ?? (last ? out.length : -1);
      if (at < 0) return out;
      checked = true;
      const before = out.slice(0, at);
      // a fact the code-written head already gives is not added again under the writer's text (2026-12-26 review)
      const add = missingFacts(`${head ?? ""}\n\n${text}${before}`, mustHave);
      return add ? `${before.trimEnd()}\n\n${add}\n\n${out.slice(at)}` : out;
    };
    const show = (out: string) => {
      if (!out) return;
      // V1: no database code reaches the person, and a short form is explained the first time
      if (v1On()) out = explain.apply(plainCodes(out));
      if (!text) {
        ms.firstToken = Date.now() - t0;
        ms.answerTtft = Date.now() - s;
        out = out.replace(/^\s+/, "");
      }
      text += out;
      if (!quiet) emit({ type: "token", text: out });
    };
    try {
      for await (const ev of streamAnswer({ question: asked, intent: thePlan!.intent, blocks, facts, todayIst: todayIst(), history, correction, contextCompanies: input.state?.companies, notes: writerNotes }, prefer, stop.signal)) {
        if (ev.type !== "text") {
          model = ev.model;
          gate.strict = !!model && !/^(gemini|replay:)/i.test(model); // replay: a measurement run's strong writer (replay.ts)
          // one small table and a weak writer: the line made from the data itself says it better
          const plain = isWeakBackup(model) && !text && blocks.length === 1 && !blocks[0].columns.includes("name") && (isGroups(blocks[0]) || blocks[0].rows.every((r) => Object.values(r).every((v) => v === null || v === "" || Number.isFinite(Number(v))))) ? topLine(question, blocks) || safeLead(blocks) : "";
          if (plain) {
            show(complete(plain, true));
            return plain;
          }
          continue;
        }
        draft += ev.text;
        show(complete(gate.push(ev.text)));
        if (gate.leadFailed) {
          stop.abort();
          break;
        }
      }
      if (!gate.leadFailed) show(complete(gate.end(), true));
    } catch (err) {
      if (!gate.leadFailed) throw err;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
    return draft;
  };
  // the writer is told the key facts; the split lines are only checked after it wrote (its note says how to use the splits)
  const facts = keyFacts(asked, blocks);
  const mustHave = [...facts, ...(v1On() ? dimensionFacts(blocks, asked) : []), ...recipeFacts(thePlan, blocks)];
  const first0 = blocks[0];
  // a complete list, short or long: "12 people are in interviews" when the list has 20 is stopped
  const listSize = wholeList(thePlan.intent, blocks)?.people ?? (thePlan.intent === "list" && first0?.tool === "interviews" && first0.columns.includes("name") && first0.rows.length >= first0.total && (first0.people ?? 0) > 30 ? first0.people : undefined);
  let draft = "";
  let dataOnly = false; // the answer is not worth keeping: the data alone, or words from the backup AI
  // the direct answer, written by code from the data (the recipe head), is the first line and the reading it used ("How I
  // counted: …") comes right under it, so every wording of the question, and every writer, says them the same way
  // (2026-12-26: the reading came first, so the first two sentences never held the answer)
  const head = recipeHead(thePlan, blocks);
  // one clause, on the head's own line: "Sorry about that. Here is …" took both of the first two sentences (2026-12-26)
  const sorry = redo ? (redo.doubt ? "Sorry about that, I counted it again from the data; here is exactly what I counted:" : "Sorry about that, here is the answer again, more directly:") : input.sorry ? "Sorry about that, here is exactly what the data shows:" : "";
  const lead = answerLead(sorry, head, thePlan.assume);
  // answer rules worked out from the data (rates on 5+, sizes, small gaps) and the recipe's own instructions
  const redoNote = redo
    ? `The user found the last answer to this question vague or hard to follow. Write the plainest version: the first sentence is the exact answer with its numbers; then at most 4 short bullets; give every rate as "X of Y".${redo.doubt ? " They doubt the numbers: say exactly what was counted (which data, which months, which group of people) so they can check it." : ""}`
    : "";
  const headNote = head ? `The answer already starts with these lines, shown above your text: "${head.replace(/\s*\[E\d+\]/g, "")}" They are the direct answer: do not write another first sentence that says the same, and do not list again any number they hold, under any heading (numbers from the other blocks are fine). Go straight on with what they mean and the rest.` : "";
  const writerNotes = [redoNote, ...(v1On() ? [dimensionNote(blocks, asked)] : []), ...(thePlan.notes ?? []), ...answerRules(blocks, asked, !!thePlan.notes?.length), headNote].filter(Boolean);
  // the gate knows the head and the notes: a line that says the head again, or copies an instruction, is left out
  // (2026-12-26 review: heads copied word for word in 7 answers; "Do not say this about any other row" shown to the reader)
  // the data line put in place of two stopped first sentences ("Title: col val, …") only says the head again when there is
  // one, so it is left out then (2026-12-26 chunk-1 leftover)
  const gateFor = (lastTry: boolean, safe = "") => new AnswerGate(blocks, question, lastTry, head ? "" : safe, listSize, { head: head ?? "", notes: writerNotes.filter((x) => x !== headNote) });
  let gate = gateFor(false);
  if (lead) emit({ type: "token", text: lead });
  if (codeWriter()) {
    // CHAT_WRITER=code: no model writes; the answer is put together from the rows (the floor under every model)
    text = plainCodes(composeAnswer(asked, thePlan.intent, blocks, mustHave, head ?? ""));
    text = new Explainer().apply(text);
    ms.firstToken = Date.now() - t0;
    emit({ type: "token", text });
    model = "code";
  } else try {
    draft = await onceMore(
      () => {
        gate = gateFor(false);
        return write(gate);
      },
      input.signal,
      () => push({ type: "status", text: "Writing the answer…" }),
      () => !text, // never start over once words are on the screen
    );
  } catch (err) {
    if (!isBusy(err) || input.signal?.aborted || (!text.trim() && !blocks.some((b) => b.rows.length))) throw err;
    if (process.env.CHAT_DEBUG) console.warn(`[chat] answer broke off: ${(err as Error)?.message?.slice(0, 200)}`);
    dataOnly = true;
    // it broke off half-way: write it again behind the screen and put the whole answer in its place (2026-12-14: 2 of 16 answers ended early)
    if (text.trim()) {
      const [half, firstToken, ttft] = [text, ms.firstToken, ms.answerTtft];
      try {
        quiet = true;
        text = "";
        await new Promise((r) => setTimeout(r, 1500));
        gate = gateFor(true, safeLead(blocks));
        await write(gate);
        if (text.trim() && !input.signal?.aborted) {
          emit({ type: "replace", text: lead + text });
          dataOnly = false;
          trace.rewritten = true;
        } else text = half;
      } catch {
        text = half;
      } finally {
        quiet = false;
        [ms.firstToken, ms.answerTtft] = [firstToken, ttft];
      }
    }
    // still only a part of it: keep that and say it isn't complete
    if (!dataOnly) {
      /* complete after all */
    } else if (text.trim()) {
      const note = "\n\nThe AI stopped before this answer was finished. Ask again for the full answer.";
      text += note;
      emit({ type: "token", text: note });
    }
    // the numbers are already here: show them rather than an error (and never keep this in the cache).
    // V1: the whole answer, put together from the rows by code, instead of one line
    else if (v1On()) emit({ type: "token", text: (text = `${new Explainer().apply(plainCodes(composeAnswer(asked, thePlan.intent, blocks, mustHave, head ?? "")))}\n\n_The AI writer was busy, so this answer was put together straight from the data._`) });
    else emit({ type: "token", text: (text = `${safeLead(blocks) || "Here is the data for your question."}\n\nThe AI that writes the explanation is busy right now, so this is only the data. Ask again in a minute for the full answer.`) });
  }
  if (gate.leadFailed && !input.signal?.aborted) {
    const r0 = Date.now();
    if (process.env.CHAT_DEBUG) console.warn(`[chat] first sentence stopped: ${gate.problems.join(" · ")}\n${draft}`);
    push({ type: "status", text: "Checking the numbers again…" });
    const problems = gate.problems;
    gate = gateFor(true, safeLead(blocks));
    try {
      await write(gate, { draft, problems });
    } catch (err) {
      if (!isBusy(err) || input.signal?.aborted) throw err;
      dataOnly = true; // the table is there, so the answer stays with the plain line below rather than an error
    }
    ms.rewrite = Date.now() - r0;
    trace.rewritten = true;
  }
  if (process.env.CHAT_DEBUG && gate.dropped.length) console.warn(`[chat] left out: ${gate.dropped.join(" ⏐ ")}\n  because ${gate.problems.join(" · ")}`);
  trace.dropped = gate.dropped.length;
  mark("answer", s);
  if (input.signal?.aborted) {
    finish(state, ctx.version, { model, error: "stopped by the user" });
    return;
  }
  if (backupPlan || isWeakBackup(model)) {
    dataOnly = true;
    if (text.trim() && !mistralOnly()) {
      const note = "\n\nThe main AI is busy, so a backup AI helped with this answer. Ask again in a few minutes for a fuller one.";
      text += note;
      emit({ type: "token", text: note });
    }
  }
  // the writer only said the code-written head again (every line left out as a copy, none for a wrong number): the head is
  // the answer, with nothing put together under it (2026-12-26: "Here is what the data shows for your question" under a full head)
  if (!text.trim() && !(head && !gate.problems.length)) {
    // V1: every sentence the writer tried was stopped by the number check, so the answer is put together from the rows
    // by code (always true to the data) rather than one bare line; not kept in the cache, the writer may do better next time
    if (v1On() && blocks.some((b) => b.rows.length)) {
      text = new Explainer().apply(plainCodes(composeAnswer(asked, thePlan.intent, blocks, mustHave, head ?? "")));
      dataOnly = true;
    }
    if (!text.trim()) text = safeLead(blocks) || "I found the data for this. The full list is in the table below.";
    emit({ type: "token", text });
  }
  // lines the gate never saw (a backup's one line, a first line made from the data, the answer put together by code) may
  // still say the head again: they go, and the screen gets the answer without them (2026-12-26 review)
  if (head) {
    const clean = withoutHeadCopies(text, head);
    if (clean !== text) {
      text = clean;
      emit({ type: "replace", text: lead + text });
    }
  }
  text = lead + text;
  const verification = verifyAnswer(text, blocks, question);
  emit({ type: "verification", verification });

  const listed = new Map<string, PersonRef>();
  const said = normalize(text);
  for (const b of blocks) for (const r of b.rows) if (r.uid && r.name && listed.size < 30 && said.includes(normalize(String(r.name)))) listed.set(String(r.uid), { uid: String(r.uid), name: String(r.name) });
  // the people of a document search are on the screen as a table: "which of them …" means all of those
  if (blocks[0]?.tool === "search" || !listed.size) for (const r of blocks.find((b) => b.columns.includes("uid") && b.columns.includes("name"))?.rows ?? []) if (r.uid && r.name && listed.size < 30) listed.set(String(r.uid), { uid: String(r.uid), name: String(r.name) });
  if (listed.size > 1) state.listed = Array.from(listed.values());
  // the companies of the answer: the ones it names, else those of its first list
  const named = new Set<string>();
  for (const b of blocks) for (const r of b.rows) if (r.company && named.size < 30 && said.includes(normalize(String(r.company)))) named.add(String(r.company));
  if (named.size < 2) for (const r of blocks.find((b) => b.columns.includes("company") && b.rows.length > 1)?.rows ?? []) if (r.company && named.size < 30) named.add(String(r.company));
  if (named.size > 1) state.listedCompanies = Array.from(named);

  const cited = new Set(verification.citations);
  const sources = sourcesOf(ctx, entitiesOf(cited.size ? cited : undefined));
  const ok = !!text.trim();
  if (ok && verification.ok && !ctx.outdated && !dataOnly && !redo) {
    cachePut(key, [...replay, { type: "done", id, cached: true, dataVersion: ctx.version, state, sources, trace: { ms: {}, costUsd: 0, calls: trace.calls, rows: trace.rows } }]);
  }
  finish(state, ctx.version, { model, verified: verification.ok, unsupported: verification.unsupported.length, error: ok ? undefined : "empty answer" }, sources);
}
