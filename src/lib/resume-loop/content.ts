/**
 * Résumé refinement loop — what the candidate's document says. Pure: blocks of text, the Docs API
 * requests that write them into one tab, and the one-off move of old tabs to this layout.
 *
 * A tab holds one line, "Company · Role · CTC", and nothing else: Kasif writes the improvement
 * points below it. No overview tab, no pre-filled review.
 */

import { improvementLines } from "./model";

export type BlockStyle = "TITLE" | "HEADING_1" | "HEADING_2" | "NORMAL_TEXT";

export interface Block {
  text: string;
  style: BlockStyle;
  bullet?: boolean;
  muted?: boolean;
  italic?: boolean;
}

/** The first layout's overview tab (the migration deletes it). */
export const OVERVIEW = "Overview";

/** One company tab: the "Company · Role · CTC" line, then whatever Kasif already wrote (kept on a rewrite). */
export function tabBlocks(label: string, kept: string[] = []): Block[] {
  return [{ text: label, style: "HEADING_1" }, ...kept.map((text): Block => ({ text, style: "NORMAL_TEXT" })), { text: "", style: "NORMAL_TEXT" }];
}

/** A tab written by the first layout (pre-filled review, or the Overview tab). */
const OLD_LAYOUT = /Improvement points|Before your next application|Your profile was not shortlisted|What your résumé showed|Each tab of this document is one job/;
export const isOldLayout = (text: string) => OLD_LAYOUT.test(text);

export interface TabNow {
  tabId: string;
  title: string;
  text: string;
  end: number;
}

/**
 * Requests that move one document to the empty layout: every job tab rewritten to its
 * "Company · Role · CTC" line (keeping any points Kasif wrote), the Overview tab and leftover
 * pre-filled tabs of jobs no longer in the loop deleted. A document always keeps one tab.
 * [labels]: tab id → "Company · Role · CTC" for the jobs the candidate is in the loop for.
 */
export function migrationRequests(tabs: TabNow[], labels: Map<string, string>): { requests: Record<string, unknown>[]; rewritten: number; deleted: number } {
  const rewrite: Record<string, unknown>[] = [];
  const drop: string[] = [];
  for (const t of tabs) {
    const label = labels.get(t.tabId);
    if (!isOldLayout(t.text)) continue;
    const kept = improvementLines(t.text);
    if (label) rewrite.push(...writeRequests(tabBlocks(label, kept), t.tabId, t.end));
    else if (t.title === OVERVIEW || !kept.length) drop.push(t.tabId);
    else rewrite.push(...writeRequests(tabBlocks(t.title, kept), t.tabId, t.end));
  }
  // Never delete every tab: the last one left is emptied instead.
  if (drop.length && drop.length >= tabs.length) {
    const last = tabs.find((t) => t.tabId === drop[drop.length - 1])!;
    drop.pop();
    if (last.end > 2) rewrite.push({ deleteContentRange: { range: { startIndex: 1, endIndex: last.end - 1, tabId: last.tabId } } });
  }
  const requests = [...rewrite, ...drop.map((tabId) => ({ deleteTab: { tabId } }))];
  return { requests, rewritten: tabs.filter((t) => labels.has(t.tabId) && isOldLayout(t.text)).length, deleted: drop.length };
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
