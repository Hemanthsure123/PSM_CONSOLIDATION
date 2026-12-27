/**
 * "Ask the pool" — the facts an answer must not leave out, worked out from the data by code.
 *
 * A writer model, above all a small free one, can be right and still skip the one line that matters: the person whose interview
 * is today, that someone was hired in the end, how many results are still due (2026-12-14). Each fact here is told to the
 * writer, and added to the answer by the engine when the writer left it out anyway. Pure (selftested).
 */
import { isGroups, rateOf, overviewLead, overviewOf, safeLead, type EvidenceBlock } from "./evidence";
import { normalize } from "./resolver";
import { plainDate, plainWord } from "./words";

export interface KeyFact {
  /** One sentence with its citation, ready for the screen. */
  line: string;
  /** The answer already says it. */
  said: (answer: string) => boolean;
  /** Only what is still missing, for a list the writer stopped half-way (9 of 12 roles, 2026-12-14). */
  rest?: (answer: string) => string;
}

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const uniq = (xs: string[]) => Array.from(new Set(xs.filter(Boolean)));
/** The company a block is about: "Calix: interviews coming up", "… where company eq Calix and …". */
const companyOf = (b: EvidenceBlock, r: Record<string, unknown>) => str(r.company) || (b.tool === "company" ? b.title.split(":")[0] : "") || (/\bcompany eq (.+?)(?= and |\)| \(|$)/.exec(b.describe)?.[1] ?? "");

/** "a, b and c" */
const join = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** Up to 3 company interviews that are still to come, in an answer about interviews, a company or the work to do. */
function comingUp(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const asked = /\binterview|\brounds?\b|\btr ?-?\d\b|\bstatus\b|\bhow (?:is|are)\b|\bupdate\b|\bnext\b|\btoday\b/i.test(question);
  const b = blocks.find((x) => (x.tool === "placement" || (asked && (x.tool === "company" || x.tool === "person" || (x.tool === "interviews" && x !== blocks[0])))) && x.columns.includes("result") && x.columns.includes("interview_on") && x.columns.includes("name") && x.rows.some((r) => r.result === "upcoming"))
    ?? blocks.find((x) => x.tool === "placement" && x.title.startsWith("Company interviews coming up"));
  if (!b) return [];
  const rows = b.rows.filter((r) => (b.columns.includes("result") ? r.result === "upcoming" : !!str(r.interview_on)) && str(r.name));
  if (!rows.length || rows.length > 3) return [];
  return rows.map((r) => {
    const name = str(r.name);
    const when = [plainDate(str(r.interview_on)) ?? "", /\d/.test(str(r.interview_time)) ? str(r.interview_time) : ""].filter(Boolean).join(", ");
    const company = companyOf(b, r);
    return { line: `**Interview coming up:** ${name}, ${str(r.round)}${company ? ` at ${company}` : ""}${when ? `, ${when}` : ""} [${b.id}].`, said: (a) => normalize(a).includes(normalize(name)) };
  });
}

/**
 * "How is the Run AI Intelligence process going?": the people in the company's rounds whose next step has no date yet or who
 * wait for a result, by name (2026-12-27 review: the answer said "3 profiles are in company rounds" and named only one of them).
 * comingUp names the dated ones; when none has a date, this names the people in rounds, up to 6, with no count made up in code.
 */
function inRoundsNow(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  if (!/\bhow (?:is|are)\b|\bstatus\b|\bupdate\b|\bgoing\b|\bprocess\b|\bprogress\b|\bin (?:the )?rounds?\b|\bwhere (?:do|does|are|is)\b/i.test(question)) return [];
  const b = blocks.find((x) => x.tool === "company" && x.title.endsWith("interviews coming up or waiting for a result") && x.columns.includes("name") && x.columns.includes("result") && !x.error);
  // a dated interview is the line that matters most, and comingUp says it: this one only when nothing has a date
  if (!b || b.rows.some((r) => r.result === "upcoming")) return [];
  const by = new Map<string, string>();
  for (const r of b.rows) if (str(r.name) && (r.result === "to_be_scheduled" || r.result === "result_awaited") && !by.has(str(r.name))) by.set(str(r.name), [str(r.round), (plainWord("result", r.result) ?? "").toLowerCase()].filter(Boolean).join(", "));
  if (!by.size) return [];
  const names = [...by.keys()];
  const shown = names.slice(0, 6);
  return [{ line: `**In the company's rounds now:** ${shown.map((n) => `${n}${by.get(n) ? ` (${by.get(n)})` : ""}`).join("; ")}${names.length > shown.length ? "; and others in the table below" : ""} [${b.id}].`, said: (a) => shown.every((n) => normalize(a).includes(normalize(n))) }];
}

/** The results companies still owe us: the nearest thing to an offer in "how do we increase placements". */
function resultsDue(blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks.find((x) => x.tool === "placement" && x.title.startsWith("Interviews held, result still awaited"));
  if (!b || !b.total) return [];
  const by = b.counts?.company?.map(([c, n]) => `${c} ${n}`) ?? (b.rows.length === b.total ? uniq(b.rows.map((r) => str(r.company))) : []);
  const n = b.total;
  return [{ line: `**Ask for the results:** ${n} ${n === 1 ? "interview is" : "interviews are"} done and still waiting for the company's result${by.length ? ` (${by.join(", ")})` : ""} [${b.id}].`, said: (a) => new RegExp(`(?<![\\w.])${n}(?![\\w.]*\\d)`).test(a) && /\bresults?\b/i.test(a) }];
}

/** A short list that holds the end of the story: the person was hired. */
function hired(blocks: EvidenceBlock[]): KeyFact[] {
  const out: KeyFact[] = [];
  for (const b of blocks) {
    // "did anyone get selected at Stan?": the company's own list of people holds the name
    const ofCompany = b.tool === "company" && b.title.endsWith("people we sent") && b.columns.includes("status");
    const asHired = b.tool === "interviews" && b.title.startsWith("Hired by ") && b.columns.includes("status");
    const col = b.columns.includes("share_status") ? "share_status" : ofCompany || asHired ? "status" : "";
    if (!col || !b.columns.includes("name") || b.rows.length < b.total || (!ofCompany && (b.people ?? b.total) > 5)) continue;
    const won = new Map<string, Record<string, unknown>>();
    for (const r of b.rows) if (r[col] === "selected" && str(r.name)) won.set(`${str(r.name)}|${companyOf(b, r)}`, r);
    if (!won.size || won.size > 3) continue;
    const names = uniq([...won.values()].map((r) => str(r.name)));
    const companies = uniq([...won.values()].map((r) => companyOf(b, r)));
    out.push({ line: `**${join(names)}** ${names.length === 1 ? "was" : "were"} hired${companies.length === 1 ? ` by ${companies[0]}` : ""} [${b.id}].`, said: (a) => /\b(?:hired|selected)\b/i.test(a) && names.every((n) => normalize(a).includes(normalize(n))) });
  }
  return out;
}

/** Who the document search found: a list of people without one name is no answer. */
export function searchPeople(b: EvidenceBlock): string[] {
  const hit = b.rows.filter((r) => r.has_keyword === true || r.has_keyword === "true");
  return uniq((hit.length >= 3 ? hit : b.rows).map((r) => str(r.name)));
}

/** "Which of them have also used Docker": the search looked at a few named people, so the number is exact. */
export function amongNamed(b: EvidenceBlock | undefined): { with: number; of: number } | undefined {
  if (b?.tool !== "search") return undefined;
  const of = Number(/\bof (\d+) named people\b/.exec(b.describe)?.[1] ?? 0);
  const n = Number(/\bIn all, (\d+) (?:people have|person has)\b/.exec(b.describe)?.[1] ?? 0);
  return of > 3 && n > 0 ? { with: n, of } : undefined;
}

/** "RAG and college events": two searches over the people who have words for both halves. */
export function hasBoth(blocks: EvidenceBlock[]): boolean {
  return blocks.length >= 2 && blocks.slice(0, 2).every((b) => b.tool === "search" && !b.error && b.describe.includes("ONLY people who ALSO have"));
}

/** "Strong people with no company": 421 of them is no answer without the strongest names. */
function strongest(blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks[0];
  if (blocks.length !== 1 || b.error || !b.columns.includes("name") || !b.columns.includes("internal_score") || !/order by internal_score desc/i.test(b.sql) || (b.total <= 15 && !/with ties/.test(b.sql))) return [];
  const rows = b.rows.filter((r) => str(r.name) && str(r.internal_score));
  if (rows.length < 3) return [];
  // by score, and every person of a tied score (the list was fetched "with ties"), up to 30 names
  const groups: Array<{ score: string; names: string[] }> = [];
  for (const r of rows) {
    const g = groups[groups.length - 1];
    if (g && g.score === str(r.internal_score)) g.names.push(str(r.name));
    else if (groups.reduce((n, x) => n + x.names.length, 0) < 6) groups.push({ score: str(r.internal_score), names: [str(r.name)] });
    else break;
  }
  const shown = groups.flatMap((g) => g.names).slice(0, 30);
  const tie = groups.some((g) => g.names.length > 1);
  const line = !tie ? join(groups.map((g) => `${g.names[0]} (${g.score})`)) : groups.map((g) => (g.names.length > 1 ? `${g.names.length} people tied at ${g.score}: ${join(g.names.slice(0, 30))}` : `${g.names[0]} (${g.score})`)).join("; ");
  return [{ line: `**Highest internal scores:** ${line} [${b.id}].`, said: (a) => shown.filter((n) => normalize(a).includes(normalize(n))).length >= (tie ? shown.length : Math.min(3, shown.length)) }];
}

/** "The selection rate is 1.6%" needs its two numbers: 16 of 985. */
function rateNumbers(blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks[0];
  if (blocks.length !== 1 || b.error || b.rows.length !== 1 || !b.columns.some((c) => /pct|percent|rate/.test(c))) return [];
  const line = rateOf(b);
  if (!line) return [];
  const nums = Array.from(line.matchAll(/\(([\d,]+) of ([\d,]+)\)/g)).flatMap((m) => [Number(m[1].replace(/,/g, "")), Number(m[2].replace(/,/g, ""))]);
  const plain = (a: string) => a.replace(/(\d),(?=\d)/g, "$1");
  return [{ line, said: (a) => nums.every((n) => new RegExp(`(?<![\\d.])${n}(?![\\d.]*\\d)`).test(plain(a))) }];
}

/** A person's status: the companies we sent them to belong in the answer by name. */
function sentTo(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks.find((x) => x.tool === "person" && x.title.includes("Companies we sent the profile to"));
  if (!b || !b.rows.length || b.rows.length > 5 || b.rows.length < b.total || !/\bstatus\b|\bhow (?:is|are)\b|\bupdate\b|\bcompan|\bsent\b|\bshared\b|\btell me about\b/i.test(question)) return [];
  const said = (r: Record<string, unknown>) => [str(r.status).replace(/_/g, " ").toLowerCase(), r.status === "rejected" && str(r.drop_stage) ? `at ${str(r.drop_stage)}` : ""].filter(Boolean).join(" ");
  const names = uniq(b.rows.map((r) => str(r.company)));
  return [{ line: `**Sent to:** ${b.rows.map((r) => `${str(r.company)} (${plainWord("status", r.status)?.toLowerCase() ?? said(r)}${r.status === "rejected" && str(r.drop_stage) ? ` at ${str(r.drop_stage)}` : ""})`).join(", ")} [${b.id}].`, said: (a) => names.filter((n) => normalize(a).includes(normalize(n))).length >= Math.ceil(names.length / 2) }];
}

function found(blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks[0];
  if (b?.tool !== "search" || b.error) return [];
  let names = searchPeople(b);
  if (blocks.filter((x) => x.tool === "search").length > 1) {
    // two searches for one question: only people found by both fit
    if (!hasBoth(blocks)) return [];
    const other = new Set(searchPeople(blocks[1]));
    names = names.filter((n) => other.has(n));
  } else if (names.length < 3) return [];
  if (!names.length) return [];
  const some = names.slice(0, 8);
  // nobody has the exact words and the answer says so: a list of near misses would contradict it ("COBOL", 2026-12-15)
  const noneHave = !b.rows.some((r) => r.has_keyword === true || r.has_keyword === "true");
  const saysNone = (a: string) => /\b(?:no|none of the|nobody|no one|not any)\b[^.]{0,60}\b(?:resumes?|documents?|people|one|candidates?|students?|mention|shows?|has|have)\b/i.test(a);
  return [{ line: `**Closest matches:** ${join(some)} [${b.id}].`, said: (a) => (noneHave && saysNone(a)) || uniq(b.rows.map((r) => str(r.name))).some((n) => normalize(a).includes(normalize(n))) }];
}

/** A short list of open roles or companies is named in full, like a short list of people. */
export function shortRoleList(b: EvidenceBlock | undefined): EvidenceBlock | undefined {
  return b && !b.error && (b.tool === "query" || b.tool === "sql") && b.columns.includes("company") && b.columns.includes("role") && !b.columns.includes("name") && b.rows.length > 1 && b.rows.length <= 15 && b.rows.length >= b.total ? b : undefined;
}

function roles(blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks.length === 1 ? shortRoleList(blocks[0]) : undefined;
  if (!b) return [];
  const by = new Map<string, string[]>();
  for (const r of b.rows) by.set(str(r.company), [...(by.get(str(r.company)) ?? []), str(r.role)]);
  const names = [...by.keys()].filter(Boolean);
  const pay = (r: Record<string, unknown>) => (Number(r.ctc_min) ? `, ${r.ctc_min}${Number(r.ctc_max) > Number(r.ctc_min) ? ` to ${r.ctc_max}` : ""} LPA` : "");
  // every role, not only every company: the one missing is the one the reader needed
  const left = (a: string) => b.rows.filter((r) => !a.split("\n").some((l) => normalize(l).includes(normalize(str(r.company))) && normalize(l).includes(normalize(str(r.role)))));
  if (b.rows.every((r) => str(r.company) && str(r.role)))
    return [{
      line: `${[...by].map(([c, rs]) => `* **${c}**: ${uniq(rs).join("; ")} [${b.id}]`).join("\n")}`,
      said: (a) => !left(a).length,
      // some are named: add the others; none or almost none: the whole list
      rest: (a) => (left(a).length < b.rows.length ? left(a).map((r) => `* **${str(r.company)}**: ${str(r.role)}${pay(r)} [${b.id}]`).join("\n") : ""),
    }];
  return [{ line: `${[...by].map(([c, rs]) => `* **${c}**: ${uniq(rs).join("; ")} [${b.id}]`).join("\n")}`, said: (a) => names.filter((n) => normalize(a).includes(normalize(n))).length >= names.length * 0.8 }];
}

/** "Orrin has the most hires, 3" while 17 hires have no mentor written down: the reader must know. */
function notRecorded(blocks: EvidenceBlock[]): KeyFact[] {
  if (blocks.length !== 1) return [];
  const b = blocks[0];
  const group = b.columns[0];
  if (b.error || b.columns.includes("name") || b.rows.length < 2 || !group) return [];
  const blank = b.rows.find((r) => str(r[group]) === "");
  const col = b.columns.slice(1).find((c) => b.rows.every((r) => Number.isFinite(Number(r[c]))));
  if (!blank || !col) return [];
  const n = Number(blank[col]);
  if (!n || n < Math.max(...b.rows.filter((r) => r !== blank).map((r) => Number(r[col])))) return [];
  return [{ line: `**Keep in mind:** for ${n} more, no ${group.replace(/_/g, " ")} is recorded [${b.id}].`, said: (a) => new RegExp(`(?<![\\w.])${n}(?![\\w.]*\\d)`).test(a) && /\b(?:recorded|blank|missing|unknown|without|unassigned|no)\b/i.test(a) }];
}

/** "What happened this week": the four numbers of the period, also when they are 0. */
export function periodCounts(blocks: EvidenceBlock[]): { interviews: number; sent: number; results: number; hired: number; ids: string[] } | undefined {
  const of = (start: string) => blocks.find((b) => b.tool === "summary" && !b.error && b.title.startsWith(start));
  const [i, r, h, s] = [of("Company interviews"), of("Results that came in"), of("People hired"), of("Profiles we sent")];
  if (!i || !r || !h || !s) return undefined;
  const sum = (b: EvidenceBlock, c: string) => b.totals?.[c] ?? b.rows.reduce((n, x) => n + Number(x[c] ?? 0), 0);
  return { interviews: i.total, sent: sum(s, "profiles_sent"), results: sum(r, "profiles"), hired: h.total, ids: [i.id, s.id, r.id, h.id] };
}

const nothing = (n: number, one: string, many: string) => `${n || "no"} ${n === 1 ? one : many}`;

function period(blocks: EvidenceBlock[]): KeyFact[] {
  const c = periodCounts(blocks);
  if (!c) return [];
  const line = `**In this period:** ${nothing(c.interviews, "company interview", "company interviews")} in the schedule, ${nothing(c.sent, "profile", "profiles")} sent, ${nothing(c.results, "final result", "final results")} and ${nothing(c.hired, "person", "people")} hired [${c.ids.join(", ")}].`;
  const says = (a: string, n: number, what: RegExp) => a.split(/(?<=[.!?])\s+|\n+/).some((s) => what.test(s) && (n ? new RegExp(`(?<![\\w.])${n}(?![\\w.]*\\d)`).test(digits(s)) : /\b(?:no|not|none|nobody|0)\b|n't\b/i.test(s)));
  return [{ line, said: (a) => says(a, c.interviews, /\binterviews?\b/i) && says(a, c.sent, /\b(?:sent|send|shared|shares?|profiles?)\b/i) }];
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const digits = (s: string) => s.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi, (w) => String(NUMBER_WORDS.indexOf(w.toLowerCase())));

/**
 * "Any interviews next week?" — none with a date, but one is due without a date and seven results are awaited (2026-12-14: the answer
 * said "none" and the user had to ask again). Interviews still to be dated, and in a pipeline answer where people are now, by company.
 */
function pipeline(blocks: EvidenceBlock[]): KeyFact[] {
  const out: KeyFact[] = [];
  const due = blocks.find((b) => b.tool === "interviews" && b.title.startsWith("Interviews due, date not fixed yet") && b.rows.length);
  if (due && due.rows.length <= 5) {
    const names = uniq(due.rows.map((r) => str(r.name)));
    out.push({ line: `**Due, date not fixed yet:** ${join(due.rows.map((r) => `${str(r.name)} (${str(r.round)} at ${str(r.company)})`))} [${due.id}].`, said: (a) => names.every((n) => normalize(a).includes(normalize(n))) });
  }
  const next = blocks.find((b) => b.tool === "interviews" && b.title.startsWith("Next interviews coming up") && !b.error);
  const dated = blocks.some((b) => b.tool === "interviews" && b.title.startsWith("Company interviews") && b.rows.length);
  if (next && !next.rows.length && !dated) out.push({ line: `**Coming up:** no company interview has a date after today right now [${next.id}].`, said: (a) => /\bno\b[^.]{0,50}\b(?:upcoming|coming up|scheduled|dated|interviews?)\b|\bnone\b/i.test(a) });
  const wait = blocks.find((b) => b.tool === "interviews" && b.title.startsWith("Interviews held, waiting for the company's result") && b.rows.length);
  if (wait) {
    const per = new Map<string, number>();
    for (const r of wait.rows) per.set(str(r.company), (per.get(str(r.company)) ?? 0) + 1);
    const n = wait.rows.length;
    out.push({ line: `**Results awaited:** ${n} ${n === 1 ? "interview is" : "interviews are"} done and waiting for the company's answer (${[...per].map(([c, k]) => `${c} ${k}`).join(", ")}), so more rounds may follow [${wait.id}].`, said: (a) => new RegExp(`(?<![\\w.])${n}(?![\\w.]*\\d)`).test(a) && /\b(?:result|answer|feedback|waiting|awaited)\b/i.test(a) });
  }
  const by = blocks.find((b) => b.title.startsWith("People in a company's rounds now, by company") && b.rows.length > 1);
  if (by) {
    const cos = by.rows.map((r) => str(r.company)).filter(Boolean);
    out.push({ line: `**In company rounds now:** ${by.rows.map((r) => `${str(r.company)} ${str(r.people)}`).join(", ")} [${by.id}].`, said: (a) => cos.filter((c) => normalize(a).includes(normalize(c))).length >= Math.min(cos.length, Math.ceil(cos.length * 0.8)) });
  }
  return out;
}

/** "Anyone in process for FirstClub?" — nobody was ever sent: say so, with the role's state. */
function neverSent(blocks: EvidenceBlock[]): KeyFact[] {
  const o = blocks.find((b) => b.tool === "company" && b.columns.includes("profiles_sent") && b.rows.length === 1 && Number(b.rows[0].profiles_sent) === 0);
  if (!o) return [];
  const company = o.title.split(":")[0];
  const want = blocks.find((b) => b.tool === "company" && b.title.endsWith("what they asked for") && b.rows.length);
  const roles = (want?.rows ?? []).slice(0, 3).map((r) => `${str(r.role)} (${str(r.state).replace(/_/g, " ") || "state not recorded"}${str(r.ctc_text) ? `, ${str(r.ctc_text)}${/^[\d.\s–-]+$/.test(str(r.ctc_text)) ? " LPA" : ""}` : ""})`);
  return [{ line: `**No profiles sent yet:** we have not sent anyone to ${company}${roles.length ? `; their role: ${roles.join("; ")}` : ""} [${o.id}${want ? `, ${want.id}` : ""}].`, said: (a) => /\b(?:not sent|no profiles?|haven't sent|have not sent|never sent|nobody|no one)\b/i.test(a) && normalize(a).includes(normalize(company)) }];
}

/** "How did X's interviews go?": the companies and results, all of them when there are few. */
function personInterviews(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks.find((x) => x.tool === "person" && x.title.includes("Company interviews, round by round") && x.rows.length);
  if (!b || b.rows.length > 8 || !/\binterview|\brounds?\b|\btr ?-?\d\b/i.test(question)) return [];
  const rows = b.rows.filter((r) => str(r.round_type) === "interview");
  if (!rows.length) return [];
  const cos = uniq(rows.map((r) => str(r.company)));
  return [{ line: `**Company interviews:** ${rows.map((r) => `${str(r.company)}, ${str(r.round)}: ${(plainWord("result", r.result) ?? str(r.result)).toLowerCase()}`).join("; ")} [${b.id}].`, said: (a) => cos.every((c) => normalize(a).includes(normalize(c))) }];
}

/** "How are people doing in interviews?": how many, in all, before any round is picked out. */
function interviewTotals(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks.find((x) => x.tool === "interviews" && x.title.startsWith("All company interviews held") && x.rows.length === 1);
  if (!b || /\btr ?-?\d\b|\b(?:technical|hr|managerial) round|\bhow many\b/i.test(question)) return [];
  const n = (k: string) => Number(b.rows[0][k] ?? 0);
  const parts = [`${n("interviews_cleared")} cleared`, `${n("interviews_rejected")} rejected`, n("waiting_for_the_result") ? `${n("waiting_for_the_result")} waiting for the result` : ""].filter(Boolean);
  if (!n("interviews_held")) return [];
  const has = (a: string, v: number) => new RegExp(`(?<![\\d.])${v}(?![\\d.]*\\d)`).test(a);
  return [{ line: `**In all:** ${n("interviews_held")} company interviews held: ${parts.join(", ")} [${b.id}].`, said: (a) => has(a, n("interviews_cleared")) && has(a, n("interviews_rejected")) }];
}

/** "Why are they rejected in interviews?": the round that stops most people, with its numbers. */
function hardestRound(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks.find((x) => x.tool === "interviews" && x.title.startsWith("Interview results by round") && x.columns.includes("interviews_rejected") && x.rows.length > 1);
  if (!b || !/\breject|\bfail|\bdrop|\bhard|\bweak/i.test(question)) return [];
  const top = [...b.rows].sort((x, y) => Number(y.interviews_rejected) - Number(x.interviews_rejected))[0];
  const n = Number(top.interviews_rejected);
  if (!n) return [];
  return [{ line: `**Most rejections:** ${str(top.round)}, ${n} of the ${str(top.interviews_with_a_result)} interviews with a result [${b.id}].`, said: (a) => new RegExp(`(?<![\\d.])${n}(?![\\d.]*\\d)`).test(a) }];
}

/** "How is Acme going?": how many we sent and what came of them, before any detail. */
function companyInAll(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const o = overviewOf(blocks);
  if (!o || !/\bhow (?:is|are|was|were|did)\b|\bstatus\b|\bupdate\b|\bhappen|\bgoing\b|\boverview\b|\btell me about\b/i.test(question)) return [];
  const n = o.row.profiles_sent;
  return [{ line: overviewLead(blocks), said: (a) => new RegExp(`(?<![\\d.])${n}(?![\\d.]*\\d)`).test(a) }];
}

const COUNT_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
/** "Which 3 companies got the most profiles?": all 3, also when the first two are a tie ("which companies …" = at least 3). */
function topGroups(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks[0];
  if (blocks.length !== 1 || b.error || !isGroups(b) || b.rows.length < 2 || !/\b(?:most|top|highest|maximum|largest|biggest)\b/i.test(question)) return [];
  const m = /\b(?:top|which|what)\s+(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten)\b/i.exec(question);
  const many = /\b(?:which|what|top)\s+(?:of\s+)?(?:our\s+|the\s+)?(?:compan(?:ies)|mentors|tracks|rounds|roles|months|skills|reasons|colleges|people)\b/i.test(question);
  const one = /\b(?:which|what)\s+(?:one\s+|single\s+)?(?:company|mentor|track|round|role|month|college|stage|reason|skill)\b/i.test(question);
  const n = m ? COUNT_WORDS[m[1].toLowerCase()] ?? Number(m[1]) : many ? 3 : one ? 1 : 0;
  const group = b.columns[0];
  const count = measureFor(question, b);
  if (!count) return [];
  const rows = b.rows.filter((r) => str(r[group]) && Number.isFinite(Number(r[count]))).sort((x, y) => Number(y[count]) - Number(x[count]));
  if (n < 1 || n > 10 || rows.length < 2) return [];
  const top = rows.slice(0, n).filter((r) => Number(r[count]) > 0);
  const name = (r: Record<string, unknown>) => plainWord(group, r[group]) ?? str(r[group]);
  if (n === 1 && top.length) return [{ line: `**Most:** ${name(top[0])} ${Number(top[0][count]).toLocaleString("en-IN")} ${count.replace(/_/g, " ")}${rows[1] ? ` (next: ${name(rows[1])}, ${Number(rows[1][count]).toLocaleString("en-IN")})` : ""} [${b.id}].`, said: (a) => normalize(a).includes(normalize(name(top[0]))) && new RegExp(`(?<![\\d.])${Number(top[0][count])}(?![\\d.]*\\d)`).test(a.replace(/(\d),(?=\d)/g, "$1")) }];
  return [{ line: `**Top ${top.length}:** ${top.map((r) => `${name(r)} ${Number(r[count]).toLocaleString("en-IN")}`).join(", ")} [${b.id}].`, said: (a) => top.every((r) => normalize(a).includes(normalize(name(r)))) }];
}

/** The number column a "most …" question is about: "placed the most" → people hired, not people sent. */
function measureFor(question: string, b: EvidenceBlock): string | undefined {
  const nums = b.columns.slice(1).filter((c) => !/pct|percent|rate|avg|average/.test(c) && b.rows.every((r) => r[c] === null || r[c] === "" || Number.isFinite(Number(r[c]))));
  const pick = (re: RegExp) => nums.filter((c) => re.test(c)).sort((x, y) => Number(/people|different/.test(y)) - Number(/people|different/.test(x)))[0];
  const want: Array<[RegExp, RegExp]> = [[/\b(hire|hired|placed?|placements?|select|selected|offers?|got jobs?)\b/i, /hire|select|placed|offer/], [/\breject/i, /reject/], [/\bappl(y|ied|ications?)\b/i, /appl/], [/\b(sent|send|share|shared|profiles?)\b/i, /sent|shar|profile/], [/\binterview/i, /interview/], [/\b(clear|cleared|pass)/i, /clear/]];
  for (const [q, c] of want) if (q.test(question)) {
    const hit = pick(c);
    if (hit) return hit;
  }
  return nums[0];
}

/** "Why are they not selected?": where most of them stop, with the number. */
function mainStage(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  if (!/\bwhy\b|\breasons?\b/i.test(question) || !/\bselect|\breject|\bshortlist|\bhired?\b|\bconvert/i.test(question)) return [];
  const b = blocks.find((x) => (x.tool === "query" || x.tool === "company") && x.columns[0] === "drop_stage" && x.rows.length > 1 && /status eq rejected/.test(x.describe));
  if (!b) return [];
  const c = b.columns.slice(1).find((x) => /reject/i.test(x) && !/pct|percent|rate$/.test(x)) ?? b.columns[1];
  const top = [...b.rows].filter((r) => str(r.drop_stage)).sort((x, y) => Number(y[c]) - Number(x[c]))[0];
  const all = b.totals?.[c] ?? b.rows.reduce((n, r) => n + Number(r[c] ?? 0), 0);
  const n = Number(top?.[c]);
  if (!n) return [];
  return [{ line: `**Where most are rejected:** ${str(top.drop_stage)}, ${n} of ${all} rejections [${b.id}].`, said: (a) => new RegExp(`(?<![\\d.])${n}(?![\\d.]*\\d)`).test(a) }];
}

/** "Mentor wise how many were hired": a breakdown is asked for, so a short one is given in full. */
function breakdown(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks[0];
  if (blocks.length !== 1 || b.error || !isGroups(b) || !/\b\w+[- ]?wise\b|\bper (?:mentor|company|round|month|track)\b|\bby (?:mentor|round|track|stage)\b|\beach (?:mentor|round|track|stage)\b|\b(?:at|in|for|from) which (?:companies|company|rounds?|mentors?|tracks?|months?)\b|\bwhich (?:companies|mentors|tracks)\b/i.test(question) || b.rows.length < b.total) return [];
  const [group, count] = b.columns;
  const rows = b.rows.filter((r) => str(r[group]) && Number(r[count]) > 0);
  if (rows.length < 2 || rows.length > 15 || !rows.every((r) => Number.isFinite(Number(r[count])))) return [];
  const name = (r: Record<string, unknown>) => plainWord(group, r[group]) ?? str(r[group]);
  return [{ line: `**In full:** ${rows.map((r) => `${name(r)} ${Number(r[count]).toLocaleString("en-IN")}`).join(", ")} [${b.id}].`, said: (a) => rows.every((r) => normalize(a).includes(normalize(name(r)))) }];
}

/** "Who all got hired and in which company?": up to 30 people are named, not "see the table". */
function everyone(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks[0];
  if (blocks.length !== 1 || b.error || b.tool === "search" || !b.columns.includes("name") || b.columns.includes("resume_url") || b.rows.length < b.total || b.rows.length < 2 || b.rows.length > 30) return [];
  if (!/\bwho(?:se|m|s)?\b|\blist\b|\bnames?\b|\b(?:which|what) (?:\w+ )?(?:people|candidates|students|persons|mentees)\b/i.test(question)) return [];
  const by = new Map<string, string[]>();
  const more = ["company", "round", "last_round", "role"].filter((c) => b.columns.includes(c)).slice(0, 2);
  for (const r of b.rows) if (str(r.name)) by.set(str(r.name), [...(by.get(str(r.name)) ?? []), more.map((c) => plainWord(c, r[c]) ?? str(r[c])).filter(Boolean).join(", ")]);
  const names = [...by.keys()];
  return [{ line: [...by].map(([n, at]) => `* **${n}**${uniq(at).length ? `: ${uniq(at).join("; ")}` : ""} [${b.id}]`).join("\n"), said: (a) => names.every((n) => normalize(a).includes(normalize(n))), rest: (a) => {
    const left = names.filter((n) => !normalize(a).includes(normalize(n)));
    return left.length < names.length ? left.map((n) => `* **${n}**${uniq(by.get(n)!).length ? `: ${uniq(by.get(n)!).join("; ")}` : ""} [${b.id}]`).join("\n") : "";
  } }];
}

/** "Which month had the most applications?" said from the data alone (a weak writer, or none): the answer first, then the runner-up. */
export function topLine(question: string, blocks: EvidenceBlock[]): string {
  const b = blocks[0];
  const low = /\b(?:least|lowest|fewest|smallest)\b/i.test(question);
  if (blocks.length !== 1 || !b || b.error || !isGroups(b) || (!low && !/\b(?:most|highest|maximum|largest|biggest)\b/i.test(question))) return "";
  const [group, count] = b.columns;
  const rows = b.rows.filter((r) => str(r[group]) && Number.isFinite(Number(r[count]))).sort((x, y) => (Number(y[count]) - Number(x[count])) * (low ? -1 : 1));
  if (rows.length < 2 || (low && b.truncated)) return "";
  const name = (r: Record<string, unknown>) => plainWord(group, r[group]) ?? str(r[group]);
  const n = (r: Record<string, unknown>) => Number(r[count]).toLocaleString("en-IN");
  const same = rows.filter((r) => Number(r[count]) === Number(rows[0][count]));
  return `${join(same.slice(0, 5).map(name))} ${same.length === 1 ? "has" : "have"} the ${low ? "fewest" : "most"} ${count.replace(/_/g, " ")}: ${n(rows[0])}${same.length > 1 ? " each" : ""}.${rows[same.length] ? ` Next: ${name(rows[same.length])}, ${n(rows[same.length])}` : ""} [${b.id}].`.replace(/\. \[/, " [");
}

/**
 * Resume links (entity resumes): code writes the list, never the model, so no address is ever mangled. One line per
 * DIFFERENT resume file of a person, with where it was used ("Acme, Nova AI; applied 3 Dec 2026"). Up to 30 people.
 */
function resumeLinks(blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks.find((x) => x.columns.includes("resume_url") && x.rows.length && !x.error);
  if (!b) return [];
  // the ranking list names its résumé columns resume_company / resume_via / resume_on (2026-12-27)
  const co = (u: Record<string, unknown>) => str(u.company ?? u.resume_company);
  const via = (u: Record<string, unknown>) => str(u.via ?? u.resume_via);
  const on = (u: Record<string, unknown>) => str(u.on_date ?? u.resume_on);
  const files = new Map<string, { name: string; url: string; uses: Array<Record<string, unknown>> }>();
  for (const r of b.rows) {
    const url = str(r.resume_url);
    if (!/^https?:\/\//.test(url)) continue;
    const k = `${str(r.uid)}|${url}`;
    const f = files.get(k) ?? { name: str(r.name), url, uses: [] };
    f.uses.push(r);
    files.set(k, f);
  }
  const people = uniq([...files.values()].map((f) => f.name));
  const one = people.length === 1;
  // one person's files on record ("Resume files on record"): how many DIFFERENT files, and the companies that hired them
  const count = blocks.find((x) => x.columns.includes("resume_files") && x.rows.length && !x.error)?.rows[0];
  const hiredAt = new Set(str(count?.hired_at).split(",").map((s) => normalize(s.trim())).filter(Boolean));
  // newest first, but for one person the file a hiring company saw comes first, then the latest file we sent (2026-12-27: the
  // newest five were applications, and the résumé that got the offer was not among them)
  const latest = (f: { uses: Array<Record<string, unknown>> }) => f.uses.map(on).sort().pop() ?? "";
  const latestSent = (f: { uses: Array<Record<string, unknown>> }) => f.uses.filter((u) => via(u) === "sent_by_us").map(on).sort().pop() ?? "";
  const rank = (f: { uses: Array<Record<string, unknown>> }) => (f.uses.some((u) => via(u) === "sent_by_us" && hiredAt.has(normalize(co(u)))) ? 0 : 1);
  const newest = [...files.values()].sort((a, b) => latest(b).localeCompare(latest(a)));
  const sentFirst = one ? newest.filter((f) => latestSent(f)).sort((a, b) => latestSent(b).localeCompare(latestSent(a)))[0] : undefined;
  const ordered = one ? [...newest].sort((a, b) => rank(a) - rank(b) || (a === sentFirst ? -1 : b === sentFirst ? 1 : 0)) : newest;
  // one person: up to 5 files, everyone else: up to 30 people
  const shown = ordered.filter((f) => people.slice(0, 30).includes(f.name)).slice(0, one ? 5 : 40);
  // how the file was used, only as the data says it: no "applied" made up when the block has no via column
  const how = (u: Record<string, unknown>) => (via(u) === "sent_by_us" ? "sent by us" : via(u) === "applied" ? "applied" : "");
  const lines = shown.map((f) => {
    const cos = uniq(f.uses.map(co)).filter(Boolean);
    const last = f.uses.map(on).sort().pop() ?? "";
    const roles = uniq(f.uses.map((u) => str(u.role))).filter(Boolean);
    const where = cos.length ? `${cos.slice(0, 3).join(", ")}${cos.length === 1 && roles.length === 1 ? ` (${roles[0]})` : ""}${cos.length > 3 ? ` and ${cos.length - 3} more` : ""}` : "";
    const used = [uniq(f.uses.map(how)).filter(Boolean).join(" / "), last ? (plainDate(last) ?? last) : ""].filter(Boolean).join(" ");
    // no company recorded: just the link and the date
    const what = [where, used].filter(Boolean).join("; ");
    const link = `[Open resume](${f.url}) [${b.id}]`;
    return one ? `* ${what ? `${what}: ` : ""}${link}` : `* **${f.name}**${what ? `: ${what}` : ""}: ${link}`;
  });
  const total = b.total > b.rows.length ? b.total : b.rows.length;
  const filesInAll = count ? Number(count.resume_files) : NaN;
  const more =
    people.length > 30 || files.size > shown.length || total > b.rows.length
      ? Number.isFinite(filesInAll) && one
        ? `\nThe rest are in the table below (${filesInAll.toLocaleString("en-IN")} different files on record).`
        : `\nThe rest are in the table below (${total.toLocaleString("en-IN")} in all).`
      : "";
  return [{ line: `${lines.join("\n")}${more}`, said: (a) => shown.every((f) => a.includes(f.url)) }];
}

/** "What are those companies?": every one of them is named, with where we stand. */
function eachCompany(blocks: EvidenceBlock[]): KeyFact[] {
  const b = blocks.find((x) => x.title.startsWith("Those companies:") && x.rows.length > 1 && x.rows.length <= 12);
  if (!b) return [];
  const cos = b.rows.map((r) => str(r.company)).filter(Boolean);
  const say = (r: Record<string, unknown>) => [Number(r.people_in_company_rounds) ? `${r.people_in_company_rounds} in company rounds` : "", `${r.profiles_sent} sent`, Number(r.selected) ? `${r.selected} hired` : "", Number(r.rejected) ? `${r.rejected} rejected` : ""].filter(Boolean).join(", ");
  return [{ line: b.rows.map((r) => `* **${str(r.company)}**: ${say(r)} [${b.id}]`).join("\n"), said: (a) => cos.every((c) => normalize(a).includes(normalize(c))) }];
}

export function keyFacts(question: string, blocks: EvidenceBlock[]): KeyFact[] {
  return [...resumeLinks(blocks), ...eachCompany(blocks), ...companyInAll(question, blocks), ...inRoundsNow(question, blocks), ...everyone(question, blocks), ...topGroups(question, blocks), ...breakdown(question, blocks), ...mainStage(question, blocks), ...personInterviews(question, blocks), ...hardestRound(question, blocks), ...interviewTotals(question, blocks), ...neverSent(blocks), ...pipeline(blocks), ...period(blocks), ...found(blocks), ...strongest(blocks), ...rateNumbers(blocks), ...sentTo(question, blocks), ...roles(blocks), ...notRecorded(blocks), ...hired(blocks), ...resultsDue(blocks), ...comingUp(question, blocks)].slice(0, 6);
}

/** The lines an answer still needs ("" when it says everything). */
export function missingFacts(answer: string, facts: KeyFact[]): string {
  const text = digits(answer);
  return facts.filter((f) => !f.said(text) && !f.said(answer)).map((f) => f.rest?.(answer) || f.line).join("\n\n");
}
