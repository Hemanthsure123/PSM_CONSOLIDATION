/**
 * Must-haves, one by one (pure; tested in scripts/mandatory-items-selftest.ts).
 *
 * Why (a run of 14 Dec 2026): the judge gave ONE yes/no for a ten-item must-have list, and the
 * program's own text check skipped every line containing "/" or "or". 226 of 244 applicants failed the gate —
 * all 21 of the strongest among them — while 10 of the 13 it shortlisted never named the "MLflow / Kubeflow /
 * SageMaker" item at all. So:
 *  - the list is split into numbered items, each with its alternatives ("AWS / Azure / GCP (at least one)");
 *  - the judge answers PER ITEM (shown in work / only listed / missing, with a quote);
 *  - a program check overrules a "shown" whose quote isn't in the résumé, and a tool item none of whose
 *    alternatives the résumé names anywhere;
 *  - the shortlist then works with the list of missing items (domain-scoring.ts), never one boolean.
 */

export interface MandatoryItem {
  /** 1-based number the judge answers with. */
  n: number;
  /** The item as the team wrote it, tidied ("AWS / Azure / Google Cloud (at least one)"). */
  label: string;
  /** Alternatives any one of which satisfies it ("AWS", "Azure", "Google Cloud"); one entry when there is no choice. */
  options: string[];
  /** Concrete tools / technologies (names a program can look for), not a skill area like "ML fundamentals". */
  concrete: boolean;
  /** Names that show a category is met ("a frontend framework (React / Angular)" → React, Angular). */
  examples?: string[];
  /** About studies ("CS / IT degree"): naming it in the education part is enough. */
  education?: boolean;
}

export type ItemStatus = "shown" | "listed" | "missing";

export interface ItemVerdict {
  n: number;
  status: ItemStatus;
  quote: string;
}

export interface MandatoryCheck {
  /** Items shown in a project, internship or job. */
  met: string[];
  /** Items named only in the Skills list / summary / a certificate — not shown in work. */
  listedOnly: string[];
  /** Items the résumé doesn't show at all. */
  missing: string[];
  /** Items the program overruled ("shown" with a quote that isn't in the résumé, or a tool it never names). */
  overruled: string[];
  total: number;
}

/** Words that make an item a skill AREA (judged by the model) rather than a nameable tool. */
const ABSTRACT =
  /\b(fundamentals?|basics?|concepts?|knowledge|understanding|experience|practical|hands[- ]on|implementation|exposure|ability|skills?|proficien\w*|familiar\w*|strong|good|solid|working|design|development|engineering|analysis|thinking|communication|problem[- ]solving|debugging|testing|programming|projects?|process\w*|management|agents?|dsa|oops?|data structures?|algorithms?|ai-native)\b/i;

const CHOICE_TAIL = /\(?\s*(at\s+least\s+one|any\s+one|any\s+of\s+(these|them|the\s+above)|one\s+of\s+(these|them|the\s+above)|either)\s*\)?\s*$/i;

/** Tidy one line: bullets, numbering and trailing punctuation off. */
const tidy = (s: string) =>
  s
    .replace(/^[\s•▪●◦*\-–—]+/, "")
    .replace(/^\(?\d{1,2}[.)]\s+/, "")
    .replace(/[\s.;,:]+$/, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The team's must-have text → numbered items. Lines (or ";" / "•") are items; inside an item, "/" , " or "
 * and — when the item says "at least one" — commas separate alternatives. "Python" → one option.
 */
/** "Must have: Python" → "Python". */
const LEAD_IN = /^(?:must[- ]?haves?|mandatory(?: skills?)?|required(?: skills?)?|requirements?|skills?)\s*[:\-–—]\s*/i;
/** Nothing a résumé can be checked for: "Good projects", "Good communication", "6 months experience". */
const NOT_CHECKABLE = /^(?:(?:good|strong|solid|excellent|real|relevant)\s+)*(?:projects?|communication(?: skills?)?|attitude|team ?work|team player|problem[- ]solving(?: skills?)?|academics?|resume|profile|candidates?)$|^\d+\+?\s*(?:-|to|–)?\s*\d*\s*(?:months?|years?|yrs?)(?:\s+(?:of\s+)?experience)?$/i;
/** Where or when someone can work: the team asks the person, a résumé doesn't say it. */
const AVAILABILITY = /\b(on-?site|relocat\w*|work from|(?<!microsoft |ms )office(?! 365)|offline drive|attend|immediate(?:ly)? join\w*|notice period|bond|shifts?|communication skills?|excellent communication|good communication)\b/i;
const EDUCATION = /\b(degree|b\.?\s?tech|b\.?e\.?|m\.?\s?tech|bca|mca|graduat\w*|cgpa|semester|passing year)\b/i;
/** A real name is written like one ("React Native", "GitHub Actions"); a lower-case phrase ("state management") is judged. */
const looksLikeName = (o: string) => {
  const words = o.split(/\s+/);
  if (ABSTRACT.test(o) || words.length > 3) return false;
  return words.length === 1 || Boolean(ALIASES[o.toLowerCase()]) || words.every((w) => /[A-Z0-9+#.]/.test(w));
};
/** Slashes that are part of one name, not a choice. */
const ONE_NAME = /^(?:ci\/cd|tcp\/ip|a\/b|ui\/ux|ai\/ml|ml\/ai|i\/o|pl\/sql|t\/sql|qa\/testing)$/i;
/** Split at a separator that is not inside brackets. */
function splitOutside(line: string, sep: RegExp): string[] {
  const kept: string[] = [];
  const masked = line.replace(/\([^()]*\)/g, (m) => `\u0001${kept.push(m) - 1}\u0002`);
  return masked.split(sep).map((p) => p.replace(/\u0001(\d+)\u0002/g, (_, i) => kept[Number(i)]).trim()).filter(Boolean);
}

/**
 * One line → its items. A comma list is several must-haves ("React, JavaScript"; "Node.js or Express.js, Python") unless it
 * offers a choice: "Express.js, NestJS or Gin" — only the last part has "or" — or "… (at least one)". Reading
 * "React, JavaScript" as one item made the tool look for that exact pair of words (a run of 14 Dec 2026).
 */
export function isCommaChoice(line: string): boolean {
  const withOr = splitOutside(line, /\s*,\s*/).map((p) => /\bor\b/i.test(p.replace(/\([^()]*\)/g, "")));
  return withOr.length >= 2 && withOr[withOr.length - 1] && withOr.filter(Boolean).length === 1;
}

export function splitCommaList(line: string): string[] {
  if (CHOICE_TAIL.test(line)) return [line];
  // A comma inside brackets lists examples of one item. (Any bracket used to keep the whole line as ONE item, so a
  // ten-item must-have was answered with one yes: accuracy test of 17 Dec 2026.)
  const parts = splitOutside(line, /\s*,\s*(?:and\s+)?/i);
  if (parts.length < 2) return [line];
  if (isCommaChoice(line)) return [line];
  return parts.every((p) => p.replace(/\([^()]*\)/g, "").trim().split(/\s+/).length <= 9) ? parts : [line];
}

export function parseMandatory(text: string): MandatoryItem[] {
  const out: MandatoryItem[] = [];
  const seen = new Set<string>();
  for (const raw of (text ?? "").split(/\n|;|•/).flatMap((l) => splitCommaList(tidy(l).replace(LEAD_IN, "")))) {
    const label = tidy(raw).replace(LEAD_IN, "");
    if (NOT_CHECKABLE.test(label) || (AVAILABILITY.test(label) && !/\bexperience\b|\bskills?\b.*\bin\b/i.test(label))) continue;
    if (!label || label.length < 2) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const choice = CHOICE_TAIL.test(label);
    const body = label.replace(CHOICE_TAIL, "").replace(/\s*\([^)]*\)\s*$/, "").trim();
    // Split on "/" and " or " always; on commas only when the item explicitly offers a choice.
    let options = body
      .split(choice || isCommaChoice(body) ? /\s*\/\s*|\s*,?\s+or\s+|\s*,\s*/i : /\s*\/\s*|\s+or\s+/i)
      .map((o) => o.trim())
      .filter(Boolean);
    // "CI/CD", "TCP/IP", "A/B testing": a name with a slash in it, not a choice. "Python/JavaScript" is a choice.
    if (!choice && ONE_NAME.test(body.split(" ")[0] ?? "")) options = [body];
    if (!options.length) options = [body || label];
    const education = EDUCATION.test(label);
    const concrete = !education && options.every(looksLikeName);
    // "a frontend framework (React/Angular)": the bracket names what counts. Looking for the words "a frontend framework"
    // reported it missing on every strong web developer's résumé (accuracy test of 17 Dec 2026).
    const bracket = choice ? "" : (/\(([^()]+)\)\s*$/.exec(label)?.[1] ?? "");
    const examples = concrete ? [] : bracket.split(/\s*[/,]\s*|\s+or\s+/i).map((o) => o.replace(/\.{2,}|…/g, "").trim()).filter((o) => o && looksLikeName(o) && /[A-Z0-9+#.]/.test(o));
    out.push({
      n: out.length + 1,
      label,
      options: options.slice(0, 12),
      concrete,
      ...(examples.length ? { examples: examples.slice(0, 12) } : {}),
      ...(education ? { education: true } : {}),
    });
    if (out.length >= 25) break;
  }
  return out;
}

/** The numbered list as the judge sees it. */
export function numberedMandatory(items: MandatoryItem[]): string {
  return items.map((i) => `${i.n}. ${i.label}`).join("\n");
}

// ── Naming checks ───────────────────────────────────────────────────────────

/** Other spellings a résumé uses for the same thing (lower case). */
const ALIASES: Record<string, string[]> = {
  aws: ["amazon web services", "ec2", "s3", "lambda", "sagemaker", "bedrock", "dynamodb", "ecs", "eks"],
  azure: ["microsoft azure", "azure openai", "azure ml"],
  gcp: ["google cloud", "google cloud platform", "vertex ai", "bigquery", "cloud run", "gke"],
  "google cloud": ["gcp", "google cloud platform", "vertex ai", "bigquery", "cloud run", "gke"],
  "scikit-learn": ["sklearn", "scikit learn"],
  sklearn: ["scikit-learn", "scikit learn"],
  tensorflow: ["tf.keras", "keras"],
  pytorch: ["torch"],
  postgresql: ["postgres"],
  postgres: ["postgresql"],
  kubernetes: ["k8s"],
  typescript: ["ts"],
  "machine learning": ["ml"],
  "deep learning": ["dl", "neural network", "cnn", "lstm", "transformer"],
  llms: ["llm", "large language model", "gpt", "gemini", "claude", "llama"],
  llm: ["llms", "large language model", "gpt", "gemini", "claude", "llama"],
  genai: ["generative ai", "gen ai", "llm"],
  "generative ai": ["genai", "gen ai", "llm"],
  sql: ["mysql", "postgresql", "postgres", "sqlite", "t-sql", "pl/sql", "bigquery", "snowflake"],
  mlflow: ["ml flow"],
  // A language is shown by work done in its own frameworks: a reviewer reads a PyTorch project as Python work,
  // a Spring Boot service as Java work. Only libraries that exist for that one language are listed.
  python: ["pytorch", "torch", "tensorflow", "keras", "scikit-learn", "sklearn", "pandas", "numpy", "django", "flask", "fastapi", "jupyter", "huggingface", "hugging face transformers", "opencv-python", "pyspark", "streamlit"],
  java: ["spring boot", "springboot", "spring mvc", "hibernate", "maven", "gradle", "jdbc", "jpa"],
  javascript: ["js", "typescript", "react", "react.js", "reactjs", "node.js", "nodejs", "express.js", "expressjs", "next.js", "nextjs", "vue", "vue.js", "angular"],
  "node.js": ["nodejs", "node js", "express"],
  // Nobody builds a React or Next.js front end without HTML and CSS, and most résumés don't say so.
  html: ["html5", "react", "reactjs", "next.js", "nextjs", "angular", "vue", "tailwind", "bootstrap", "ejs"],
  css: ["css3", "scss", "sass", "tailwind", "bootstrap", "material ui", "react", "reactjs", "next.js", "nextjs", "angular", "vue"],
  embeddings: ["embedding", "vector", "faiss", "chroma", "chromadb", "pinecone", "qdrant", "pgvector", "weaviate"],
  rag: ["retrieval-augmented", "retrieval augmented"],
  git: ["github", "gitlab", "bitbucket"],
  "rest apis": ["rest api", "restful", "api", "apis", "fastapi", "express"],
  "rest api": ["rest apis", "restful", "api", "apis", "fastapi", "express"],
  apis: ["api", "rest", "restful", "fastapi", "express", "graphql"],
  "ai/ml": ["machine learning", "deep learning", "ml", "llm", "ai", "genai"],
  "react.js": ["react", "reactjs"],
  react: ["react.js", "reactjs"],
};

const squeeze = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#]/g, "");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Does the text name this option (word-bounded, punctuation-insensitive for multi-word / dotted names)? */
export function namesOption(option: string, text: string, squeezedText = squeeze(text)): boolean {
  const o = option.toLowerCase().trim();
  if (!o) return false;
  const forms = [o, ...(ALIASES[o] ?? [])];
  for (const f of forms) {
    const sq = squeeze(f);
    if (sq.length < 2) continue;
    // Short / plain names: whole word, so "R" or "Go" don't match inside other words.
    if (/^[a-z0-9+#]+$/.test(f)) {
      if (new RegExp(`(^|[^a-z0-9+#])${escape(f)}([^a-z0-9+#]|$)`, "i").test(text)) return true;
    } else if (sq.length >= 4 && squeezedText.includes(sq)) {
      return true;
    } else if (new RegExp(`(^|[^a-z0-9])${escape(f)}([^a-z0-9]|$)`, "i").test(text)) {
      return true;
    }
  }
  return false;
}

/** The concrete items none of whose options the text names anywhere. */
export function itemsNeverNamed(items: MandatoryItem[], text: string): MandatoryItem[] {
  const sq = squeeze(text);
  return items.filter((i) => i.concrete && !i.options.some((o) => namesOption(o, text, sq)));
}

/** Is a quote really in the text (spacing / punctuation / case ignored; 12+ characters)? */
export function quoteInText(quote: string, text: string): boolean {
  const q = squeeze(quote);
  if (q.length < 12) return false;
  return squeeze(text).includes(q);
}

// ── Combining the judge's answer with the program's checks ──────────────────

/** The judge's raw per-item answer → verdicts (unknown numbers dropped, one per item, missing items = "missing"). */
export function normalizeVerdicts(raw: unknown, items: MandatoryItem[]): ItemVerdict[] | null {
  if (!Array.isArray(raw) || !items.length) return null;
  const byN = new Map<number, ItemVerdict>();
  for (const x of raw) {
    const o = x && typeof x === "object" ? (x as Record<string, unknown>) : null;
    if (!o) continue;
    const n = Math.round(Number(o.n ?? o.item ?? o.index));
    if (!Number.isFinite(n) || n < 1 || n > items.length || byN.has(n)) continue;
    const s = String(o.status ?? "").toLowerCase();
    const status: ItemStatus = s === "shown" || s === "met" || s === "used" ? "shown" : s === "listed" ? "listed" : "missing";
    byN.set(n, { n, status, quote: typeof o.quote === "string" ? o.quote.replace(/\s+/g, " ").trim().slice(0, 300) : "" });
  }
  if (!byN.size) return null;
  return items.map((i) => byN.get(i.n) ?? { n: i.n, status: "missing" as const, quote: "" });
}

/**
 * The final per-item result. `work` = the résumé's projects / experience / achievements (no Skills / summary),
 * `full` = the whole résumé. A "shown" item needs its quote in `work` (or, when the sections couldn't be
 * separated, in `full`); a concrete item named nowhere in `full` is missing whatever the judge said, and one
 * named only outside `work` is "listed".
 */
export function checkMandatory(
  items: MandatoryItem[],
  verdicts: ItemVerdict[] | null,
  text: { work: string; full: string; workTrusted: boolean },
  modelSaysAllMet: boolean,
): MandatoryCheck {
  const met: string[] = [];
  const listedOnly: string[] = [];
  const missing: string[] = [];
  const overruled: string[] = [];
  const evidence = text.workTrusted && text.work.trim() ? text.work : text.full;
  const fullSq = squeeze(text.full);
  const workSq = squeeze(evidence);
  for (const item of items) {
    const v = verdicts?.find((x) => x.n === item.n);
    // No per-item answer (older / looser model output): the model's single yes/no, checked below for tools.
    let status: ItemStatus = v ? v.status : modelSaysAllMet ? "shown" : "missing";
    if (status === "shown" && v && v.quote && !quoteInText(v.quote, text.full)) {
      // A quote the résumé doesn't contain proves nothing — fall back to whether the item is named in the work.
      status = item.concrete && item.options.some((o) => namesOption(o, evidence, workSq)) ? "shown" : "listed";
      if (status !== "shown") overruled.push(item.label);
    }
    if (item.concrete) {
      const inFull = item.options.some((o) => namesOption(o, text.full, fullSq));
      const inWork = item.options.some((o) => namesOption(o, evidence, workSq));
      if (!inFull && status !== "missing") {
        overruled.push(item.label);
        status = "missing";
      } else if (!inWork && status === "shown" && text.workTrusted) {
        overruled.push(item.label);
        status = "listed";
      } else if (status !== "shown" && inWork && text.workTrusted) {
        // The tool is named in a project / job line the judge overlooked: a strong profile must not be lost to a
        // missed word (recall first). Only when the sections were separated cleanly, so it really is work text.
        status = "shown";
      } else if (status === "missing" && inFull) {
        status = "listed";
      }
    }
    // A category with named examples, or studies: a name in the work (studies: anywhere on the résumé) is enough.
    if (status !== "shown" && item.examples?.some((o) => namesOption(o, evidence, workSq))) status = "shown";
    if (status === "listed" && item.education) status = "shown";
    (status === "shown" ? met : status === "listed" ? listedOnly : missing).push(item.label);
  }
  return { met, listedOnly, missing, overruled: [...new Set(overruled)], total: items.length };
}
