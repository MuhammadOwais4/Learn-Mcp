import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { inject } from "vitest";
import { migrate, readMigrations } from "../scripts/lib/migrations.ts";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../pg-migrations/", import.meta.url));

export interface TestDatabase {
  url: string;
  /** A client connected to the test database. */
  client: pg.Client;
  /** Another connection to the same database (for concurrency tests). */
  connect(): Promise<pg.Client>;
  /** Closes every client and drops the database. */
  drop(): Promise<void>;
}

/**
 * Creates a new, empty database on the run's server (see global-setup.ts):
 * migrated unless `migrated: false`. Every test file gets its own, so files
 * can run in parallel without seeing each other's rows.
 */
export async function createTestDatabase(opts: { migrated?: boolean } = {}): Promise<TestDatabase> {
  const adminUrl = inject("adminUrl");
  const name = `learn_mcp_test_${randomBytes(6).toString("hex")}`;

  const admin = new pg.Client({ connectionString: adminUrl });
  admin.on("error", () => {});
  await admin.connect();
  // The name is made here from hex digits only, so it is safe in the SQL text
  // (CREATE DATABASE cannot take a $1 parameter).
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const clients: pg.Client[] = [];
  const connect = async () => {
    const c = new pg.Client({ connectionString: url.toString() });
    c.on("error", () => {});
    await c.connect();
    clients.push(c);
    return c;
  };

  const client = await connect();
  if (opts.migrated !== false) await migrate(client, await readMigrations(MIGRATIONS_DIR));

  return {
    url: url.toString(),
    client,
    connect,
    async drop() {
      await Promise.all(clients.map((c) => c.end().catch(() => {})));
      const a = new pg.Client({ connectionString: adminUrl });
      a.on("error", () => {});
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** Runs fn in a transaction, as the Worker's withTransaction does: COMMIT, or ROLLBACK on error. */
export async function inTransaction<T>(client: pg.ClientBase, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

/** Postgres error code of a failed query, e.g. 23505 for a UNIQUE violation. */
export async function errorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (err) {
    return (err as { code?: string }).code;
  }
  throw new Error("expected the query to fail, but it succeeded");
}
