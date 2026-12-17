import type { CandidateCheckpoint } from "@/lib/automation/store";

/**
 * The same person in two rows (pure; tested in scripts/no-silent-loss-selftest.ts). Only the first row used to be read:
 * when its file was missing, old or the weaker one, the person was judged on it or lost. Every different résumé is read
 * now, and the person keeps the best one.
 */

type Row = Pick<CandidateCheckpoint, "key" | "ord" | "state" | "candidate">;

/** How good a row's result is: the side-by-side score, else the first reading; a row that couldn't be read is last. */
const worth = (c: Row): [number, number] =>
  c.state !== "screened" || !c.candidate ? [c.state === "invalid" ? 0 : 1, 0] : c.candidate.compared ? [3, c.candidate.compared.score] : [2, c.candidate.domainScore];

/** Rows to fold into a better row of the same person: [row, the row that stays]. */
export function foldSamePerson<T extends Row>(rows: readonly T[], identity: (r: T) => string): { drop: T; keep: T }[] {
  const people = new Map<string, T[]>();
  for (const r of rows) {
    if (r.state === "duplicate") continue;
    const id = identity(r);
    (people.get(id) ?? people.set(id, []).get(id)!).push(r);
  }
  return [...people.values()].flatMap((own) => {
    if (own.length < 2) return [];
    const [keep, ...rest] = [...own].sort((a, b) => {
      const [x, y] = [worth(a), worth(b)];
      return y[0] - x[0] || y[1] - x[1] || a.ord - b.ord;
    });
    return rest.map((drop) => ({ drop, keep }));
  });
}
