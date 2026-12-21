/**
 * "Ask the pool" — document search (migration 030): hybrid retrieval over resume / RSA / feedback-doc chunks.
 *
 *   meaning:  cosine distance of the chunk embeddings to the question's embedding (Gemini embedding 2, 768-d)
 *   keywords: 'simple' full-text match on the exact tech words the planner extracted (no stemming: "react" ≠ "reaction"),
 *             weighted by how rare each word is here: a piece that only says "python" earns almost nothing, "kafka" a lot
 *   fusion:   reciprocal rank fusion (1 / (60 + rank)) of the two top-200 lists (people have several near-identical
 *             resume versions), then the best piece PER PERSON so one resume never crowds out everyone else. A question
 *             about a few named people, or about interview notes / feedback docs, gets up to 5 different pieces each.
 *
 * The SQL is one more sub-select of the question's single read-only batch (same snapshot, same round trip). The query
 * vector is a literal of numbers and keywords are reduced to [a-z0-9+#.] before they reach SQL, so nothing typed by the
 * user is interpolated as SQL. "cand" is materialized on purpose: an exact scan of ~10k
 * pieces takes milliseconds, while the HNSW index returns only ~40 pieces before filters and would silently drop people.
 * Pure (no I/O): the embedding is made by the caller.
 */
import { co, type EntityName } from "./semantic-model";

export interface SearchSpec {
  query: string;
  keywords?: string[];
  docType?: "resume" | "rsa" | "feedback";
  uids?: string[];
  /** canonical company name: only people we sent to this company */
  company?: string;
  limit?: number;
  /** "RAG experience AND organised college events": words of the other half, which the same person must have somewhere too */
  also?: string[];
}

/** How many people have at least one of the exact words, in all: taken out of the rows and said in the block's description. */
export const WORDS_COLUMN = "people_with_these_words";

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Keywords → one tsquery each ("'rag'", "'node' <-> 'js'"), cleaned. */
export function tsTerms(keywords: string[] | undefined): string[] {
  const terms = (keywords ?? [])
    .map((k) =>
      String(k)
        .toLowerCase()
        .split(/[^a-z0-9+#]+/)
        .filter(Boolean)
        .slice(0, 4),
    )
    .filter((parts) => parts.length)
    .slice(0, 12)
    .map((parts) => parts.map((p) => `'${p.replace(/'/g, "")}'`).join(" <-> "));
  return Array.from(new Set(terms));
}

/**
 * The words of the other half, loosely: "organised" also finds "organizing", "events" finds "event". Only for endings that
 * ordinary words have, so "react" never finds "reaction".
 */
export function looseQuery(keywords: string[] | undefined): string | null {
  const out = new Set<string>();
  for (const t of tsTerms(keywords)) {
    const w = /^'([a-z]{5,})'$/.exec(t)?.[1];
    const stem = w?.replace(/(?:ed|ing|s)$/, "");
    if (!w || !stem || stem === w || stem.length < 4) out.add(t);
    else for (const s of new Set([stem, stem.replace(/is$/, "iz"), stem.replace(/iz$/, "is")])) out.add(`'${s}':*`);
  }
  return Array.from(out).join(" | ") || null;
}

/** All keywords as one OR tsquery, or null when nothing usable is left. */
export function tsQuery(keywords: string[] | undefined): string | null {
  return tsTerms(keywords).join(" | ") || null;
}

export function searchSql(spec: SearchSpec, vector: number[] | null): { sql: string; entities: EntityName[]; describe: string; columns: string[] } {
  const where: string[] = [];
  const entities: EntityName[] = ["documents"];
  if (spec.docType) where.push(`d.kind = ${lit(spec.docType)}`);
  if (spec.uids?.length) where.push(`d.uid in (${spec.uids.slice(0, 50).map(lit).join(", ")})`);
  if (spec.company) {
    // people we sent there, or a document about that company (interview notes)
    where.push(`(d.uid in (select uid from shares where company = ${lit(spec.company)}) or ${co("d.company")} = ${lit(spec.company)})`);
    entities.push("shares");
  }
  const also = looseQuery(spec.also);
  if (also)
    where.push(`d.uid in (select d2.uid from chat.chunks c2 join chat.documents d2 on d2.id = c2.document_id and d2.status = 'ok' where c2.tsv @@ to_tsquery('simple', ${lit(also)})${spec.docType ? ` and d2.kind = ${lit(spec.docType)}` : ""})`);
  const named = spec.uids?.length ?? 0;
  const focused = (spec.uids?.length ?? 0) > 0 && (spec.uids?.length ?? 0) <= 3;
  const perPerson = focused || (spec.docType && spec.docType !== "resume") ? 5 : 1;
  // Academy pool only, for every kind of document: a document of anyone else (or of no known person) is never shown
  where.push("exists (select 1 from app.pool_candidates p where p.uid = d.uid and p.removed_at is null)");
  // named people: every one of them fits in the answer ("which of them have used Docker")
  const limit = Math.min(Math.max(Number(spec.limit) || 10, focused ? 1 : (spec.uids?.length ?? 0), 1), 30);
  const tsq = tsQuery(spec.keywords);
  const vec = vector?.length ? `${lit(`[${vector.map((x) => (Number.isFinite(x) ? x.toFixed(6) : "0")).join(",")}]`)}::extensions.halfvec(768)` : null;
  const lists: string[] = [];
  if (vec) {
    lists.push(`v as (select id, row_number() over (order by embedding operator(extensions.<=>) ${vec}) as r from cand where embedding is not null order by embedding operator(extensions.<=>) ${vec} limit 200)`);
  }
  if (tsq) {
    const rows = tsTerms(spec.keywords).map((t, i) => `(${i}, to_tsquery('simple', ${lit(t)}))`);
    lists.push(`terms as (select * from (values ${rows.join(", ")}) t(i, q))`);
    lists.push("hits as (select c.id, t.i from cand c join terms t on c.tsv @@ t.q)");
    // rarity of a word = ln(all pieces / pieces with it); a piece scores its rarest word fully, its other words a little
    lists.push("rarity as (select i, ln(1 + (select count(*) from cand)::numeric / count(*)) as w from hits group by i)");
    lists.push("scored as (select h.id, max(x.w) + 0.25 * (sum(x.w) - max(x.w)) as s from hits h join rarity x on x.i = h.i group by h.id)");
    // everyone with one of the words, also beyond the closest matches listed: a number the answer may give
    lists.push("tot as (select count(distinct cand.who) as n from hits h join cand on cand.id = h.id)");
    lists.push("k as (select id, rank() over (order by s desc) as r, s / nullif(max(s) over (), 0) as w from scored order by s desc limit 200)");
  }
  if (!lists.length) lists.push(`k as (select id, 1 as r, 1.0 as w from cand where false)`);
  const union = [vec ? `select id, r, 1.0 as w, false as kw from v` : "", tsq || !vec ? `select id, r, w, true as kw from k` : ""].filter(Boolean).join(" union all ");
  // a keyword hit shows the passage around the word; a match by meaning shows the start of the piece
  const flat = "regexp_replace(b.text, '\\s+', ' ', 'g')";
  const snippet = tsq
    ? `case when b.keyword_hit then ts_headline('simple', ${flat}, to_tsquery('simple', ${lit(tsq)}), 'StartSel="", StopSel="", MaxWords=60, MinWords=35, MaxFragments=1') else left(${flat}, 420) end`
    : `left(${flat}, 420)`;
  const shown = perPerson > 1 ? `left(${flat}, 900)` : snippet;
  const sql = `select coalesce(pc.name, b.person_name) as name, b.uid, b.kind as doc_type, b.section,
      ${shown} as snippet, b.keyword_hit as has_keyword${tsq ? `, b.people_with_words as ${WORDS_COLUMN}` : ""}, round((b.score * 1000)::numeric, 1) as relevance
    from (
      with cand as materialized (
        select c.id, c.text, c.section, c.embedding, c.tsv, d.uid, d.kind, d.person_name, coalesce(d.uid, 'doc-' || d.id) as who
        from chat.chunks c join chat.documents d on d.id = c.document_id and d.status = 'ok'
        where ${where.join(" and ")}
      ),
      ${lists.join(",\n      ")},
      f as (select id, sum(w / (60 + r)) as score, bool_or(kw) as keyword_hit from (${union}) x group by id)
      select y.*${tsq ? ", (select n from tot) as people_with_words" : ""} from (
        select x.*, row_number() over (partition by who order by score desc) as nth from (
          -- the same passage in another version of the resume counts once
          select distinct on (cand.who, left(regexp_replace(lower(cand.text), '[^a-z0-9]+', '', 'g'), 100))
            cand.who, cand.uid, cand.kind, cand.section, cand.text, cand.person_name, f.score, f.keyword_hit
          from f join cand on cand.id = f.id
          order by cand.who, left(regexp_replace(lower(cand.text), '[^a-z0-9]+', '', 'g'), 100), f.score desc
        ) x
      ) y where nth <= ${perPerson}${tsq && named ? " and (y.keyword_hit or (select n from tot) = 0)" : ""}
    ) b
    left join (select uid, max(name) as name from app.pool_candidates where removed_at is null group by uid) pc on pc.uid = b.uid
    order by b.score desc
    limit ${limit}`;
  const scope = [spec.docType ? `${spec.docType} documents` : "resumes, RSA notes and feedback docs", spec.company ? `of people we sent to ${spec.company}` : "", named ? `of ${named} named people` : ""]
    .filter(Boolean)
    .join(" ");
  const describe = `document search in ${scope}: closest by meaning to "${spec.query.slice(0, 120)}"${tsq ? ` + exact words (${(spec.keywords ?? []).slice(0, 8).join(", ")})` : ""}; ${perPerson > 1 ? `up to ${perPerson} pieces` : "best piece"} per person. A match is a pointer to read, not proof.${also ? ` ONLY people who ALSO have one of these words somewhere: ${(spec.also ?? []).slice(0, 8).join(", ")}.` : ""}${spec.docType === "feedback" ? " (feedback docs are written by US; their reasons are not the company's words)" : ""}`;
  return { sql, entities, describe, columns: ["name", "uid", "doc_type", "section", "snippet", "has_keyword", "relevance"] };
}
