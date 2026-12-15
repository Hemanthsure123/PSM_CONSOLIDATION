"use client";

import * as React from "react";
import { cellShown, cellText, columnLabel, safeLink, visibleColumns, type Evidence } from "./types";
import s from "./chat.module.css";

/** Rows straight from the database, first `limit` until "Show all". */
export function DataTable({ b, limit, background }: { b: Evidence; limit: number; background?: string }) {
  const [all, setAll] = React.useState(false);
  const cols = visibleColumns(b);
  const rows = all ? b.rows : b.rows.slice(0, limit);
  return (
    <div>
      <div className={`${s.scroll} max-h-[420px] overflow-x-auto`} style={background ? ({ "--table-bg": background } as React.CSSProperties) : undefined}>
        <table className={s.table}>
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c}>{columnLabel(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {cols.map((c) => {
                  const full = cellText(r[c]);
                  if (/^https:\/\//i.test(full) && safeLink(full))
                    return (
                      <td key={c}>
                        <a href={full} target="_blank" rel="noopener noreferrer" className="whitespace-nowrap underline underline-offset-4">Open</a>
                      </td>
                    );
                  return (
                    <td key={c} title={full.length > 80 ? full : undefined}>
                      <span className={full.length > 80 ? "line-clamp-3 min-w-[220px]" : /^\d{4}-\d{2}-\d{2}$/.test(full) ? "whitespace-nowrap" : undefined}>{cellShown(r[c], c)}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {b.total > b.rows.length && (all || b.rows.length <= limit) ? <p className="mt-2 text-sm text-[var(--soft)]">The first {b.rows.length} of {b.total.toLocaleString("en-IN")}.</p> : null}
      {b.rows.length > limit ? (
        <button type="button" onClick={() => setAll((x) => !x)} className="mt-2 text-sm text-[var(--soft)] underline-offset-4 hover:text-white hover:underline">
          {all ? "Show fewer" : `Show all ${b.rows.length} rows`}
        </button>
      ) : null}
    </div>
  );
}
