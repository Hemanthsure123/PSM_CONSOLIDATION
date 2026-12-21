-- 030 — "Ask the pool": document search (resumes, RSA notes, candidate feedback docs).
--
-- Adds the pgvector and pg_trgm extensions (in the "extensions" schema, Supabase's default) and a new
-- schema "chat" with three tables. Nothing existing is changed; the app works the same without them
-- (the chat simply has no document search until they are filled by scripts/chat-ingest.ts).
--
--  chat.documents  one row per distinct FILE (by SHA-256 of its text), whatever link it came from:
--                  kind resume / rsa / feedback, who it belongs to, and whether it could be read
--                  (status ok, or why not: image, not a resume, download failed, ...).
--  chat.links      every place a document was seen: a company-share row's resume link, an application's
--                  resume link, an Academy record, an RSA doc id, ... (kind + source_key), so "the resume
--                  we sent to Calix" is the one on that share row, not just any resume of the person.
--  chat.chunks     the searchable pieces of a document (~1,500 characters, one per resume section where
--                  headings are found): text, a 'simple' tsvector (tech words are not stemmed) and a
--                  768-dimension half-precision embedding (Gemini embedding 2), HNSW-indexed for cosine.
--
-- Size at today's volume (~2,300 resume links for ~450 people + a few hundred docs): about 8k chunks,
-- 30-50 MB including indexes, against 136 MB used of the 500 MB free-plan limit.
--
-- Idempotent.

set local lock_timeout = '5s';

create extension if not exists vector with schema extensions;
create extension if not exists pg_trgm with schema extensions;

create schema if not exists chat;

create table if not exists chat.documents (
  id bigserial primary key,
  kind text not null check (kind in ('resume', 'rsa', 'feedback')),
  content_hash text not null,
  uid text,
  person_name text,
  company text,
  title text,
  url text,
  -- ok = text read and chunked; otherwise why it has no chunks
  status text not null default 'ok' check (status in ('ok', 'image', 'not_resume', 'unsupported', 'empty')),
  note text,
  chars integer,
  pipeline_version integer not null default 1,
  embed_model text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (kind, content_hash)
);
create index if not exists chat_documents_uid_idx on chat.documents (uid);

create table if not exists chat.links (
  kind text not null,          -- share / application / review / academy / rsa / feedback
  source_key text not null,    -- the resume URL, or the RSA / feedback doc id
  document_id bigint references chat.documents (id) on delete set null,
  uid text,
  company text,
  -- null = read; otherwise why the link could not be read (download failed, not shared, ...)
  error text,
  checked_at timestamptz not null default now(),
  primary key (kind, source_key)
);
create index if not exists chat_links_document_idx on chat.links (document_id);
create index if not exists chat_links_uid_idx on chat.links (uid);

create table if not exists chat.chunks (
  id bigserial primary key,
  document_id bigint not null references chat.documents (id) on delete cascade,
  ord integer not null,
  section text,
  text text not null,
  tsv tsvector generated always as (to_tsvector('simple', text)) stored,
  embedding extensions.halfvec(768),
  unique (document_id, ord)
);
create index if not exists chat_chunks_tsv_idx on chat.chunks using gin (tsv);
create index if not exists chat_chunks_embedding_idx on chat.chunks using hnsw (embedding extensions.halfvec_cosine_ops);
