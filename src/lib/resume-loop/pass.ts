import "server-only";
import type { sheets_v4 } from "googleapis";
import { getSheetsWriter } from "@/lib/sheets";
import { sendEmail } from "@/lib/team/mail";
import {
  C,
  CANDIDATES_TAB,
  CHECK,
  env,
  type LoopStatus,
  MAX_DOC_READS_PER_PASS,
  MAX_MIGRATIONS_PER_PASS,
  MAX_RESUME_CHECKS_PER_PASS,
  MAX_TABS_PER_PASS,
  OWNER_COLS,
  RETRY_MIN,
  SHARED_OPTIONS,
  tabTitle,
  UPDATED_SLOTS,
  VALUE_ALIASES,
  VERIFIED,
  WHERE,
} from "./config";
import { tabBlocks } from "./content";
import type { Rejection } from "./detect";
import { addTabs, createDoc, type DocTab, docsReady, docUrl, ensureLinkView, listDocs, migrateDoc, readDoc, tabUrl } from "./docs";
import { alertEmail, docErrorsProblem, DOCS_ACCOUNT, dueAlerts, failedProblem, type Problem, taskProblems } from "./health";
import { loadAndDetect } from "./load";
import {
  type CandidateRow,
  importOld,
  improvementWritten,
  isDoneProperly,
  isShared,
  kpis,
  listCell,
  loopStatus,
  newStored,
  ownerCells,
  type RejectionRow,
  rejectionRows,
  type RejState,
  type Stored,
} from "./model";
import { checkUpdatedResume, linksRating } from "./resume-check";
import { batch, cellNote, type CellWrite, dateCell, readLinks, readTable, richCell, sr, writeCells } from "./sheet";
import { applySettings, ensureWorkingLayout, readNewestBackup } from "./setup";
import * as store from "./store";
import { writeTracker } from "./tracker";

/**
 * One pass of the résumé refinement loop (every hour on the server, at the top of the IST hour; or by
 * hand from scripts/resume-loop-pass.ts). The database is the loop's memory; the owner's sheet is a view
 * plus the owner's input columns.
 *   1. Settings tab → the values in force; the database memory loaded; the sheet's layout checked
 *      (rebuilt when it drifted, the first time with a one-time import of the old hidden "State" cells);
 *   2. who was not shortlisted (detect), one row per Academy assessed candidate;
 *   3. documents (team account): a tab per new job holding only "Company · Role · CTC"; changed documents
 *      read, a job counts as written once 3 improvement points (or 25 words) are there;
 *   4. updated résumés checked once each (a note on the cell);
 *   5. the rows written (every company in one cell, one link per company);
 *   6. the memory saved, the problems recorded, the tracker rewritten.
 * The owner's typed values are never overwritten (defaults only go into empty cells). A problem never
 * stops the loop: it shows on the tracker and, when it lasts, is emailed (tick below).
 */

const IST = 330 * 60_000;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayText = (ms: number) => {
  const d = new Date(ms + IST);
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
const stampText = (ms: number) => {
  const d = new Date(ms + IST);
  return `'${d.getUTCDate()} ${MON[d.getUTCMonth()]}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "").slice(-10);
const isUrl = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());

export interface PassResult {
  candidates: number;
  added: number;
  removed: number;
  rejections: number;
  newRejections: number;
  /** NxtWave-screening rejections dropped because the candidate is now in the company sheet. */
  dropped: number;
  tabsAdded: number;
  migrated: number;
  docsRead: number;
  resumesChecked: number;
  /** The sheet's Candidates tab was rebuilt (layout drifted, or the first run of this layout). */
  rebuilt: boolean;
  /** Candidates moved from the old hidden "State" cells into the database (once). */
  imported: number;
  docs: "on" | "off" | "unavailable";
  problems: Problem[];
  errors: string[];
  ms: number;
}

interface Row {
  i: number;
  sheetRow: number;
  st: Stored;
  /** A row added this pass (the owner's values come from the database). */
  fresh: boolean;
  resumes: { slot: number; url: string; verified: string; col: number }[];
}

export async function resumeLoopPass(opts: { docs?: boolean; now?: number; log?: (s: string) => void } = {}): Promise<PassResult> {
  const startedAt = Date.now();
  try {
    const res = await runPass(opts, startedAt);
    const counts = { candidates: res.candidates, rejections: res.rejections, new: res.newRejections, tabs: res.tabsAdded, read: res.docsRead, resumes: res.resumesChecked, imported: res.imported, docs: res.docs };
    await store.recordRun(startedAt, true, counts, res.problems).catch((e) => console.warn("[resume-loop] run not recorded:", short(e)));
    return res;
  } catch (e) {
    await store.recordRun(startedAt, false, {}, [failedProblem(short(e))]).catch(() => undefined);
    throw e;
  }
}

async function runPass(opts: { docs?: boolean; now?: number; log?: (s: string) => void }, t0: number): Promise<PassResult> {
  const now = opts.now ?? t0;
  const log = opts.log ?? (() => undefined);
  const id = env.sheetId();
  if (!id) throw new Error("RESUME_LOOP_SHEET_ID is not set");
  const res: PassResult = { candidates: 0, added: 0, removed: 0, rejections: 0, newRejections: 0, dropped: 0, tabsAdded: 0, migrated: 0, docsRead: 0, resumesChecked: 0, rebuilt: false, imported: 0, docs: "off", problems: [], errors: [], ms: 0 };

  // ── 1. Settings, memory, layout ──────────────────────────────────────────
  const settings = await applySettings(id, await store.loadSettings());
  await store.saveSettings(settings.good);
  res.problems.push(...settings.problems);

  const stored = await store.loadAll();
  const layout = await ensureWorkingLayout(id, stored, now);
  const gid = layout.gid;
  res.rebuilt = layout.rebuilt;
  if (layout.rebuilt) log(`rebuilt the Candidates tab (backup: ${layout.backup ?? "none"})`);
  if (!stored.size) {
    // The one-time move of the memory out of the sheet (from the backup tab if a pass stopped half way).
    const old = layout.old?.some((r) => r.values.State) ? layout.old : await readNewestBackup(id);
    const imported = old ? importOld(old, now) : [];
    if (imported.length) {
      await store.saveAll(imported);
      for (const s of imported) stored.set(s.uid, s);
      res.imported = imported.length;
      log(`imported ${imported.length} candidates from the old sheet into the database`);
    }
  }

  // ── 2. Who was not shortlisted ──────────────────────────────────────────
  const det = await loadAndDetect(now);
  res.errors.push(...det.errors);
  res.problems.push(...taskProblems(det.tasks, (process.env.GCP_SERVICE_ACCOUNT_CLIENT_EMAIL ?? "").replace(/^["']|["']$/g, "").trim()));
  log(`detected ${det.rejections.length} rejections, pool ${det.pool.length}`);
  if (!det.pool.length) throw new Error("the Academy assessed pool came back empty: nothing written");

  const table = await readTable(id, CANDIDATES_TAB, gid);
  const col = (h: string) => {
    const i = table.idx(h);
    if (i < 0) throw new Error(`"${h}" column missing in ${CANDIDATES_TAB}`);
    return i;
  };
  const width = table.headers.length;
  const existingRows = table.rows.length;
  const pool = new Map(det.pool.map((p) => [p.uid, p]));
  const byPhone = new Map(det.pool.filter((p) => digits(p.phone)).map((p) => [digits(p.phone), p.uid]));
  const byUid = new Map<string, number>();
  const extraRows = new Set<number>();
  const uidWrites: CellWrite[] = [];
  table.rows.forEach((r, i) => {
    let uid = (r[col(C.uid)] ?? "").trim();
    if (!uid) {
      // A row that lost its UID: matched again by phone.
      const byP = byPhone.get(digits(r[col(C.phone)]));
      if (!byP || byUid.has(byP)) return;
      uid = byP;
      while (r.length < width) r.push("");
      r[col(C.uid)] = uid;
      uidWrites.push({ row: table.sheetRow(i), col: col(C.uid), value: uid });
    }
    if (byUid.has(uid)) extraRows.add(i);
    else byUid.set(uid, i);
  });

  // One row per assessed candidate: new people at the bottom (the first fill puts the rejected first).
  const rejByUid = new Map<string, Rejection[]>();
  for (const r of det.rejections) if (pool.has(r.uid)) rejByUid.set(r.uid, [...(rejByUid.get(r.uid) ?? []), r]);
  const fresh = det.pool.filter((p) => !byUid.has(p.uid));
  if (!existingRows) fresh.sort((a, b) => Number(rejByUid.has(b.uid)) - Number(rejByUid.has(a.uid)) || a.name.localeCompare(b.name));
  const freshUids = new Set<string>();
  for (const p of fresh) {
    table.rows.push(new Array(width).fill(""));
    byUid.set(p.uid, table.rows.length - 1);
    freshUids.add(p.uid);
  }
  res.added = fresh.length;

  // Pasted résumé links show a title: read the real URL.
  const slotCols = Array.from({ length: UPDATED_SLOTS }, (_, k) => col(C.resume(k + 1)));
  const links = existingRows ? await readLinks(id, CANDIDATES_TAB, slotCols, existingRows) : new Map<string, string>();

  const rows: Row[] = [];
  for (const [uid, i] of byUid) {
    const p = pool.get(uid);
    if (!p) continue;
    const st = stored.get(uid) ?? newStored(uid, p.name);
    stored.set(uid, st);
    st.name = p.name;
    st.inPool = true;
    const isFresh = freshUids.has(uid);
    // Sent after all (the company sheet has them now): a "not shortlisted by NxtWave" not yet written goes.
    for (const [key, s] of Object.entries(st.state.rej)) {
      if (s.where === WHERE.nxtwave && det.sent.has(key) && !isDoneProperly(s)) {
        delete st.state.rej[key];
        res.dropped++;
      }
    }
    for (const r of rejByUid.get(uid) ?? []) {
      const had = st.state.rej[r.key];
      if (had) {
        if (!had.note && r.note) had.note = r.note;
        if (!had.resumeUrl && r.resumeUrl) had.resumeUrl = r.resumeUrl;
        continue;
      }
      const s: RejState = { jobId: r.jobId, company: r.company, role: r.role, ctc: r.ctc, label: r.label, where: r.where, detectedAt: now, at: r.at, resumeUrl: r.resumeUrl, note: r.note, check: CHECK.preparing };
      st.state.rej[r.key] = s;
      res.newRejections++;
    }
    // The owner's columns: from the sheet; for a row added this pass, from the database (a deleted row comes back whole).
    let resumes: Row["resumes"];
    if (isFresh) {
      const cells = ownerCells(st.inputs);
      resumes = slotCols.map((c, k) => ({ slot: k + 1, url: cells[C.resume(k + 1)], verified: cells[C.check(k + 1)], col: c }));
    } else {
      const v = (h: string) => {
        const x = table.get(i, h);
        return VALUE_ALIASES[x] ?? x;
      };
      resumes = slotCols.map((c, k) => {
        const text = (table.rows[i]?.[c] ?? "").trim();
        return { slot: k + 1, url: links.get(`${i}:${c}`) ?? (isUrl(text) ? text : ""), verified: v(C.check(k + 1)), col: c };
      });
    }
    rows.push({ i, sheetRow: table.sheetRow(i), st, fresh: isFresh, resumes });
  }

  // ── 3. Documents (team account) ─────────────────────────────────────────
  const folder = env.docsFolderId();
  const requests: sheets_v4.Schema$Request[] = [];
  let docErrors = 0;
  if (opts.docs && folder) {
    if (!(await docsReady())) res.docs = "unavailable";
    else {
      res.docs = "on";
      try {
        const docs = await listDocs(folder);
        for (const r of rows) if (!r.st.docId && docs.has(r.st.uid)) r.st.docId = docs.get(r.st.uid)!.id;

        // Documents of the first layout (pre-filled review + Overview) → one "Company · Role · CTC" line per tab.
        const created = new Set<Row>();
        for (const r of rows.filter((x) => x.st.docId && x.st.state.layout !== 2).slice(0, MAX_MIGRATIONS_PER_PASS)) {
          try {
            const labels = new Map(Object.values(r.st.state.rej).flatMap((s) => (s.tabId ? [[s.tabId, s.label] as [string, string]] : [])));
            await migrateDoc(r.st.docId, labels);
            r.st.state.layout = 2;
            delete r.st.state.docReadAt;
            res.migrated++;
          } catch (e) {
            docErrors++;
            res.errors.push(`emptying the document of ${r.st.name}: ${short(e)}`);
          }
        }

        // New tabs, oldest first (a document still in the first layout waits for its move).
        const todo = rows
          .filter((r) => !r.st.docId || r.st.state.layout === 2)
          .flatMap((r) => Object.entries(r.st.state.rej).filter(([, s]) => !s.tabId).map(([key, s]) => ({ r, key, s })))
          .sort((a, b) => a.s.detectedAt - b.s.detectedAt || a.s.at - b.s.at)
          .slice(0, MAX_TABS_PER_PASS);
        const groups = new Map<Row, { key: string; s: RejState }[]>();
        for (const t of todo) groups.set(t.r, [...(groups.get(t.r) ?? []), { key: t.key, s: t.s }]);
        for (const [r, list] of groups) {
          try {
            if (!r.st.docId) {
              r.st.docId = await createDoc(folder, r.st.uid, r.st.name);
              r.st.state.layout = 2;
              created.add(r);
            } else {
              await ensureLinkView(r.st.docId);
            }
            const tabs = await readDoc(r.st.docId);
            const used = new Set(Object.values(r.st.state.rej).map((s) => s.tabId).filter((t): t is string => Boolean(t)));
            const adds: { key: string; title: string; blocks: ReturnType<typeof tabBlocks> }[] = [];
            for (const { key, s } of list) {
              const title = tabTitle(s.company, s.role);
              const found = tabs.find((t) => t.title === title && !used.has(t.tabId));
              if (found) {
                s.tabId = found.tabId;
                s.check = CHECK.pending;
                used.add(found.tabId);
                continue;
              }
              adds.push({ key, title, blocks: tabBlocks(s.label) });
            }
            const ids = await addTabs(r.st.docId, tabs, adds, used);
            adds.forEach((a, k) => {
              const s = r.st.state.rej[a.key];
              s.tabId = ids[k];
              s.check = CHECK.pending;
            });
            res.tabsAdded += adds.length;
          } catch (e) {
            docErrors++;
            res.errors.push(`document for ${r.st.name}: ${short(e)}`);
          }
        }
        log(`added ${res.tabsAdded} tabs, emptied ${res.migrated} documents`);

        // Feedback written? Read the documents that changed since they were last read.
        const toRead = rows
          .filter((r) => r.st.docId && !created.has(r) && Object.values(r.st.state.rej).some((s) => s.tabId))
          .filter((r) => {
            const m = docs.get(r.st.uid)?.modified ?? "";
            return !m || m !== r.st.state.docReadAt;
          })
          .sort((a, b) => Number(Object.values(b.st.state.rej).some((s) => s.check !== CHECK.ok)) - Number(Object.values(a.st.state.rej).some((s) => s.check !== CHECK.ok)))
          .slice(0, MAX_DOC_READS_PER_PASS);
        for (const r of toRead) {
          try {
            const tabs: DocTab[] = await readDoc(r.st.docId);
            for (const s of Object.values(r.st.state.rej)) {
              if (!s.tabId) continue;
              const t = tabs.find((x) => x.tabId === s.tabId);
              if (!t) {
                s.check = CHECK.noTab;
                delete s.doneAt;
                continue;
              }
              if (improvementWritten(t.text)) {
                s.check = CHECK.ok;
                s.doneAt ??= now;
              } else {
                s.check = CHECK.pending;
                delete s.doneAt;
              }
            }
            r.st.state.docReadAt = docs.get(r.st.uid)?.modified ?? "";
            res.docsRead++;
          } catch (e) {
            docErrors++;
            res.errors.push(`reading the document of ${r.st.name}: ${short(e)}`);
          }
        }
      } catch (e) {
        docErrors++;
        res.errors.push(`documents: ${short(e)}`);
      }
    }
  }

  // ── 4. Updated résumés ──────────────────────────────────────────────────
  let checks = 0;
  for (const r of rows) {
    const present = new Set(r.resumes.map((x) => x.url).filter(Boolean));
    for (const u of Object.keys(r.st.state.checks)) if (!present.has(u)) delete r.st.state.checks[u];
    for (const x of r.resumes) {
      if (!x.url || r.st.state.checks[x.url] || checks >= MAX_RESUME_CHECKS_PER_PASS) continue;
      checks++;
      try {
        const c = await checkUpdatedResume(x.url, now);
        r.st.state.checks[x.url] = c;
        requests.push(cellNote(gid, r.sheetRow, x.col, c.note));
      } catch (e) {
        res.errors.push(`résumé check for ${r.st.name}: ${short(e)}`);
      }
    }
  }
  res.resumesChecked = checks;

  // ── 5. The rows ─────────────────────────────────────────────────────────
  const writes: CellWrite[] = [...uidWrites];
  const candidates: CandidateRow[] = [];
  const allRejections: RejectionRow[] = [];
  const loops = new Map<string, LoopStatus>();
  const docLinks = new Map<string, string>();
  for (const r of rows) {
    const p = pool.get(r.st.uid)!;
    const st = r.st;
    const n = r.sheetRow;
    const cur = (h: string) => (table.rows[r.i]?.[col(h)] ?? "").trim();
    // The owner's value of a column: as typed in the sheet, or (a row added this pass) from the database.
    const owned = ownerCells(st.inputs);
    const mine = (h: string) => (r.fresh ? owned[h] : VALUE_ALIASES[cur(h)] ?? cur(h));
    let changed = false;
    const put = (h: string, value: string | number, shown: string = String(value)) => {
      if (cur(h) === shown) return;
      writes.push({ row: n, col: col(h), value });
      changed = true;
    };
    const putDefault = (h: string, value: string) => {
      if (cur(h) || !value) return;
      writes.push({ row: n, col: col(h), value });
    };

    put(C.name, p.name);
    put(C.phone, digits(p.phone));
    put(C.mentor, p.mentor);
    put(C.track, p.track);
    put(C.uid, st.uid);
    if (r.fresh) for (const h of OWNER_COLS) putDefault(h, owned[h]);

    // The résumé checks: "Not checked" by default; the approval time kept while approved.
    for (const x of r.resumes) {
      if (!x.url || x.verified) continue;
      putDefault(C.check(x.slot), VERIFIED.none);
      x.verified = VERIFIED.none;
    }
    const verified = new Map(r.resumes.filter((x) => x.url).map((x) => [x.url, x.verified]));
    for (const [u, v] of verified) if (v === VERIFIED.yes) st.state.verifiedAt[u] ??= now;
    for (const u of Object.keys(st.state.verifiedAt)) if (verified.get(u) !== VERIFIED.yes) delete st.state.verifiedAt[u];

    // Every company in one cell, newest first, each line linking to its tab.
    const rej = Object.values(st.state.rej).sort((a, b) => b.at - a.at);
    const written = rej.filter(isDoneProperly).length;
    const cell = listCell(rej.map((s) => ({ label: s.label, at: s.at, done: isDoneProperly(s), url: s.tabId && st.docId ? tabUrl(st.docId, s.tabId) : null })));
    if (cell.sig !== st.listSig || cur(C.list) !== cell.text) {
      if (cell.text || cur(C.list)) {
        requests.push(richCell(gid, n, col(C.list), cell.text, cell.links));
        changed = true;
      }
      st.listSig = cell.sig;
    }
    put(C.companies, rej.length || "", rej.length ? String(rej.length) : "");
    put(C.written, rej.length ? written : "", rej.length ? String(written) : "");
    if (cur(C.latest) !== (rej.length ? dayText(rej[0].at) : "")) {
      requests.push(dateCell(gid, n, col(C.latest), rej.length ? rej[0].at : null));
      changed = true;
    }
    if (st.docId) {
      docLinks.set(st.uid, docUrl(st.docId));
      if (cur(C.doc) !== "Open document") {
        writes.push({ row: n, col: col(C.doc), value: `=HYPERLINK("${docUrl(st.docId)}","Open document")` });
        changed = true;
      }
    } else if (cur(C.doc)) writes.push({ row: n, col: col(C.doc), value: "" });

    let shared = mine(C.shared);
    if (rej.length && !shared) {
      putDefault(C.shared, SHARED_OPTIONS[0]);
      shared = SHARED_OPTIONS[0];
    }

    // ATS / links: suggested from the latest checked résumé when the owner hasn't rated them.
    const latest = [...r.resumes].reverse().find((x) => x.url && st.state.checks[x.url]);
    const lc = latest ? st.state.checks[latest.url] : null;
    let ats = mine(C.ats);
    let linksVal = mine(C.links);
    if (lc && !ats && lc.textPdf !== null) {
      ats = lc.textPdf ? "Yes" : "No";
      writes.push({ row: n, col: col(C.ats), value: ats });
    }
    if (lc && !linksVal && linksRating(lc)) {
      linksVal = linksRating(lc);
      writes.push({ row: n, col: col(C.links), value: linksVal });
    }

    st.inputs = {
      shared,
      quality: mine(C.quality),
      ats,
      links: linksVal,
      notes: r.fresh ? owned[C.notes] : cur(C.notes),
      resumes: r.resumes.filter((x) => x.url).map((x) => ({ slot: x.slot, url: x.url, verified: x.verified })),
    };
    if (isShared(shared)) st.sharedAt ??= now;
    else st.sharedAt = null;

    const cand: CandidateRow = { uid: st.uid, name: p.name, mentor: p.mentor, shared, resumes: r.resumes.map((x) => ({ url: x.url, verified: x.verified })), quality: st.inputs.quality, ats, links: linksVal, state: st.state };
    const rr = rejectionRows(cand);
    const loop = loopStatus(cand, rr);
    loops.set(st.uid, loop);
    candidates.push(cand);
    allRejections.push(...rr);
    const received = r.resumes.filter((x) => x.url).length;
    put(C.received, received || "", received ? String(received) : "");
    const approved = r.resumes.filter((x) => x.url && x.verified === VERIFIED.yes).length;
    put(C.approved, received ? approved : "", received ? String(approved) : "");
    put(C.status, loop);
    if (changed) writes.push({ row: n, col: col(C.updated), value: stampText(now) });
  }

  await writeCells(id, CANDIDATES_TAB, writes);
  await batch(id, requests);
  log(`wrote ${writes.length} cells, ${requests.length} lists and notes`);

  // Rows of people no longer in the assessed pool (and second rows of one person) go, never many at once.
  const gone = table.rows
    .map((r, i) => ({ i, uid: (r[col(C.uid)] ?? "").trim() }))
    .filter((x) => x.i < existingRows && ((x.uid && !pool.has(x.uid)) || extraRows.has(x.i)));
  if (gone.length && gone.length <= 25 && det.pool.length >= 0.9 * (existingRows - extraRows.size)) {
    const del = [...gone].sort((a, b) => b.i - a.i).map((x) => ({ deleteDimension: { range: { sheetId: gid, dimension: "ROWS", startIndex: x.i + 1, endIndex: x.i + 2 } } }));
    await sr(() => getSheetsWriter().spreadsheets.batchUpdate({ spreadsheetId: id, requestBody: { requests: del } }));
    res.removed = gone.length;
  } else if (gone.length) {
    res.problems.push({
      key: "rows-left",
      text: `${gone.length} rows of the owner's sheet are not in the Academy assessed pool any more and were not removed automatically (too many at once)`,
      fix: "Check that the assessed pool in the placement app is complete; if those people really left, delete their rows",
    });
  }
  for (const s of stored.values()) if (!pool.has(s.uid)) s.inPool = false;

  // ── 6. Memory, problems, tracker ────────────────────────────────────────
  await store.saveAll([...stored.values()]);
  res.candidates = candidates.length;
  res.rejections = allRejections.length;
  if (res.docs === "unavailable") res.problems.push(DOCS_ACCOUNT);
  if (docErrors) res.problems.push(docErrorsProblem(docErrors));

  // Only the server's full pass records problems: a pass by hand (no documents, no team account) can't
  // read everything the server can, so it would report problems that aren't there.
  if (opts.docs) await store.touchAlerts(res.problems, true);
  try {
    await writeTracker({ kpis: kpis(candidates, allRejections, loops, now), tasks: det.tasks, candidates, rejections: allRejections, loops, docs: docLinks, health: await store.openAlerts(), months: await store.monthly(), now });
  } catch (e) {
    const p: Problem = { key: "tracker", text: `The tracker could not be updated: ${short(e)}`, fix: "Check that the tracker sheet still exists and is shared with the service account (Editor)" };
    res.problems.push(p);
    res.errors.push(`tracker: ${short(e)}`);
    if (opts.docs) await store.touchAlerts([p], false);
  }
  res.ms = Date.now() - t0;
  return res;
}

// ── The server's tick ──────────────────────────────────────────────────────

const g = globalThis as unknown as { __resumeLoop?: { slot: number; retryAt: number; last?: PassResult } };

/**
 * Called every minute by the ticker. One pass per IST clock slot (every hour by default, at the top of
 * the hour); a failed pass is tried again every RETRY_MIN minutes until one succeeds. After a server
 * restart the slot of the last good pass (database) decides, so a restart never skips or doubles an hour.
 * Open problems that lasted long enough are emailed (once a day per problem).
 */
export async function resumeLoopTick(): Promise<void> {
  if (!env.sheetId()) return;
  const now = Date.now();
  const every = env.everyMin() * 60_000;
  const slot = Math.floor((now + IST) / every);
  if (!g.__resumeLoop) {
    const last = await store.lastRun(true).catch(() => null);
    g.__resumeLoop = { slot: last ? Math.floor((last + IST) / every) : slot - 1, retryAt: 0 };
  }
  const st = g.__resumeLoop;
  if (slot <= st.slot && !(st.retryAt && now >= st.retryAt)) return;
  st.slot = slot;
  try {
    const r = await resumeLoopPass({ docs: true });
    st.retryAt = 0;
    st.last = r;
    console.log(
      `[resume-loop] pass: ${r.candidates} candidates, ${r.rejections} rejections (${r.newRejections} new), ${r.tabsAdded} tabs, ${r.docsRead} documents read${r.rebuilt ? ", sheet rebuilt" : ""}${r.imported ? `, ${r.imported} imported` : ""}, ${r.problems.length} problems`,
    );
    if (r.errors.length) console.warn("[resume-loop]", r.errors.slice(0, 5).join(" | "));
  } catch (e) {
    st.retryAt = Date.now() + RETRY_MIN * 60_000;
    await store.touchAlerts([failedProblem(short(e))], false).catch(() => undefined);
    console.warn(`[resume-loop] pass failed (trying again in ${RETRY_MIN} min): ${short(e)}`);
  }
  await sendDueAlerts().catch((e) => console.warn("[resume-loop] alert email not sent:", short(e)));
}

async function sendDueAlerts(): Promise<void> {
  const due = dueAlerts(await store.openAlerts(), Date.now());
  if (!due.length) return;
  const to = (env.alertTo() || (await store.loadSettings()).alertTo || "")
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!to.length) {
    console.warn(`[resume-loop] ${due.length} problems need attention but no alert emails are set (Settings tab or RESUME_LOOP_ALERT_TO)`);
    return;
  }
  const tracker = env.trackerId() ? `https://docs.google.com/spreadsheets/d/${env.trackerId()}/edit` : "";
  const mail = alertEmail(due, tracker, env.owner());
  await sendEmail({ to, subject: mail.subject, text: mail.text });
  await store.markEmailed(due.map((d) => d.key));
  console.log(`[resume-loop] alert email sent for ${due.length} problems`);
}
