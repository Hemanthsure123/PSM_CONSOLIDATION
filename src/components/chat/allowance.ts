/** What GET /api/chat/allowance answers (src/app/api/chat/allowance/route.ts). */
export interface AllowanceInfo {
  /** Messages the whole team asked today; null when the log can't be read. */
  asked: number | null;
  left: number | null;
  mode: "normal" | "free-only" | "backup";
  capInr: number;
  spentInr: number;
}

/** The small line under the question box, and what it says when pointed at. */
export function allowanceText(a: AllowanceInfo, compact = false): { text: string; title: string } {
  const asked = a.asked === null || compact ? "" : `${a.asked} asked today · `;
  const cap = `₹${a.spentInr.toFixed(2)} of today's ₹${a.capInr} used, shared by the whole team. Starts again at midnight.`;
  if (a.mode === "backup") return { text: "Daily limit used. A simpler backup AI is answering", title: a.left === null ? "The free AI is used up for now." : cap };
  if (a.mode === "free-only") return { text: `${asked}Paid limit used, free AI only`, title: cap };
  if (a.left === null) return { text: a.asked === null ? "" : `${a.asked} asked today`, title: "Answers come from the free AI." };
  return { text: `${asked}about ${a.left} ${a.left === 1 ? "message" : "messages"} left${compact ? "" : " today"}`, title: `The free AI answers first and doesn't use these up. ${cap}` };
}
