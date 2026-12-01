import "server-only";
import { existsSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

/**
 * Reading PDFs on a low-priority worker thread (workers/pdf-parse.mjs). On the free Render instance
 * (a tenth of a CPU) a large PDF read on the main thread blocked the event loop for seconds, Render's
 * 5-second health check failed and the instance was restarted mid-screening (2026-11-16: six
 * restarts in 30 minutes). On its own thread, at the lowest priority on Linux, the reading can't hold
 * the main thread: the app and /api/health are answered while a resume is read.
 *
 * One worker, one file at a time (the cpuGate already serialises reading). A worker that crashes
 * (a pathological file, out of its memory limit) or takes longer than [TIMEOUT_MS] is replaced; the
 * file counts as unreadable (never cached), so it goes to the scan reader like any image PDF.
 * Switched off with PDF_WORKER=off (then pdf-text.ts reads in-process, as before).
 */

export interface WorkerParse {
  pages: string[];
  links: string[];
  complete: boolean;
  error: string | null;
}

/** The worker couldn't start at all: the caller reads in-process instead. */
export class PdfWorkerUnavailable extends Error {}

const TIMEOUT_MS = 90_000;
const MEMORY_MB = Number(process.env.PDF_WORKER_MEMORY_MB) || 160;

interface Pending {
  resolve: (r: WorkerParse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface State {
  worker: Worker;
  ready: Promise<void>;
  pending: Map<number, Pending>;
  next: number;
  dead: boolean;
}

const g = globalThis as unknown as { __pdfWorker?: State; __pdfWorkerStats?: { parsed: number; crashes: number; timeouts: number } };
export const pdfWorkerStats = (g.__pdfWorkerStats ??= { parsed: 0, crashes: 0, timeouts: 0 });

const scriptPath = () => path.join(process.cwd(), "workers", "pdf-parse.mjs");

export function pdfWorkerEnabled(): boolean {
  if (/^(0|off|false|no)$/i.test((process.env.PDF_WORKER ?? "").trim())) return false;
  return existsSync(scriptPath());
}

function start(): State {
  let worker: Worker;
  try {
    worker = new Worker(scriptPath(), { resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB } });
  } catch (err) {
    throw new PdfWorkerUnavailable(err instanceof Error ? err.message : String(err));
  }
  // Never keeps a script's process alive on its own; it is referenced while a file is being read.
  worker.unref();
  const state: State = { worker, ready: Promise.resolve(), pending: new Map(), next: 1, dead: false };
  state.ready = new Promise<void>((resolve, reject) => {
    const onReady = (m: unknown) => {
      if ((m as { ready?: boolean })?.ready) {
        worker.off("message", onReady);
        resolve();
      }
    };
    worker.on("message", onReady);
    worker.once("error", (e) => reject(new PdfWorkerUnavailable(e.message)));
    worker.once("exit", (code) => reject(new PdfWorkerUnavailable(`exited before it was ready (${code})`)));
  });
  worker.on("message", (m: WorkerParse & { id?: number }) => {
    if (typeof m?.id !== "number") return;
    const p = state.pending.get(m.id);
    if (!p) return;
    clearTimeout(p.timer);
    state.pending.delete(m.id);
    if (!state.pending.size) worker.unref();
    pdfWorkerStats.parsed++;
    p.resolve({ pages: Array.isArray(m.pages) ? m.pages : [], links: Array.isArray(m.links) ? m.links : [], complete: Boolean(m.complete), error: m.error ?? null });
  });
  const fail = (err: Error) => {
    if (state.dead) return;
    state.dead = true;
    if (state.pending.size) pdfWorkerStats.crashes++;
    for (const p of state.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    state.pending.clear();
    if (g.__pdfWorker === state) g.__pdfWorker = undefined;
  };
  worker.on("error", (e) => fail(e));
  worker.on("exit", (code) => fail(new Error(`the PDF worker stopped (${code})`)));
  return state;
}

/** Reads one PDF on the worker. Throws PdfWorkerUnavailable when it can't start; other failures throw a plain Error. */
export async function parseInWorker(buffer: Buffer): Promise<WorkerParse> {
  let s = g.__pdfWorker;
  if (!s || s.dead) {
    s = start();
    g.__pdfWorker = s;
  }
  const state = s;
  try {
    await state.ready;
  } catch (err) {
    state.dead = true;
    if (g.__pdfWorker === state) g.__pdfWorker = undefined;
    throw err instanceof PdfWorkerUnavailable ? err : new PdfWorkerUnavailable(String(err));
  }
  const id = state.next++;
  // A copy of exactly these bytes (a Buffer can be a slice of a larger pool), handed over, not cloned.
  const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
  return new Promise<WorkerParse>((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      pdfWorkerStats.timeouts++;
      reject(new Error(`reading the PDF took longer than ${TIMEOUT_MS / 1000} s`));
      // A stuck read: the next file gets a new worker.
      void state.worker.terminate();
    }, TIMEOUT_MS);
    if (!state.pending.size) state.worker.ref();
    state.pending.set(id, { resolve, reject, timer });
    state.worker.postMessage({ id, data: copy }, [copy]);
  });
}

/** Stops the worker (tests and scripts that want to exit at once). */
export async function stopPdfWorker(): Promise<void> {
  const s = g.__pdfWorker;
  g.__pdfWorker = undefined;
  if (s) await s.worker.terminate().catch(() => undefined);
}
