// The migration runner itself, used by scripts/pg-migrate.ts and by the tests.
// It never exits the process: every problem is a MigrationError, so a test can
// check that the runner refuses what it should.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClientBase } from "pg";

export const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;
// Any constant works; every run uses the same one, so two runs cannot apply
// migrations at the same time.
export const LOCK_KEY = 5_000_501;

export class MigrationError extends Error {}

export interface Migration {
  version: number;
  name: string;
  file: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  applied_at: Date;
}

export interface MigrateResult {
  /** Rows of schema_migrations before this run. */
  applied: AppliedMigration[];
  /** Files that had not been applied before this run. */
  pending: Migration[];
  /** Files this run applied (empty with statusOnly). */
  ran: Migration[];
}

/** The NNNN_name.sql files of a folder, in order, with their checksums. */
export async function readMigrations(dir: string): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const migrations: Migration[] = [];
  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match) throw new MigrationError(`${file} is not named NNNN_description.sql`);
    // Line endings are normalised so a checkout with CRLF has the same checksum.
    const sql = (await readFile(join(dir, file), "utf8")).replace(/\r\n/g, "\n");
    const version = Number(match[1]);
    if (migrations.some((m) => m.version === version)) {
      throw new MigrationError(`two migrations have the number ${match[1]}`);
    }
    migrations.push({ version, name: match[2], file, sql, checksum: createHash("sha256").update(sql).digest("hex") });
  }
  return migrations;
}

/** host/database of a connection string, never the user or password. */
export function describeTarget(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname}`;
  } catch {
    throw new MigrationError("the connection string is not a valid postgres:// URL");
  }
}

/**
 * Applies the pending migrations in order, each in its own transaction, and
 * records each one in schema_migrations. With statusOnly it only reports.
 * Stops (throws) if an applied migration's file is missing or was edited.
 */
export async function migrate(
  client: ClientBase,
  migrations: Migration[],
  opts: { statusOnly?: boolean; log?: (line: string) => void } = {},
): Promise<MigrateResult> {
  const log = opts.log ?? (() => {});

  // pg_advisory_xact_lock holds the lock until the transaction ends. A
  // transaction-scoped lock (not a session lock) also works through Neon's
  // connection pooler, which can hand each transaction a different connection.
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    integer PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }

  const { rows: applied } = await client.query<AppliedMigration>(
    "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version",
  );

  // Check what already ran before running anything new.
  for (const row of applied) {
    const m = migrations.find((x) => x.version === row.version);
    if (!m) {
      throw new MigrationError(`migration ${row.version} (${row.name}) was applied to this database but its file is missing`);
    }
    if (m.checksum !== row.checksum) {
      throw new MigrationError(
        `${m.file} was changed after it was applied. Revert the change and put it in a new migration instead.`,
      );
    }
  }

  const done = new Set(applied.map((r) => r.version));
  const pending = migrations.filter((m) => !done.has(m.version));
  for (const row of applied) {
    log(`  applied  ${row.version.toString().padStart(4, "0")}_${row.name}  (${row.applied_at.toISOString()})`);
  }
  for (const m of pending) log(`  pending  ${m.file}`);

  const ran: Migration[] = [];
  if (opts.statusOnly) return { applied, pending, ran };

  for (const m of pending) {
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
      // Another run may have applied it while we waited for the lock.
      const { rowCount } = await client.query("SELECT 1 FROM schema_migrations WHERE version = $1", [m.version]);
      if (rowCount) {
        await client.query("ROLLBACK");
        log(`  skipped  ${m.file} (applied by another run)`);
        continue;
      }
      await client.query(m.sql);
      await client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
        m.version,
        m.name,
        m.checksum,
      ]);
      await client.query("COMMIT");
      ran.push(m);
      log(`  applied  ${m.file}`);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw new MigrationError(`${m.file} failed and was rolled back, nothing from it was saved: ${(err as Error).message}`);
    }
  }
  return { applied, pending, ran };
}
