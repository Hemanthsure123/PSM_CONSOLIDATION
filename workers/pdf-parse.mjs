// PDF reading off the server's main thread (PSM, free-plan screening).
//
// Runs as a worker thread (src/lib/pdf-worker.ts starts it). On the free Render instance (a tenth of
// a CPU) reading a large PDF on the main thread blocked the event loop for seconds: /api/health
// missed Render's 5-second check and the instance was restarted mid-screening. Here the reading
// happens on its own thread at the lowest priority (Linux: setpriority on this thread only), so the
// thread answering the app and the health check always gets the CPU first.
//
// Protocol: { id, data: ArrayBuffer } in → { id, pages, links, complete, error? } out. Same output
// as pdf-text.ts's in-process reader (unpdf's extractText per page + link annotations).
import os from "node:os";
import { parentPort } from "node:worker_threads";

if (process.platform === "linux") {
  try {
    // pid 0 = the calling thread on Linux (nice values are per thread): only this worker yields.
    os.setPriority(19);
  } catch {
    /* not allowed here: it still runs off the main thread */
  }
}

const { extractText, getDocumentProxy } = await import("unpdf");

parentPort.on("message", async (msg) => {
  const { id, data } = msg ?? {};
  const out = { id, pages: [], links: [], complete: true, error: null };
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(data), { verbosity: 0 });
    try {
      const { text } = await extractText(pdf, { mergePages: false });
      out.pages = Array.isArray(text) ? text : [text];
    } catch (err) {
      out.complete = false;
      out.error = `text: ${String(err?.message ?? err).slice(0, 160)}`;
    }
    try {
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        for (const a of await page.getAnnotations()) {
          const url = a?.url || a?.unsafeUrl;
          if (typeof url === "string" && url.trim()) out.links.push(url.trim());
        }
      }
    } catch (err) {
      out.complete = false;
      out.error = `links: ${String(err?.message ?? err).slice(0, 160)}`;
    }
  } catch (err) {
    out.complete = false;
    out.error = `open: ${String(err?.message ?? err).slice(0, 160)}`;
  } finally {
    // pdf.js keeps pages and fonts in memory until destroyed.
    await pdf?.destroy().catch(() => undefined);
  }
  parentPort.postMessage(out);
});

parentPort.postMessage({ ready: true });
