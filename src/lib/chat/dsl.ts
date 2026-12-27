/**
 * "Ask the pool" — the query DSL and its compiler.
 *
 * The planner describes WHAT it wants ({entity, measures, filters, group_by, order_by, limit}); this
 * file turns that into SQL deterministically. Every name is checked against the semantic model, every
 * value is escaped as a literal of the field's type, so a planner mistake becomes a clear validation
 * message (sent back for one repair) instead of wrong SQL. Most counting / filtering / ranking
 * questions go through here; free SQL (sql-guard.ts) is only the fallback for the long tail.
 */
import { formsOf } from "./skills";
import { ENTITY_BY_NAME, fieldOf, isEntityName, type EntityName, type Field } from "./semantic-model";

export type Op =
  | "eq"
  | "neq"
  | "in"
  | "not_in"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "between"
  | "contains"
  | "not_contains"
  | "starts_with"
  /** whole word(s), case-insensitive: college word IIT is not IIIT */
  | "word"
  | "is_null"
  | "not_null"
  | "has"
  | "in_entity"
  | "not_in_entity";

export const OPS: Op[] = [
  "eq",
  "neq",
  "in",
  "not_in",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "contains",
  "not_contains",
  "starts_with",
  "word",
  "is_null",
  "not_null",
  "has",
  "in_entity",
  "not_in_entity",
];

export interface Filter {
  field: string;
  op: Op;
  value?: string | number | boolean | null;
  values?: Array<string | number>;
  /** in_entity / not_in_entity: the uid appears (or not) in this entity, optionally under these filters. */
  sub_entity?: string;
  sub_filters?: Filter[];
}

export type MeasureFn = "count" | "count_distinct" | "sum" | "avg" | "min" | "max" | "median" | "pct";
export const MEASURE_FNS: MeasureFn[] = ["count", "count_distinct", "sum", "avg", "min", "max", "median", "pct"];

export interface Measure {
  fn: MeasureFn;
  field?: string;
  as?: string;
  /**
   * Filters for THIS measure only (SQL FILTER): "count where status = selected" next to the total count.
   * For fn "pct" it is the subset: 100 × rows matching / all rows (of the group), rounded to 1 decimal.
   */
  where?: Filter[];
}

export interface QuerySpec {
  entity: string;
  select?: string[];
  measures?: Measure[];
  filters?: Filter[];
  group_by?: string[];
  /** Keeps only the groups whose measure passes ("active with more than one company"): by = a measure alias. */
  having?: Array<{ by: string; op: string; value: number | string }>;
  order_by?: Array<{ by: string; dir?: "asc" | "desc" }>;
  limit?: number;
}

export interface Compiled {
  sql: string;
  entities: EntityName[];
  columns: string[];
  /** A one-line, human description of the query (for "How I got this"). */
  describe: string;
  /** Lists only: how many rows / different people match in all (the list itself stops at its limit). */
  countSql?: string;
  /** Grouped results with measures that can't be summed (different people, averages, rates): the same measures over everything. */
  overallSql?: string;
  /** Measure aliases that may be summed across groups (count / sum); count_distinct may overlap, so never. */
  additive: string[];
}

export class DslError extends Error {}

const LIST_DEFAULT = 50;
const AGG_DEFAULT = 100;
const HARD_MAX = 500;

/** A SQL literal; standard_conforming_strings is on (Postgres default), so only quotes need doubling. */
export function lit(v: string): string {
  return `'${String(v).replace(/\u0000/g, "").replace(/'/g, "''")}'`;
}

function num(v: unknown, where: string): string {
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(/,/g, "").trim());
  if (!Number.isFinite(n)) throw new DslError(`${where}: "${v}" is not a number`);
  return String(n);
}

function dateLit(v: unknown, where: string): string {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}(-\d{2})?$/.test(s)) throw new DslError(`${where}: "${v}" is not a date (YYYY-MM-DD)`);
  return `${lit(s.length === 7 ? `${s}-01` : s)}::date`;
}

function boolLit(v: unknown, where: string): string {
  const s = String(v ?? "").trim().toLowerCase();
  if (["true", "yes", "1", "t", "y"].includes(s)) return "true";
  if (["false", "no", "0", "f", "n"].includes(s)) return "false";
  throw new DslError(`${where}: "${v}" is not true / false`);
}

function valueLit(f: Field, v: unknown, where: string): string {
  switch (f.type) {
    case "number":
      return num(v, where);
    case "date":
      return dateLit(v, where);
    case "bool":
      return boolLit(v, where);
    default:
      return lit(String(v ?? ""));
  }
}

function field(entity: EntityName, name: string, where: string): Field {
  const f = fieldOf(entity, name);
  if (!f) {
    const known = ENTITY_BY_NAME[entity].fields.map((x) => x.name).join(", ");
    throw new DslError(`${where}: "${name}" is not a field of ${entity} (fields: ${known})`);
  }
  return f;
}

const isText = (f: Field) => f.type === "text";

/** Fields that list skills: "Power BI", "PowerBI" and "power-bi" are one skill, and "Java" is not "JavaScript". */
const SKILL_FIELDS = new Set(["skill", "mandatory_tech", "optional_tech", "tech_stack", "job_tech_stack", "person_tech_stack", "matched_skills", "missing_skills"]);

function skillFilter(f: Field, values: string[], negate: boolean): string {
  const forms = Array.from(new Set(values.flatMap(formsOf)));
  const text = f.type === "text[]" ? `array_to_string(${f.name}, ', ')` : f.name;
  const m = `(' ' || regexp_replace(lower(${text}), '[^a-z0-9+#]+', ' ', 'g') || ' ') like any (array[${forms.map((x) => lit(`% ${x} %`)).join(", ")}])`;
  return negate ? `not coalesce(${m}, false)` : m;
}

function compileFilter(entity: EntityName, flt: Filter, used: Set<EntityName>, depth = 0): string {
  const where = `filter ${flt.field} ${flt.op}`;
  const op = flt.op;
  if (!OPS.includes(op)) throw new DslError(`${where}: unknown operator (use one of ${OPS.join(", ")})`);

  if (op === "in_entity" || op === "not_in_entity") {
    if (depth > 0) throw new DslError(`${where}: nested in_entity is not supported`);
    const sub = String(flt.sub_entity ?? "");
    if (!isEntityName(sub)) throw new DslError(`${where}: sub_entity "${sub}" is not an entity`);
    const subF = fieldOf(sub, "uid");
    const meF = fieldOf(entity, flt.field || "uid");
    if (!subF || !meF) throw new DslError(`${where}: in_entity links people by uid; both entities need a uid field`);
    used.add(sub);
    const conds = (flt.sub_filters ?? []).map((s) => compileFilter(sub, s, used, depth + 1));
    const inner = `select uid from ${sub}${conds.length ? ` where ${conds.join(" and ")}` : ""}`;
    return `${meF.name} ${op === "in_entity" ? "in" : "not in"} (${inner})`;
  }

  const f = field(entity, flt.field, where);
  const col = f.name;
  const textCol = `lower(${col}::text)`;

  if (SKILL_FIELDS.has(col) && ["eq", "neq", "in", "not_in", "has", "contains", "not_contains", "starts_with"].includes(op)) {
    const vals = (flt.values?.length ? flt.values : [flt.value]).map((v) => String(v ?? "").trim()).filter((v) => formsOf(v).length);
    if (vals.length) return skillFilter(f, vals, op === "neq" || op === "not_in" || op === "not_contains");
  }

  switch (op) {
    case "is_null":
      return f.type === "text[]" ? `(${col} is null or cardinality(${col}) = 0)` : `${col} is null`;
    case "not_null":
      return f.type === "text[]" ? `cardinality(${col}) > 0` : `${col} is not null`;
    case "word": {
      const vs = (flt.values?.length ? flt.values : [flt.value]).map((x) => String(x ?? "").trim().toLowerCase()).filter(Boolean);
      if (!vs.length) throw new DslError(`${where}: needs a value`);
      const re = `\\m(${vs.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")).join("|")})\\M`;
      return f.type === "text[]" ? `array_to_string(${col}, ' ') ~* ${lit(re)}` : `coalesce(${col}, '') ~* ${lit(re)}`;
    }
    case "has":
    case "contains":
    case "not_contains":
    case "starts_with": {
      const v = String(flt.value ?? "").trim();
      if (!v) throw new DslError(`${where}: needs a value`);
      if (f.type === "text[]") {
        const m =
          op === "has"
            ? `exists (select 1 from unnest(${col}) t where lower(t) = lower(${lit(v)}))`
            : `strpos(lower(array_to_string(${col}, ', ')), lower(${lit(v)})) > 0`;
        return op === "not_contains" ? `not ${m}` : m;
      }
      if (op === "starts_with") return `${textCol} like ${lit(v.toLowerCase().replace(/[%_]/g, ""))} || '%'`;
      const m = `strpos(${textCol}, lower(${lit(v)})) > 0`;
      return op === "not_contains" ? `not coalesce(${m}, false)` : m;
    }
    case "in":
    case "not_in": {
      const vals = (flt.values ?? (flt.value != null ? [flt.value as string] : [])).filter((x) => x !== null && x !== "");
      if (!vals.length) throw new DslError(`${where}: needs values`);
      const list = vals.map((v) => (isText(f) ? `lower(${lit(String(v))})` : valueLit(f, v, where))).join(", ");
      const lhs = isText(f) ? textCol : col;
      return op === "in" ? `${lhs} in (${list})` : `(${lhs} is null or ${lhs} not in (${list}))`;
    }
    case "between": {
      const [a, b] = flt.values ?? [];
      if (a == null || b == null) throw new DslError(`${where}: needs values [from, to]`);
      return `${col} between ${valueLit(f, a, where)} and ${valueLit(f, b, where)}`;
    }
    case "eq":
    case "neq": {
      if (flt.value === null || flt.value === undefined || flt.value === "") {
        return op === "eq" ? `${col} is null` : `${col} is not null`;
      }
      if (f.type === "text[]") throw new DslError(`${where}: use "has" for a list field`);
      if (isText(f)) {
        const m = `${textCol} = lower(${lit(String(flt.value))})`;
        return op === "eq" ? m : `(${col} is null or not (${m}))`;
      }
      const m = `${col} = ${valueLit(f, flt.value, where)}`;
      return op === "eq" ? m : `(${col} is null or ${col} <> ${valueLit(f, flt.value, where)})`;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const sym = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[op];
      if (isText(f) && /month$/.test(col)) return `${col} ${sym} ${lit(String(flt.value))}`; // YYYY-MM compares as text
      if (isText(f) || f.type === "text[]" || f.type === "bool") throw new DslError(`${where}: ${op} needs a number or date field`);
      return `${col} ${sym} ${valueLit(f, flt.value, where)}`;
    }
  }
  throw new DslError(`${where}: unsupported`);
}

function measureSql(entity: EntityName, m: Measure, i: number, used: Set<EntityName> = new Set()): { expr: string; alias: string } {
  if (!MEASURE_FNS.includes(m.fn)) throw new DslError(`measure ${i + 1}: unknown fn "${m.fn}" (use ${MEASURE_FNS.join(", ")})`);
  const where = (m.where ?? []).filter((f) => f && f.op);
  const cond = where.map((f) => compileFilter(entity, f, used)).join(" and ");
  const filt = cond ? ` filter (where ${cond})` : "";
  const alias = safeAlias(m.as || (m.fn === "count" && !m.field ? "count" : `${m.fn}_${m.field ?? "rows"}`));
  if (m.fn === "pct") {
    if (!cond) throw new DslError(`measure ${i + 1} (pct): needs "where" — the subset to take the percentage of (e.g. status eq selected)`);
    return { expr: `round(100.0 * count(*)${filt} / nullif(count(*), 0), 1)`, alias };
  }
  if (m.fn === "count" && !m.field) return { expr: `count(*)${filt}`, alias };
  const f = field(entity, String(m.field ?? ""), `measure ${m.fn}`);
  switch (m.fn) {
    case "count":
      return { expr: `count(${f.name})${filt}`, alias };
    case "count_distinct":
      return { expr: `count(distinct ${f.name})${filt}`, alias };
    case "median":
      if (f.type !== "number") throw new DslError(`measure median: ${f.name} is not a number`);
      return { expr: `round((percentile_cont(0.5) within group (order by ${f.name}))${filt}::numeric, 2)`, alias };
    default:
      if (m.fn !== "min" && m.fn !== "max" && f.type !== "number") throw new DslError(`measure ${m.fn}: ${f.name} is not a number`);
      return { expr: m.fn === "avg" ? `round((avg(${f.name})${filt})::numeric, 2)` : `${m.fn}(${f.name})${filt}`, alias };
  }
}

/**
 * Labels must be true. A measure's alias is written by the model, so two checks stop a label the SQL doesn't compute:
 *  - two measures with the same SQL ("total_shares" and "selected_shares" both count(*)) → one label is false;
 *  - an alias naming a value of an enumerated field ("selected_shares") while NOTHING in the query or the measure
 *    narrows any enumerated field → the label claims a subset nobody filtered.
 * The error goes back to the planner, which repairs it with measure "where".
 */
function checkLabels(entity: EntityName, spec: QuerySpec, measures: Measure[], exprs: Array<{ expr: string; alias: string }>, values?: Record<string, string[]>): void {
  const seen = new Map<string, string>();
  exprs.forEach((e) => {
    const prior = seen.get(e.expr);
    if (prior) throw new DslError(`measures "${prior}" and "${e.alias}" compute the same thing (${e.expr}); to count a subset next to the total, give that measure "where" (e.g. {"fn":"count","as":"${e.alias}","where":[{"field":"status","op":"eq","value":"selected"}]}) or use fn "pct"`);
    seen.set(e.expr, e.alias);
  });
  // "78 of Orrin's people got hired" from a count labelled orrin_hired that filters only the mentor (2026-12-15)
  const OUTCOME_WORDS = /(?:^|_)(hired|selected|placed|placements?|offers?|rejected|rejections?|joined|cleared|shortlisted)(?:_|$)/;
  const OUTCOME_FIELDS = /^(status|share_status|stage_group|stage|result|final_status|drop_stage|outcome|decision|sent|passed|cleared)$/;
  const about = (fs: Filter[] = []): boolean => fs.some((f) => f && (OUTCOME_FIELDS.test(String(f.field)) || ((f.op === "in_entity" || f.op === "not_in_entity") && about(f.sub_filters))));
  const outcomeGuard = () => measures.forEach((m, i) => {
    const word = OUTCOME_WORDS.exec(exprs[i].alias)?.[1];
    if (word && !about(m.where) && !about(spec.filters)) throw new DslError(`measure "${exprs[i].alias}" says "${word}" but nothing filters an outcome (status, result …): add that filter (e.g. entity shares with status eq selected for hired) or rename the measure`);
  });
  if (!values) return outcomeGuard();
  const enumFields = ENTITY_BY_NAME[entity].fields.filter((f) => f.enumerate).map((f) => f.name);
  const narrowed = (spec.filters ?? []).some((f) => enumFields.includes(f.field) || f.op === "in_entity" || f.op === "not_in_entity");
  measures.forEach((m, i) => {
    if (narrowed || (m.where ?? []).length) return;
    // every row of applications IS an application: "people_who_applied" claims no subset (asking for a filter here made the
    // planner count only the stage "Applied": 204 of Zaggle's 249 applications)
    const words = exprs[i].alias.split("_").filter((w) => w.length >= 4 && !(entity === "applications" && w === "applied"));
    for (const fname of enumFields) {
      const vals = (values[`${entity}.${fname}`] ?? []).map((v) => v.toLowerCase());
      const hit = words.find((w) => vals.some((v) => v === w || v.split(/[^a-z0-9]+/).includes(w)));
      if (hit) throw new DslError(`measure "${exprs[i].alias}" is labelled "${hit}" but nothing filters ${fname}; add "where" to that measure (e.g. ${fname} eq ${hit}) or rename it`);
    }
  });
  outcomeGuard();
}

function safeAlias(s: string): string {
  const a = String(s)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return a && /^[a-z]/.test(a) ? a : `m_${a || "value"}`;
}

/** Default columns of a list query (keeps evidence small and readable). */
const LIST_DEFAULTS: Record<EntityName, string[]> = {
  people: ["name", "uid", "yog", "track", "mentor", "college", "internal_score", "job_eligibility"],
  shares: ["name", "uid", "company", "role", "status", "drop_stage", "shared_on", "ctc_min", "ctc_max"],
  interviews: ["name", "uid", "company", "role", "round", "interview_on", "interview_time", "result", "prep"],
  job_matches: ["name", "uid", "company", "role", "match_pct", "matched_skills", "missing_skills", "mentor"],
  applications: ["name", "uid", "company", "role", "stage", "applied_on", "ctc_min"],
  job_applications: ["company", "role", "applicant_type", "name", "stage", "applied_on", "ctc_min"],
  reviews: ["name", "uid", "company", "role", "sent", "primary_reason", "reviewed_on"],
  scores: ["name", "uid", "assessment", "score", "max_score", "pct", "taken_on", "result"],
  resumes: ["name", "uid", "company", "role", "via", "on_date", "resume_url"],
  requirements: ["company", "role", "state", "job_type", "crp_month", "openings", "ctc_text", "final_status", "academy_sent"],
  events: ["name", "uid", "action", "value", "actor", "on_date"],
  internal_rounds: ["name", "uid", "bucket", "round", "score", "status", "cleared"],
  feedback: ["name", "uid", "company", "role", "result", "reason"],
  documents: ["name", "uid", "doc_type", "section", "text"],
  skill_match: ["name", "uid", "company", "status", "drop_stage", "skill", "in_resume"],
  all_candidates: ["name", "product", "also_in", "internal_stage", "internal_score", "yog", "college"],
  product_funnel: ["company", "role", "kind", "product", "profiles", "hired", "rejected", "dropped", "in_process"],
  product_rounds: ["company", "role", "product", "round", "reached", "cleared", "rejected", "pending"],
  screening: ["name", "uid", "company", "role", "fit_score", "meets_must_haves", "shortlisted_by_tool", "must_haves_missing", "screened_on"],
  screening_runs: ["company", "role", "screened_on", "applicant_tab", "applicants_checked", "met_every_must_have", "passed_every_check", "shortlisted", "shortlist_cap", "pool_people_shortlisted", "latest_for_its_tab"],
};

/**
 * "Profiles shared per month" = every profile we sent, whatever happened to it later; only the STATUS "shared" means
 * "nothing has happened yet". A count of all shares is therefore called "sent", so the label is true.
 */
function sentNotShared(entity: EntityName, spec: QuerySpec): QuerySpec {
  if (entity !== "shares") return spec;
  // "424 profiles sent" was only those with two statuses; 985 were sent (2026-12-14): the name says what the filter leaves
  if ((spec.filters ?? []).some((f) => f?.field === "status")) {
    const several = (spec.filters ?? []).some((f) => f?.field === "status" && (f.op === "in" || f.op === "not_in" || f.op === "neq"));
    if (!several || (spec.order_by ?? []).length || (spec.having ?? []).length) return spec;
    return { ...spec, measures: (spec.measures ?? []).map((m) => (m?.fn === "count" && !m.field && !m.where?.length && /shared|sent|total/i.test(m.as ?? "") ? { ...m, as: "profiles_with_the_statuses_counted_here" } : m)) };
  }
  const names = new Map<string, string>();
  const measures = (spec.measures ?? []).map((m) => {
    if (!m?.as || m.where?.length || !/shared/i.test(m.as)) return m;
    const as = m.as.replace(/shared/gi, "sent");
    names.set(m.as, as);
    return { ...m, as };
  });
  return names.size ? { ...spec, measures, order_by: spec.order_by?.map((o) => (o && names.has(o.by) ? { ...o, by: names.get(o.by)! } : o)) } : spec;
}

/**
 * "Selection rate for 8 LPA+ roles" written as pct where (8 LPA+ and selected): that is a share of ALL profiles (1.5% of 1,100), not of the 8 LPA+ ones
 * (1.6% of 985). What the rate is about belongs to the whole query: the part of a rate's "where" that another count holds alone, or that
 * is no result (status, result, stage …), becomes a filter.
 */
function rateOfItsPart(spec: QuerySpec): QuerySpec {
  const measures = spec.measures ?? [];
  const rates = measures.filter((m) => m?.fn === "pct" && (m.where?.length ?? 0) > 1);
  if (!rates.length || rates.length !== measures.filter((m) => m?.fn === "pct").length) return spec;
  const key = (f: Filter) => JSON.stringify([f?.field, f?.op, String(f?.value ?? ""), (f?.values ?? []).map(String)]);
  const OUTCOME = /^(?:status|result|drop_stage|last_round|stage|stage_group|share_status|cleared|held|in_resume|sent|primary_reason)$/;
  const part = (rates[0].where ?? []).filter((f) => f && !OUTCOME.test(String(f.field)) && rates.every((r) => r.where!.some((g) => key(g) === key(f))));
  if (!part.length || part.length === rates[0].where!.length) return spec;
  const is = new Set(part.map(key));
  const sorted = new Set([...(spec.order_by ?? []), ...(spec.having ?? [])].map((o) => o?.by));
  // every other measure must be about the same part, or be the plain total nobody asked for
  const others = measures.filter((m) => m && m.fn !== "pct");
  if (others.some((m) => m.where?.length && !part.every((p) => m.where!.some((f) => key(f) === key(p))))) return spec;
  return {
    ...spec,
    filters: [...(spec.filters ?? []), ...part],
    measures: measures.filter((m) => m.fn === "pct" || m.where?.length || sorted.has(m.as ?? "") || !others.some((o) => o.where?.length)).map((m) => (m.where?.length ? { ...m, where: m.where.filter((f) => !is.has(key(f))) } : m)),
  };
}

/** A rate always comes with its two numbers ("16 of 985"): a percentage alone can't be judged. */
function withItsNumbers(measures: Measure[]): Measure[] {
  const out: Measure[] = [];
  const names = new Set(measures.map((m) => m.as).filter(Boolean));
  const same = (a?: Filter[], b?: Filter[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  const has = (w: Filter[]) => [...measures, ...out].some((m) => m.fn === "count" && !m.field && same(m.where, w));
  for (const m of measures) {
    if (m.fn === "pct" && m.where?.length) {
      if (!has([]) && !names.has("out_of")) out.push({ fn: "count", as: "out_of" });
      const v = m.where.length === 1 && typeof m.where[0].value === "string" ? safeAlias(m.where[0].value) : "matching";
      if (!has(m.where) && !names.has(v)) out.push({ fn: "count", as: v, where: m.where });
    }
    out.push(m);
  }
  return out;
}

/** values: real values of enumerated fields ("shares.status" → […]) — enables the alias check (checkLabels). */
export function compileQuery(spec: QuerySpec, values?: Record<string, string[]>): Compiled {
  const entity = String(spec.entity ?? "");
  if (!isEntityName(entity)) throw new DslError(`entity "${entity}" is unknown (use one of ${Object.keys(ENTITY_BY_NAME).join(", ")})`);
  const used = new Set<EntityName>([entity]);
  spec = rateOfItsPart(sentNotShared(entity, spec));
  // a row here is a piece (person x skill, part of a resume): counting rows said "12 profiles" for 4 people x 3 skills
  if (entity === "skill_match" || entity === "documents")
    spec = { ...spec, measures: spec.measures?.map((m) => (m?.fn === "count" && !m.field ? { ...m, fn: "count_distinct" as const, field: "uid", as: !m.as || m.as === "count" ? "people" : m.as } : m)) };
  const measures = withItsNumbers((spec.measures ?? []).filter((m) => m && m.fn));
  const groupBy = (spec.group_by ?? []).filter(Boolean);
  const conds = (spec.filters ?? []).filter((f) => f && f.op).map((f) => compileFilter(entity, f, used));

  const cols: string[] = [];
  const selectParts: string[] = [];
  if (measures.length || groupBy.length) {
    for (const g of groupBy) {
      field(entity, g, "group_by");
      selectParts.push(g);
      cols.push(g);
    }
    const ms: Measure[] = measures.length ? measures : [{ fn: "count" }];
    const exprs = ms.map((m, i) => measureSql(entity, m, i, used));
    checkLabels(entity, spec, ms, exprs, values);
    exprs.forEach(({ expr, alias }) => {
      if (cols.includes(alias)) throw new DslError(`two columns are called "${alias}"`);
      selectParts.push(`${expr} as ${alias}`);
      cols.push(alias);
    });
  } else {
    const sel = spec.select?.length ? spec.select : LIST_DEFAULTS[entity];
    for (const s of sel) {
      field(entity, s, "select");
      if (!cols.includes(s)) {
        selectParts.push(s);
        cols.push(s);
      }
    }
  }

  const aggregate = measures.length > 0 || groupBy.length > 0;
  const order = (spec.order_by ?? [])
    .filter((o) => o && o.by)
    .map((o) => {
      const by = cols.includes(o.by) ? o.by : (field(entity, o.by, "order_by"), o.by);
      if (aggregate && !cols.includes(by)) throw new DslError(`order_by: "${o.by}" must be a group_by field or a measure alias (${cols.join(", ")})`);
      return `${by} ${o.dir === "asc" ? "asc" : "desc"} nulls last`;
    });
  if (!order.length && aggregate && measures.length) order.push(`${cols[cols.length - 1]} desc nulls last`);

  // groups: a "top 5" that cuts off ties is wrong, so a few more always come along
  const limit = Math.max(aggregate && groupBy.length ? 25 : 1, Math.min(HARD_MAX, Math.floor(Number(spec.limit) || (aggregate ? AGG_DEFAULT : LIST_DEFAULT))));
  // documents has one row per PIECE of a document: without the text, a person would repeat and crowd others out of the limit
  const distinct = !aggregate && entity === "documents" && !cols.includes("text") && (spec.order_by ?? []).every((o) => !o?.by || cols.includes(o.by));
  const having = (spec.having ?? []).filter((h) => h && h.by).map((h) => {
    const sym = ({ gt: ">", gte: ">=", lt: "<", lte: "<=", eq: "=" } as Record<string, string>)[h.op];
    const i = cols.indexOf(h.by) - groupBy.length;
    if (!sym || !groupBy.length || i < 0) throw new DslError(`having: needs group_by, a measure alias (${cols.slice(groupBy.length).join(", ")}) and op gt/gte/lt/lte/eq`);
    return `${measureSql(entity, measures[i] ?? { fn: "count" }, i, used).expr} ${sym} ${num(h.value, "having")}`;
  });
  const groupSql = aggregate && groupBy.length ? `group by ${groupBy.join(", ")}${having.length ? ` having ${having.join(" and ")}` : ""}` : "";
  const sql = [
    `select ${distinct ? "distinct " : ""}${selectParts.join(", ")}`,
    `from ${entity}`,
    conds.length ? `where ${conds.join(" and ")}` : "",
    groupSql,
    order.length ? `order by ${order.join(", ")}` : "",
    // a ranked list ("top 5 by score") that cuts through a tie would pick some of the tied people at random (2026-12-15)
    !aggregate && order.length && limit <= 25 && !distinct ? `fetch first ${limit} rows with ties` : `limit ${limit}`,
  ]
    .filter(Boolean)
    .join(" ");

  const describe = [
    aggregate
      ? `${(measures.length ? measures : [{ fn: "count" } as Measure])
          .map((m) => `${m.fn}${m.field ? `(${m.field})` : ""}${m.where?.length ? ` where ${m.where.map(describeFilter).join(" and ")}` : ""}${m.as ? ` as ${m.as}` : ""}`)
          .join(", ")} of ${entity}`
      : `list of ${entity}`,
    groupBy.length ? `by ${groupBy.join(", ")}` : "",
    having.length ? `keeping ${(spec.having ?? []).map((h) => `${h.by} ${h.op} ${h.value}`).join(" and ")}` : "",
    (spec.filters ?? []).length ? `where ${(spec.filters ?? []).map(describeFilter).join(" and ")}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const additive = groupBy.length
    ? (measures.length ? measures : [{ fn: "count" } as Measure]).map((m, i) => (m.fn === "count" || m.fn === "sum" ? measureSql(entity, m, i).alias : "")).filter(Boolean)
    : [];
  const countSql =
    groupSql
      ? `select count(*)::int as n, ${groupBy.includes("uid") && groupBy.every((g) => g === "uid" || g === "name") ? "count(*)::int" : "null::int"} as people from (select 1 from ${entity}${conds.length ? ` where ${conds.join(" and ")}` : ""} ${groupSql}) g`
      : aggregate || distinct
      ? undefined
      : `select count(*)::int as n, ${fieldOf(entity, "uid") ? "count(distinct uid)::int" : "null::int"} as people from ${entity}${conds.length ? ` where ${conds.join(" and ")}` : ""}`;
  const overallSql =
    groupBy.length && !having.length // counts too: a list cut at 25 groups can't be added up ("34 profiles rejected" was the number of companies)
      ? `select ${(measures.length ? measures : [{ fn: "count" } as Measure]).map((m, i) => measureSql(entity, m, i, used)).map((e) => `${e.expr} as ${e.alias}`).join(", ")} from ${entity}${conds.length ? ` where ${conds.join(" and ")}` : ""}`
      : undefined;
  return { sql, countSql, overallSql, entities: Array.from(used), columns: cols, describe, additive };
}

function describeFilter(f: Filter): string {
  if (f.op === "in_entity" || f.op === "not_in_entity") return `${f.op === "in_entity" ? "in" : "not in"} ${f.sub_entity}${f.sub_filters?.length ? ` (${f.sub_filters.map(describeFilter).join(" and ")})` : ""}`;
  const v = f.values?.length ? `[${f.values.join(", ")}]` : f.value ?? "";
  return `${f.field} ${f.op} ${v}`.trim();
}
