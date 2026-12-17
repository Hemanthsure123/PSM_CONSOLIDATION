/**
 * The résumé link in a sheet cell (pure and client-safe; tested in scripts/no-silent-loss-selftest.ts).
 *
 * A row whose cell didn't start with "http" used to be skipped without a word, so the person was never read and never
 * listed. People type links without https, put a name in front of them, or paste two in one cell.
 */

/** Anything in the row that says this is a person, not an empty or a total row. */
export const isPersonRow = (r: { name?: string; phone?: string; userId?: string }) => Boolean((r.name ?? "").trim() || (r.phone ?? "").trim() || (r.userId ?? "").trim());

export const NO_LINK = "No résumé link in the sheet";

/** The first link in a cell, with https added when it was left out; "" when there is none. */
export function linkInCell(cell: string): string {
  const text = (cell ?? "").trim();
  const at = text.search(/https?:\/\//i);
  if (at >= 0) {
    // Up to the next link or line. A file name with spaces stays whole; other words behind the link are cut.
    const rest = text.slice(at);
    const next = rest.slice(8).search(/https?:\/\/|[\r\n]/i);
    const one = (next >= 0 ? rest.slice(0, next + 8) : rest).trim();
    const file = /^[^\s?]+?(?: +[^\s,;|]+)*?\.(?:pdf|docx?|png|jpe?g)(?=$|[\s?#,;)])(?:[?#]\S*)?/i.exec(one);
    return (file?.[0] ?? one.split(/\s/)[0]).replace(/[),.;|"'>\]]+$/, "");
  }
  // "drive.google.com/file/d/…": a domain with a path, never an e-mail address.
  const bare = /(?:^|[\s(:])((?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s]+)/i.exec(text)?.[1];
  return bare ? `https://${bare.replace(/[),.;|"'>\]]+$/, "")}` : "";
}

interface GridCell {
  hyperlink?: string | null;
  textFormatRuns?: { format?: { link?: { uri?: string | null } } }[];
  chipRuns?: { chip?: { richLinkProperties?: { uri?: string | null } } }[];
}

/** The link behind a cell that shows a word or a file name: a hyperlink, a linked part of the text, or a file chip. */
export function hiddenLink(v: GridCell | null | undefined): string {
  const found =
    v?.hyperlink ??
    v?.textFormatRuns?.find((t) => t.format?.link?.uri)?.format?.link?.uri ??
    v?.chipRuns?.find((c) => c.chip?.richLinkProperties?.uri)?.chip?.richLinkProperties?.uri ??
    "";
  return /^https?:\/\//i.test(found) ? found : "";
}
