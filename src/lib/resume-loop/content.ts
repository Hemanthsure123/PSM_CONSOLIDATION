/**
 * Résumé refinement loop — what the candidate's document says. Pure: blocks of text, and the Docs
 * API requests that write them into one tab.
 *
 * Candidate-facing wording: the profile "was not shortlisted" (true for the company's screening and
 * for ours), never who screened or why internally. "What your résumé showed" is a checked review (a
 * skill counts as used only when it is in a project); Kasif writes the improvement points.
 */

import { andList, jobSkills } from "@/lib/feedback-docs/skills";
import { IMPROVE_HEADING, NEXT_HEADING, PLACEHOLDER } from "./model";

export type BlockStyle = "TITLE" | "HEADING_1" | "HEADING_2" | "NORMAL_TEXT";

export interface Block {
  text: string;
  style: BlockStyle;
  bullet?: boolean;
  muted?: boolean;
  italic?: boolean;
}

/** The résumé review for one job, in the shape the document needs. */
export interface TabReview {
  readable: boolean;
  /** Why it couldn't be read (a photo, a scan …); null when it couldn't be downloaded. */
  problem: string | null;
  noLinks: boolean | null;
  genericBullets: boolean | null;
  spellingIssues: boolean | null;
  core: { skill: string; shown: "in_projects" | "listed_only" | "not_shown" | "unverified" }[];
  mustNotShown: string[];
  listedOnly: string[];
  sameFieldInternship: boolean | null;
}

export interface TabInput {
  company: string;
  role: string;
  ctc: string;
  /** "16 Dec 2026". */
  date: string;
  techStack: string;
  review: TabReview | null;
}

const h1 = (text: string): Block => ({ text, style: "HEADING_1" });
const h2 = (text: string): Block => ({ text, style: "HEADING_2" });
const p = (text: string, extra: Partial<Block> = {}): Block => ({ text, style: "NORMAL_TEXT", ...extra });
const li = (text: string): Block => ({ text, style: "NORMAL_TEXT", bullet: true });
const gap = (): Block => p("");

export function lookedFor(techStack: string): string[] {
  // "MERN Full Stack - HTML, CSS": the heading before a dash is its own item.
  const labels = jobSkills(techStack).flatMap((s) => s.label.split(/\s+[-–]\s+/));
  return [...new Set(labels.map((l) => l.trim()).filter(Boolean))].slice(0, 10);
}

export function resumeFindings(r: TabReview | null): string[] {
  if (!r) return ["Your résumé could not be checked automatically for this job."];
  if (!r.readable) {
    return r.problem
      ? [`The résumé file you applied with is ${r.problem}. Companies need a one-page résumé as a text PDF.`]
      : ["Your résumé could not be checked automatically for this job."];
  }
  const out: string[] = [];
  for (const c of r.core) {
    if (c.shown === "in_projects") out.push(`${c.skill}: used in your projects ✓`);
    else if (c.shown === "listed_only") out.push(`${c.skill}: only in your Skills list, not used in any project`);
    else if (c.shown === "not_shown") out.push(`${c.skill}: not in your résumé`);
  }
  if (r.mustNotShown.length) out.push(`Not in your résumé: ${andList(r.mustNotShown)}`);
  if (r.listedOnly.length) out.push(`Only listed, not shown in a project: ${andList(r.listedOnly)}`);
  if (r.noLinks) out.push("No GitHub or live links for your projects");
  if (r.genericBullets) out.push("Project points list features, but don't say what you built, how, and the result");
  if (r.spellingIssues) out.push("Spelling or formatting mistakes");
  if (r.sameFieldInternship === false) out.push("No internship in this field yet");
  const negatives = out.filter((x) => !x.endsWith("✓"));
  if (!negatives.length) out.push("Your résumé covers the main skills. Other profiles were picked, so the points below are about standing out.");
  return out;
}

export const NEXT_STEPS = [
  "Every skill the job asks for is used in at least one project, not only listed under Skills.",
  "Each project has a GitHub link, and a live link where possible. Both open for anyone.",
  "Project points say what you built, how you built it, and the result (numbers where you can).",
  "One page, a text PDF (not a photo or a scan), no spelling mistakes.",
  "Send the updated résumé to the placement team for a check before your next application.",
];

/** One company tab. */
export function tabBlocks(t: TabInput): Block[] {
  const skills = lookedFor(t.techStack);
  const ctc = t.ctc.replace(/\s*lpa\s*$/i, "").trim();
  return [
    h1([t.company, t.role].filter(Boolean).join(" · ")),
    p([ctc ? `CTC: ${ctc} LPA` : "", t.date].filter(Boolean).join("   ·   "), { muted: true }),
    gap(),
    p("Your profile was not shortlisted for this job. This page shows what the company looked for, what your résumé showed, and what to improve before you apply to similar companies."),
    h2(`What ${t.company} looked for`),
    ...(skills.length ? skills.map(li) : [p("The skills in the job description.")]),
    h2("What your résumé showed"),
    ...resumeFindings(t.review).map(li),
    h2(`${IMPROVE_HEADING} for companies like ${t.company}`),
    p(PLACEHOLDER, { muted: true, italic: true }),
    h2(NEXT_HEADING),
    ...NEXT_STEPS.map(li),
  ];
}

/** The first tab: who it is for and the list of jobs. */
export function overviewBlocks(name: string, jobs: { label: string; date: string }[]): Block[] {
  return [
    { text: "Résumé feedback", style: "TITLE" },
    p(`For ${name}`, { muted: true }),
    gap(),
    p("Each tab of this document is one job where your profile was not shortlisted. Open every tab, read what to improve, then update your résumé."),
    h2("Your jobs"),
    ...(jobs.length ? jobs.map((j) => li(`${j.label}  (${j.date})`)) : [p("No jobs yet.")]),
    h2("What to do next"),
    li("Read every tab, one by one."),
    li("Fix the points under “Improvement points” in each tab."),
    li("Make your résumé one page, a text PDF, with GitHub and live links for your projects."),
    li("Upload it to Google Drive, set “Anyone with the link can view”, and send the link to the placement team on WhatsApp."),
  ];
}

// ── Docs API requests ──────────────────────────────────────────────────────

type Req = Record<string, unknown>;
const GREY = { color: { rgbColor: { red: 0.4, green: 0.4, blue: 0.4 } } };

/**
 * Requests that write [blocks] into an empty tab (or after [clearTo] is deleted: the tab's body end
 * index from a read, to rewrite it). Indexes are UTF-16 code units, as in JS strings.
 */
export function writeRequests(blocks: Block[], tabId: string, clearTo?: number): Req[] {
  const reqs: Req[] = [];
  if (clearTo && clearTo > 2) reqs.push({ deleteContentRange: { range: { startIndex: 1, endIndex: clearTo - 1, tabId } } });
  const text = blocks.map((b) => b.text).join("\n");
  reqs.push({ insertText: { location: { index: 1, tabId }, text } });
  const end = 1 + text.length + 1;
  reqs.push({ deleteParagraphBullets: { range: { startIndex: 1, endIndex: end, tabId } } });
  reqs.push({ updateTextStyle: { range: { startIndex: 1, endIndex: end - 1, tabId }, textStyle: { bold: false, italic: false }, fields: "bold,italic,foregroundColor" } });
  let at = 1;
  let bulletStart: number | null = null;
  const flushBullets = (upto: number) => {
    if (bulletStart !== null) reqs.push({ createParagraphBullets: { range: { startIndex: bulletStart, endIndex: upto, tabId }, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } });
    bulletStart = null;
  };
  for (const b of blocks) {
    const s = at;
    const e = at + b.text.length;
    reqs.push({
      updateParagraphStyle: {
        range: { startIndex: s, endIndex: e + 1, tabId },
        paragraphStyle: {
          namedStyleType: b.style,
          lineSpacing: 115,
          spaceBelow: { magnitude: b.style === "NORMAL_TEXT" ? 6 : 4, unit: "PT" },
          ...(b.style === "HEADING_2" ? { spaceAbove: { magnitude: 18, unit: "PT" } } : {}),
        },
        fields: b.style === "HEADING_2" ? "namedStyleType,lineSpacing,spaceBelow,spaceAbove" : "namedStyleType,lineSpacing,spaceBelow",
      },
    });
    if ((b.muted || b.italic) && e > s) {
      reqs.push({
        updateTextStyle: {
          range: { startIndex: s, endIndex: e, tabId },
          textStyle: { ...(b.muted ? { foregroundColor: GREY } : {}), ...(b.italic ? { italic: true } : {}) },
          fields: [b.muted ? "foregroundColor" : "", b.italic ? "italic" : ""].filter(Boolean).join(","),
        },
      });
    }
    if (b.bullet) {
      if (bulletStart === null) bulletStart = s;
    } else flushBullets(s);
    at = e + 1;
  }
  flushBullets(at);
  return reqs;
}

/** The text of one tab's body, paragraph by paragraph. */
export function tabText(content: { paragraph?: { elements?: { textRun?: { content?: string | null } | null }[] | null } | null }[] | undefined): string {
  return (content ?? [])
    .map((c) => (c.paragraph?.elements ?? []).map((e) => e.textRun?.content ?? "").join(""))
    .join("")
    .trim();
}
