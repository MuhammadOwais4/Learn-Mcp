import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Neon Postgres access for the Worker, with node-postgres (pg). The sales data
 * lives here; Better Auth's tables stay in D1 (see ./auth.ts).
 *
 * A Worker cannot keep a database connection open from one request to the
 * next: a socket belongs to the request that opened it. So there is no Pool at
 * module scope. Each unit of work opens one Client, uses it and closes it.
 * Step 6 puts Hyperdrive in front of Neon, which pools connections for us;
 * then only connectionString() changes.
 */

/** Seconds a single statement may run before Postgres cancels it. */
const STATEMENT_TIMEOUT = "5s";
/** How long to wait for Neon to accept a connection (a cold compute can take a few seconds). */
const CONNECT_TIMEOUT_MS = 10_000;

function connectionString(): string {
  if (!env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is not set. Locally, add it to .dev.vars; in production, run: npx wrangler secret put DATABASE_URL",
    );
  }
  return env.DATABASE_URL;
}

/**
 * Opens a connection, runs `fn` with it and always closes it again.
 *
 * pg's Client is an EventEmitter. When the server or the network drops the
 * connection while no query is running (Neon suspending an idle compute, a
 * network blip), the Client emits an "error" event. An "error" event with no
 * listener is thrown, which would crash the whole request. The listener below
 * logs it instead. A query that was running when the connection broke still
 * rejects on its own, and that error reaches the caller of withClient.
 */
export async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: connectionString(),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  // In the Workers runtime, closing the socket ourselves also fires "error"
  // ("This socket has been closed"); those are expected and not logged, so a
  // logged error always means a connection that broke while we were using it.
  let closing = false;
  client.on("error", (err) => {
    // Log the message only: never the connection string, which holds the password.
    if (!closing) console.error(`[db] connection error: ${err.message}`);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end().catch((err: Error) => console.error(`[db] error closing connection: ${err.message}`));
  }
}

/**
 * Runs `fn` inside one transaction: every statement in it is saved together
 * on COMMIT, or none are if anything throws (ROLLBACK).
 *
 * The timeout is set with SET LOCAL inside the transaction rather than as a
 * connection option, because Neon's connection pooler and Hyperdrive do not
 * pass connection options through.
 */
export async function withTransaction<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {
        // The connection may already be gone; the original error matters more.
      });
      throw err;
    }
  });
}
