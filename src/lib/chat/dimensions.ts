/**
 * "Ask the pool" V1 — answers in several dimensions, not one bare number.
 *
 * "How many people got hired?" deserves "23 people" AND how that splits: by company, by track, by mentor. When a plan asks
 * for one total (a query with measures and no grouping), code adds the same query split by the 2-4 dimensions that matter
 * for that table, skipping any dimension the question already fixes ("in the backend track" is not split by track again).
 * The splits run in the same read-only snapshot, so they always add up with the total.
 *
 * Then code (not the model) makes sure each split is in the answer: if the writer left one out, a plain line made from the
 * rows is added ("By company (people hired): Acme 4, Nova 3, Zen 2 [E2]."). So the answer has its dimensions
 * whatever model writes it. Pure (selftested).
 */
import type { Plan, PlanCall } from "./planner";
import type { EvidenceBlock } from "./evidence";
import type { KeyFact } from "./key-facts";
import { normalize } from "./resolver";
import { plainHeader, plainWord } from "./words";

export const DIM_PREFIX = "Split by ";

/** The splits that explain each table, most useful first. */
const DIMS: Record<string, string[]> = {
  people: ["track", "mentor", "yog"],
  shares: ["company", "track", "mentor", "status"],
  interviews: ["round", "company", "result"],
  applications: ["company", "stage_group", "applied_month"],
  reviews: ["primary_reason", "company"],
  job_matches: ["company", "track", "mentor"],
};

const LABEL: Record<string, string> = {
  track: "track",
  mentor: "mentor",
  yog: "year of graduation",
  company: "company",
  status: "where they stand now",
  round: "round",
  result: "result",
  stage_group: "stage",
  applied_month: "month",
  primary_reason: "our reason",
  hired_month: "month hired",
  shared_month: "month sent",
  interview_month: "month",
  drop_stage: "round of rejection",
};

/** Words in the question that name a split ("by track, mentor and company"). */
const ASKED: Array<[RegExp, string]> = [
  [/\btracks?\b/i, "track"],
  [/\bmentors?\b/i, "mentor"],
  [/\bcompan(?:y|ies)\b/i, "company"],
  [/\b(?:batch|year of graduation|yog|grad(?:uation)? year)\b/i, "yog"],
  [/\brounds?\b/i, "round"],
  [/\bresults?\b/i, "result"],
  [/\bstages?\b/i, "stage_group"],
  [/\bmonths?\b|\bmonth.?wise\b|\bover time\b|\btrend\b/i, "month"],
  [/\breasons?\b/i, "primary_reason"],
  [/\bstatus\b|\bwhere they stand\b/i, "status"],
];

/** The question wants more than one split ("break it down", "in detail", "multi dimensional"). */
const DEEP = /\b(?:break ?(?:it |this |that )?down|breakdown|split|dimension\w*|across|in detail|detailed|deep ?dive|full picture|analy[sz]\w*|every (?:angle|way)|all (?:angles|ways)|by (?:track|mentor|company|round|month))\b/i;

type AnyFilter = { field?: string; op?: string; value?: unknown; values?: unknown[] };

/** The month field of an entity, for "by month". */
const MONTH: Record<string, string> = { shares: "shared_month", interviews: "interview_month", applications: "applied_month" };

/** Fields the plan already fixes to one value (no split by them). */
function fixed(call: PlanCall): Set<string> {
  const out = new Set<string>();
  const one = (f: AnyFilter) => f?.field && (f.op === "eq" || f.op === "word" || (f.op === "in" && (f.values?.length ?? 0) <= 1) || f.op === "between" || f.op === "contains" || f.op === "starts_with");
  for (const f of (call.filters ?? []) as AnyFilter[]) if (one(f)) out.add(String(f.field));
  for (const m of call.measures ?? []) for (const f of (m.where ?? []) as AnyFilter[]) if (f?.field) out.add(String(f.field));
  // a month filter fixes every month field
  if ([...out].some((f) => /_month$|_on$/.test(f))) for (const m of Object.values(MONTH)) out.add(m);
  if (out.has("stage")) out.add("stage_group");
  return out;
}

/** "placements by month" means the month of the hire, not the month the profile was sent. */
const HIRES = /\b(?:plac(?:ed|ements?)|hired?|hires|selected|selections?|offers?|converted)\b/i;

/** The dimension a word of the question names, for this table (or "" when it has none). */
function dimFor(d: string, entity: string, call: PlanCall, question: string): string {
  if (d === "month") return entity === "shares" && (/"selected"/.test(JSON.stringify(call.filters ?? [])) || HIRES.test(question)) ? "hired_month" : MONTH[entity] ?? "";
  if (d === "round" && entity === "shares") return "drop_stage";
  return d;
}

/** The splits the question names, in its order ("by track, mentor and company"). Pure. */
export function namedDimensions(call: PlanCall, question: string): string[] {
  const entity = String(call.entity ?? "");
  const usual = usualFor(call);
  if (!usual.length) return [];
  const valid = (d: string) => usual.includes(d) || d === MONTH[entity] || (entity === "shares" && d === "hired_month");
  const hits = ASKED.map(([re, d]) => ({ at: question.search(re), d })).filter((x) => x.at >= 0).sort((x, y) => x.at - y.at);
  return Array.from(new Set(hits.map((x) => dimFor(x.d, entity, call, question)).filter((d) => d && valid(d))));
}

/** The usual splits of a table, plus the ones that only mean something for a subset: hires by month, rejections by round. */
function usualFor(call: PlanCall): string[] {
  const entity = String(call.entity ?? "");
  const base = DIMS[entity];
  if (!base) return [];
  const filters = JSON.stringify(call.filters ?? []);
  return [...(entity === "shares" && /"rejected"/.test(filters) ? ["drop_stage"] : []), ...base, ...(entity === "shares" && /"selected"/.test(filters) ? ["hired_month"] : [])];
}

/** The dimensions to add for a total, in order. Pure. */
export function dimensionsFor(call: PlanCall, question: string): string[] {
  const entity = String(call.entity ?? "");
  if (!DIMS[entity] || !call.measures?.length || call.group_by?.length || call.select?.length) return [];
  const taken = fixed(call);
  const usual = usualFor(call);
  const named = namedDimensions(call, question);
  // "sent to Acme and Nova": the total is split by those two first, so each gets its own number
  const each = ((call.filters ?? []) as AnyFilter[]).filter((f) => f?.op === "in" && (f.values?.length ?? 0) >= 2 && usual.includes(String(f.field))).map((f) => String(f.field));
  const order = Array.from(new Set([...each, ...named, ...usual]));
  const want = Math.max(each.length, named.length >= 2 ? Math.min(4, named.length) : DEEP.test(question) ? 3 : 2);
  return order.filter((d) => !taken.has(d) && !(d === "status" && taken.has("status"))).slice(0, want);
}

/** One split of a call: same table, same counts and filters, grouped by one dimension. */
function splitCall(main: PlanCall, d: string): PlanCall {
  // "how many are NOT job eligible (out of all)": the count with a condition is what was asked, the plain count is its whole
  // at most 4 columns: a split is read as a chart of its first count
  const measures = [...(main.measures ?? [])].sort((a, b) => Number(!!b.where?.length) - Number(!!a.where?.length)).slice(0, 4);
  const first = measures.find((m) => m.as)?.as;
  const filters = structuredClone(main.filters ?? []) as AnyFilter[];
  // hires by month: only the hires have a month of hire
  if (d === "hired_month" && !filters.some((f) => f?.field === "status")) filters.push({ field: "status", op: "eq", value: "selected" });
  return {
    tool: "query",
    title: `${DIM_PREFIX}${LABEL[d] ?? d.replace(/_/g, " ")}`,
    entity: main.entity,
    measures: structuredClone(measures),
    filters,
    group_by: [d],
    ...(first ? { order_by: [{ by: first, dir: "desc" as const }] } : {}),
    limit: 8,
  } as PlanCall;
}

const RATE = /\b(?:rates?|percent\w*|ratio|conversion|average|avg|median|compared? (?:with|to)|versus|vs)\b|%/i;
const TWO = /\bhow (?:many|much)\b[\s\S]*\bhow (?:many|much)\b/i;
const isHire = (m: { where?: unknown[] }) => ((m.where ?? []) as AnyFilter[]).some((f) => f?.field === "status" && JSON.stringify(f.value ?? "").includes("selected"));

/**
 * "Analyse placements by company": a placement is a hire, so each grouped table of profiles leads with (and is sorted by)
 * its count of hires when it has one, not by how many were sent. Pure: a new plan, or the same one.
 */
function hiresFirst(p: Plan, question: string): Plan {
  // "which companies got the most profiles sent, and how many were hired" is ranked by what was sent: left alone
  if (!HIRES.test(question) || /\b(?:sent|send|shared|shares|profiles?|applied|applications?)\b/i.test(question)) return p;
  let changed = false;
  const calls = p.calls.map((c) => {
    if (c.tool !== "query" || c.entity !== "shares" || !c.group_by?.length || !c.measures?.length) return c;
    const hires = c.measures.filter((m) => isHire(m) && m.as);
    const best = hires.find((m) => m.fn === "count_distinct") ?? hires[0];
    if (!best || (c.measures[0] === best && c.order_by?.[0]?.by === best.as)) return c;
    changed = true;
    return { ...c, measures: [best, ...c.measures.filter((m) => m !== best)], order_by: [{ by: best.as!, dir: "desc" as const }] } as PlanCall;
  });
  return changed ? { ...p, calls } : p;
}

/**
 * The plan plus its splits. Two cases, both pure (a new plan is returned):
 * - a plan that asks for totals (one or two queries with counts and no grouping): the total split by 2-4 dimensions;
 * - a plan that already groups, when the question names two or more splits ("across tracks, mentors, months and
 *   companies"): each named split the plan left out is added, so every one the person asked for is answered.
 * A tool, a list or a search already has its own shape and is left alone.
 */
export function withDimensions(p0: Plan, question: string): Plan {
  if (!["aggregate", "analysis", "lookup"].includes(p0.intent) || !p0.calls.length) return p0;
  if (p0.calls.some((c) => c.title?.startsWith(DIM_PREFIX))) return p0;
  const p = hiresFirst(p0, question);
  const queries = p.calls.filter((c) => c.tool === "query" && c.measures?.length && !c.select?.length);
  if (queries.length !== p.calls.length) return p;
  // case 1: totals
  if (p.calls.length <= 2 && queries.every((c) => !c.group_by?.length)) {
    const main = p.calls[0];
    if ((main.measures?.length ?? 0) > 6) return p;
    // a rate, "X compared with Y" or "how many A and how many B" is the answer's shape already: split only when asked.
    // A count with a condition on its own ("how many are job eligible") is still one number, so it is split. Decided by
    // the question, not the plan: code adds a share ("97.6% of 500") to some counts, and they are still counts.
    const two = queries.some((c) => c.measures?.some((m) => !!m.where?.length)) && TWO.test(question);
    if ((RATE.test(question) || two) && !namedDimensions(main, question).length && !DEEP.test(question)) return p;
    const added = dimensionsFor(main, question).map((d) => splitCall(main, d));
    return added.length ? { ...p, calls: [...p.calls, ...added] } : p;
  }
  // case 2: grouped already, and the question names the splits it wants
  const main = queries.find((c) => c.group_by?.length && DIMS[String(c.entity)]);
  if (!main || (main.measures?.length ?? 0) > 4) return p;
  const named = namedDimensions(main, question);
  if (named.length < 2) return p;
  const alone = new Set(p.calls.filter((c) => c.entity === main.entity && c.group_by?.length === 1).map((c) => String(c.group_by![0])));
  const added = named.filter((d) => !alone.has(d) && !fixed(main).has(d)).slice(0, 3).map((d) => splitCall({ ...main, group_by: [] }, d));
  return added.length ? { ...p, calls: [...p.calls, ...added] } : p;
}

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

/** The column a split line shows: the first count, which is the one the question asked for. */
function measureOf(b: EvidenceBlock): string | undefined {
  return b.columns.slice(1).find((c) => b.rows.some((r) => Number.isFinite(Number(r[c])) && r[c] !== null && r[c] !== ""));
}

/** The dimension word of a split block's title asked for in the question ("by track"), or a deep-dive wording. */
function askedFor(b: EvidenceBlock, question: string): boolean {
  if (DEEP.test(question)) return true;
  // "sent to Acme and Nova": two or more of its groups are named in the question, so each one is wanted
  const q = normalize(question);
  if (b.rows.filter((r) => str(r[b.columns[0]]).length > 2 && q.includes(normalize(str(r[b.columns[0]])))).length >= 2) return true;
  const label = b.title.slice(DIM_PREFIX.length);
  const d = Object.entries(LABEL).find(([, l]) => l === label)?.[0] ?? "";
  return ASKED.some(([re, w]) => re.test(question) && (w === d || (w === "month" && /_month$/.test(d)) || (w === "round" && d === "drop_stage")));
}

/**
 * What the answer must hold from each split block. Asked for ("by track"): one line with the top groups. Not asked for:
 * only what stands out, the top group (the person sees the split as a chart). Pure.
 */
export function dimensionFacts(blocks: EvidenceBlock[], question = ""): KeyFact[] {
  const out: KeyFact[] = [];
  for (const b of blocks) {
    if (!b.title.startsWith(DIM_PREFIX) || b.error || b.rows.length < 1) continue;
    const group = b.columns[0];
    const m = measureOf(b);
    if (!group || !m) continue;
    const named = b.rows.filter((r) => str(r[group]) && Number(r[m]) > 0);
    const blank = b.rows.find((r) => !str(r[group]));
    if (!named.length) continue;
    const label = (r: Record<string, unknown>) => plainWord(group, r[group]) ?? str(r[group]);
    const n = (r: Record<string, unknown>) => Number(r[m]).toLocaleString("en-IN");
    const what = /^(shares|n|count|total|rows)$/.test(m) ? "profiles" : plainHeader(m).toLowerCase();
    const by = b.title.slice(DIM_PREFIX.length).replace(/^./, (x) => `By ${x}`);
    const asked = askedFor(b, question);
    const top = named.slice(0, asked ? 5 : 1);
    const tie = !asked && named.length > 1 && Number(named[1][m]) === Number(named[0][m]);
    const more = asked && (named.length > top.length || b.truncated) ? "; more in the table below" : "";
    const line = asked
      ? `**${by}** (${what}): ${top.map((r) => `${label(r)} ${n(r)}`).join(", ")}${blank && Number(blank[m]) > 0 ? `; not recorded ${n(blank)}` : ""}${more} [${b.id}].`
      : `**${by}:** ${tie ? `${label(named[0])} and ${label(named[1])} lead with ${n(named[0])} each` : `${label(named[0])} leads with ${n(named[0])}`} (${what}) [${b.id}].`;
    const keys = (asked ? top.slice(0, 2) : top.slice(0, 1)).map((r) => normalize(label(r)));
    out.push({ line, said: (a) => keys.every((k) => normalize(a).includes(k)) });
  }
  return out;
}

/** For the writer: what the split blocks are and how to use them (or "" when there are none). */
export function dimensionNote(blocks: EvidenceBlock[], question = ""): string {
  const splits = blocks.filter((b) => b.title.startsWith(DIM_PREFIX) && b.rows.length);
  if (!splits.length) return "";
  const asked = splits.filter((b) => askedFor(b, question)).map((b) => `[${b.id}]`);
  const shown = splits.filter((b) => !askedFor(b, question)).map((b) => `[${b.id}]`);
  return [
    asked.length ? `The person asked for the split${asked.length > 1 ? "s" : ""} in ${asked.join(", ")}: after the direct answer give each as ONE short line with a bold label and its top 3 groups, e.g. "**By company:** Acme 4, Nova 3, Zen 2 [E2]."` : "",
    shown.length ? `${shown.join(", ")} split the same total in other ways and the person sees each as a chart: add ONE short sentence on what stands out (the top group of each, with its number), e.g. "Most of them were at Acme (4), and fullstack leads the tracks (3) [E2, E3]." No lists.` : "",
    "Never add the groups up, and say nothing about groups that are not in the blocks.",
  ].filter(Boolean).join(" ");
}
