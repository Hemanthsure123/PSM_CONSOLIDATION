/**
 * "Ask the pool" — which results deserve a chart, decided by the SHAPE of the data, never by a model: a chart can only
 * show numbers that came from the database. One group column + a count, with at least 3 groups:
 *  - months or dates → a line over time (oldest first);
 *  - anything else → horizontal bars (interview rounds in their real order, other groups largest first).
 * Everything else (lists of people, single numbers, two-way splits) reads better as text or a table. Pure (selftested).
 */
import type { EvidenceBlock } from "./evidence";
import { stageOrder } from "./semantic-model";
import { plainLabel } from "./words";

export interface ChartSpec {
  kind: "bar" | "line";
  title: string;
  /** What the numbers count ("rejections"). */
  unit: string;
  points: Array<{ label: string; value: number }>;
  /** The sum, when every group is drawn (bars show their share of it). */
  whole?: number;
  /** Said under the chart when not everything is drawn. */
  note?: string;
}

const MAX_BARS = 8;
const MAX_POINTS = 31;

const isNum = (v: unknown) => typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v));
const TIME = /(_month|_on|^month|_date|^day)$/;

export function chartFor(b: Pick<EvidenceBlock, "columns" | "rows" | "title" | "truncated" | "error">): ChartSpec | undefined {
  if (b.error || b.rows.length < 3 || b.rows.length > 120) return undefined;
  if (b.columns.includes("uid") || b.columns.includes("name")) return undefined;
  // years and round numbers are groups, not amounts
  const group = b.columns.filter((c) => /^(yog|round|crp_year|id_year)$/.test(c) || b.rows.some((r) => r[c] !== null && !isNum(r[c])));
  if (group.length !== 1) return undefined;
  const g = group[0];
  const measures = b.columns.filter((c) => c !== g && !/pct|percent|rate|avg|average|median|min|max/.test(c) && b.rows.every((r) => r[c] === null || isNum(r[c])));
  if (!measures.length) return undefined;
  // the last plain count is what the query is about ("shares_sent, resume_rejections" → resume_rejections); the people
  // counts that come along with interviews ("different_people_…") are for the words, not the picture
  const main = measures.filter((c) => !/^different_people|(?:^|_)(?:people|applicants|persons|candidates)(?:_|$)/.test(c));
  const y = (main.length ? main : measures)[(main.length || measures.length) - 1];
  const all = b.rows.map((r) => ({ raw: String(r[g] ?? ""), label: plainLabel(r[g], g), value: Number(r[y] ?? 0) })).filter((p) => Number.isFinite(p.value));
  const recorded = all.filter((p) => p.raw);
  // a chart of ones and twos says less than the sentence above it
  if (recorded.filter((p) => p.value > 0).length < 3 || !recorded.some((p) => p.value >= 3)) return undefined;
  const title = b.title.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const said = y.replace(/_/g, " ");
  const known = title.toLowerCase();
  const unit = /^(n|count|total|value)$/.test(said) || said.split(" ").every((w) => w.length < 4 || known.includes(w)) ? "" : said;
  if (TIME.test(g) && recorded.every((p) => /^\d{4}-\d{2}/.test(p.raw))) {
    const pts = recorded.sort((a, c) => a.raw.localeCompare(c.raw)).slice(-MAX_POINTS);
    // the running month is always low: say so, or the line reads as a collapse
    const now = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7);
    const note = pts[pts.length - 1].raw === now ? `${pts[pts.length - 1].label} is not over yet.` : undefined;
    return { kind: "line", title, unit, points: pts.map(({ label, value }) => ({ label, value })), note };
  }
  const drawn = recorded.filter((p) => p.value > 0);
  const staged = drawn.every((p) => stageOrder(p.raw) < 99);
  const sorted = drawn.sort((a, c) => (staged ? stageOrder(a.raw) - stageOrder(c.raw) : c.value - a.value));
  const shown = staged ? sorted : sorted.slice(0, MAX_BARS);
  const notes: string[] = [];
  if (shown.length < sorted.length || b.truncated) notes.push(`Top ${shown.length}${b.truncated ? "" : ` of ${sorted.length}`}`);
  const blank = all.find((p) => !p.raw);
  if (blank?.value) notes.push(`${blank.value} not recorded`);
  const whole = notes.length ? undefined : shown.reduce((n, p) => n + p.value, 0);
  return { kind: "bar", title, unit, whole, points: shown.map(({ label, value }) => ({ label, value })), note: notes.join(" · ") || undefined };
}
