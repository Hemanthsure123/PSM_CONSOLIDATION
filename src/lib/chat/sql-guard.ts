/**
 * "Ask the pool" — the guard for free SQL (the planner's fallback for questions the DSL can't express).
 *
 * The SQL is PARSED (pgsql-ast-parser), never pattern-matched, and must be:
 *  - exactly one SELECT (plain, UNION, or WITH — not recursive);
 *  - reading only the semantic-model entities (people, shares, …) or CTEs it defines itself — no schema
 *    names, no catalog tables;
 *  - calling only allow-listed functions (no pg_sleep, dblink, set_config, file access …);
 *  - no reg* casts (they resolve catalog objects).
 * It then runs inside a READ ONLY transaction with a statement timeout and a row cap (executor.ts), so
 * even a guard miss cannot write or run long. This is defence in depth, not the only line.
 */
import { astVisitor, parse, type Statement } from "pgsql-ast-parser";
import { isEntityName, type EntityName } from "./semantic-model";

const ALLOWED_FUNCTIONS = new Set(
  [
    "count", "sum", "avg", "min", "max", "round", "coalesce", "nullif", "lower", "upper", "trim", "btrim", "ltrim", "rtrim",
    "length", "char_length", "date_trunc", "to_char", "extract", "date_part", "now", "current_date", "greatest", "least",
    "abs", "ceil", "ceiling", "floor", "percentile_cont", "percentile_disc", "mode", "string_agg", "array_agg", "array_length",
    "array_to_string", "unnest", "cardinality", "split_part", "substr", "substring", "position", "strpos", "concat", "concat_ws",
    "replace", "regexp_replace", "regexp_match", "left", "right", "initcap", "bool_or", "bool_and", "every", "stddev",
    "stddev_samp", "variance", "row_number", "rank", "dense_rank", "ntile", "lag", "lead", "first_value", "last_value",
    "date", "age", "make_date", "to_date", "corr", "sign", "power", "sqrt", "div", "mod", "any", "all", "trunc", "format",
    "array_position", "array_remove", "exists", "lpad", "rpad", "reverse", "starts_with", "jsonb_array_length", "count_if",
    "string_to_array", "regexp_split_to_array",
  ].map((s) => s.toLowerCase()),
);

export interface GuardResult {
  ok: boolean;
  /** Why it was refused (sent back to the planner for one repair). */
  error?: string;
  /** Entities the query reads (their CTEs are prepended by the executor). */
  entities: EntityName[];
  /** The SQL without a trailing semicolon. */
  sql: string;
}

export function guardSql(input: string): GuardResult {
  const sql = String(input ?? "").trim().replace(/;+\s*$/, "");
  const fail = (error: string): GuardResult => ({ ok: false, error, entities: [], sql });
  if (!sql) return fail("empty SQL");
  if (sql.length > 6000) return fail("SQL is too long");

  let statements: Statement[];
  try {
    statements = parse(sql);
  } catch (err) {
    return fail(`SQL did not parse (${String((err as Error).message).split("\n")[0].slice(0, 160)}); use simpler standard SQL`);
  }
  if (statements.length !== 1) return fail("exactly one statement is allowed");
  const st = statements[0];
  if (!["select", "union", "union all", "with"].includes(st.type)) return fail(`only SELECT is allowed (got ${st.type})`);

  const ctes = new Set<string>();
  const entities = new Set<EntityName>();
  const problems: string[] = [];

  const visitor = astVisitor((map) => ({
    with: (w) => {
      for (const b of w.bind) ctes.add(b.alias.name.toLowerCase());
      map.super().with(w);
    },
    withRecursive: () => {
      problems.push("WITH RECURSIVE is not allowed");
    },
    tableRef: (t) => {
      const name = t.name.toLowerCase();
      if (t.schema) problems.push(`schema-qualified table "${t.schema}.${t.name}" is not allowed; use the entity names`);
      else if (isEntityName(name)) entities.add(name);
      else if (!ctes.has(name)) problems.push(`"${t.name}" is not an entity (use people, shares, interviews, applications, job_applications, reviews, scores, requirements, events, internal_rounds, feedback, all_candidates, product_funnel, product_rounds, screening, screening_runs)`);
    },
    call: (c) => {
      const fn = c.function.name.toLowerCase();
      if (c.function.schema) problems.push(`schema-qualified function "${c.function.schema}.${fn}" is not allowed`);
      else if (!ALLOWED_FUNCTIONS.has(fn)) problems.push(`function "${fn}" is not allowed`);
      map.super().call(c);
    },
    fromCall: (f) => {
      const fn = f.function.name.toLowerCase();
      if (fn !== "unnest") problems.push(`function "${fn}" in FROM is not allowed`);
      map.super().fromCall(f);
    },
    dataType: (d) => {
      const n = String((d as { name?: string }).name ?? "").toLowerCase();
      if (n.startsWith("reg")) problems.push(`cast to ${n} is not allowed`);
      return map.super().dataType(d);
    },
    insert: () => problems.push("INSERT is not allowed"),
    update: () => problems.push("UPDATE is not allowed"),
    delete: () => problems.push("DELETE is not allowed"),
  }));

  try {
    visitor.statement(st);
  } catch (err) {
    return fail(`SQL could not be checked (${String((err as Error).message).slice(0, 120)})`);
  }
  if (problems.length) return fail(Array.from(new Set(problems)).slice(0, 3).join("; "));
  if (!entities.size) return fail("the query must read at least one entity");
  return { ok: true, entities: Array.from(entities), sql };
}
