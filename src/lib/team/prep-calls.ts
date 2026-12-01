import "server-only";
import { query } from "@/lib/db/client";

/**
 * A prep's call time (PSM 1.15.0): the real lengths of its finished phone recordings and Google
 * Meets. A prep whose calls add up to less than 10 minutes is flagged ("Less than 10 minutes")
 * wherever the app shows it, and its mentor gets a push.
 */

export const SHORT_PREP_SEC = 600;

export interface PrepCallTotal {
  count: number;
  totalSec: number;
  /** Calls were made and they add up to less than 10 minutes. */
  short: boolean;
}

export const isShortPrep = (count: number, totalSec: number) => count > 0 && totalSec < SHORT_PREP_SEC;

/** Finished calls per prep key (phone recordings and Meets; a guidance Meet counts for each of its preps). */
export async function prepCallTotals(keys: string[]): Promise<Map<string, PrepCallTotal>> {
  const wanted = [...new Set(keys.filter((k) => /^[0-9a-f]{24}$/.test(k)))];
  const out = new Map<string, PrepCallTotal>();
  if (!wanted.length) return out;
  const rows = await query<{ key: string; n: string; secs: string | null }>(
    `select key, count(*)::text as n, sum(secs)::text as secs from (
       select prep_key as key, duration_sec as secs from app.call_recordings where status = 'ready' and prep_key = any($1::text[])
       union all
       select ks.k as key, m.duration_sec from app.meetings m
         cross join lateral (select distinct k from unnest(array_append(coalesce(m.prep_keys, '{}'::text[]), m.prep_key)) as k) ks
        where m.artifacts_status = 'ready' and m.duration_sec is not null and ks.k = any($1::text[])
     ) calls group by key`,
    [wanted],
  );
  for (const r of rows) {
    const count = Number(r.n) || 0;
    const totalSec = Number(r.secs) || 0;
    out.set(r.key, { count, totalSec, short: isShortPrep(count, totalSec) });
  }
  return out;
}
