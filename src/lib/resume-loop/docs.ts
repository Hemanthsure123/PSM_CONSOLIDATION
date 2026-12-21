import "server-only";
import { google, type docs_v1, type drive_v3 } from "googleapis";
import { shareViewOnly } from "@/lib/team/drive";
import { teamStatus, withTeam } from "@/lib/team/google";
import { type Block, tabText, writeRequests } from "./content";

/**
 * The candidates' feedback documents, as the team Google account (the Docs API is on only in its
 * project). One Google Doc per candidate in RESUME_LOOP_DOCS_FOLDER_ID, found again by its Drive
 * appProperties {rlUid}; anyone with the link can view. First tab "Overview", then one tab per job.
 */

export const OVERVIEW = "Overview";
export const docUrl = (id: string) => `https://docs.google.com/document/d/${id}/edit`;
export const tabUrl = (id: string, tabId: string) => `https://docs.google.com/document/d/${id}/edit?tab=${tabId}`;

const pace = (() => {
  let last = 0;
  return async (ms = 1100) => {
    const wait = last + ms - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
  };
})();

export async function docsReady(): Promise<boolean> {
  const t = await teamStatus().catch(() => null);
  return Boolean(t?.connected);
}

const withDocs = <T>(work: (docs: docs_v1.Docs, drive: drive_v3.Drive) => Promise<T>) =>
  withTeam((auth) => work(google.docs({ version: "v1", auth }), google.drive({ version: "v3", auth })));

/** Every loop document in the folder: candidate uid → {id, modifiedTime}. */
export async function listDocs(folderId: string): Promise<Map<string, { id: string; modified: string }>> {
  const out = new Map<string, { id: string; modified: string }>();
  await withDocs(async (_docs, drive) => {
    let pageToken: string | undefined;
    do {
      const res = await drive.files.list({
        q: `'${folderId}' in parents and trashed = false and mimeType = 'application/vnd.google-apps.document'`,
        fields: "nextPageToken, files(id, modifiedTime, appProperties)",
        pageSize: 1000,
        pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        corpora: "allDrives",
      });
      for (const f of res.data.files ?? []) {
        const uid = f.appProperties?.rlUid;
        if (uid && f.id && !out.has(uid)) out.set(uid, { id: f.id, modified: f.modifiedTime ?? "" });
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  });
  return out;
}

export interface DocTab {
  tabId: string;
  title: string;
  text: string;
  /** The body's end index (to rewrite the tab). */
  end: number;
}

function flatten(tabs: docs_v1.Schema$Tab[] | undefined, out: DocTab[] = []): DocTab[] {
  for (const t of tabs ?? []) {
    const id = t.tabProperties?.tabId;
    const content = t.documentTab?.body?.content ?? [];
    if (id) out.push({ tabId: id, title: (t.tabProperties?.title ?? "").trim(), text: tabText(content), end: content[content.length - 1]?.endIndex ?? 2 });
    flatten(t.childTabs, out);
  }
  return out;
}

export async function readDoc(id: string): Promise<DocTab[]> {
  await pace(400);
  return withDocs(async (docs) => flatten((await docs.documents.get({ documentId: id, includeTabsContent: true })).data.tabs));
}

/** A new document for a candidate (anyone with the link can view); its first tab is "Overview". */
export async function createDoc(folderId: string, uid: string, name: string): Promise<string> {
  await pace();
  const id = await withDocs(async (_docs, drive) => {
    const res = await drive.files.create({
      requestBody: { name: `Résumé Feedback – ${name}`, mimeType: "application/vnd.google-apps.document", parents: [folderId], appProperties: { rlUid: uid } },
      fields: "id",
      supportsAllDrives: true,
    });
    return res.data.id!;
  });
  await shareViewOnly(id);
  return id;
}

async function update(id: string, requests: Record<string, unknown>[]): Promise<docs_v1.Schema$Response[]> {
  if (!requests.length) return [];
  await pace();
  return withDocs(async (docs) => {
    const res = await docs.documents.batchUpdate({ documentId: id, requestBody: { requests: requests as docs_v1.Schema$Request[] } });
    return res.data.replies ?? [];
  });
}

/**
 * Adds one tab per new job (after the existing ones), writes them, and rewrites the Overview tab.
 * Returns the new tabs' ids in the order given.
 */
export async function addTabs(id: string, existing: DocTab[], adds: { title: string; blocks: Block[] }[], overview: Block[]): Promise<string[]> {
  const first = existing[0];
  const ids: string[] = [];
  if (adds.length) {
    // addDocumentTab is newer than the googleapis typings.
    const replies = await update(id, adds.map((a) => ({ addDocumentTab: { tabProperties: { title: a.title } } })));
    for (const r of replies as { addDocumentTab?: { tabProperties?: { tabId?: string } } }[]) {
      const t = r.addDocumentTab?.tabProperties?.tabId;
      if (!t) throw new Error("the new document tab has no id");
      ids.push(t);
    }
  }
  const reqs: Record<string, unknown>[] = [];
  adds.forEach((a, i) => reqs.push(...writeRequests(a.blocks, ids[i])));
  if (first) {
    if (first.title !== OVERVIEW) reqs.push({ updateDocumentTabProperties: { tabProperties: { tabId: first.tabId, title: OVERVIEW }, fields: "title" } });
    reqs.push(...writeRequests(overview, first.tabId, first.end));
  }
  await update(id, reqs);
  return ids;
}
