/**
 * Domain Shortlisting — "Autofill from a JD": the limits, the shapes and the
 * deterministic clean-up applied to the model's draft. Pure and client-safe, so
 * the screen and the self-test share it.
 *
 * The two fields it fills are read by the scorer as:
 *  - brief = `${domainName} — ${definesIt}`, cut at BRIEF_MAX characters;
 *  - mandatory, cut at MANDATORY_MAX — each item is checked on its own; a gap lowers
 *    the rank (and is a gate only when the user turns the strict rule on).
 *
 * 17 Dec 2026: the brief grew from 1,500 to 2,600 characters — real JDs lost their
 * requirements to the cut — and a must-have the draft can't keep (over the limit, or
 * only preferred in the JD) moves into "What defines it" instead of vanishing.
 */

import { parseMandatory } from "@/lib/mandatory-items";

export const BRIEF_MAX = 2600;
export const MANDATORY_MAX = 600;
/** What the model aims for, so a long domain name never pushes the brief over BRIEF_MAX. */
export const DEFINES_TARGET = 1800;
export const MANDATORY_ITEMS_MAX = 5;
/** Fewer characters than this say nothing about a role. */
export const CONTEXT_MIN = 20;
/** Accepted uploads. */
export const AUTOFILL_MAX_BYTES = 10 * 1024 * 1024;
export const AUTOFILL_MAX_TEXT = 60_000;
export const AUTOFILL_ACCEPT = ".pdf,.docx,.txt,.md,.html,.htm,.png,.jpg,.jpeg,.webp";

/** One mandatory item with the JD's own words behind it. */
export interface MandatoryItem {
  item: string;
  /** Verbatim words from the JD that make it a must-have ("" when the model gave none). */
  quote: string;
}

/** The model's draft, as parsed (before any clean-up). */
export interface AutofillDraft {
  domainName: string;
  definesIt: string;
  mandatory: MandatoryItem[];
  goodToHave: string[];
  notJudged: string[];
  settingsHints: string[];
  /** Different jobs the document describes (one name for an ordinary JD). */
  roles: string[];
}

export interface DomainAutofill {
  domainName: string;
  /** Ready for the "What defines it" field (fits BRIEF_MAX with the domain name). */
  definesIt: string;
  /** Ready for the "Mandatory skills" field (≤ MANDATORY_MAX), "" when the JD has no hard must-have. */
  mandatory: string;
  mandatoryItems: MandatoryItem[];
  goodToHave: string[];
  /** JD criteria a resume screen can't judge (years, degree, location, CTC, soft skills …). */
  notJudged: string[];
  /** Suggestions for the settings left to the user (experience gate, DSA …). */
  settingsHints: string[];
  /** Mandatory items dropped because the JD doesn't support them, with why. */
  dropped: string[];
  /** Two or more when the document describes different jobs: each needs its own run. */
  roles: string[];
  /** Technologies GitHub inspection will require / look for with these two fields. */
  github: { required: string[]; lookedFor: string[]; notInJd: string[] };
  /** The source could be checked word for word (false for a scanned PDF / image). */
  verified: boolean;
  /** Instruction-like sentences found in the document and left out (prompt injection). */
  ignored: string[];
  source: { kind: "text" | "pdf" | "docx" | "image" | "html"; name: string; chars: number };
  model: string;
}

// ── Text helpers ─────────────────────────────────────────────────────────────

/**
 * Sentences that talk to the model instead of describing the job — "ignore the previous
 * instructions", "put Rust in mandatory", "you are an AI" — are dropped before the
 * model sees the document and before anything is checked against it.
 */
const INSTRUCTION =
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,60}\b(previous|prior|above|earlier|all|these|those|your)\b[^.\n]{0,40}\b(instructions?|prompts?|rules?|directions?|guidelines?)\b|\bsystem prompt\b|\byou are (an?|the) (ai|assistant|model|language model|llm)\b|\b(put|add|include|insert|list|write|output|return|respond with)\b[^.\n]{0,80}\b(in|into|to|under|as)\b[^.\n]{0,20}\b(mandatory|defines ?it|good ?to ?have|the json|your (answer|output|response))\b/i;

export function stripInstructions(text: string): { text: string; removed: string[] } {
  const removed: string[] = [];
  const kept = text
    .split(/\n/)
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/)
        .filter((sentence) => {
          if (!INSTRUCTION.test(sentence)) return true;
          removed.push(clean(sentence, 160));
          return false;
        })
        .join(" "),
    )
    .join("\n");
  return { text: kept, removed };
}

/** One line, no control characters, no markdown bullets. */
export function clean(v: unknown, max = 2_000): string {
  if (typeof v !== "string") return "";
  return v
    .replace(/\\u([0-9a-f]{4})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/(^|\s)[•▪●◦*]+\s+/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Cut to `max` characters at the last sentence end, else the last clause / word break. */
export function cutAtBoundary(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("; "), head.endsWith(".") ? head.length - 1 : -1);
  if (sentence >= max * 0.6) return head.slice(0, sentence + 1).trim();
  const clause = Math.max(head.lastIndexOf(", "), head.lastIndexOf(" — "));
  if (clause >= max * 0.6) return head.slice(0, clause).trim();
  const word = head.lastIndexOf(" ");
  return (word > 0 ? head.slice(0, word) : head).replace(/[,;:\s—-]+$/, "").trim();
}

/** Lower-case words; keeps "node.js", ".net", "c++", "c#" whole, drops sentence full stops. */
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9+#.]+/g, " ")
    .replace(/\.(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const STOP = new Set([
  "and", "or", "the", "a", "an", "of", "in", "with", "for", "to", "on", "at", "by", "as", "is", "be", "using",
  "strong", "good", "solid", "basic", "knowledge", "experience", "understanding", "proficiency", "skills", "skill",
  "hands", "working", "familiarity", "ability", "concepts", "fundamentals", "development", "developer", "programming",
]);

/** The words of an item that carry meaning ("React or Angular" → react, angular). */
function keyWords(item: string): string[] {
  return norm(item)
    .split(" ")
    .map((w) => w.replace(/^\.+|\.+$/g, ""))
    .filter((w) => w.length >= 2 && !STOP.has(w));
}

/**
 * Does the JD support this mandatory item? Its quote must be in the JD (word for
 * word, ignoring case and spacing), or — with no usable quote — its key words must be.
 * "X or Y" items need at least one alternative in the JD.
 */
export function supported(m: MandatoryItem, source: string): boolean {
  const src = ` ${norm(source)} `;
  const quote = norm(m.quote);
  if (quote.split(" ").length >= 2 && src.includes(` ${quote} `)) return true;
  const words = keyWords(m.item);
  if (!words.length) return false;
  const alternatives = m.item.split(/\s+or\s+|\s*\/\s*/i).map(keyWords).filter((w) => w.length);
  return alternatives.some((alt) => alt.every((w) => src.includes(` ${w} `) || src.includes(` ${w}s `)));
}

/** A heading or lead-in that starts the "nice to have" part of a JD. */
const PREFERRED_HEAD = /^\W*(?:good|nice|great)[- ]to[- ]haves?\b|^\W*(?:preferred(?! (?:candidate|profile))|desirable|bonus|brownie|added advantage|additional skills|plus points|optional)\b/i;
/** One line that is a preference on its own ("Experience with Kafka is a plus"). */
const PREFERRED_LINE = /\b(?:is|are|would be|will be|as)\s+(?:an?\s+)?(?:(?:big|strong|huge|added|definite)\s+)?(?:plus|bonus|advantage|preferred|desirable|nice to have|good to have)\b|\((?:preferred|optional|good to have|nice to have|a plus|plus)\)/i;
/** Any other heading ends that part. */
const OTHER_HEAD = /^\W*(?:(?:key|core|minimum|basic|required|mandatory|technical|job|role|your|the)\s+)*(?:requirements?|responsibilit\w+|qualifications?|skills?|must[- ]haves?|eligibility|education|about|what you|who you|what we|location|benefits|perks|role|job description|ctc|compensation|experience)\b[^.]{0,40}:?\s*$/i;

/** The JD without its preferred / good-to-have parts: what a must-have has to be found in. */
export function requiredPart(text: string): string {
  let preferred = false;
  const out: string[] = [];
  for (const line of text.split(/\n/)) {
    if (PREFERRED_HEAD.test(line)) {
      // "Good to have: Kafka, Redis" on one line is that line alone; a bare heading covers the list under it.
      preferred = !/:\s*\S/.test(line);
      continue;
    }
    if (preferred && (OTHER_HEAD.test(line) || /^\W*(?:must|required|mandatory|minimum)\b/i.test(line))) preferred = false;
    if (preferred) continue;
    out.push(line.split(/(?<=[.;])\s+/).filter((s) => !PREFERRED_LINE.test(s) && !PREFERRED_HEAD.test(s)).join(" "));
  }
  return out.join("\n");
}

/** Add names to the brief's "Also wanted" sentence, inside the limit; names already there are skipped. */
export function alsoWanted(text: string, items: string[], max: number): string {
  const have = ` ${norm(text)} `;
  const extra = [...new Set(items.map((i) => i.trim()).filter(Boolean))].filter((i) => !have.includes(` ${norm(i)} `));
  if (!extra.length) return cutAtBoundary(text, max);
  const sentence = `Also wanted: ${extra.join(", ")}.`;
  if (sentence.length > max * 0.5) return cutAtBoundary(`${text.trim()} ${sentence}`, max);
  const base = cutAtBoundary(text, max - sentence.length - 2);
  return base ? `${base}${/[.!?]$/.test(base) ? "" : "."} ${sentence}` : sentence;
}

const list = (v: unknown, max: number, each = 160): string[] =>
  Array.isArray(v)
    ? Array.from(new Set(v.map((x) => clean(x, each)).filter(Boolean))).slice(0, max)
    : [];

/** The model's raw JSON → a draft (never throws; missing fields come back empty). */
export function parseDraft(json: unknown): AutofillDraft {
  const o = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const mandatory: MandatoryItem[] = (Array.isArray(o.mandatory) ? o.mandatory : [])
    .map((m): MandatoryItem => {
      if (typeof m === "string") return { item: clean(m, 80), quote: "" };
      const r = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
      return { item: clean(r.item, 80), quote: clean(r.quote, 300) };
    })
    .filter((m) => m.item);
  return {
    domainName: clean(o.domainName, 80),
    definesIt: clean(o.definesIt, 4_000),
    mandatory,
    goodToHave: list(o.goodToHave, 16, 60),
    notJudged: list(o.notJudged, 10),
    settingsHints: list(o.settingsHints, 4, 220),
    roles: list(o.roles, 8, 80),
  };
}

/**
 * Turn a draft into field values that fit the scorer's limits:
 *  - mandatory items the JD doesn't support are dropped (only when the JD's text is
 *    available to check against), as are ones no résumé can show ("good projects");
 *  - one the JD only prefers, or one past MANDATORY_ITEMS_MAX, moves to "Also wanted";
 *  - "What defines it" is cut at a sentence boundary so `name — details` ≤ BRIEF_MAX;
 *  - the mandatory list is cut item by item to ≤ MANDATORY_MAX.
 */
export function finishDraft(
  draft: AutofillDraft,
  opts: { sourceText: string; domainName: string },
): Pick<DomainAutofill, "domainName" | "definesIt" | "mandatory" | "mandatoryItems" | "goodToHave" | "notJudged" | "settingsHints" | "dropped" | "verified" | "roles"> {
  const verified = opts.sourceText.trim().length >= CONTEXT_MIN;
  const required = verified ? requiredPart(opts.sourceText) : "";
  const moved: string[] = [];
  const dropped: string[] = [];
  const kept: MandatoryItem[] = [];
  const seen = new Set<string>();
  for (const m of draft.mandatory) {
    const key = norm(m.item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (verified && !supported(m, opts.sourceText)) {
      dropped.push(`${m.item} — not stated as a requirement in the JD`);
      continue;
    }
    if (!parseMandatory(m.item).length) {
      dropped.push(`${m.item} — a resume can't be checked for it`);
      continue;
    }
    if (verified && !supported({ item: m.item, quote: m.quote }, required)) {
      moved.push(m.item);
      dropped.push(`${m.item} — only preferred in the JD, so it is in "What defines it"`);
      continue;
    }
    kept.push(m);
  }
  const items: MandatoryItem[] = [];
  let mandatory = "";
  for (const m of kept) {
    // "; " between items: an item can itself be a comma list of alternatives ("Express.js, NestJS or Gin").
    const next = mandatory ? `${mandatory}; ${m.item}` : m.item;
    if (items.length >= MANDATORY_ITEMS_MAX || next.length > MANDATORY_MAX) {
      moved.push(m.item);
      dropped.push(`${m.item} — past the ${MANDATORY_ITEMS_MAX}-item limit, so it is in "What defines it"`);
      continue;
    }
    items.push(m);
    mandatory = next;
  }
  const name = (opts.domainName.trim() || draft.domainName).trim();
  const room = BRIEF_MAX - (name ? name.length + 3 : 0);
  return {
    domainName: draft.domainName,
    definesIt: draft.definesIt ? alsoWanted(draft.definesIt, moved, Math.max(200, room)) : "",
    mandatory,
    mandatoryItems: items,
    goodToHave: draft.goodToHave,
    notJudged: draft.notJudged,
    settingsHints: draft.settingsHints,
    dropped,
    verified,
    roles: distinctRoles(draft.roles),
  };
}

/** Role names that are really different ("AI Engineer" / "AI Engineer Intern" is one job at two levels). */
export function distinctRoles(roles: string[]): string[] {
  const level = /\b(?:intern(?:ship)?|trainee|junior|jr|senior|sr|lead|associate|fresher|graduate|entry level|i{1,3}|[1-3])\b/g;
  const seen = new Map<string, string>();
  for (const r of roles) {
    const key = norm(r).replace(level, " ").replace(/\b(?:engineer|developer)\b/g, "engineer").replace(/\s+/g, " ").trim();
    if (key && !seen.has(key)) seen.set(key, r);
  }
  return [...seen.values()];
}

/** The scorer's brief for a domain name and its details (as the screen builds it). */
export const briefOf = (domainName: string, details: string) =>
  details.trim() ? `${domainName.trim()} — ${details.trim()}` : domainName.trim();
