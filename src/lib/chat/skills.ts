/**
 * "Ask the pool" — how a must-have skill (HubSpot's fixed list: "React js", "PowerBI", "GenAI" …) is written in
 * resumes. A skill listed here is found when ANY of its forms appears as whole words; a skill not listed is found by
 * its own name, the name without spaces, or its plural. Keys and forms are normalised like normSkill().
 *
 * Deliberately narrow: a form must really mean the skill ("mysql" shows SQL; "go" alone is an English word, so only
 * "golang" counts). Values that describe a mindset rather than a skill (NOT_CHECKABLE) are never checked: reporting
 * "0 of 6 resumes" for them would be misleading.
 *
 * Pure (no I/O).
 */

/** Lower case, anything but letters / digits / + / # → one space ("Node.js" → "node js", "C++" → "c++"). */
export const normSkill = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9+#]+/g, " ")
    .trim();

export const SKILL_FORMS: Record<string, string[]> = {
  "react js": ["react", "react js", "reactjs"],
  "node js": ["node", "node js", "nodejs"],
  "next js": ["next js", "nextjs"],
  "express js": ["express", "express js", "expressjs"],
  javascript: ["javascript", "java script", "es6"],
  typescript: ["typescript", "type script"],
  html: ["html", "html5"],
  css: ["css", "css3"],
  sql: ["sql", "mysql", "postgresql", "postgres", "sqlite", "pl sql", "t sql", "sql server"],
  postgresql: ["postgresql", "postgres"],
  powerbi: ["powerbi", "power bi"],
  excel: ["excel", "ms excel"],
  dsa: ["dsa", "data structures", "data structure", "leetcode"],
  genai: ["genai", "gen ai", "generative ai", "llm", "llms", "large language model", "large language models"],
  llm: ["llm", "llms", "large language model", "large language models"],
  rag: ["rag", "retrieval augmented", "retrieval augmented generation"],
  "agentic ai": ["agentic", "ai agent", "ai agents", "multi agent", "langgraph", "crewai"],
  "ai ml": ["ai ml", "machine learning", "deep learning", "ml"],
  "rest apis": ["rest api", "rest apis", "restful", "rest"],
  "api testing": ["api testing", "postman"],
  "automation testing": ["automation testing", "test automation", "automated testing", "selenium", "playwright", "cypress"],
  aws: ["aws", "amazon web services"],
  "google cloud platform gcp": ["gcp", "google cloud"],
  kubernetes: ["kubernetes", "k8s"],
  go: ["golang"],
  net: ["dotnet", "net core", "net framework", "asp net"],
  "asp net core": ["asp net", "net core"],
  "scikit learn": ["scikit learn", "sklearn", "scikit"],
  "computer networking": ["computer networking", "computer networks", "networking"],
  "cyber security": ["cyber security", "cybersecurity"],
};

export const NOT_CHECKABLE = ["ai native"];

const squeeze = (s: string) => normSkill(s).replace(/ /g, "");

/**
 * Every spelling of a skill someone asks about, normalised: "Power BI" → power bi, powerbi; "React" → react, react js, reactjs.
 * A skill that is only ONE form of a wider one ("machine learning" of "AI/ML") also finds the wider name, but never SQL from "MySQL".
 */
export function formsOf(skill: string): string[] {
  const n = normSkill(skill);
  if (!n) return [];
  const out = new Set([n, squeeze(n)]);
  const keys = Object.keys(SKILL_FORMS);
  const exact = keys.filter((k) => squeeze(k) === squeeze(n) || (k.startsWith(`${n} `) && SKILL_FORMS[k].includes(n)));
  for (const k of exact) [k, ...SKILL_FORMS[k]].forEach((f) => out.add(f));
  if (!exact.length) for (const k of keys) if (k !== "sql" && SKILL_FORMS[k].includes(n)) out.add(k);
  return Array.from(out);
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** The table as SQL rows: (normalised skill, its forms). */
export const skillFormsValues = () =>
  Object.entries(SKILL_FORMS)
    .map(([k, forms]) => `(${lit(k)}, array[${forms.map(lit).join(",")}])`)
    .join(", ");

export const notCheckableList = () => NOT_CHECKABLE.map(lit).join(", ");
