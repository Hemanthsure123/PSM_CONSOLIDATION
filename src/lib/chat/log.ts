import "server-only";
import { databaseConfigured, query } from "@/lib/db/client";

/**
 * "Ask the pool" — the question log (migration 031, chat.messages). Every answer given in the app is kept for 90 days, so a
 * wrong answer can be found, replayed and fixed later. Writes only when the table exists; a failed write never affects
 * the answer. Tests and the CLI don't come through here.
 */

export interface LoggedAnswer {
  id: string;
  /** signed-in person, when known */
  askedBy?: string;
  question: string;
  previousQuestion?: string;
  answer: string;
  intent?: string;
  tools: string[];
  verified?: boolean | null;
  model?: string;
  msTotal?: number;
  firstTokenMs?: number;
  error?: string;
}

const KEEP_DAYS = 90;
const g = globalThis as unknown as { __chatLog?: { ready: boolean | null; checkedAt: number; prunedDay: string } };
const st = (g.__chatLog ??= { ready: null, checkedAt: 0, prunedDay: "" });

async function ready(): Promise<boolean> {
  if (!databaseConfigured()) return false;
  // checked again every 10 minutes, so applying the migration needs no restart
  if (st.ready !== null && Date.now() - st.checkedAt < 10 * 60_000) return st.ready;
  try {
    const r = await query<{ t: string | null }>("select to_regclass('chat.messages')::text as t");
    st.ready = !!r[0]?.t;
  } catch {
    st.ready = false;
  }
  st.checkedAt = Date.now();
  return st.ready;
}

const cut = (s: string | undefined, n: number) => (s ?? "").slice(0, n);

export async function logAnswer(a: LoggedAnswer): Promise<void> {
  try {
    if (!a.id || !a.question.trim() || !(await ready())) return;
    await query(
      `insert into chat.messages (id, question, previous_question, answer, intent, tools, verified, model, ms_total, first_token_ms, error, asked_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict (id) do nothing`,
      [a.id, cut(a.question, 4000), a.previousQuestion ? cut(a.previousQuestion, 4000) : null, cut(a.answer, 20000), a.intent ?? null, a.tools.slice(0, 20), a.verified ?? null, a.model ?? null, a.msTotal ?? null, a.firstTokenMs ?? null, a.error ? cut(a.error, 500) : null, a.askedBy ? cut(a.askedBy, 200) : null],
    );
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    if (st.prunedDay !== day) {
      st.prunedDay = day;
      await query(`delete from chat.messages where at < now() - interval '${KEEP_DAYS} days'`);
    }
  } catch {
    /* the log is a help, never a reason for an answer to fail */
  }
}

/** Questions asked in the app since midnight in India, by everyone; null when the log can't be read. */
export async function askedToday(): Promise<number | null> {
  try {
    if (!(await ready())) return null;
    const r = await query<{ n: number }>("select count(*)::int as n from chat.messages where at >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'");
    return r[0]?.n ?? null;
  } catch {
    return null;
  }
}

export async function logFeedback(id: string, value: "up" | "down"): Promise<boolean> {
  try {
    if (!(await ready())) return false;
    const r = await query<{ id: string }>("update chat.messages set feedback = $2, feedback_at = now() where id = $1 returning id", [id, value]);
    return r.length > 0;
  } catch {
    return false;
  }
}
