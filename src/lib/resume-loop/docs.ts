import "server-only";
import { google, type docs_v1, type drive_v3 } from "googleapis";
import { shareViewOnly } from "@/lib/team/drive";
import { teamStatus, withTeam } from "@/lib/team/google";
import { type Block, migrationRequests, tabText, writeRequests } from "./content";

/**
 * The candidates' feedback documents, as the team Google account (the Docs API is on only in its
 * project). One Google Doc per candidate in RESUME_LOOP_DOCS_FOLDER_ID, found again by its Drive
 * appProperties {rlUid}; anyone with the link can view. One tab per job, holding only its
 * "Company · Role · CTC" line (Kasif writes below it).
 */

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

/** A new document for a candidate (anyone with the link can view); its own first tab takes the first job. */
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

/** Anyone with the link can view: repairs a document whose sharing failed right after it was made. */
export const ensureLinkView = (id: string): Promise<void> => shareViewOnly(id);

async function update(id: string, requests: Record<string, unknown>[]): Promise<docs_v1.Schema$Response[]> {
  if (!requests.length) return [];
  await pace();
  return withDocs(async (docs) => {
    const res = await docs.documents.batchUpdate({ documentId: id, requestBody: { requests: requests as docs_v1.Schema$Request[] } });
    return res.data.replies ?? [];
  });
}

/**
 * Adds one tab per new job (after the existing ones) and writes them. A new document's own empty
 * first tab takes the first job. Returns the new tabs' ids in the order given.
 */
export async function addTabs(id: string, existing: DocTab[], adds: { title: string; blocks: Block[] }[], used: Set<string>): Promise<string[]> {
  if (!adds.length) return [];
  const ids: string[] = [];
  const reqs: Record<string, unknown>[] = [];
  const blank = existing.length === 1 && !used.has(existing[0].tabId) && !existing[0].text.trim() ? existing[0] : null;
  if (blank) {
    ids.push(blank.tabId);
    reqs.push({ updateDocumentTabProperties: { tabProperties: { tabId: blank.tabId, title: adds[0].title }, fields: "title" } });
  }
  const rest = blank ? adds.slice(1) : adds;
  if (rest.length) {
    // addDocumentTab is newer than the googleapis typings.
    const replies = await update(id, rest.map((a) => ({ addDocumentTab: { tabProperties: { title: a.title } } })));
    for (const r of replies as { addDocumentTab?: { tabProperties?: { tabId?: string } } }[]) {
      const t = r.addDocumentTab?.tabProperties?.tabId;
      if (!t) throw new Error("the new document tab has no id");
      ids.push(t);
    }
  }
  adds.forEach((a, i) => reqs.push(...writeRequests(a.blocks, ids[i], i === 0 && blank ? blank.end : undefined)));
  await update(id, reqs);
  return ids;
}

/** Moves a document of the first layout to the empty one (see migrationRequests). */
export async function migrateDoc(id: string, labels: Map<string, string>): Promise<{ rewritten: number; deleted: number }> {
  const tabs = await readDoc(id);
  const plan = migrationRequests(tabs, labels);
  // deleteTab is newer than the googleapis typings.
  await update(id, plan.requests);
  return { rewritten: plan.rewritten, deleted: plan.deleted };
}
