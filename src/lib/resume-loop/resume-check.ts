import "server-only";
import { fetchResume } from "@/lib/resume";
import { contentFromBytes, looksLikeResume } from "@/lib/resume-content";
import { collectResumeUrls } from "@/lib/resume-links";
import { LINKS_OPTIONS } from "./config";
import type { ResumeCheck } from "./model";

/**
 * The automatic check of an updated résumé (closing the loop): does it open, is it a text PDF (an
 * ATS can read it), and do its GitHub and live project links open for anyone. Written as a note on
 * the cell; the owner still checks the résumé.
 */

const PROFILE_ONLY = /linkedin\.com|mailto:|tel:|leetcode\.com|codechef\.com|codeforces\.com|hackerrank\.com|geeksforgeeks\.org|gmail\.com|instagram\.com|facebook\.com|twitter\.com|\bx\.com|wa\.me|credly\.com|coursera\.org|udemy\.com|nptel|naukri\.com|google\.com\/(?:drive|file)|drive\.google|docs\.google/i;
const GITHUB = /github\.com\/[\w.-]+/i;

async function opens(url: string): Promise<boolean> {
  const u = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(u, { method: "GET", redirect: "follow", signal: ctrl.signal, headers: { "user-agent": "Mozilla/5.0 (resume link check)" } });
    return res.status < 400;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

const IST = 330 * 60_000;
const stamp = (ms: number) => {
  const d = new Date(ms + IST);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

export async function checkUpdatedResume(url: string, now = Date.now()): Promise<ResumeCheck> {
  const base: ResumeCheck = { at: now, textPdf: null, github: 0, githubOpen: 0, live: 0, liveOpen: 0, note: "" };
  const fetched = await fetchResume(url).catch(() => null);
  if (!fetched?.ok) {
    return { ...base, note: `Checked ${stamp(now)}: the file could not be opened. Ask for a Drive link that anyone with the link can view.` };
  }
  const content = await contentFromBytes(fetched.bytes).catch(() => "unreadable");
  const text = typeof content === "string" ? "" : content.text;
  const textPdf = typeof content !== "string" && content.source === "pdf" && looksLikeResume(text);
  let urls: string[] = [];
  try {
    urls = await collectResumeUrls(fetched.bytes);
  } catch {
    urls = [];
  }
  for (const m of text.matchAll(/\b(?:https?:\/\/|www\.)[^\s)>\]]+|\bgithub\.com\/[\w./-]+/gi)) urls.push(m[0]);
  const clean = [...new Set(urls.map((u) => u.replace(/[.,;:]+$/, "")))];
  const github = clean.filter((u) => GITHUB.test(u)).slice(0, 6);
  const live = clean.filter((u) => !GITHUB.test(u) && !PROFILE_ONLY.test(u) && /\.[a-z]{2,}/i.test(u)).slice(0, 6);
  const gOpen = (await Promise.all(github.map(opens))).filter(Boolean).length;
  const lOpen = (await Promise.all(live.map(opens))).filter(Boolean).length;
  const kind =
    typeof content === "string"
      ? "the file could not be read"
      : textPdf
        ? "a text PDF (an ATS can read it)"
        : content.source === "image"
          ? "a photo or scan, not a text PDF (an ATS can't read it)"
          : content.source === "pdf"
            ? "a PDF without readable text (likely a scan)"
            : `a ${content.source} file, not a PDF`;
  const note = [
    `Checked ${stamp(now)}: ${kind}`,
    `GitHub links: ${github.length ? `${gOpen} of ${github.length} open` : "none"}`,
    `Live project links: ${live.length ? `${lOpen} of ${live.length} open` : "none"}`,
  ].join("\n");
  return { at: now, textPdf: typeof content === "string" ? null : textPdf, github: github.length, githubOpen: gOpen, live: live.length, liveOpen: lOpen, note };
}

/** The suggested "Links working" rating from a check. */
export function linksRating(c: ResumeCheck): string {
  if (c.textPdf === null) return "";
  if (c.githubOpen > 0 && c.liveOpen > 0) return LINKS_OPTIONS[0];
  if (c.githubOpen > 0 || c.liveOpen > 0) return LINKS_OPTIONS[1];
  return LINKS_OPTIONS[2];
}
