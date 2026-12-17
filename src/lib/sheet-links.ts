import "server-only";
import type { sheets_v4 } from "googleapis";
import { hiddenLink, linkInCell } from "@/lib/resume-link";
import { columnLetter } from "@/lib/automation/delivery-rules";

/**
 * Put the links behind cells such as "Resume" or a file chip into a tab's values (the values API returns only the text
 * a cell shows). `rows` = the tab from its first row, `col` = 0-based. Read-only, and only asked when a filled cell shows
 * no link. Errors are the caller's: guessing "no link" here would drop people.
 */
export async function fillHiddenLinks(sheets: sheets_v4.Sheets, spreadsheetId: string, tab: string, rows: string[][], col: number, firstRow = 1): Promise<number> {
  if (col < 0) return 0;
  const wanted = rows.flatMap((r, i) => (i >= firstRow && (r[col] ?? "").trim() && !linkInCell(r[col]) ? [i] : []));
  if (!wanted.length) return 0;
  const letter = columnLetter(col + 1);
  const res = await sheets.spreadsheets.get(
    {
      spreadsheetId,
      ranges: [`'${tab.replace(/'/g, "''")}'!${letter}1:${letter}${wanted[wanted.length - 1] + 1}`],
      includeGridData: true,
      fields: "sheets.data.rowData.values(hyperlink,textFormatRuns.format.link.uri,chipRuns.chip.richLinkProperties.uri)",
    },
    { timeout: 60_000 },
  );
  const cells = res.data.sheets?.[0]?.data?.[0]?.rowData ?? [];
  let found = 0;
  for (const i of wanted) {
    const link = hiddenLink(cells[i]?.values?.[0] as Parameters<typeof hiddenLink>[0]);
    if (!link) continue;
    rows[i][col] = link;
    found++;
  }
  return found;
}
