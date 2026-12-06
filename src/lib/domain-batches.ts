import { detectDomainColumns } from "@/lib/domain-columns";
import { personKeys } from "@/lib/past-interviews-text";

/**
 * Domain Shortlisting — learning from earlier batches (pure, client-safe; tested in
 * scripts/domain-batches-selftest.ts).
 *
 * When batch 2, 3, … of a requirement is screened, the company has already answered on the earlier
 * batches. Their tabs (in the company sheet) list everyone we sent, with the company's decision per
 * round. From them:
 *  - each person is classified: passed the company's resume screening (whatever happened in the
 *    interviews after), rejected at screening, or no decision yet;
 *  - the resumes of both groups are compared on checkable signals (a domain internship, the required
 *    technologies named in projects, a live project, GitHub, coding profiles, …) — counted by the
 *    program, never guessed (learningSignals);
 *  - a model reads both groups and the company's own feedback and names what the company seems to
 *    want (src/lib/domain-batch-learn.ts); the team reviews the combined lessons before they are used;
 *  - everyone already sent is known, so a later batch never re-sends them unknowingly.
 */

export type Screening = "passed" | "rejected" | "pending" | "unknown";

/** How one cell of a company decision column reads. */
export type CellDecision = "advanced" | "rejected" | "pending" | "unknown";

const REJECTED =
  /\b(reject(ed)?|not\s+(selected|shortlisted|short\s*listed|qualified|cleared|suitable|a\s+fit|fit|interested|proceeding|moving)|declined|drop(ped)?|no[\s-]?show|not\s+attended|did\s*n[o']?t\s+attend|absent|fail(ed)?|unsuccessful|on\s*hold\s*-?\s*rejected)\b|^\s*no\s*$/i;
const PENDING =
  /\b(pending|yet\s+to|waiting|awaiting|in\s+progress|in\s+process|on\s*hold|hold|scheduled|to\s+be\s+scheduled|tbd|under\s+review|received|sent|shared|submitted|completed\s*&?\s*waiting|result\s+awaited)\b/i;
const ADVANCED =
  /\b(selected|shortlisted|short\s*listed|cleared|qualified|passed|pass|moved|proceed(ed|ing)?|next\s+round|offer(ed)?|hired|joined|accepted|go\s*ahead)\b|^\s*yes\s*$/i;

/** One cell of a decision column. "Completed & Waiting for Results" is pending, "Selected" advanced. */
export function classifyCell(value: string): CellDecision {
  const v = String(value ?? "").trim();
  if (!v || v === "-" || /^n\/?a$/i.test(v)) return "unknown";
  if (REJECTED.test(v)) return "rejected";
  // "Interview scheduled" means the resume was accepted; "Assessment sent" doesn't say yet.
  if (/\b(interview|tr\s*-?\s*\d*|round)\b[^.]{0,30}\bscheduled\b|\bscheduled\b[^.]{0,30}\b(interview|tr\s*-?\s*\d*|round)\b/i.test(v)) return "advanced";
  if (/completed\s*&?\s*waiting|waiting\s+for\s+(the\s+)?results?/i.test(v)) return "pending";
  if (ADVANCED.test(v)) return "advanced";
  if (PENDING.test(v)) return "pending";
  return "unknown";
}

/** Headers that hold the company's decisions, in sheet order. */
const DECISION_HEADER = /status|result|decision|screening|shortlist|round|\btr\s*-?\s*\d|\bmr\b|\bhr\b|interview|outcome|selected|drive|assessment|assignment|offer/i;
/** …but not links, people, dates, our own columns or free text. */
const NOT_DECISION =
  /link|url|record|report|panel|date|time|linkedin|mail|phone|mobile|name|college|resume|cv\b|feedback|remark|comment|reason|note|mentor|ise\b|internal|our\s|product|track|score|marks|percent|cgpa|ctc|package|location|^stage$|id$|^s\.?\s*no/i;
const FEEDBACK_HEADER = /feedback|remark|comment|reason|note/i;
const NOT_FEEDBACK = /internal|mentor|ise\b|our\s/i;

export interface BatchColumns {
  nameColumn: string;
  phoneColumn: string;
  idColumn: string;
  resumeColumn: string;
  /** The company's decision columns, in sheet order (screening first, interviews after). */
  decisionColumns: string[];
  /** The company's feedback / remarks column ("" = none). */
  feedbackColumn: string;
}

export function detectBatchColumns(headers: string[]): BatchColumns {
  const base = detectDomainColumns(headers);
  const clean = headers.map((h) => String(h ?? "").trim());
  return {
    nameColumn: base.nameColumn,
    phoneColumn: base.phoneColumn,
    idColumn: base.idColumn,
    resumeColumn: base.resumeColumn,
    decisionColumns: clean.filter((h) => h && DECISION_HEADER.test(h) && !NOT_DECISION.test(h)),
    feedbackColumn: clean.find((h) => h && FEEDBACK_HEADER.test(h) && !NOT_FEEDBACK.test(h)) ?? "",
  };
}

export interface BatchPerson {
  /** The batch tab it came from. */
  batch: string;
  name: string;
  phone: string;
  userId: string;
  resumeUrl: string;
  /** Did the company take the resume forward? */
  screening: Screening;
  /** The furthest decision, e.g. "TR Round 1: Rejected" ("" = none). */
  furthest: string;
  /** Passed screening, then rejected in an interview round (the resume was fine; the interview wasn't). */
  rejectedInInterview: boolean;
  feedback: string;
}

/**
 * One row's company decisions → where the person stands. Columns are read in sheet order: an
 * advance anywhere means the resume passed screening; a rejection before any advance means it
 * didn't; a rejection after an advance is an interview rejection.
 */
export function readDecisions(cells: { column: string; value: string }[]): Pick<BatchPerson, "screening" | "furthest" | "rejectedInInterview"> {
  let advanced = false;
  let rejectedFirst = false;
  let rejectedLater = false;
  let pending = false;
  let furthest = "";
  for (const { column, value } of cells) {
    const d = classifyCell(value);
    if (d === "unknown") continue;
    furthest = `${column.trim()}: ${String(value).trim()}`;
    if (d === "advanced") advanced = true;
    else if (d === "rejected") {
      if (advanced) rejectedLater = true;
      else rejectedFirst = true;
      break; // nothing after a rejection is a decision on this person
    } else pending = true;
  }
  const screening: Screening = advanced ? "passed" : rejectedFirst ? "rejected" : pending ? "pending" : "unknown";
  return { screening, furthest, rejectedInInterview: advanced && rejectedLater };
}

/** A batch tab's rows → people (rows with no name and no phone are skipped). */
export function batchPeople(batch: string, rows: Record<string, string>[], cols: BatchColumns): BatchPerson[] {
  const out: BatchPerson[] = [];
  for (const r of rows) {
    const get = (c: string) => (c ? String(r[c] ?? "").trim() : "");
    const name = get(cols.nameColumn);
    const phone = get(cols.phoneColumn);
    if (!name && !phone) continue;
    const decided = readDecisions(cols.decisionColumns.map((column) => ({ column, value: get(column) })));
    out.push({
      batch,
      name,
      phone,
      userId: get(cols.idColumn),
      resumeUrl: /^https?:\/\//i.test(get(cols.resumeColumn)) ? get(cols.resumeColumn) : "",
      ...decided,
      feedback: get(cols.feedbackColumn).slice(0, 400),
    });
  }
  return out;
}

export interface BatchCounts {
  sent: number;
  passed: number;
  rejected: number;
  pending: number;
  unknown: number;
  rejectedInInterview: number;
}

export function batchCounts(people: BatchPerson[]): BatchCounts {
  const c: BatchCounts = { sent: people.length, passed: 0, rejected: 0, pending: 0, unknown: 0, rejectedInInterview: 0 };
  for (const p of people) {
    c[p.screening] += 1;
    if (p.rejectedInInterview) c.rejectedInInterview += 1;
  }
  return c;
}

const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z]+/g, " ").trim();

/** Everyone sent in the earlier batches, by phone / user id / name — to spot a re-send. */
export function sentIndex(people: BatchPerson[]): Map<string, BatchPerson> {
  const index = new Map<string, BatchPerson>();
  for (const p of people) {
    for (const k of personKeys(p.phone, p.userId)) if (!index.has(k)) index.set(k, p);
    const n = nameKey(p.name);
    if (n.split(" ").length >= 2 && !index.has(`n:${n}`)) index.set(`n:${n}`, p);
  }
  return index;
}

/** The earlier-batch entry for a candidate of this run (phone, then user id, then full name), or null. */
export function sentBefore(index: Map<string, BatchPerson>, row: { phone?: string; userId?: string; name: string }): BatchPerson | null {
  for (const k of personKeys(row.phone, row.userId)) {
    const hit = index.get(k);
    if (hit) return hit;
  }
  const n = nameKey(row.name);
  return n.split(" ").length >= 2 ? (index.get(`n:${n}`) ?? null) : null;
}

const SCREENING_LABEL: Record<Screening, string> = {
  passed: "company took the resume forward",
  rejected: "company rejected the resume",
  pending: "no company decision yet",
  unknown: "no company decision recorded",
};

/** "Batch 1 — company rejected the resume (Screening Round: Rejected)". */
export function sentLabel(p: BatchPerson): string {
  return `${p.batch} — ${SCREENING_LABEL[p.screening]}${p.furthest ? ` (${p.furthest})` : ""}`;
}

// ── Checkable signals ───────────────────────────────────────────────────────

export interface SignalCount {
  signal: string;
  passed: number;
  passedOf: number;
  rejected: number;
  rejectedOf: number;
}

const SIGNALS: [string, RegExp][] = [
  ["An internship", /\b(intern(ship)?|trainee)\b/i],
  ["A live / deployed project link", /\b(vercel\.app|netlify\.app|onrender\.com|herokuapp\.com|github\.io|streamlit\.app|huggingface\.co\/spaces|play\.google\.com|apps\.apple\.com|deployed|live demo|live link)\b/i],
  ["A GitHub link", /github\.com\/[a-z0-9-]+/i],
  ["A coding profile (LeetCode / Codeforces / CodeChef)", /(leetcode\.com|codeforces\.com|codechef\.com)\//i],
  ["Quantified results (%, x faster, users)", /\b\d+(\.\d+)?\s*%|\b\d+x\b|\b\d{2,}[,\d]*\+?\s*(users|customers|requests|downloads|students)\b/i],
  ["A hackathon or competition result", /\b(hackathon|winner|finalist|runner[- ]?up|1st|first place|rank(ed)?\s*\d|top\s*\d+%?)\b/i],
  ["Open-source contributions", /\b(open[- ]source|gsoc|hacktoberfest|merged (pr|pull request)s?|contributor)\b/i],
  ["Research / publications", /\b(published|publication|ieee|springer|arxiv|journal|conference paper)\b/i],
];

/**
 * Checkable signals in the two groups' resume evidence: the fixed list above, then each technology
 * of the requirement (named in projects / experience, not only in a skills list — the texts passed
 * in are evidence text). Counts are exact; nothing is inferred.
 */
export function learningSignals(
  passed: string[],
  rejected: string[],
  techs: string[],
  /** How a technology is found in a text (the server passes the GitHub matcher's aliases); default: the name as a word. */
  named: (tech: string, text: string) => boolean = nameAsWord,
): SignalCount[] {
  const count = (texts: string[], test: (t: string) => boolean) => texts.filter(test).length;
  const out: SignalCount[] = SIGNALS.map(([signal, re]) => ({
    signal,
    passed: count(passed, (t) => re.test(t)),
    passedOf: passed.length,
    rejected: count(rejected, (t) => re.test(t)),
    rejectedOf: rejected.length,
  }));
  for (const tech of techs.slice(0, 20)) {
    out.push({
      signal: `${tech} in projects / experience`,
      passed: count(passed, (t) => named(tech, t)),
      passedOf: passed.length,
      rejected: count(rejected, (t) => named(tech, t)),
      rejectedOf: rejected.length,
    });
  }
  return out;
}

function nameAsWord(tech: string, text: string): boolean {
  const escaped = tech.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(text);
}

const share = (n: number, of: number) => (of ? n / of : 0);

/** The signals that separate the groups (≥ 25 points apart, seen in at least 2 resumes), strongest first. */
export function separatingSignals(signals: SignalCount[]): (SignalCount & { lift: number })[] {
  return signals
    .map((s) => ({ ...s, lift: share(s.passed, s.passedOf) - share(s.rejected, s.rejectedOf) }))
    .filter((s) => s.passedOf > 0 && s.rejectedOf > 0 && Math.abs(s.lift) >= 0.25 && s.passed + s.rejected >= 2)
    .sort((a, b) => Math.abs(b.lift) - Math.abs(a.lift));
}

export interface ModelLessons {
  mustHave: string[];
  preferred: string[];
  redFlags: string[];
  summary: string;
}

export const LESSONS_MAX = 2_500;

/**
 * The lessons the screening reads ("What this company decided on earlier batches"): counts, the
 * separating signals (program-counted), the company's own feedback, then the model's reading. The
 * team can edit it before a run.
 */
export function composeLessons(input: {
  batches: string[];
  counts: BatchCounts;
  separating: (SignalCount & { lift: number })[];
  feedback: string[];
  model: ModelLessons | null;
}): string {
  const { counts } = input;
  const lines: string[] = [];
  lines.push(
    `Earlier batches (${input.batches.join(", ")}): ${counts.sent} sent — the company took ${counts.passed} forward at resume screening and rejected ${counts.rejected}` +
      `${counts.pending + counts.unknown ? `; ${counts.pending + counts.unknown} have no decision yet` : ""}` +
      `${counts.rejectedInInterview ? `; ${counts.rejectedInInterview} of those taken forward were later rejected in an interview` : ""}.`,
  );
  if (input.separating.length) {
    lines.push("Counted in the resumes (taken forward vs rejected):");
    for (const s of input.separating.slice(0, 8)) {
      lines.push(`- ${s.signal}: ${s.passed}/${s.passedOf} taken forward vs ${s.rejected}/${s.rejectedOf} rejected${s.lift < 0 ? " (more common among the rejected)" : ""}`);
    }
  }
  const feedback = [...new Set(input.feedback.map((f) => f.replace(/\s+/g, " ").trim()).filter((f) => f.length > 3))].slice(0, 6);
  if (feedback.length) {
    lines.push("The company's own feedback:");
    for (const f of feedback) lines.push(`- "${f.slice(0, 200)}"`);
  }
  const m = input.model;
  if (m) {
    if (m.mustHave.length) lines.push(`Every profile it took forward showed: ${m.mustHave.join("; ")}.`);
    if (m.preferred.length) lines.push(`It preferred: ${m.preferred.join("; ")}.`);
    if (m.redFlags.length) lines.push(`It rejected profiles with: ${m.redFlags.join("; ")}.`);
    if (m.summary) lines.push(m.summary);
  }
  let text = lines.join("\n");
  if (text.length > LESSONS_MAX) text = `${text.slice(0, LESSONS_MAX - 1)}…`;
  return text;
}
