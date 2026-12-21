import "server-only";
import { query, transaction } from "@/lib/db/client";
import { EMBED_MODEL, embedDocumentText, geminiEmbed } from "@/lib/gemini-keys";
import { fetchResume } from "@/lib/resume";
import { contentFromBytes, looksLikeResume } from "@/lib/resume-content";
import { sha256 } from "@/lib/resume-cache";

/**
 * "Ask the pool" — document ingestion (migration 030): resumes, RSA notes and candidate feedback docs become
 * searchable chunks (text + 'simple' tsvector + 768-d embedding) in chat.documents / chat.links / chat.chunks.
 *
 *  - A document is one distinct TEXT (SHA-256 of the extracted text), however many links point at it, so the
 *    same resume uploaded with ten applications is read once, chunked once and embedded once.
 *  - chat.links records every link seen (share row, application, review, Academy record, doc id) with the
 *    person and company it came with, or why it couldn't be read. A link is fetched once; --recheck reads
 *    failed links again.
 *  - Files without a text layer (photos, scans) are recorded as "image" and not transcribed here; a file whose
 *    text doesn't look like a resume is recorded as "not_resume" (uploads are often certificates or ID cards).
 *  - Writes happen per document in one transaction. Re-running is safe (idempotent).
 */

/** Bump when chunking or the embedding input changes, then run scripts/chat-ingest.ts --rebuild. v2: one piece per project. */
export const PIPELINE_VERSION = 3;
const CHUNK_CHARS = 1000;
const MIN_CHUNK = 250;
/** A section change always starts a new piece once this much was collected: a short project must not be filed under the
 *  "Internships" heading that follows it (an answer called that project an internship). */
const MIN_SECTION = 80;

export interface ResumeLink {
  kind: "share" | "application" | "review" | "academy";
  url: string;
  uid: string;
  name: string | null;
  company: string | null;
}

/** Resume links of pool people: every share row (what the company saw), the latest application and review per person, Academy records. */
export async function resumeLinks(): Promise<ResumeLink[]> {
  return query<ResumeLink & Record<string, unknown>>(
    `with pc as (select uid, max(name) as name from app.pool_candidates where removed_at is null group by uid),
     l as (
       select * from (select distinct on (resume_url) 'share' as kind, resume_url as url, uid, nullif(company, '') as company, first_seen_at as at
         from app.company_shares where resume_url ~ '^https?://' and removed_at is null and uid is not null
         order by resume_url, first_seen_at desc) s
       union all
       select * from (select distinct on (uid) 'application', resume_url, uid, null::text, coalesce(applied_at, first_seen_at)
         from app.job_applications where resume_url ~ '^https?://' and removed_at is null and uid is not null
         order by uid, coalesce(applied_at, first_seen_at) desc) a
       union all
       select * from (select distinct on (uid) 'review', resume_url, uid, null::text, created_at
         from app.application_reviews where resume_url ~ '^https?://' and uid is not null order by uid, created_at desc) r
       union all
       select 'academy', reference_resume_url, uid, null::text, null::timestamptz
         from placement.academy_records where reference_resume_url ~ '^https?://' and uid is not null
     )
     select l.kind, l.url, l.uid, pc.name, l.company from l join pc on pc.uid = l.uid
      order by l.at desc nulls last`,
  );
}

export interface DocSource {
  kind: "rsa" | "feedback";
  id: string;
  uid: string | null;
  name: string | null;
  company: string | null;
  title: string | null;
  url: string | null;
  content: unknown;
}

/** [changedOnly]: just the ones written since we last read them. */
export async function docSources(changedOnly = false): Promise<DocSource[]> {
  return query<DocSource & Record<string, unknown>>(
    // Academy pool only, like the resumes
    `select x.kind, x.id, x.uid, x.name, x.company, x.title, x.url, x.content from (select 'rsa' as kind, id::text, uid, candidate as name, company, title, url, content, updated_at from app.rsa_documents where content is not null
     union all
     select 'feedback', id::text, uid, candidate, null, title, url, content, updated_at from app.candidate_feedback_docs where content is not null) x
     where exists (select 1 from app.pool_candidates p where p.uid = x.uid and p.removed_at is null)
       ${changedOnly ? "and not exists (select 1 from chat.links l where l.kind = x.kind and l.source_key = x.id and l.document_id is not null and l.checked_at >= x.updated_at)" : ""}`,
  );
}

// ── Text → chunks ────────────────────────────────────────────────────────────

const HEADING =
  /^(?:education|academic|qualifications?|experience|work experience|professional experience|internships?|employment|projects?|academic projects|personal projects|key projects|skills?|technical skills|core skills|tech stack|achievements?|awards|certifications?|courses|publications?|summary|profile|objective|about me|positions? of responsibility|leadership|extra[- ]?curricular|activities|hackathons?|open source|languages|interests|hobbies|coding profiles|competitive programming)\b[\s:|-]*$/i;

/** A heading line ("PROJECTS", "Technical Skills:") → its normalised name. */
export function headingOf(line: string): string | null {
  const t = line.trim().replace(/[•▪●■◆★*#_|]+/g, "").trim();
  if (!t || t.length > 40) return null;
  return HEADING.test(t) ? t.replace(/[\s:|-]+$/, "").toLowerCase() : null;
}

export interface Chunk {
  section: string | null;
  text: string;
}

/**
 * Phone numbers and e-mail addresses are removed before anything is stored or embedded: search never needs
 * them, and the chat must not surface contact details from a resume (profile links like GitHub stay).
 */
export function scrubContacts(text: string): string {
  return text
    .replace(/\u0000/g, "") // Postgres text can't hold NUL (some PDFs emit it)
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/(?<![\d/=.-])(?:\+?91[\s-]?)?0?(?:[6-9]\d{2}[\s-]?\d{3}[\s-]?\d{4}|[6-9]\d{4}[\s-]?\d{5})(?![\d/])/g, "[phone]");
}

const BULLET = /^\s*[•●▪◦‣∙·►➢❖✓*–—-]\s*\S/;
const ENTRY_SECTION = /project|experience|intern|employment|hackathon|open source/;

/**
 * A line that starts the next project / job: a short line that isn't a bullet, after the previous entry's text has
 * ended, with bullets right below it. One piece per project keeps its meaning sharp: a piece holding three projects
 * matches none of them well (measured with scripts/eval-chat-search.ts).
 */
function startsEntry(lines: string[], i: number): boolean {
  const line = lines[i].trim();
  if (!line || line.length > 140 || BULLET.test(line) || !/^[A-Z0-9"“(]/.test(line)) return false;
  if (/^(tech|tools?|stack|environment|skills|role|duration|link|github|live|demo)\b/i.test(line)) return false;
  const prev = lines.slice(0, i).reverse().find((l) => l.trim())?.trim() ?? "";
  if (prev.length >= 70 && !/[.!?)%:]$/.test(prev)) return false; // a wrapped sentence goes on
  return lines.slice(i + 1, i + 4).some((l) => BULLET.test(l));
}

/** Splits text at section headings and at each new project / job, then packs lines into chunks of ≤ ~1,000 characters. */
export function chunkText(text: string): Chunk[] {
  const lines = scrubContacts(text)
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trimEnd());
  const out: Chunk[] = [];
  let section: string | null = null;
  let buf: string[] = [];
  let size = 0;
  const flush = () => {
    const body = buf.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (body) {
      const last = out[out.length - 1];
      if (last && body.length < (last.section === section ? MIN_CHUNK : MIN_SECTION) && last.text.length + body.length < CHUNK_CHARS * 1.3) last.text += `\n\n${body}`;
      else out.push({ section, text: body });
    }
    buf = [];
    size = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = headingOf(line);
    if (h && size >= (h === section ? MIN_CHUNK : MIN_SECTION)) flush();
    if (h) section = h;
    else if (size >= MIN_CHUNK && ENTRY_SECTION.test(section ?? "") && startsEntry(lines, i)) flush();
    if (size + line.length > CHUNK_CHARS && size >= MIN_CHUNK) flush();
    // a single very long line (text layers without line breaks): cut at sentence / word boundaries
    if (line.length > CHUNK_CHARS) {
      let rest = line;
      while (rest.length > CHUNK_CHARS) {
        const cut = Math.max(rest.lastIndexOf(". ", CHUNK_CHARS), rest.lastIndexOf(" ", CHUNK_CHARS), CHUNK_CHARS / 2);
        buf.push(rest.slice(0, cut + 1));
        size += cut + 1;
        flush();
        rest = rest.slice(cut + 1);
      }
      buf.push(rest);
      size += rest.length;
      continue;
    }
    buf.push(line);
    size += line.length + 1;
  }
  flush();
  return out;
}

/** JSON document content (RSA, feedback docs) → readable "label: value" lines. */
export function jsonToText(v: unknown, label = "", depth = 0): string {
  if (v == null || v === "") return "";
  if (typeof v !== "object") return `${label ? `${label}: ` : ""}${String(v)}`;
  if (depth > 6) return "";
  if (Array.isArray(v)) {
    return v
      .map((x) => jsonToText(x, label, depth + 1))
      .filter(Boolean)
      .join(typeof v[0] === "object" ? "\n\n" : "\n");
  }
  return Object.entries(v as Record<string, unknown>)
    .filter(([k]) => !/^(version|fileName|tagBase|key|id|asOf|callAt)$/i.test(k))
    .map(([k, x]) => jsonToText(x, k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase(), depth + 1))
    .filter(Boolean)
    .join("\n");
}

// ── Writing ──────────────────────────────────────────────────────────────────

type DocStatus = "ok" | "image" | "not_resume" | "unsupported" | "empty";

interface DocInput {
  kind: "resume" | "rsa" | "feedback";
  text: string;
  status: DocStatus;
  note?: string;
  uid: string | null;
  name: string | null;
  company: string | null;
  title?: string | null;
  url?: string | null;
}

/** The person's name is left out of the embedded text: people are found by filter, and it would only blur the meaning. */
function embedChunks(d: Pick<DocInput, "kind" | "company">, chunks: Chunk[]): Promise<number[][] | null> {
  const base = d.kind === "resume" ? "resume" : d.kind === "rsa" ? "interview notes" : "candidate feedback";
  return geminiEmbed(chunks.map((c) => embedDocumentText([base, d.company, c.section].filter(Boolean).join(", "), c.text)));
}

async function insertChunks(tx: { query: (text: string, values: unknown[]) => Promise<unknown> }, id: number, chunks: Chunk[], vectors: number[][]): Promise<void> {
  await tx.query(`delete from chat.chunks where document_id = $1`, [id]);
  for (let i = 0; i < chunks.length; i++) {
    await tx.query(`insert into chat.chunks (document_id, ord, section, text, embedding) values ($1, $2, $3, $4, $5::extensions.halfvec)`, [
      id,
      i,
      chunks[i].section,
      chunks[i].text,
      `[${vectors[i].map((x) => x.toFixed(6)).join(",")}]`,
    ]);
  }
}

/** Documents made by an older pipeline version. */
export async function outdatedDocuments(): Promise<string[]> {
  const rows = await query<{ id: string }>(`select id from chat.documents where status = 'ok' and pipeline_version < $1 order by id`, [PIPELINE_VERSION]);
  return rows.map((r) => r.id);
}

/** Re-chunks and re-embeds one stored document from its own text (no download). */
export async function rebuildDocument(id: string, stats: IngestStats): Promise<void> {
  try {
    const rows = await query<{ kind: DocInput["kind"]; company: string | null; text: string }>(
      `select d.kind, d.company, string_agg(c.text, E'\\n' order by c.ord) as text
         from chat.documents d join chat.chunks c on c.document_id = d.id where d.id = $1 group by d.kind, d.company`,
      [id],
    );
    if (!rows[0]) return;
    const chunks = chunkText(rows[0].text);
    const vectors = await embedChunks(rows[0], chunks);
    if (!vectors) {
      stats.embedFailed++;
      return;
    }
    await transaction(async (tx) => {
      await insertChunks(tx, Number(id), chunks, vectors);
      await tx.query(`update chat.documents set pipeline_version = $2, embed_model = $3, updated_at = now() where id = $1`, [id, PIPELINE_VERSION, EMBED_MODEL]);
    });
    stats.documents++;
    stats.chunks += chunks.length;
  } catch (err) {
    stats.failed++;
    console.warn(`[chat-ingest] rebuild ${id}: ${(err as Error).message}`);
  }
}

/** The document for this text (existing or new, chunked and embedded). Returns its id, or null when embedding failed. */
async function upsertDocument(d: DocInput, stats: IngestStats): Promise<number | null> {
  const hash = d.status === "ok" ? sha256(d.text.replace(/\s+/g, " ").trim()) : sha256(`${d.status}|${d.url ?? ""}|${d.note ?? ""}`);
  const existing = await query<{ id: string; pipeline_version: number }>(`select id, pipeline_version from chat.documents where kind = $1 and content_hash = $2`, [d.kind, hash]);
  if (existing[0] && existing[0].pipeline_version >= PIPELINE_VERSION) {
    stats.reused++;
    return Number(existing[0].id);
  }
  const chunks = d.status === "ok" ? chunkText(d.text) : [];
  let vectors: number[][] = [];
  if (chunks.length) {
    const v = await embedChunks(d, chunks);
    if (!v) {
      stats.embedFailed++;
      return null;
    }
    vectors = v;
    stats.chunks += chunks.length;
  }
  return transaction(async (tx) => {
    const r = await tx.query<{ id: string }>(
      `insert into chat.documents (kind, content_hash, uid, person_name, company, title, url, status, note, chars, pipeline_version, embed_model, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       on conflict (kind, content_hash) do update set status = excluded.status, note = excluded.note, chars = excluded.chars,
         pipeline_version = excluded.pipeline_version, embed_model = excluded.embed_model, updated_at = now(),
         uid = coalesce(chat.documents.uid, excluded.uid), person_name = coalesce(chat.documents.person_name, excluded.person_name)
       returning id`,
      [d.kind, hash, d.uid, d.name, d.company, d.title ?? null, d.url ?? null, d.status, d.note ?? null, d.text.length, PIPELINE_VERSION, chunks.length ? EMBED_MODEL : null],
    );
    const id = Number(r.rows[0].id);
    await insertChunks(tx, id, chunks, vectors);
    stats.documents++;
    return id;
  });
}

async function writeLink(kind: string, key: string, documentId: number | null, uid: string | null, company: string | null, error: string | null): Promise<void> {
  await query(
    `insert into chat.links (kind, source_key, document_id, uid, company, error, checked_at) values ($1, $2, $3, $4, $5, $6, now())
     on conflict (kind, source_key) do update set document_id = excluded.document_id, uid = excluded.uid, company = excluded.company, error = excluded.error, checked_at = now()`,
    [kind, key, documentId, uid, company, error],
  );
}

export interface IngestStats {
  links: number;
  skipped: number;
  read: number;
  failed: number;
  documents: number;
  reused: number;
  chunks: number;
  embedFailed: number;
  byStatus: Record<string, number>;
}

export const emptyStats = (): IngestStats => ({ links: 0, skipped: 0, read: 0, failed: 0, documents: 0, reused: 0, chunks: 0, embedFailed: 0, byStatus: {} });

/** A failed re-read of a link that was fine before keeps the document we have; it is tried again a day later. */
async function keepLink(l: ResumeLink): Promise<void> {
  await query(`update chat.links set checked_at = now() where kind = $1 and source_key = $2`, [l.kind, l.url]);
}

/** Reads one resume link and records it (document + link). [again] = it was read before. Never throws. */
export async function ingestResumeLink(l: ResumeLink, stats: IngestStats, again = false): Promise<void> {
  stats.links++;
  const failed = (error: string) => (again ? keepLink(l) : writeLink(l.kind, l.url, null, l.uid, l.company, error.slice(0, 300)));
  try {
    const fetched = await fetchResume(l.url);
    if (!fetched.ok) {
      stats.failed++;
      await failed(`${fetched.transient ? "temporary: " : ""}${fetched.error}`);
      return;
    }
    const content = await contentFromBytes(fetched.bytes);
    let doc: DocInput;
    const base = { kind: "resume" as const, uid: l.uid, name: l.name, company: null, url: l.url };
    if (typeof content === "string") doc = { ...base, text: "", status: "unsupported", note: content.slice(0, 200) };
    else if (content.source === "image" || !content.text.trim()) doc = { ...base, text: "", status: content.source === "image" ? "image" : "empty", note: content.source };
    else if (!looksLikeResume(content.text)) doc = { ...base, text: content.text, status: "not_resume", note: "text does not look like a resume" };
    else doc = { ...base, text: content.text, status: "ok" };
    if (doc.status === "not_resume") doc = { ...doc, text: "" };
    stats.byStatus[doc.status] = (stats.byStatus[doc.status] ?? 0) + 1;
    const id = await upsertDocument(doc, stats);
    if (id == null) {
      await failed("temporary: embedding failed");
      return;
    }
    stats.read++;
    await writeLink(l.kind, l.url, id, l.uid, l.company, null);
  } catch (err) {
    stats.failed++;
    await failed(`temporary: ${(err as Error).message}`).catch(() => {});
  }
}

export async function ingestDoc(s: DocSource, stats: IngestStats): Promise<void> {
  stats.links++;
  try {
    const text = jsonToText(s.content).trim();
    const doc: DocInput = { kind: s.kind, text, status: text ? "ok" : "empty", uid: s.uid, name: s.name, company: s.company, title: s.title, url: s.url };
    stats.byStatus[doc.status] = (stats.byStatus[doc.status] ?? 0) + 1;
    const id = await upsertDocument(doc, stats);
    if (id == null) return;
    stats.read++;
    await writeLink(s.kind, s.id, id, s.uid, s.company, null);
  } catch (err) {
    stats.failed++;
    console.warn(`[chat-ingest] ${s.kind} ${s.id}: ${(err as Error).message}`);
  }
}

/**
 * Google links whose file may have changed since we read it (a resume can be replaced behind the same link), the oldest
 * reading first: after a day, or after 3 days when we could not open it. Other hosts give every upload its own address.
 */
export async function linksToRecheck(limit: number): Promise<ResumeLink[]> {
  return query<ResumeLink & Record<string, unknown>>(
    `select l.kind, l.source_key as url, l.uid, pc.name, l.company from chat.links l
       join (select uid, max(name) as name from app.pool_candidates where removed_at is null group by uid) pc on pc.uid = l.uid
      where l.kind in ('share', 'application', 'review', 'academy') and l.source_key ~* '^https?://[a-z.]*google\\.com/'
        and l.checked_at < now() - case when l.document_id is null then interval '3 days' else interval '1 day' end
      order by l.checked_at limit $1`,
    [limit],
  );
}

/** Links already recorded (read, or failed for good). Temporary failures are retried: at once, or after 6 hours with [patient]. */
export async function checkedLinks(recheck: boolean, patient = false): Promise<Set<string>> {
  const rows = await query<{ k: string }>(
    `select kind || '|' || source_key as k from chat.links where document_id is not null or (${recheck ? "false" : "true"} and (error not like 'temporary:%'${patient ? " or checked_at > now() - interval '6 hours'" : ""}))`,
  );
  return new Set(rows.map((r) => r.k));
}
