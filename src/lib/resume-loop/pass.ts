import "server-only";
import { type JobToReview, reviewResumes } from "@/lib/feedback-docs/review";
import type { ResumeReview } from "@/lib/feedback-docs/model";
import {
  C,
  CANDIDATES_TAB,
  CHECK,
  env,
  type LoopStatus,
  MAX_DOC_READS_PER_PASS,
  MAX_RESUME_CHECKS_PER_PASS,
  MAX_TABS_PER_PASS,
  pickLabel,
  SHARED_OPTIONS,
  tabTitle,
  UPDATED_SLOTS,
  VERIFIED,
  WHERE,
} from "./config";
import { overviewBlocks, type TabReview, tabBlocks } from "./content";
import type { Rejection } from "./detect";
import { addTabs, createDoc, type DocTab, docsReady, docUrl, listDocs, readDoc, tabUrl } from "./docs";
import { loadAndDetect } from "./load";
import { type CandidateRow, type CandidateState, improvementWritten, isDoneProperly, kpis, loopStatus, parseState, type RejectionRow, rejectionRows, type RejState } from "./model";
import { checkUpdatedResume, linksRating } from "./resume-check";
import { batch, cellNote, cellRule, type CellWrite, colLetter, readLinks, readTable, sr, writeCells } from "./sheet";
import { ensureWorkingLayout } from "./setup";
import { writeTracker } from "./tracker";
import type { sheets_v4 } from "googleapis";
import { getSheetsWriter } from "@/lib/sheets";

/**
 * One pass of the résumé refinement loop (every RESUME_LOOP_EVERY_MIN minutes on the server, or by
 * hand from scripts/resume-loop-pass.ts):
 *   1. find who was not shortlisted (detect) and keep one row per Academy assessed candidate;
 *   2. documents (team account): a tab per new job with the résumé review, the Overview rewritten;
 *      changed documents are read and a job counts as analysed once its improvement points are written;
 *   3. updated résumés: checked once each (text PDF, links open), a note on the cell;
 *   4. the candidate's counts, dropdown, links, loop status; the tracker rewritten.
 * Kasif's columns are never overwritten (defaults only go into empty cells).
 */

const IST = 330 * 60_000;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayText = (ms: number) => {
  const d = new Date(ms + IST);
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
const isoDay = (ms: number) => new Date(ms + IST).toISOString().slice(0, 10);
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
  docsRead: number;
  resumesChecked: number;
  docs: "on" | "off" | "unavailable";
  errors: string[];
  ms: number;
}

interface Row {
  i: number;
  sheetRow: number;
  uid: string;
  name: string;
  state: CandidateState;
  stateRaw: string;
  docId: string;
  resumes: { url: string; verified: string; col: number }[];
}

function toTabReview(rv: ResumeReview | undefined, key: string): TabReview | null {
  if (!rv) return null;
  const job = rv.jobs.get(key);
  return {
    readable: rv.readable,
    problem: rv.unavailable ? null : rv.problem,
    noLinks: rv.noLinks,
    genericBullets: rv.genericBullets,
    spellingIssues: rv.spellingIssues,
    core: job?.core ?? [],
    mustNotShown: job?.mustNotShown ?? [],
    listedOnly: job?.listedOnly ?? [],
    sameFieldInternship: job?.sameFieldInternship ?? null,
  };
}

export async function resumeLoopPass(opts: { docs?: boolean; now?: number; log?: (s: string) => void } = {}): Promise<PassResult> {
  const t0 = Date.now();
  const now = opts.now ?? t0;
  const log = opts.log ?? (() => undefined);
  const id = env.sheetId();
  if (!id) throw new Error("RESUME_LOOP_SHEET_ID is not set");
  const res: PassResult = { candidates: 0, added: 0, removed: 0, rejections: 0, newRejections: 0, dropped: 0, tabsAdded: 0, docsRead: 0, resumesChecked: 0, docs: "off", errors: [], ms: 0 };

  const gid = await ensureWorkingLayout(id);
  const det = await loadAndDetect(now);
  res.errors.push(...det.errors);
  log(`detected ${det.rejections.length} rejections, pool ${det.pool.length}`);
  if (!det.pool.length) throw new Error("the Academy assessed pool came back empty: nothing written");

  const table = await readTable(id, CANDIDATES_TAB, gid);
  const H = table.headers;
  const col = (h: string) => {
    const i = table.idx(h);
    if (i < 0) throw new Error(`"${h}" column missing in ${CANDIDATES_TAB}`);
    return i;
  };
  const existingRows = table.rows.length;
  const byUid = new Map<string, number>();
  table.rows.forEach((r, i) => {
    const uid = (r[col(C.uid)] ?? "").trim();
    if (uid && !byUid.has(uid)) byUid.set(uid, i);
  });

  // One row per assessed candidate: new people at the bottom (the first fill puts the rejected first).
  const pool = new Map(det.pool.map((p) => [p.uid, p]));
  const rejByUid = new Map<string, Rejection[]>();
  for (const r of det.rejections) if (pool.has(r.uid)) rejByUid.set(r.uid, [...(rejByUid.get(r.uid) ?? []), r]);
  const fresh = det.pool.filter((p) => !byUid.has(p.uid));
  if (!existingRows) fresh.sort((a, b) => Number(rejByUid.has(b.uid)) - Number(rejByUid.has(a.uid)) || a.name.localeCompare(b.name));
  for (const p of fresh) {
    table.rows.push(new Array(H.length).fill(""));
    byUid.set(p.uid, table.rows.length - 1);
  }
  res.added = fresh.length;

  // Pasted résumé links show a title: read the real URL.
  const slotCols = Array.from({ length: UPDATED_SLOTS }, (_, k) => col(C.resume(k + 1)));
  const links = existingRows ? await readLinks(id, CANDIDATES_TAB, slotCols, existingRows) : new Map<string, string>();

  const rows: Row[] = [];
  const detByKey = new Map(det.rejections.map((r) => [r.key, r]));
  for (const [uid, i] of byUid) {
    const p = pool.get(uid);
    if (!p) continue;
    const stateRaw = table.get(i, C.state);
    const state = parseState(stateRaw);
    // Sent after all (the company sheet has them now): a "not shortlisted by NxtWave" not yet analysed goes.
    for (const [key, s] of Object.entries(state.rej)) {
      if (s.where === WHERE.nxtwave && det.sent.has(key) && !isDoneProperly(s)) {
        delete state.rej[key];
        res.dropped++;
      }
    }
    for (const r of rejByUid.get(uid) ?? []) {
      const had = state.rej[r.key];
      if (had) {
        if (!had.note && r.note) had.note = r.note;
        if (!had.resumeUrl && r.resumeUrl) had.resumeUrl = r.resumeUrl;
        continue;
      }
      const s: RejState = { jobId: r.jobId, company: r.company, role: r.role, ctc: r.ctc, label: r.label, where: r.where, detectedAt: now, at: r.at, resumeUrl: r.resumeUrl, note: r.note, check: CHECK.preparing };
      state.rej[r.key] = s;
      res.newRejections++;
    }
    const resumes = slotCols.map((c, k) => {
      const text = (table.rows[i]?.[c] ?? "").trim();
      const url = links.get(`${i}:${c}`) ?? (isUrl(text) ? text : "");
      return { url, verified: table.get(i, C.verified(k + 1)), col: c };
    });
    rows.push({ i, sheetRow: table.sheetRow(i), uid, name: p.name, state, stateRaw, docId: table.get(i, C.docId), resumes });
  }

  // ── Documents (team account) ─────────────────────────────────────────────
  const folder = env.docsFolderId();
  const requests: sheets_v4.Schema$Request[] = [];
  if (opts.docs && folder) {
    if (!(await docsReady())) res.docs = "unavailable";
    else {
      res.docs = "on";
      try {
        const docs = await listDocs(folder);
        for (const r of rows) if (!r.docId && docs.has(r.uid)) r.docId = docs.get(r.uid)!.id;

        // New tabs, oldest first.
        const todo = rows
          .flatMap((r) => Object.entries(r.state.rej).filter(([, s]) => !s.tabId).map(([key, s]) => ({ r, key, s })))
          .sort((a, b) => a.s.detectedAt - b.s.detectedAt || a.s.at - b.s.at)
          .slice(0, MAX_TABS_PER_PASS);
        const groups = new Map<Row, { key: string; s: RejState }[]>();
        for (const t of todo) groups.set(t.r, [...(groups.get(t.r) ?? []), { key: t.key, s: t.s }]);
        const items: { url: string; label: string; jobs: JobToReview[] }[] = [];
        for (const [r, list] of groups) {
          const byUrl = new Map<string, JobToReview[]>();
          for (const { key, s } of list) {
            if (!s.resumeUrl) continue;
            const d = detByKey.get(key);
            byUrl.set(s.resumeUrl, [...(byUrl.get(s.resumeUrl) ?? []), { key, company: s.company, role: s.role, techStack: d?.techStack ?? "", jdUrl: d?.jdUrl ?? null }]);
          }
          for (const [url, jobs] of byUrl) items.push({ url, label: r.name, jobs });
        }
        const reviewed = items.length ? await reviewResumes(items, () => undefined) : null;
        log(`reviewed ${items.length} résumés`);
        const created = new Set<Row>();
        for (const [r, list] of groups) {
          try {
            if (!r.docId) {
              r.docId = await createDoc(folder, r.uid, r.name);
              created.add(r);
            }
            const tabs = await readDoc(r.docId);
            const used = new Set(Object.values(r.state.rej).map((s) => s.tabId).filter(Boolean));
            const adds: { key: string; title: string; blocks: ReturnType<typeof tabBlocks> }[] = [];
            for (const { key, s } of list) {
              const title = tabTitle(s.company, s.role);
              const found = tabs.find((t, k) => k > 0 && t.title === title && !used.has(t.tabId));
              if (found) {
                s.tabId = found.tabId;
                s.check = CHECK.pending;
                used.add(found.tabId);
                continue;
              }
              const url = s.resumeUrl ? (reviewed?.canonical.get(s.resumeUrl) ?? s.resumeUrl) : null;
              const review = url ? toTabReview(reviewed?.reviews.get(url), key) : null;
              adds.push({ key, title, blocks: tabBlocks({ company: s.company, role: s.role, ctc: s.ctc, date: dayText(s.at), techStack: detByKey.get(key)?.techStack ?? "", review }) });
            }
            const jobs = Object.values(r.state.rej)
              .sort((a, b) => a.at - b.at)
              .map((s) => ({ label: s.label, date: dayText(s.at) }));
            const ids = await addTabs(r.docId, tabs, adds, overviewBlocks(r.name, jobs));
            adds.forEach((a, k) => {
              const s = r.state.rej[a.key];
              s.tabId = ids[k];
              s.check = CHECK.pending;
            });
            res.tabsAdded += adds.length;
          } catch (e) {
            res.errors.push(`document for ${r.name}: ${short(e)}`);
          }
        }
        log(`added ${res.tabsAdded} tabs`);

        // "Done properly": read the documents that changed since they were last read.
        const toRead = rows
          .filter((r) => r.docId && !created.has(r) && Object.values(r.state.rej).some((s) => s.tabId))
          .filter((r) => {
            const m = docs.get(r.uid)?.modified ?? "";
            return !m || m !== r.state.docReadAt;
          })
          .sort((a, b) => Number(Object.values(b.state.rej).some((s) => s.check !== CHECK.ok)) - Number(Object.values(a.state.rej).some((s) => s.check !== CHECK.ok)))
          .slice(0, MAX_DOC_READS_PER_PASS);
        for (const r of toRead) {
          try {
            const tabs: DocTab[] = await readDoc(r.docId);
            for (const s of Object.values(r.state.rej)) {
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
            r.state.docReadAt = docs.get(r.uid)?.modified ?? "";
            res.docsRead++;
          } catch (e) {
            res.errors.push(`reading the document of ${r.name}: ${short(e)}`);
          }
        }
      } catch (e) {
        res.errors.push(`documents: ${short(e)}`);
      }
    }
  }

  // ── Updated résumés ──────────────────────────────────────────────────────
  let checks = 0;
  for (const r of rows) {
    const present = new Set(r.resumes.map((x) => x.url).filter(Boolean));
    for (const u of Object.keys(r.state.checks)) if (!present.has(u)) delete r.state.checks[u];
    for (const x of r.resumes) {
      if (!x.url || r.state.checks[x.url] || checks >= MAX_RESUME_CHECKS_PER_PASS) continue;
      checks++;
      try {
        const c = await checkUpdatedResume(x.url, now);
        r.state.checks[x.url] = c;
        requests.push(cellNote(gid, r.sheetRow, x.col, c.note));
      } catch (e) {
        res.errors.push(`résumé check for ${r.name}: ${short(e)}`);
      }
    }
  }
  res.resumesChecked = checks;

  // ── The row ──────────────────────────────────────────────────────────────
  const writes: CellWrite[] = [];
  const P = colLetter(col(C.pick));
  const M = colLetter(col(C.tabMap));
  const candidates: CandidateRow[] = [];
  const allRejections: RejectionRow[] = [];
  const loops = new Map<string, LoopStatus>();
  const docLinks = new Map<string, string>();
  for (const r of rows) {
    const p = pool.get(r.uid)!;
    const cur = (h: string) => (table.rows[r.i]?.[col(h)] ?? "").trim();
    let changed = false;
    const put = (h: string, value: string | number, shown: string = String(value)) => {
      if (cur(h) === shown) return;
      writes.push({ row: r.sheetRow, col: col(h), value });
      changed = true;
    };
    const putDefault = (h: string, value: string) => {
      if (cur(h)) return;
      writes.push({ row: r.sheetRow, col: col(h), value });
    };

    put(C.name, p.name);
    put(C.phone, digits(p.phone));
    put(C.mentor, p.mentor);
    put(C.track, p.track);
    put(C.uid, r.uid);

    // verifiedAt: first seen Verified; dropped when un-verified.
    const verified = new Map<string, string>();
    r.resumes.forEach((x, k) => {
      if (!x.url) return;
      if (!x.verified) {
        putDefault(C.verified(k + 1), VERIFIED.none);
        x.verified = VERIFIED.none;
      }
      verified.set(x.url, x.verified);
    });
    for (const [u, v] of verified) if (v === VERIFIED.yes) r.state.verifiedAt[u] ??= now;
    for (const u of Object.keys(r.state.verifiedAt)) if (verified.get(u) !== VERIFIED.yes) delete r.state.verifiedAt[u];

    const rej = Object.values(r.state.rej).sort((a, b) => b.at - a.at);
    const done = rej.filter(isDoneProperly).length;
    put(C.latest, rej.length ? isoDay(rej[0].at) : "", rej.length ? dayText(rej[0].at) : "");
    put(C.rejections, rej.length);
    const prepared = rej.filter((s) => s.tabId && r.docId).length;
    put(C.prepared, rej.length ? prepared / rej.length : "", rej.length ? `${Math.round((prepared / rej.length) * 100)}%` : "");
    put(C.analysed, rej.length ? done : "", rej.length ? String(done) : "");
    put(C.pct, rej.length ? done / rej.length : "", rej.length ? `${Math.round((done / rej.length) * 100)}%` : "");

    // The dropdown of companies (✓ analysed / ○ not yet) and the link to the picked company's tab.
    const options = rej.map((s) => pickLabel(s.label, isDoneProperly(s)));
    if (JSON.stringify(options) !== JSON.stringify(r.state.options ?? [])) {
      requests.push(cellRule(gid, r.sheetRow, col(C.pick), options));
      r.state.options = options;
    }
    const picked = cur(C.pick);
    if (!options.length) {
      if (picked) writes.push({ row: r.sheetRow, col: col(C.pick), value: "" });
    } else if (!options.includes(picked)) {
      const same = options.find((o) => o.slice(2) === picked.slice(2));
      writes.push({ row: r.sheetRow, col: col(C.pick), value: same ?? options[0] });
    }
    const map = rej.filter((s) => s.tabId && r.docId).map((s) => `${pickLabel(s.label, isDoneProperly(s))}|${tabUrl(r.docId, s.tabId!)}`);
    put(C.tabMap, map.length ? `tabs\n${map.join("\n")}` : "");
    const n = r.sheetRow;
    const openFormula = `=IF(${P}${n}="","",IFERROR(HYPERLINK(INDEX(SPLIT(MID(${M}${n},FIND(CHAR(10)&${P}${n}&"|",${M}${n})+LEN(${P}${n})+2,500),CHAR(10)),1),"Open tab ↗"),"Tab being prepared"))`;
    if (rej.length && !cur(C.open)) writes.push({ row: n, col: col(C.open), value: openFormula });
    if (!rej.length && cur(C.open)) writes.push({ row: n, col: col(C.open), value: "" });
    put(C.docId, r.docId);
    if (r.docId) {
      docLinks.set(r.uid, docUrl(r.docId));
      if (cur(C.doc) !== "Open document") writes.push({ row: n, col: col(C.doc), value: `=HYPERLINK("${docUrl(r.docId)}","Open document")` });
    }
    put(C.why, rej.map((s) => `${s.label} — ${s.where}: ${s.note || "no note"}`).join("\n"));
    if (rej.length) putDefault(C.shared, SHARED_OPTIONS[0]);
    const shared = cur(C.shared) || (rej.length ? SHARED_OPTIONS[0] : "");

    // ATS / links: suggested from the latest checked résumé when Kasif hasn't rated them.
    const latest = [...r.resumes].reverse().find((x) => x.url && r.state.checks[x.url]);
    const lc = latest ? r.state.checks[latest.url] : null;
    let ats = cur(C.ats);
    let linksVal = cur(C.links);
    if (lc && !ats && lc.textPdf !== null) {
      ats = lc.textPdf ? "Yes" : "No";
      writes.push({ row: n, col: col(C.ats), value: ats });
    }
    if (lc && !linksVal && linksRating(lc)) {
      linksVal = linksRating(lc);
      writes.push({ row: n, col: col(C.links), value: linksVal });
    }

    const cand: CandidateRow = {
      uid: r.uid,
      name: p.name,
      mentor: p.mentor,
      shared,
      resumes: r.resumes.map((x) => ({ url: x.url, verified: x.verified })),
      quality: cur(C.quality),
      ats,
      links: linksVal,
      state: r.state,
    };
    const rr = rejectionRows(cand);
    const loop = loopStatus(cand, rr);
    loops.set(r.uid, loop);
    candidates.push(cand);
    allRejections.push(...rr);
    put(C.collected, r.resumes.filter((x) => x.url).length);
    put(C.verifiedCount, r.resumes.filter((x) => x.url && x.verified === VERIFIED.yes).length);
    put(C.loop, loop);
    const stateText = JSON.stringify(r.state);
    if (stateText !== r.stateRaw) {
      writes.push({ row: n, col: col(C.state), value: stateText });
      changed = true;
    }
    if (changed) writes.push({ row: n, col: col(C.updated), value: stampText(now) });
  }

  await writeCells(id, CANDIDATES_TAB, writes);
  await batch(id, requests);
  log(`wrote ${writes.length} cells, ${requests.length} rules/notes`);

  // Rows of people no longer in the assessed pool go (never more than a few at once).
  const gone = table.rows
    .map((r, i) => ({ i, uid: (r[col(C.uid)] ?? "").trim() }))
    .filter((x) => x.uid && !pool.has(x.uid));
  if (gone.length && gone.length <= 25 && det.pool.length >= 0.9 * existingRows) {
    const del = [...gone].sort((a, b) => b.i - a.i).map((x) => ({ deleteDimension: { range: { sheetId: gid, dimension: "ROWS", startIndex: x.i + 1, endIndex: x.i + 2 } } }));
    await sr(() => getSheetsWriter().spreadsheets.batchUpdate({ spreadsheetId: id, requestBody: { requests: del } }));
    res.removed = gone.length;
  } else if (gone.length) res.errors.push(`${gone.length} rows are not in the assessed pool any more (not removed automatically: too many at once)`);

  res.candidates = candidates.length;
  res.rejections = allRejections.length;
  try {
    await writeTracker({ kpis: kpis(candidates, allRejections, loops, now), tasks: det.tasks, candidates, rejections: allRejections, loops, docs: docLinks, now });
  } catch (e) {
    res.errors.push(`tracker: ${short(e)}`);
  }
  res.ms = Date.now() - t0;
  return res;
}

// ── The server's tick ──────────────────────────────────────────────────────

const g = globalThis as unknown as { __resumeLoop?: { at: number; last?: PassResult } };

/** Called every minute by the ticker; runs a pass every RESUME_LOOP_EVERY_MIN minutes. */
export async function resumeLoopTick(): Promise<void> {
  if (!env.sheetId()) return;
  const st = (g.__resumeLoop ??= { at: 0 });
  if (Date.now() - st.at < env.everyMin() * 60_000) return;
  st.at = Date.now();
  let r: PassResult;
  try {
    r = await resumeLoopPass({ docs: true });
  } catch (e) {
    // A failed pass (a busy quota, a sleeping database) is tried again in 2 minutes, not 10.
    st.at = Date.now() - Math.max(0, env.everyMin() - 2) * 60_000;
    throw e;
  }
  st.last = r;
  if (r.errors.length) console.warn("[resume-loop]", r.errors.slice(0, 5).join(" | "));
}
