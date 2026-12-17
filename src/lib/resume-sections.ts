/**
 * Domain evidence comes only from PROJECTS, EXPERIENCE (internships, jobs), CERTIFICATIONS
 * and ACHIEVEMENTS. A Skills list and a profile summary / objective are claims, not
 * evidence — so they are taken out of the resume text that Domain Shortlisting's judgement
 * and its checks read (with coursework, interests and languages, which aren't evidence
 * either). Pure and client-safe; tested in scripts/resume-sections-selftest.ts.
 *
 * Sections are found by their headings on their own lines. A removed section runs until the
 * next recognised heading. When the layout can't be trusted — two headings on consecutive
 * lines (side-by-side columns read row by row) or a "section" that would swallow most of
 * the resume — only the labelled skill lines ("Skills: React, Node") are removed.
 */

export type DroppedSection = "Skills" | "Summary" | "Coursework" | "Interests" | "Languages";

export interface EvidenceText {
  /** The resume without its Skills / Summary / Coursework / Interests / Languages sections. */
  text: string;
  /** Which sections were taken out (empty = nothing found to remove). */
  removed: DroppedSection[];
  /** Section headings could be trusted, so whole sections were removed (not just labelled lines). */
  trusted: boolean;
}

/** "& Awards", "/ Relevant Coursework", "& Co-Curriculars" — one or more joined words after a heading. */
const JOIN = String.raw`(?:\s*(?:&|and|/|,|\+)\s*[a-z][a-z \-]*)*`;

const DROP: [DroppedSection, RegExp][] = [
  [
    "Skills",
    // Bare "Tools" / "Technologies" / "Tech stack" are left out: inside a project they label its stack.
    new RegExp(
      String.raw`^(?:technical |key |core |professional |it |relevant |software |soft |hard |programming |computer |personal )?(?:skills?|skill set|skillset|skills summary|core competenc(?:y|ies)|competenc(?:y|ies)|technical proficienc(?:y|ies)|technical expertise|areas? of expertise|tools (?:&|and) technologies|technologies (?:&|and) tools|technical stack)${JOIN}$`,
    ),
  ],
  [
    "Summary",
    new RegExp(
      String.raw`^(?:professional |career |profile |executive |personal )?(?:summary|objective|profile|about me)${JOIN}$`,
    ),
  ],
  ["Coursework", /^(?:relevant |related |key )?(?:course ?work|courses|subjects)(?: taken| studied)?$/],
  ["Interests", /^(?:interests|hobbies|hobbies (?:&|and) interests|areas? of interest)$/],
  ["Languages", /^languages(?: known| spoken)?$/],
];

/** Headings that START a section we keep — they end a removed one. */
const KEEP = new RegExp(
  String.raw`^(?:(?:academic |personal |key |major |minor |mini |main |final year |selected |technical |college |capstone |notable |other |relevant |software |web |freelance |team )?projects?(?: work| details| undertaken| highlights| experience)?|(?:(?:work|professional|internship|industry|industrial|relevant|research) )?(?:experience|experiences)|internships?(?: experience)?|employment(?: history)?|work history|career history|education(?:al)?(?: details| qualifications?| background)?|academic (?:details|qualifications?|background|profile|achievements)|qualifications?|certifications?(?: (?:&|and) (?:courses|trainings?|achievements))?|certificates|licenses? (?:&|and) certifications|trainings?|achievements?|accomplishments|awards?(?: (?:&|and) (?:honou?rs|achievements|recognitions?))?|honou?rs|recognitions?|publications?|research(?: work| papers?)?|hackathons?|competitions|open[ -]?source(?: contributions?)?|contributions|positions? of responsibility|leadership(?: experience)?|extra[ -]?curricular(?: activities)?|co[ -]?curricular(?: activities)?|volunteer(?:ing| experience| work)?|declaration|personal (?:details|information)|contact(?: details| info(?:rmation)?)?|references|strengths|links|profiles|coding profiles|online profiles)${JOIN}$`,
);

/**
 * A work heading with the candidate's own words in front: "ML Projects", "Key Engineering Projects", "Full-Stack & Generative
 * AI Projects", "Technical Experience". Until 17 Dec 2026 these weren't recognised, and the projects under them were thrown
 * away with the Skills list above (a candidate with two deep-learning projects was scored 45 for it).
 */
const NAMED_WORK =
  /^(?!(?:view|see|these|those|this|my|all|of|in|on|for|with|built|build|building|developed|led|managed|worked|working|completed|delivered|multiple|several|various|many|few|no|and|hands)\b)(?:[a-z0-9][a-z0-9+#.\/&-]* |& ){1,5}(?:projects|experiences?|internships|hackathons)(?: \(?continued\)?| \(?contd\.?\)?)?$/;

/** "Skills: React, Node" / "Technical Skills - Java" — a labelled skills line outside projects and experience. */
const SKILL_LABEL = /^\s*(?:[•\-*·▪●◦]\s*)?(?:technical |key |core |soft |programming |relevant )?skills?(?: set)?\s*[:\-–—|]/i;

/** A line's heading key: lower case, no leading icons / bullets / numbering, no trailing colon. */
function headingKey(line: string): string {
  return line
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^[^a-z]+/, "")
    .replace(/[\s:.\-–—|]+$/, "")
    .replace(/\s+/g, " ");
}

type Kind = DroppedSection | "keep" | null;

function kindOf(line: string): Kind {
  const key = headingKey(line);
  if (!key || key.length > 48) return null;
  for (const [name, re] of DROP) if (re.test(key)) return name;
  return KEEP.test(key) || NAMED_WORK.test(key) ? "keep" : null;
}

/** Projects / experience — a labelled "Skills:" line there describes the work, so it stays. */
const WORK_SECTION = /^(?:.*projects?.*|.*experience.*|internships?.*|employment.*|work history|career history|open[ -]?source.*|contributions|hackathons?|.*research.*|publications?.*)$/;
/** Achievements, awards, competitions: not work, but they tell strong people apart. */
const ACHIEVEMENT_SECTION = /^(?:achievements?|accomplishments|awards?|honou?rs|recognitions?|competitions|academic achievements)\b.*$/;

export interface WorkText {
  /** Only the projects / experience / internships / open-source sections. */
  text: string;
  /** Such sections were found by their headings and the layout can be trusted. */
  trusted: boolean;
}

/**
 * The resume's projects and work only (projects, experience, internships, employment, open source,
 * hackathons) — what "used in a project" can be checked against. Certifications, education,
 * achievements and the Skills list are left out. Untrusted (empty text) when no such heading is found
 * or side-by-side columns interleave the headings.
 */
export function workText(resume: string): WorkText {
  const lines = (resume ?? "").split(/\r?\n/);
  const kinds = lines.map(kindOf);
  const headingIdx = kinds.map((k, i) => (k ? i : -1)).filter((i) => i >= 0);
  const sideBySide = headingIdx.some((i, k) => k > 0 && i === headingIdx[k - 1] + 1 && kinds[i] !== kinds[headingIdx[k - 1]]);
  const out: string[] = [];
  let inWork = false;
  let found = false;
  lines.forEach((line, i) => {
    const kind = inWork && kinds[i] === "Summary" ? null : kinds[i];
    if (kind) {
      inWork = kind === "keep" && WORK_SECTION.test(headingKey(line));
      if (inWork) found = true;
      return;
    }
    if (inWork) out.push(line);
  });
  if (!found || sideBySide) return { text: "", trusted: false };
  const text = out.join("\n");
  return workIsHidden(resume, text.length) ? { text: "", trusted: false } : { text, trusted: true };
}

/** A work section this long is taken as complete. */
const FULL_WORK = 1_500;

/**
 * Designed résumés (Canva and the like) can come out of the PDF in the wrong order: the headings first and the projects
 * below "Certifications" or "Skills". Their work section then holds one project or none (44 of 1,388 real résumés,
 * 17 Dec 2026), so it isn't trusted when it is short and more text than that sits under the other headings.
 */
function workIsHidden(resume: string, work: number): boolean {
  if (work >= FULL_WORK) return false;
  const evidence = evidenceText(resume).text.length;
  return evidence - work > Math.max(1_200, work) || resume.length - evidence > 1_800;
}

/** The achievements / awards sections only ("" when there is none). */
export function achievementsText(resume: string): string {
  const out: string[] = [];
  let on = false;
  for (const line of (resume ?? "").split(/\r?\n/)) {
    if (kindOf(line)) on = ACHIEVEMENT_SECTION.test(headingKey(line));
    else if (on) out.push(line);
  }
  return out.join("\n").slice(0, 900);
}

export function evidenceText(resume: string): EvidenceText {
  const lines = (resume ?? "").split(/\r?\n/);
  const kinds = lines.map(kindOf);

  // Side-by-side columns read row by row put two headings on consecutive lines.
  const headingIdx = kinds.map((k, i) => (k ? i : -1)).filter((i) => i >= 0);
  const sideBySide = headingIdx.some((i, k) => k > 0 && i === headingIdx[k - 1] + 1 && kinds[i] !== kinds[headingIdx[k - 1]]);

  const keepLines: string[] = [];
  const removed = new Set<DroppedSection>();
  let dropping: DroppedSection | null = null;
  let inWork = false;
  let droppedChars = 0;
  const total = Math.max(1, resume.length);

  lines.forEach((line, i) => {
    // Inside projects / experience a bare "Summary" / "Objective" line is the item's own sub-heading.
    const kind = inWork && kinds[i] === "Summary" ? null : kinds[i];
    if (kind) {
      if (kind === "keep") {
        dropping = null;
        inWork = WORK_SECTION.test(headingKey(line));
        keepLines.push(line);
      } else {
        dropping = kind;
        inWork = false;
        removed.add(kind);
        droppedChars += line.length + 1;
      }
      return;
    }
    if (dropping) {
      droppedChars += line.length + 1;
      return;
    }
    if (!inWork && SKILL_LABEL.test(line)) {
      removed.add("Skills");
      droppedChars += line.length + 1;
      return;
    }
    keepLines.push(line);
  });

  // Untrusted layout, or a "section" that would take most of the resume: remove only labelled lines.
  if (sideBySide || droppedChars / total > 0.45) {
    const labelled = lines.filter((l) => SKILL_LABEL.test(l));
    return {
      text: lines.filter((l) => !SKILL_LABEL.test(l)).join("\n"),
      removed: labelled.length ? ["Skills"] : [],
      trusted: false,
    };
  }
  return { text: keepLines.join("\n"), removed: [...removed], trusted: true };
}
