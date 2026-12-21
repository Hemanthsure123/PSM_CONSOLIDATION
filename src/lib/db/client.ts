import "server-only";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { env } from "@/lib/env";

/**
 * Postgres (Supabase) access for the server. One small pool per server process,
 * cached on globalThis so Next.js hot reloads don't open new pools.
 *
 * It connects through Supabase's TRANSACTION pooler (DATABASE_URL, port 6543): a
 * server connection is held only for one statement or one transaction, so the app
 * scales without exhausting Postgres connections. That mode has no session state, so:
 *  - queries are never named (pg then never prepares them);
 *  - multi-statement work goes through `transaction()` (BEGIN … COMMIT on one connection);
 *  - no session-level SET / advisory locks / LISTEN here — migrations use DIRECT_URL.
 * TLS is required by Supabase; the certificate isn't pinned to Supabase's CA. A URL with
 * sslmode=disable (a local test database) connects without TLS.
 */

const g = globalThis as unknown as { __placementPool?: Pool };

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super("The database isn't configured: set DATABASE_URL (with the password) in .env.local.");
    this.name = "DatabaseNotConfiguredError";
  }
}

export const databaseConfigured = () => env.database.configured;

function pool(): Pool {
  if (!env.database.configured) throw new DatabaseNotConfiguredError();
  if (!g.__placementPool) {
    const p = new Pool({
      connectionString: env.database.url,
      ssl: /[?&]sslmode=disable/.test(env.database.url) ? false : { rejectUnauthorized: false },
      max: 5,
      // Clients are never closed for being idle: a new pooler login (TLS + auth) costs far more than an
      // idle client, and the transaction pooler holds no server connection while a client is idle.
      // allowExitOnIdle lets short scripts exit once their queries are done (the server is kept alive
      // by its HTTP listener). TCP keep-alive after 60 s idle keeps NAT mappings warm and finds a
      // dropped connection instead of handing it to the next query.
      idleTimeoutMillis: 0,
      allowExitOnIdle: true,
      keepAlive: true,
      keepAliveInitialDelayMillis: 60_000,
      connectionTimeoutMillis: 15_000,
      statement_timeout: 60_000,
      query_timeout: 65_000,
      application_name: "placements-app",
    });
    // An idle client can drop (pooler restart, network); log it instead of crashing the process.
    p.on("error", (err) => console.warn("[db] idle client error:", err.message));
    g.__placementPool = p;
  }
  return g.__placementPool;
}

/** A database failure as a sentence for the screen (never the connection string or SQL). */
export function describeDbError(err: unknown): string {
  if (err instanceof DatabaseNotConfiguredError) return err.message;
  const e = err as { code?: string; message?: string };
  if (e?.code === "28P01") return "The database rejected the login — check the password in DATABASE_URL.";
  if (e?.code === "ENOTFOUND" || e?.code === "ECONNREFUSED" || e?.code === "ETIMEDOUT" || /timeout|terminated|ECONNRESET/i.test(e?.message ?? "")) {
    return "Can't reach the database right now — check the connection and try again.";
  }
  if (e?.code === "57014") return "The database took too long to answer — try again.";
  return "The database returned an error — try again.";
}

/** One statement, parameterised ($1, $2 …). */
export async function query<T extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  const res = await pool().query<T>(text, values);
  return res.rows;
}

/**
 * A checked-out client. The pool only listens for errors on IDLE clients, so a connection dropped between two
 * statements of a transaction ("read ECONNRESET") was an unhandled 'error' event that ended the whole process.
 * Here it is logged, the next statement fails normally, and the broken client is closed instead of reused.
 */
async function checkout(): Promise<{ client: PoolClient; done: () => void }> {
  const client = await pool().connect();
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken = err;
    console.warn("[db] connection lost while in use:", err.message);
  };
  client.on("error", onError);
  return {
    client,
    done: () => {
      client.removeListener("error", onError);
      client.release(broken);
    },
  };
}

/**
 * One pooled client for work that must stay on a single connection (e.g. one multi-statement
 * read-only batch sent in a single round trip). The caller ends any transaction it opens.
 */
export async function withClient<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const { client, done } = await checkout();
  try {
    return await work(client);
  } finally {
    done();
  }
}

/** Several statements as one unit: committed together or rolled back together. */
export async function transaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
  const { client, done } = await checkout();
  try {
    await client.query("begin");
    const out = await work(client);
    await client.query("commit");
    return out;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    done();
  }
}
