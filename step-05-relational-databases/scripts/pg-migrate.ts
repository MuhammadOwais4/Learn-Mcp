// Applies the numbered SQL files in pg-migrations/ to the Postgres database in
// DATABASE_URL, in order, and records each one in the schema_migrations table.
//
//   npm run pg:migrate            # apply the pending migrations
//   npm run pg:status             # list applied and pending migrations, change nothing
//
// DATABASE_URL comes from .dev.vars (the Neon dev branch). A DATABASE_URL set
// in the shell wins over .dev.vars, which is how another branch is targeted on
// purpose. The script prints the host and database before touching anything.
//
// Rules for migration files:
// - Name: NNNN_description.sql (four digits, then lowercase words), e.g. 0002_add_refunds.sql.
// - Each file runs in its own transaction, so it must not contain BEGIN/COMMIT
//   (or anything that cannot run in a transaction, like CREATE INDEX CONCURRENTLY).
// - Never edit a file after it has been applied: the run stops if its checksum
//   changed. Write a new migration instead.
//
// The runner itself is in lib/migrations.ts, where the tests use it too.
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describeTarget, migrate, MigrationError, readMigrations } from "./lib/migrations.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../pg-migrations/", import.meta.url));

function fail(message: string): never {
  console.error(`\nError: ${message}`);
  process.exit(1);
}

const statusOnly = process.argv.includes("--status");
const url = process.env.DATABASE_URL;
if (!url) fail("DATABASE_URL is not set. Add it to .dev.vars, or set it in the shell for this command.");

try {
  const migrations = await readMigrations(MIGRATIONS_DIR);
  console.log(`Database: ${describeTarget(url)}`);

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  // A dropped connection is reported as an error event; without a listener it
  // would crash the process with an unhelpful stack. Queries in flight still reject.
  client.on("error", (err) => console.error(`[db] connection error: ${err.message}`));
  await client.connect();
  try {
    const { applied, pending, ran } = await migrate(client, migrations, { statusOnly, log: (l) => console.log(l) });
    if (statusOnly) console.log(`\n${applied.length} applied, ${pending.length} pending.`);
    else if (pending.length === 0) console.log("\nNothing to apply.");
    else console.log(`\nDone. ${ran.length} applied.`);
  } finally {
    await client.end().catch(() => {});
  }
} catch (err) {
  // MigrationError messages are written for the reader; anything else is a
  // connection or SQL problem, shown by its message only (never the URL).
  fail(err instanceof MigrationError ? err.message : (err as Error).message);
}
