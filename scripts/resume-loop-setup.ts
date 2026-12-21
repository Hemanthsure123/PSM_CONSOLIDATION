/**
 * One-time setup of the résumé refinement loop (safe to re-run):
 *   npx tsx scripts/resume-loop-setup.ts
 * In the "Screening Reports" shared drive (GOOGLE_DRIVE_FOLDER_ID's drive) it finds or creates the
 * folder "Résumé Refinement Loop" with Kasif's working sheet (anyone with the link can edit), the
 * tracker (anyone with the link can view) and the "Candidate feedback docs" folder, lays out both
 * sheets and prints the three ids for RESUME_LOOP_SHEET_ID / _TRACKER_ID / _DOCS_FOLDER_ID.
 */
import "./server-only-shim";
try { process.loadEnvFile(".env.local") } catch {}
(async () => {
  const { getDrive } = await import("@/lib/drive");
  const { getSheetsWriter } = await import("@/lib/sheets");
  const { ensureWorkingLayout, ensureTrackerLayout } = await import("@/lib/resume-loop/setup");
  const drive = getDrive();
  const parent = process.env.RESUME_LOOP_PARENT_FOLDER_ID?.trim() || process.env.GOOGLE_DRIVE_FOLDER_ID!.trim();
  const FOLDER = "application/vnd.google-apps.folder";
  const SHEET = "application/vnd.google-apps.spreadsheet";
  const find = async (name: string, mime: string, under: string) => {
    const r = await drive.files.list({
      q: `name = '${name.replace(/'/g, "\\'")}' and mimeType = '${mime}' and '${under}' in parents and trashed = false`,
      fields: "files(id)",
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      corpora: "allDrives",
    });
    return r.data.files?.[0]?.id ?? null;
  };
  const ensure = async (name: string, mime: string, under: string) =>
    (await find(name, mime, under)) ??
    (await drive.files.create({ requestBody: { name, mimeType: mime, parents: [under] }, fields: "id", supportsAllDrives: true })).data.id!;
  const share = async (fileId: string, role: "reader" | "writer") => {
    const perms = await drive.permissions.list({ fileId, fields: "permissions(id,type,role)", supportsAllDrives: true });
    const anyone = perms.data.permissions?.find((p) => p.type === "anyone");
    if (anyone?.role === role) return;
    if (anyone?.id) await drive.permissions.delete({ fileId, permissionId: anyone.id, supportsAllDrives: true });
    await drive.permissions.create({ fileId, requestBody: { type: "anyone", role, allowFileDiscovery: false }, supportsAllDrives: true });
  };

  const folder = await ensure("Résumé Refinement Loop", FOLDER, parent);
  const docs = await ensure("Candidate feedback docs", FOLDER, folder);
  const sheet = await ensure("Résumé Refinement Loop – Kasif", SHEET, folder);
  const tracker = await ensure("Résumé Refinement Loop – Tracker", SHEET, folder);
  for (const id of [sheet, tracker]) {
    await getSheetsWriter().spreadsheets.batchUpdate({
      spreadsheetId: id,
      requestBody: { requests: [{ updateSpreadsheetProperties: { properties: { locale: "en_GB", timeZone: "Asia/Kolkata" }, fields: "locale,timeZone" } }] },
    });
  }
  await share(sheet, "writer");
  await share(tracker, "reader");
  await ensureWorkingLayout(sheet);
  await ensureTrackerLayout(tracker);
  console.log(`RESUME_LOOP_SHEET_ID=${sheet}`);
  console.log(`RESUME_LOOP_TRACKER_ID=${tracker}`);
  console.log(`RESUME_LOOP_DOCS_FOLDER_ID=${docs}`);
  console.log(`folder https://drive.google.com/drive/folders/${folder}`);
  process.exit(0);
})().catch((e) => { console.error("ERR", e instanceof Error ? e.message : e); process.exit(1); });
