/**
 * "Ask the pool" — the name resolver: question text → people and companies, in memory (~0 ms, no DB).
 *
 * Algorithm (pure functions, unit-tested in scripts/chat-resolver-selftest.ts):
 *  - normalise: NFKD, strip accents, lower-case, punctuation → space, drop single-letter initials;
 *  - people: every name token indexes the people who carry it. A question n-gram matches a person when
 *    ≥ 2 of their name tokens appear (exact, or Jaro-Winkler ≥ 0.92 for tokens ≥ 5 letters), or when a
 *    single token is unique to one person and is not a common word. Several people tied → ambiguous
 *    (the engine asks which one). Pronouns are never guessed from names.
 *  - companies: normalised company names and aliases (suffixes like "pvt ltd", "technologies",
 *    ".ai" removed) matched as whole n-grams of the question; long single tokens also fuzzily.
 */

export interface PersonRef {
  uid: string;
  name: string;
}

export interface Roster {
  people: PersonRef[];
  companies: string[];
  /** lower-cased variant spelling → canonical company name (companyAliases). */
  companyAliases?: Record<string, string>;
}

export interface PersonMatch extends PersonRef {
  score: number;
  matched: string[];
  /** every matched word is spelt exactly as in the name (a one-word match must be exact to name anyone, 2026-12-27) */
  exact?: boolean;
}

export interface Resolution {
  people: PersonMatch[];
  /** Several people matched equally well (e.g. a first name shared by many). */
  ambiguousPeople: PersonMatch[];
  companies: string[];
}

const STOP = new Set(
  (
    "a an the of in on at to for from by with and or not no is are was were be been has have had do does did what which who whom whose " +
    "how many much why when where list show give tell me us our all any each every top best most least count number total average avg " +
    "this that these those it its their his her them they he she you your i my we pool academy candidate candidates student students " +
    "people person profile profiles shared share shares company companies role roles job jobs applied apply application applications " +
    "selected rejected hired placed offer offers status stage round rounds month months year years lpa ctc month week today yesterday " +
    "marks score scores mentor mentors track tracks frontend backend fullstack full stack ai ml aiml data analyst developer engineer " +
    "intern internship sde sales business college colleges about details detail info information summary report daily weekly more " +
    "than less above below between per vs versus compare comparison rate ratio percent percentage why reason reasons drop dropped " +
    "interview interviews tr hr mr test exam assessment eligible eligibility batch november december october september august july " +
    "january february march april may june new latest last first second third get find please can could would should will"
  ).split(/\s+/),
);

export function normalize(s: string): string {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function tokens(s: string): string[] {
  return normalize(s)
    .split(" ")
    .filter((t) => t.length > 1);
}

/** Jaro-Winkler similarity (0..1). */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (!la || !lb) return 0;
  const range = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const ma = new Array<boolean>(la).fill(false);
  const mb = new Array<boolean>(lb).fill(false);
  let m = 0;
  for (let i = 0; i < la; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(lb, i + range + 1); j++) {
      if (mb[j] || a[i] !== b[j]) continue;
      ma[i] = mb[j] = true;
      m++;
      break;
    }
  }
  if (!m) return 0;
  let t = 0;
  for (let i = 0, k = 0; i < la; i++) {
    if (!ma[i]) continue;
    while (!mb[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const jaro = (m / la + m / lb + (m - t / 2) / m) / 3;
  let p = 0;
  while (p < 4 && p < la && p < lb && a[p] === b[p]) p++;
  return jaro + p * 0.1 * (1 - jaro);
}

const tokenSim = (q: string, n: string) => (q === n ? 1 : q.length >= 5 && n.length >= 5 ? jaroWinkler(q, n) : 0);

const COMPANY_SUFFIX = /\b(private limited|pvt ltd|pvt|ltd|limited|inc|llc|technologies|technology|tech|solutions|software|labs|india|corp|corporation|global|services|systems|group|co)\b/g;

export function companyKey(name: string): string {
  return normalize(String(name).replace(/\.(ai|io|com|in|co)\b/gi, " $1"))
    .replace(COMPANY_SUFFIX, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Initials written apart or together are one name: "a p moller" (A.P. Moller) = "ap moller" (AP Moller, 2026-12-25). */
const joinedInitials = (key: string) => key.replace(/\b[a-z](?: [a-z]\b)+/g, (m) => m.replace(/ /g, ""));

/** Company key without "ai" / "io" words (Neurofin AI Technologies → "neurofin"). */
const keyNoAi = (name: string) => companyKey(name).replace(/\b(ai|io)\b/g, " ").replace(/\s+/g, " ").trim();

/**
 * Spellings of one company across sheets → one canonical name. Two names are the same company when their keys
 * (suffixes like Pvt Ltd / Technologies / AI removed, case ignored) are equal, or when one key is a whole-word prefix
 * of the other ("A.P. Moller" ⊂ "A.P. Moller - Maersk"). The canonical name is the most used spelling (ties → shorter).
 * Input: [name, weight] (weight = rows that use the spelling). Output: lower-cased variant → canonical (only variants
 * that differ from their canonical). Pure.
 */
export function companyAliases(list: Array<[string, number]>): Record<string, string> {
  const names = new Map<string, number>();
  for (const [n, w] of list) {
    const name = String(n ?? "").trim();
    if (name) names.set(name, (names.get(name) ?? 0) + (Number(w) || 0));
  }
  const groups = new Map<string, Array<[string, number]>>();
  for (const [name, w] of names) {
    const k = keyNoAi(name);
    if (!k) continue;
    groups.set(k, [...(groups.get(k) ?? []), [name, w]]);
  }
  // whole-word prefix merges: the shorter key absorbs the longer one (only when the shorter key has ≥ 4 letters
  // and the prefix is unique — "tata" does not swallow two different "Tata …" companies)
  const keys = Array.from(groups.keys()).sort((a, b) => a.length - b.length);
  for (const short of keys) {
    if (!groups.has(short) || short.replace(/\s/g, "").length < 4) continue;
    const longer = keys.filter((k) => k !== short && groups.has(k) && k.startsWith(short + " "));
    if (longer.length !== 1) continue;
    groups.set(short, [...groups.get(short)!, ...groups.get(longer[0])!]);
    groups.delete(longer[0]);
  }
  const out: Record<string, string> = {};
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const canonical = members.slice().sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))[0][0];
    for (const [name] of members) if (name !== canonical) out[name.toLowerCase()] = canonical;
  }
  return out;
}

export interface RosterIndex {
  people: PersonRef[];
  byToken: Map<string, number[]>;
  nameTokens: string[][];
  companies: Array<{ name: string; key: string; keyNoAi: string }>;
}

export function buildIndex(roster: Roster): RosterIndex {
  const byToken = new Map<string, number[]>();
  const nameTokens = roster.people.map((p) => Array.from(new Set(tokens(p.name))));
  nameTokens.forEach((toks, i) => {
    for (const t of toks) {
      const list = byToken.get(t) ?? [];
      list.push(i);
      byToken.set(t, list);
    }
  });
  const seen = new Set<string>();
  const companies: RosterIndex["companies"] = [];
  const aliases = roster.companyAliases ?? {};
  const spellings = [...roster.companies, ...Object.keys(aliases)];
  for (const c of spellings) {
    const key = companyKey(c);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    // every spelling is a key; the NAME is always the canonical one
    companies.push({ name: aliases[c.toLowerCase()] ?? c, key, keyNoAi: keyNoAi(c) });
  }
  return { people: roster.people, byToken, nameTokens, companies };
}

/** People mentioned in free text. */
export function findPeople(index: RosterIndex, text: string): { people: PersonMatch[]; ambiguous: PersonMatch[] } {
  // a plural of a stop word is a stop word too: "rates" scored 0.93 against a pool first name like "Ratesh" and named that
  // person in "high selection rates" (2026-12-27 review)
  const q = tokens(text).filter((t) => !STOP.has(t) && !(t.endsWith("s") && STOP.has(t.slice(0, -1))) && !(t.endsWith("es") && STOP.has(t.slice(0, -2))) && !/^\d+$/.test(t));
  if (!q.length) return { people: [], ambiguous: [] };
  const scores = new Map<number, { hits: Set<string>; sim: number; exact: number }>();
  for (const qt of q) {
    // exact token hits via the index; fuzzy hits only for longer tokens (scan is fine at pool size)
    const exact = index.byToken.get(qt) ?? [];
    const cand = new Set<number>(exact);
    if (qt.length >= 5) {
      index.nameTokens.forEach((toks, i) => {
        if (toks.some((nt) => tokenSim(qt, nt) >= 0.92)) cand.add(i);
      });
    }
    for (const i of cand) {
      const best = Math.max(...index.nameTokens[i].map((nt) => tokenSim(qt, nt)));
      if (best < 0.92) continue;
      const s = scores.get(i) ?? { hits: new Set<string>(), sim: 0, exact: 0 };
      if (!s.hits.has(qt)) {
        s.hits.add(qt);
        s.sim += best;
        if (best >= 0.999) s.exact++;
      }
      scores.set(i, s);
    }
  }
  const matches: PersonMatch[] = [];
  for (const [i, s] of scores) {
    const toks = index.nameTokens[i];
    const hits = s.hits.size;
    if (hits >= 1) {
      matches.push({ ...index.people[i], score: s.sim / Math.max(toks.length, 1) + hits, matched: Array.from(s.hits), exact: s.exact === hits });
    }
  }
  if (!matches.length) return { people: [], ambiguous: [] };
  matches.sort((a, b) => b.score - a.score);
  const top = matches[0];
  const topHits = top.matched.length;
  // Single-token hits tie on the token alone: name length must not decide WHICH "Ravi" was meant.
  const tied = topHits === 1 ? matches.filter((m) => m.matched.length === 1) : matches.filter((m) => m.matched.length === topHits && Math.abs(m.score - top.score) < 0.15);
  if (topHits >= 2) {
    // full names win; several people can be named in one question ("compare A B and C D")
    const strong = matches.filter((m) => m.matched.length >= 2);
    const byTokenSet = new Map<string, PersonMatch[]>();
    for (const m of strong) {
      const k = m.matched.slice().sort().join(" ");
      byTokenSet.set(k, [...(byTokenSet.get(k) ?? []), m]);
    }
    const people: PersonMatch[] = [];
    const ambiguous: PersonMatch[] = [];
    for (const group of byTokenSet.values()) {
      if (group.length === 1) people.push(group[0]);
      else ambiguous.push(...group);
    }
    return { people, ambiguous };
  }
  // only single-token hits: one word names a person only when it is spelt exactly as in a name; a near word never does on its
  // own ("rates" ~ a first name like "Ratesh" took over "which candidates have high selection rates"), while a two-word name with one typo
  // still resolves above (2026-12-27 review)
  const single = tied.filter((m) => m.exact);
  // a long name one letter off ("zorvikander" for a pool "Zorvikandar") still names that one person when the question is about
  // a person's outcome ("i guess zorvikander is not hired"): only one near match, 7+ letters, very close (2026-12-26 review, r30)
  if (!single.length && tied.length === 1 && tied[0].matched[0].length >= 7 && /\b(?:hired|placed|selected|rejected|offers?|status|profiles?|sent|interviews?|cleared)\b/i.test(text)) {
    const qt = tied[0].matched[0];
    if (Math.max(...tokens(tied[0].name).map((nt) => tokenSim(qt, nt))) >= 0.95) return { people: tied, ambiguous: [] };
  }
  if (!single.length) return { people: [], ambiguous: [] };
  // unique → resolved; shared → ambiguous
  if (single.length === 1) return { people: single, ambiguous: [] };
  // …unless the words cover ONE person's whole name ("Sunil T" when the others are "Sunil Kumar …")
  const whole = single.filter((m) => tokens(m.name).length === m.matched.length);
  if (whole.length === 1) return { people: whole, ambiguous: [] };
  return { people: [], ambiguous: single.slice(0, 6) };
}

/** Companies mentioned in free text (whole n-gram match on normalised keys, fuzzy for long single words). */
export function findCompanies(index: RosterIndex, text: string): string[] {
  const norm = ` ${companyKey(text)} `;
  const joined = ` ${joinedInitials(companyKey(text))} `;
  const qt = tokens(text);
  // "blend 360" is Blend360, "mo engage" is MoEngage, "deccanai" is Deccan AI: the same letters with the spaces moved (2026-12-26)
  const words = companyKey(text).split(" ").filter(Boolean);
  const squashed = new Set<string>(words);
  for (let i = 0; i < words.length; i++) for (let n = 2; n <= 3 && i + n <= words.length; n++) squashed.add(words.slice(i, i + n).join(""));
  const found: Array<{ name: string; len: number }> = [];
  for (const c of index.companies) {
    const keys = [c.key, c.keyNoAi].filter((k) => k && k.length >= 3);
    let hit = keys.some((k) => norm.includes(` ${k} `) || joined.includes(` ${joinedInitials(k)} `));
    if (!hit) hit = keys.some((k) => k.replace(/ /g, "").length >= 5 && !STOP.has(k.replace(/ /g, "")) && squashed.has(k.replace(/ /g, "")));
    // typos of one-word companies ("Claix" → Calix); 5+ letters, not a common word
    if (!hit && !c.key.includes(" ") && c.key.length >= 5) hit = qt.some((t) => t.length >= 5 && !STOP.has(t) && jaroWinkler(t, c.key) >= 0.94);
    if (hit && !STOP.has(c.key)) found.push({ name: c.name, len: c.key.length });
  }
  // a longer company name wins over one it contains ("Zaggle" vs "Zaggle SDET")
  found.sort((a, b) => b.len - a.len);
  const out: string[] = [];
  for (const f of found) if (!out.includes(f.name) && !out.some((o) => companyKey(o).includes(companyKey(f.name)))) out.push(f.name);
  return out.slice(0, 5);
}

export function resolve(index: RosterIndex, text: string): Resolution {
  const p = findPeople(index, text);
  return { people: p.people, ambiguousPeople: p.ambiguous, companies: findCompanies(index, text) };
}

/** Resolves one name the planner extracted ("Ravi Kumar") to roster people, best first. */
export function resolvePersonName(index: RosterIndex, name: string): { match?: PersonRef; candidates: PersonRef[] } {
  const r = findPeople(index, name);
  if (r.people.length === 1) return { match: r.people[0], candidates: r.people };
  return { candidates: [...r.people, ...r.ambiguous].slice(0, 6) };
}

/**
 * One company name the planner wrote ("claix", "neurofin ai") → the canonical company, or undefined.
 * Exact key → n-gram match → closest key by Jaro-Winkler (≥ 0.9, names of 4+ letters).
 */
export function resolveCompanyName(index: RosterIndex, name: string): string | undefined {
  const key = companyKey(name);
  if (!key) return undefined;
  const exact = index.companies.find((c) => c.key === key || c.keyNoAi === keyNoAi(name) || joinedInitials(c.key) === joinedInitials(key));
  if (exact) return exact.name;
  const found = findCompanies(index, name)[0];
  if (found) return found;
  if (key.replace(/\s/g, "").length < 4) return undefined;
  // a short form = the first word(s) of exactly one company ("rapyuta" → Rapyuta Robotics)
  const prefixed = Array.from(new Set(index.companies.filter((c) => c.key.startsWith(key + " ")).map((c) => c.name)));
  if (prefixed.length === 1) return prefixed[0];
  let best: { name: string; sim: number } | undefined;
  for (const c of index.companies) {
    const sim = Math.max(jaroWinkler(key, c.key), c.keyNoAi ? jaroWinkler(keyNoAi(name), c.keyNoAi) : 0);
    if (sim >= 0.9 && (!best || sim > best.sim)) best = { name: c.name, sim };
  }
  return best?.name;
}
