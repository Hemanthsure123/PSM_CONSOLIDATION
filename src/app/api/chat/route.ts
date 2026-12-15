import { ask, type ChatEvent, type ChatState } from "@/lib/chat/engine";
import { warmDataContext } from "@/lib/chat/context";
import { refreshDocsIfDue } from "@/lib/chat/refresh";
import { logAnswer } from "@/lib/chat/log";

/**
 * "Ask the pool" — POST /api/chat → Server-Sent Events (behind the app's sign-in, like every route).
 *
 *   body: { question: string, history?: [{ q, a }], state?: { people: [{ uid, name }], companies: string[] } }
 *   events (one JSON per "data:" line): status · plan · evidence · clarify · token · verification · done · error
 *
 * fetch() streaming, not EventSource, so the Basic sign-in header goes with it. "no-transform" keeps the
 * response from being compressed (compression buffers a stream); X-Accel-Buffering: no stops proxy buffering.
 * A comment line every 15 s keeps idle proxies from closing the stream. Closing the tab aborts the model call.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY = 40_000;

/** At most this many questions per person (sign-in name, else address) in RATE_WINDOW_MS: the free AI keys are shared by everyone. */
const RATE_MAX = 40;
const RATE_WINDOW_MS = 10 * 60_000;
const g = globalThis as unknown as { __chatRate?: Map<string, number[]> };
const asked: Map<string, number[]> = (g.__chatRate ??= new Map());

function whoAsks(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  if (/^basic /i.test(auth)) {
    try {
      return `user:${atob(auth.slice(6)).split(":")[0]}`;
    } catch {
      /* fall through */
    }
  }
  return `ip:${(req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "local"}`;
}

/** Seconds to wait, or 0 when the question may go ahead (and is counted). */
function rateLimited(who: string): number {
  const now = Date.now();
  const list = (asked.get(who) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX) {
    asked.set(who, list);
    return Math.ceil((RATE_WINDOW_MS - (now - list[0])) / 1000);
  }
  list.push(now);
  asked.set(who, list);
  if (asked.size > 500) for (const [k, v] of asked) if (!v.some((t) => now - t < RATE_WINDOW_MS)) asked.delete(k);
  return 0;
}

function cleanHistory(v: unknown): Array<{ q: string; a: string }> {
  if (!Array.isArray(v)) return [];
  return v
    .slice(-6)
    .filter((h) => h && typeof h === "object")
    .map((h) => ({ q: String((h as { q?: unknown }).q ?? "").slice(0, 1200), a: String((h as { a?: unknown }).a ?? "").slice(0, 1500) }))
    .filter((h) => h.q);
}

function cleanState(v: unknown): ChatState | undefined {
  if (!v || typeof v !== "object") return undefined;
  const s = v as { people?: unknown; companies?: unknown; listed?: unknown; listedCompanies?: unknown };
  const refs = (list: unknown, max: number) => (Array.isArray(list)
    ? list
        .slice(0, max)
        .map((p) => ({ uid: String((p as { uid?: unknown }).uid ?? "").slice(0, 80), name: String((p as { name?: unknown }).name ?? "").slice(0, 120) }))
        .filter((p) => p.uid)
    : []);
  const people = refs(s.people, 5);
  const listed = refs(s.listed, 30);
  const companies = Array.isArray(s.companies) ? s.companies.slice(0, 5).map((c) => String(c).slice(0, 120)).filter(Boolean) : [];
  const listedCompanies = Array.isArray(s.listedCompanies) ? s.listedCompanies.slice(0, 30).map((c) => String(c).slice(0, 120)).filter(Boolean) : [];
  return { people, companies, ...(listed.length ? { listed } : {}), ...(listedCompanies.length ? { listedCompanies } : {}) };
}

export async function GET() {
  warmDataContext(); // the widget calls this when it opens, so the first question doesn't wait for the roster
  void refreshDocsIfDue(); // new resumes, in the background (the server's ticker does the same; only one runs)
  return Response.json({ ok: true });
}

export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > MAX_BODY) return Response.json({ error: "Request too large" }, { status: 413 });
  let body: { question?: unknown; history?: unknown; state?: unknown };
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const question = String(body.question ?? "").trim();
  if (!question) return Response.json({ error: "Please type a question." }, { status: 400 });
  const wait = rateLimited(whoAsks(req));
  if (wait) return Response.json({ error: `That's a lot of questions in a short time. Please wait about ${Math.ceil(wait / 60)} minute${wait > 60 ? "s" : ""} and ask again.` }, { status: 429, headers: { "Retry-After": String(wait) } });
  const history = cleanHistory(body.history);

  const abort = new AbortController();
  req.signal.addEventListener("abort", () => abort.abort());
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const t0 = Date.now();
      let closed = false;
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const beat = setInterval(() => send(": keep-alive\n\n"), 15_000);
      // what is logged (chat.messages, when migration 031 is applied): the answer as the person saw it
      let answer = "";
      let intent: string | undefined;
      let tools: string[] = [];
      let verified: boolean | null = null;
      let error: string | undefined;
      let done: Extract<ChatEvent, { type: "done" }> | undefined;
      try {
        for await (const e of ask({ question, history, state: cleanState(body.state), signal: abort.signal })) {
          if (abort.signal.aborted) break;
          send(`data: ${JSON.stringify(e)}\n\n`);
          if (e.type === "token") answer += e.text;
          else if (e.type === "replace") answer = e.text;
          else if (e.type === "clarify") answer = `${e.question} [${e.options.join(" / ")}]`;
          else if (e.type === "plan") [intent, tools] = [e.plan.intent, e.plan.calls.map((c) => c.tool)];
          else if (e.type === "verification") verified = e.verification.ok;
          else if (e.type === "error") error = e.message;
          else if (e.type === "done") done = e;
        }
      } catch (err) {
        error = (err as Error).message;
        send(`data: ${JSON.stringify({ type: "error", message: (err as Error).message })}\n\n`);
      } finally {
        if (done || error || abort.signal.aborted) void logAnswer({ id: done?.id ?? `err-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, question, previousQuestion: history[history.length - 1]?.q, answer, intent, tools, verified, model: done?.trace.model, msTotal: done?.trace.ms.total ?? (Date.now() - t0), firstTokenMs: done?.trace.ms.firstToken, error: abort.signal.aborted ? "stopped by the user" : error });
        clearInterval(beat);
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
