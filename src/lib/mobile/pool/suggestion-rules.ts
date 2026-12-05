/**
 * The pure rules behind suggestions (PSM 1.17.0): what a requirement needs, what a candidate shows, and
 * the match. No I/O here, so the selftest can check every rule (scripts/suggestions-selftest.ts).
 */

export type Family = "frontend" | "backend" | "fullstack" | "aiml" | "data" | "qa" | "devops" | "mobile" | "other";

/** Canonical skill → the ways sheets and resumes write it. */
const SKILLS: Record<string, RegExp> = {
  dsa: /\b(dsa|data structures?(?: and| &)? algorithms?|problem solving|competitive programming|leetcode|codeforces|codechef)\b/i,
  python: /\bpython\b/i,
  java: /\bjava\b(?!\s*script)/i,
  javascript: /\b(javascript|js|es6|ecmascript)\b/i,
  typescript: /\b(typescript|ts)\b/i,
  react: /\breact(\.?js)?\b|\breactjs\b/i,
  "react native": /\breact[\s-]?native\b/i,
  angular: /\bangular(js)?\b/i,
  vue: /\bvue(\.?js)?\b/i,
  next: /\bnext(\.?js)\b/i,
  node: /\bnode(\.?js)?\b|\bnodejs\b/i,
  express: /\bexpress(\.?js)?\b/i,
  django: /\bdjango\b/i,
  flask: /\bflask\b/i,
  fastapi: /\bfast\s?api\b/i,
  spring: /\bspring(\s?boot)?\b/i,
  sql: /\b(sql|mysql|postgres(ql)?|sqlite|oracle db|rdbms|plsql)\b/i,
  mongodb: /\bmongo(db)?\b/i,
  html: /\bhtml5?\b/i,
  css: /\b(css3?|tailwind|bootstrap|sass|scss)\b/i,
  genai: /\b(gen\s?ai|generative ai|rag|retrieval[- ]augmented|langchain|llama\s?index|prompt engineering|agentic|ai agents?)\b/i,
  llm: /\b(llms?|large language models?|gpt|openai|gemini|hugging\s?face|transformers?)\b/i,
  ml: /\b(machine learning|ml|scikit[- ]learn|sklearn|xgboost|regression|classification)\b/i,
  "deep learning": /\b(deep learning|dl|pytorch|tensorflow|keras|cnn|rnn|lstm|neural networks?)\b/i,
  nlp: /\b(nlp|natural language processing)\b/i,
  "computer vision": /\b(computer vision|opencv|yolo|image processing)\b/i,
  "data analysis": /\b(data analysis|data analytics|pandas|numpy|power\s?bi|tableau|excel)\b/i,
  aws: /\b(aws|amazon web services|ec2|s3|lambda)\b/i,
  docker: /\bdocker\b/i,
  kubernetes: /\b(kubernetes|k8s)\b/i,
  git: /\bgit(hub)?\b/i,
  "c++": /\bc\+\+|\bcpp\b/i,
  c: /\bc programming\b|\bc language\b/i,
  go: /\bgolang\b|\bgo\s+lang/i,
  testing: /\b(automation testing|manual testing|selenium|testng|junit|pytest|cypress|playwright|test cases?|qa)\b/i,
  rest: /\b(rest(ful)?\s?apis?|api development|apis)\b/i,
  android: /\b(android|kotlin)\b/i,
  flutter: /\b(flutter|dart)\b/i,
  php: /\b(php|laravel)\b/i,
};

/** Splits a "Mandatory technologies" / "Tech stack" cell into canonical skills (unknown words kept as typed). */
export function skillsOf(cell: string | string[]): string[] {
  const parts = (Array.isArray(cell) ? cell : String(cell ?? "").split(/[,;/|+&\n]|\band\b/i)).map((s) => s.trim()).filter((s) => s && s.length <= 60);
  const out: string[] = [];
  for (const p of parts) {
    // The most specific skill wins ("React js" is React, not JavaScript): the longest match.
    let hit: [string, number] | null = null;
    for (const [name, re] of Object.entries(SKILLS)) {
      const m = p.match(re);
      if (m && (!hit || m[0].length > hit[1])) hit = [name, m[0].length];
    }
    const k = hit ? hit[0] : p.toLowerCase().replace(/\s+/g, " ");
    // "React js, Node js" → react, node; "MERN" → react, node, mongodb, express.
    if (/\bmern\b/i.test(p)) out.push("react", "node", "mongodb", "express");
    else if (/\bfull\s?stack\b/i.test(p) && !hit) out.push("react", "node");
    else out.push(k);
  }
  return [...new Set(out)].slice(0, 12);
}

/** Whether a text (resume) shows a skill. */
export function textShows(text: string, skill: string): boolean {
  const re = SKILLS[skill];
  if (re) return re.test(text);
  const esc = skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${esc}\\b`, "i").test(text);
}

/** The family of a role (title + tech stack). */
export function familyOf(role: string, tech: string): Family {
  const t = `${role} ${tech}`.toLowerCase();
  if (/\b(qa|test|testing|sdet|quality)\b/.test(t)) return "qa";
  if (/\b(ai|ml|genai|gen ai|llm|machine learning|data scien|deep learning|nlp|computer vision)\b/.test(t)) return "aiml";
  if (/\b(data analyst|data engineer|analytics|bi developer|power bi)\b/.test(t)) return "data";
  if (/\b(devops|sre|cloud|infra)\b/.test(t)) return "devops";
  if (/\b(android|ios|flutter|react native|mobile)\b/.test(t)) return "mobile";
  if (/\b(full ?stack|mern|mean)\b/.test(t)) return "fullstack";
  const fe = /\b(front ?end|react|angular|vue|ui developer|html|css)\b/.test(t);
  const be = /\b(back ?end|node|django|flask|fastapi|spring|java|api|sql|python)\b/.test(t);
  if (fe && be) return "fullstack";
  if (fe) return "frontend";
  if (be) return "backend";
  return "other";
}

/** A candidate track (pool) as a family. */
export function trackFamily(track: string | null | undefined): Family | null {
  const t = (track ?? "").toLowerCase();
  if (!t) return null;
  if (/full/.test(t)) return "fullstack";
  if (/front/.test(t)) return "frontend";
  if (/back/.test(t)) return "backend";
  if (/ai|ml|data sci/.test(t)) return "aiml";
  if (/qa|test/.test(t)) return "qa";
  return "other";
}

/** How well a candidate's track fits a role family (1 same, 0.6 close, 0.5 unknown, 0 unrelated). */
export function familyFit(role: Family, cand: Family | null): number {
  if (!cand) return 0.5;
  if (role === cand) return 1;
  if (role === "other") return 0.6;
  const close: Record<string, Family[]> = {
    fullstack: ["frontend", "backend"],
    frontend: ["fullstack"],
    backend: ["fullstack"],
    data: ["aiml", "backend"],
    aiml: ["data"],
    mobile: ["frontend", "fullstack"],
    devops: ["backend", "fullstack"],
  };
  return close[role]?.includes(cand) ? 0.6 : 0;
}

/** Skills a track implies at half weight when there's no resume to read. */
const TRACK_SKILLS: Record<string, string[]> = {
  fullstack: ["javascript", "react", "node", "html", "css", "sql", "rest", "git"],
  frontend: ["javascript", "react", "html", "css", "git"],
  backend: ["python", "node", "sql", "rest", "git"],
  aiml: ["python", "ml", "deep learning", "data analysis", "genai", "llm"],
};

export interface CandidateFacts {
  uid: string;
  yog: number | null;
  track: string | null;
  internalScore: number | null;
  /** DSA competency cleared at L2 or above, the DSA competency exam cleared, or DSA L3/L4 in the stage. */
  dsaCleared: boolean;
  stage: string;
  resumeText: string;
}

export interface RequirementFacts {
  key: string;
  role: string;
  must: string[];
  optional: string[];
  years: number[];
  family: Family;
}

/** Years in a "Pass out" cell ("2026, 2027", "2025-2027"). Empty = any. */
export function passOutYears(cell: string): number[] {
  const s = String(cell ?? "");
  const out = new Set<number>();
  for (const m of s.matchAll(/\b(20\d\d)\s*[-–to]+\s*(20\d\d)\b/g)) for (let y = Number(m[1]); y <= Number(m[2]) && y - Number(m[1]) < 6; y++) out.add(y);
  for (const m of s.matchAll(/\b20\d\d\b/g)) out.add(Number(m[0]));
  return [...out].sort();
}

export interface RuleMatch {
  pct: number;
  matched: string[];
  missing: string[];
}

/** The pool-data match: must-have coverage (70%) and track fit (30%). A resume makes evidence full weight. */
export function ruleMatch(req: RequirementFacts, c: CandidateFacts): RuleMatch {
  const matched: string[] = [];
  const missing: string[] = [];
  const fam = trackFamily(c.track);
  const implied = new Set(fam ? (TRACK_SKILLS[fam] ?? []) : []);
  let got = 0;
  for (const m of req.must) {
    if (m === "dsa") {
      if (c.dsaCleared) {
        got += 1;
        matched.push("DSA (competency cleared)");
      } else if (c.resumeText && textShows(c.resumeText, "dsa")) {
        got += 0.5;
        matched.push("DSA (on the resume)");
      } else missing.push("DSA");
      continue;
    }
    if (c.resumeText && textShows(c.resumeText, m)) {
      got += 1;
      matched.push(`${label(m)} (on the resume)`);
    } else if (implied.has(m)) {
      got += 0.5;
      matched.push(`${label(m)} (${fam} track)`);
    } else missing.push(label(m));
  }
  const coverage = req.must.length ? got / req.must.length : 0.6;
  const fit = familyFit(req.family, fam);
  return {
    pct: Math.round((coverage * 0.7 + fit * 0.3) * 100),
    matched,
    missing,
  };
}

const LABELS: Record<string, string> = {
  dsa: "DSA",
  sql: "SQL",
  ml: "Machine learning",
  llm: "LLMs",
  genai: "GenAI",
  aws: "AWS",
  html: "HTML",
  css: "CSS",
  nlp: "NLP",
  "c++": "C++",
  rest: "REST APIs",
};
export function label(skill: string): string {
  return LABELS[skill] ?? skill.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Inside the requirement's pass-out years (no years = any). */
export function yearFits(req: Pick<RequirementFacts, "years">, yog: number | null): boolean {
  return !req.years.length || (yog !== null && req.years.includes(yog));
}

/** Mean of the scores that exist (null when none). */
export function average(scores: (number | null)[]): number | null {
  const xs = scores.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  return xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null;
}

/** Above the pool average (a candidate without a score is never "above average"). */
export function aboveAverage(score: number | null, avg: number | null): boolean {
  return score !== null && avg !== null && score > avg;
}

export const SUGGEST_MIN_PCT = 60;
/**
 * Without a resume (pool data only) the bar is higher and nothing may be missing: the track gives a
 * skill only half credit, so a suggestion has to stand on the competency results and the track.
 */
export const RULES_ONLY_MIN_PCT = 70;

/** Whether a checked pair becomes a suggestion. */
export function qualifies(r: { pct: number; method: "ai" | "rules"; missing: string[] }): boolean {
  return r.method === "ai" ? r.pct >= SUGGEST_MIN_PCT : r.pct >= RULES_ONLY_MIN_PCT && r.missing.length === 0;
}
/** The pool-data score a pair needs before its resume is read by the AI (cheaper than reading every pair). */
export const AI_PREFILTER_PCT = 45;
