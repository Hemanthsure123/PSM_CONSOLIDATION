/**
 * Domain shortlisting, stage 2 — comparing the pool with itself (pure and client-safe; tested in
 * scripts/domain-compare-selftest.ts).
 *
 * Why (audit of three past runs, 17 Dec 2026): every résumé was judged alone, so the scores piled up at the
 * top — 206 of 336 people had 95 or more in one run, all twenty picks of another had exactly 95 — and small bonus points
 * decided who was sent. Fallback models also score on their own scales. 28 of 80 strong people were cut that way.
 *
 * So every contender is read again NEXT TO others, with one brief and one scale:
 *  - everyone with a readable résumé takes part, whatever the first reading said: a strong Cloud engineer had a first
 *    fit of 18 (16 Dec 2026). Only text aimed at AI screeners keeps someone out;
 *  - groups of GROUP_SIZE are dealt so that each holds a mix of likely strong and weaker people;
 *  - everyone is read in a second, different group unless the first reading AND the first group both found them far from
 *    the role; a person whose two readings disagree is read a third time;
 *  - the strongest are then read against their neighbours in the order (the final round): among ten people who are all
 *    strong, only a direct comparison says who goes first. It matters more now that no count cuts the list;
 *  - a group read by a harsher or milder model is shifted back (its readings against the same people's other ones).
 * The result is one number per person and a band (STRONG / GOOD / POSSIBLE). Nothing is cut at a count: as many people
 * are shortlisted as are good enough.
 */

/** Under this first fit, a person is read in a second group only when the first group found them possible. */
export const LIKELY_FIT = 40;
export const SECOND_GROUP_FROM = 45;
export const GROUP_SIZE = 8;
/** Readings apart by this much (after the shift) get a third one. */
export const RECHECK_SPREAD = 12;
/** Bands on the compared score; the judge's instruction names the same numbers. */
export const STRONG_FROM = 75;
export const GOOD_FROM = 62;
/** Characters of a person's work (experience, projects, achievements) the comparison reads. */
export const DIGEST_MAX = 4_000;

export type Band = "strong" | "good" | "possible";
export const BAND_LABEL: Record<Band, string> = { strong: "Strong", good: "Good", possible: "Possible" };

/** What the comparison gave one person. */
export interface ComparedScore {
  /** 0-100, on one scale for the whole pool. */
  score: number;
  /** How many groups the person was read in. */
  readings: number;
  /** Highest minus lowest reading after the shift (0 with one reading). */
  spread: number;
  /** The strongest evidence, one sentence. */
  why: string;
  /** The main gap, one sentence. */
  gap: string;
  /** "provider/model" of the readings, most used first. */
  scoredBy: string;
}

export interface Reading {
  id: string;
  /** Which group gave it. */
  group: string;
  score: number;
  why: string;
  gap: string;
  scoredBy: string;
}

interface Contender {
  id: string;
  domainScore: number;
  injection?: boolean;
  digest?: string;
}

/** Who is compared: everyone whose work could be read. */
export function isContender(c: Contender): boolean {
  return !c.injection && Boolean(c.digest?.trim());
}

/** A résumé's work as the comparison reads it: one line per point, long points and the total cut. */
export function digestOf(workText: string): string {
  const lines = (workText ?? "")
    // Contact details are no evidence and never go to the comparison.
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, " ")
    .replace(/(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/\+?\d[\d\s-]{8,}\d/g, " ")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 1);
  const joined: string[] = [];
  for (const l of lines) {
    // PDF text breaks one point over several lines: join a continuation to its point.
    const starts = /^[•▪●◦■–—*·-]|^\d+[.)]\s/.test(l) || joined.length === 0;
    const prev = joined[joined.length - 1] ?? "";
    if (!starts && prev && /[a-z,;(&/-]$/.test(prev) && /^[a-z0-9(]/.test(l)) joined[joined.length - 1] = `${prev} ${l}`;
    else joined.push(l);
  }
  const total = joined.reduce((n, l) => n + l.length + 1, 0);
  if (total <= DIGEST_MAX) return joined.join("\n");
  // Too long: one cap for every line, as high as fits. Short lines stay whole, long ones give up the rest, and the last
  // project never disappears because the first ones were long.
  let low = 1;
  let high = DIGEST_MAX;
  while (low < high) {
    const cap = Math.ceil((low + high) / 2);
    if (joined.reduce((n, l) => n + Math.min(l.length, cap) + 1, 0) <= DIGEST_MAX) low = cap;
    else high = cap - 1;
  }
  return joined.map((l) => l.slice(0, low).trimEnd()).join("\n").slice(0, DIGEST_MAX);
}

/** A small, repeatable shuffle (same ids and seed → same order). */
function seeded(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

/**
 * Deal people (strongest first) into groups like cards, so every group holds a mix; within a level the order is shuffled
 * by `round`, which gives each round different company. Everyone is in exactly one group.
 */
export function dealGroups(idsBestFirst: readonly string[], round: number, size = GROUP_SIZE): string[][] {
  const n = idsBestFirst.length;
  if (!n) return [];
  const count = Math.max(1, Math.ceil(n / size));
  const groups: string[][] = Array.from({ length: count }, () => []);
  const rand = seeded(round * 7919 + n);
  for (let at = 0; at < n; at += count) {
    const level = idsBestFirst.slice(at, at + count);
    const seats = groups.map((_, i) => i);
    for (let i = seats.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [seats[i], seats[j]] = [seats[j], seats[i]];
    }
    // The last level is short: it goes to the smallest groups.
    if (level.length < count) seats.sort((a, b) => groups[a].length - groups[b].length);
    level.forEach((id, i) => groups[seats[i]].push(id));
  }
  // Nobody should always be read first.
  for (const g of groups) for (let i = g.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [g[i], g[j]] = [g[j], g[i]];
  }
  return groups;
}

const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);

/**
 * Readings → one score per person. A reading = the person's level + how mild the model is + how mild that group's reading
 * was; all three are solved by turns. The group's part is pulled towards zero (PRIOR) so a small group of truly strong
 * people isn't marked down for it.
 *
 * The zero is the main model's scale (Gemini, which the bands were set on), not the average of whoever answered: on a day
 * the free Gemini quota ran out, a stricter backup model did two thirds of the readings and the same pool's shortlist
 * shrank from 46 people to 25.
 */
const PRIOR = 4;
const MAIN_PROVIDER = "gemini/";
/**
 * How far a backup model sits from the main one, used only when the main model read nobody (its readings can't show it
 * then). Measured 2026-12-17 on one pool of 87 read by both: same order (r 0.9), 12 points lower. Set a little under that.
 */
const typicalMildness = (model: string) => (model.startsWith("openai/") ? -10 : 0);
/** Readings a model needs on people who were read more than once, before its mildness is trusted in full. */
const ANCHOR_MIN = 8;
export function settle(readings: readonly Reading[]): Map<string, ComparedScore> {
  const byId = new Map<string, Reading[]>();
  const byGroup = new Map<string, Reading[]>();
  for (const r of readings) {
    (byId.get(r.id) ?? byId.set(r.id, []).get(r.id)!).push(r);
    (byGroup.get(r.group) ?? byGroup.set(r.group, []).get(r.group)!).push(r);
  }
  const byModel = new Map<string, Reading[]>();
  for (const r of readings) (byModel.get(r.scoredBy) ?? byModel.set(r.scoredBy, []).get(r.scoredBy)!).push(r);
  const shift = new Map<string, number>([...byGroup.keys()].map((g) => [g, 0]));
  const mild = new Map<string, number>([...byModel.keys()].map((m) => [m, 0]));
  const off = (r: Reading) => shift.get(r.group)! + mild.get(r.scoredBy)!;
  const linkedOf = (rs: readonly Reading[]) => rs.filter((r) => byId.get(r.id)!.length > 1);
  const anchor = [...byModel.entries()].filter(([m, rs]) => m.startsWith(MAIN_PROVIDER) && linkedOf(rs).length >= ANCHOR_MIN);
  const level = new Map<string, number>();
  for (let turn = 0; turn < 200; turn++) {
    for (const [id, rs] of byId) level.set(id, mean(rs.map((r) => r.score - off(r))));
    if (byModel.size > 1 || !anchor.length) {
      for (const [m, rs] of byModel) {
        const linked = linkedOf(rs);
        mild.set(m, linked.length ? linked.reduce((n, r) => n + r.score - shift.get(r.group)! - level.get(r.id)!, 0) / (linked.length >= ANCHOR_MIN ? linked.length : linked.length + PRIOR) : 0);
      }
      const base = anchor.length ? anchor : [...byModel.entries()];
      const weight = base.reduce((n, [, rs]) => n + rs.length, 0);
      const zero = base.reduce((n, [m, rs]) => n + (mild.get(m)! - typicalMildness(m)) * rs.length, 0) / Math.max(1, weight);
      for (const m of mild.keys()) mild.set(m, mild.get(m)! - zero);
    }
    for (const [g, rs] of byGroup) {
      // Only people read elsewhere too can say whether this group was mild.
      const linked = linkedOf(rs);
      shift.set(g, linked.length ? linked.reduce((n, r) => n + r.score - mild.get(r.scoredBy)! - level.get(r.id)!, 0) / (linked.length + PRIOR) : 0);
    }
    const centre = mean([...shift.values()]);
    for (const g of shift.keys()) shift.set(g, shift.get(g)! - centre);
  }
  const out = new Map<string, ComparedScore>();
  for (const [id, rs] of byId) {
    const adjusted = rs.map((r) => ({ r, v: r.score - off(r) })).sort((a, b) => a.v - b.v);
    // Three or more: a reading far from the middle one is a careless one, so it can't sink (or lift) anyone.
    const middle = adjusted[Math.floor(adjusted.length / 2)].v;
    const v = mean((adjusted.length >= 3 ? adjusted.filter((a) => Math.abs(a.v - middle) < RECHECK_SPREAD) : adjusted).map((a) => a.v));
    const score = Math.max(0, Math.min(100, Math.round(v * 10) / 10));
    const closest = [...adjusted].sort((a, b) => Math.abs(a.v - v) - Math.abs(b.v - v))[0].r;
    const models = new Map<string, number>();
    for (const r of rs) models.set(r.scoredBy, (models.get(r.scoredBy) ?? 0) + 1);
    out.set(id, {
      score,
      readings: rs.length,
      spread: Math.round((adjusted[adjusted.length - 1].v - adjusted[0].v) * 10) / 10,
      why: closest.why,
      gap: closest.gap,
      scoredBy: [...models.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m).join(", "),
    });
  }
  return out;
}

/** Who needs a third reading: the two disagree, or the person sits right at a band's edge with any disagreement. */
export function needsThird(scores: ReadonlyMap<string, ComparedScore>): string[] {
  return [...scores.entries()]
    .filter(([, s]) => s.readings === 2 && (s.spread >= RECHECK_SPREAD || (s.spread >= 5 && Math.abs(s.score - GOOD_FROM) <= 3)))
    .sort((a, b) => b[1].score - a[1].score)
    .map(([id]) => id);
}

/**
 * The final round: the strong people in order, cut into groups of neighbours.
 */
export function finalGroups(scores: ReadonlyMap<string, ComparedScore>, size = GROUP_SIZE): string[][] {
  const strong = [...scores.entries()].filter(([, s]) => s.score >= STRONG_FROM).sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0])).map(([id]) => id);
  if (strong.length < 4) return [];
  const count = Math.ceil(strong.length / size);
  return Array.from({ length: count }, (_, i) => strong.slice(Math.round((i * strong.length) / count), Math.round(((i + 1) * strong.length) / count)));
}

export const bandOf = (score: number): Band => (score >= STRONG_FROM ? "strong" : score >= GOOD_FROM ? "good" : "possible");

// ── The whole stage ─────────────────────────────────────────────────────────

export interface GroupAsk {
  /** Stable name of the group ("r1-3"). */
  group: string;
  people: { id: string; digest: string }[];
}
export type GroupAnswer = { ok: true; readings: Reading[] } | { ok: false; error: string };

export interface CompareOptions {
  /** Read one group (a model call). Failures are retried here, then the group is split in half once. */
  ask: (g: GroupAsk) => Promise<GroupAnswer>;
  concurrency?: number;
  stopped?: () => boolean;
  onProgress?: (done: number, total: number) => void;
  /** Wait between tries (ms); tests pass 0. */
  retryMs?: number;
}

export interface CompareResult {
  scores: Map<string, ComparedScore>;
  /** People no model answered for. */
  unread: string[];
  /** Every single reading, as given (the evals keep them). */
  readings: Reading[];
}

/** Compare the pool. Never throws. */
export async function comparePool(people: readonly Contender[], o: CompareOptions): Promise<CompareResult> {
  const pool = people.filter(isContender);
  const digest = new Map(pool.map((c) => [c.id, c.digest!]));
  const readings: Reading[] = [];
  let done = 0;
  let total = Math.ceil(pool.length / GROUP_SIZE) * 2;
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const readGroup = async (group: string, ids: string[], split = true): Promise<void> => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (o.stopped?.()) return;
      const res = await o.ask({ group, people: ids.map((id) => ({ id, digest: digest.get(id)! })) }).catch((e): GroupAnswer => ({ ok: false, error: String(e) }));
      if (res.ok) {
        const wanted = new Set(ids);
        const got = res.readings.filter((r) => wanted.delete(r.id));
        readings.push(...got);
        // A model that skipped people: they are read on their own, never forgotten.
        if (wanted.size && split) await readGroup(`${group}x`, [...wanted], false);
        return;
      }
      if (attempt < 3) await pause((o.retryMs ?? 15_000) * attempt);
    }
    if (split && ids.length > 2) {
      const half = Math.ceil(ids.length / 2);
      await readGroup(`${group}a`, ids.slice(0, half), false);
      await readGroup(`${group}b`, ids.slice(half), false);
    }
  };
  const readAll = async (round: number, groups: string[][]) => {
    let next = 0;
    const worker = async () => {
      while (next < groups.length && !o.stopped?.()) {
        const i = next++;
        await readGroup(`r${round}-${i + 1}`, groups[i]);
        o.onProgress?.(++done, total);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 3, 8)) }, worker));
  };

  if (!pool.length) return { scores: new Map(), unread: [], readings };
  const byFit = [...pool].sort((a, b) => b.domainScore - a.domainScore || a.id.localeCompare(b.id)).map((c) => c.id);
  await readAll(1, dealGroups(byFit, 1));
  // Round 2 is dealt by what round 1 found, so the groups stay mixed even when the first fits were all alike.
  const first = settle(readings);
  const order = [...byFit].sort((a, b) => (first.get(b)?.score ?? 0) - (first.get(a)?.score ?? 0));
  const likely = new Set(pool.filter((c) => c.domainScore >= LIKELY_FIT).map((c) => c.id));
  const again = order.filter((id) => likely.has(id) || !first.has(id) || first.get(id)!.score >= SECOND_GROUP_FROM);
  if (again.length > 1) {
    const groups = dealGroups(again, 2);
    total = done + groups.length;
    await readAll(2, groups);
  }
  const third = needsThird(settle(readings));
  if (third.length) {
    // With company on both sides of them, or three people alone would set their own scale.
    const settled = settle(readings);
    const others = order.filter((id) => !third.includes(id) && settled.has(id));
    const fill = Math.max(0, Math.ceil(third.length / 5) * GROUP_SIZE - third.length);
    const step = Math.max(1, Math.floor(others.length / Math.max(1, fill)));
    const company = others.filter((_, i) => i % step === 0).slice(0, fill);
    const mixed = [...third, ...company].sort((a, b) => settled.get(b)!.score - settled.get(a)!.score);
    const groups = dealGroups(mixed, 3);
    total += groups.length;
    await readAll(3, groups);
  }
  const finals = finalGroups(settle(readings));
  if (finals.length) {
    total += finals.length;
    await readAll(4, finals);
  }
  const scores = settle(readings);
  return { scores, unread: byFit.filter((id) => !scores.has(id)), readings };
}
