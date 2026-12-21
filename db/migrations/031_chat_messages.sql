-- 031 — "Ask the pool": a log of the questions asked and the answers given (Step 5).
--
-- Until now a question lived only in the asker's browser, so a wrong answer could not be found and fixed
-- afterwards (2026-12-14: the team's questions had to be dug out of a browser's storage). One row per answer:
-- who asked (when they signed in with Google), the question, the one before it in the chat, the answer text as shown, what the planner decided (intent,
-- tools), whether every number passed the data check, the model, timings, an error if any, and 👍 / 👎.
--
-- Written by /api/chat only (tests and the CLI are not logged). Rows older than 90 days are deleted by the
-- app itself (at most once a day). Nothing existing is changed; the chat works the same without this table.
--
-- Idempotent.

set local lock_timeout = '5s';

create schema if not exists chat;

create table if not exists chat.messages (
  id text primary key,
  at timestamptz not null default now(),
  -- the signed-in person (Google sign-in), or null with the shared password
  asked_by text check (char_length(asked_by) <= 200),
  question text not null check (char_length(question) <= 4000),
  previous_question text check (char_length(previous_question) <= 4000),
  answer text check (char_length(answer) <= 20000),
  intent text,
  tools text[] not null default '{}',
  verified boolean,
  model text,
  ms_total integer,
  first_token_ms integer,
  error text,
  feedback text check (feedback in ('up', 'down')),
  feedback_at timestamptz
);

create index if not exists chat_messages_at_idx on chat.messages (at desc);
create index if not exists chat_messages_feedback_idx on chat.messages (feedback) where feedback is not null;

comment on table chat.messages is 'Ask the pool: one row per answer given in the app (question, answer, plan, check result, timings, feedback). Kept 90 days.';

-- only the server's own connection reads or writes it
alter table chat.messages enable row level security;
