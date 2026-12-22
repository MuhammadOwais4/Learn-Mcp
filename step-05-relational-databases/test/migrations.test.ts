import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, MigrationError, readMigrations } from "../scripts/lib/migrations.ts";
import { createTestDatabase, MIGRATIONS_DIR, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;
let dir: string;

beforeEach(async () => {
  db = await createTestDatabase({ migrated: false });
  dir = await mkdtemp(join(tmpdir(), "learn-mcp-migrations-"));
});
afterEach(async () => {
  await db.drop();
  await rm(dir, { recursive: true, force: true });
});

const write = (file: string, sql: string) => writeFile(join(dir, file), sql);
const tableExists = async (name: string) =>
  (await db.client.query("SELECT to_regclass($1) IS NOT NULL AS ok", [`public.${name}`])).rows[0].ok as boolean;
const recorded = async () =>
  (await db.client.query("SELECT version, name FROM schema_migrations ORDER BY version")).rows;

describe("the real migrations in pg-migrations/", () => {
  it("create the sales tables on an empty database and are recorded", async () => {
    const migrations = await readMigrations(MIGRATIONS_DIR);
    const result = await migrate(db.client, migrations);

    expect(result.ran.map((m) => m.file)).toEqual(migrations.map((m) => m.file));
    for (const t of ["customers", "products", "orders", "order_items"]) expect(await tableExists(t)).toBe(true);
    const { rows } = await db.client.query("SELECT version, name, checksum FROM schema_migrations ORDER BY version");
    expect(rows).toEqual(migrations.map((m) => ({ version: m.version, name: m.name, checksum: m.checksum })));
  });

  it("apply nothing the second time", async () => {
    const migrations = await readMigrations(MIGRATIONS_DIR);
    await migrate(db.client, migrations);
    const again = await migrate(db.client, migrations);
    expect(again.ran).toEqual([]);
    expect(again.pending).toEqual([]);
    expect(again.applied).toHaveLength(migrations.length);
  });
});

describe("the runner", () => {
  it("only reports with statusOnly, and creates nothing but schema_migrations", async () => {
    await write("0001_a.sql", "CREATE TABLE a (id int);");
    const result = await migrate(db.client, await readMigrations(dir), { statusOnly: true });
    expect(result.pending.map((m) => m.file)).toEqual(["0001_a.sql"]);
    expect(result.ran).toEqual([]);
    expect(await tableExists("a")).toBe(false);
    expect(await recorded()).toEqual([]);
  });

  it("applies files in number order and, later, only the new ones", async () => {
    await write("0002_b.sql", "CREATE TABLE b (a_id int REFERENCES a (id));"); // needs 0001 first
    await write("0001_a.sql", "CREATE TABLE a (id int PRIMARY KEY);");
    const first = await migrate(db.client, await readMigrations(dir));
    expect(first.ran.map((m) => m.file)).toEqual(["0001_a.sql", "0002_b.sql"]);

    await write("0003_c.sql", "CREATE TABLE c (id int);");
    const second = await migrate(db.client, await readMigrations(dir));
    expect(second.ran.map((m) => m.file)).toEqual(["0003_c.sql"]);
    expect(await recorded()).toEqual([
      { version: 1, name: "a" },
      { version: 2, name: "b" },
      { version: 3, name: "c" },
    ]);
  });

  it("refuses to run when an applied file was edited, and applies nothing new", async () => {
    await write("0001_a.sql", "CREATE TABLE a (id int);");
    await migrate(db.client, await readMigrations(dir));
    await write("0001_a.sql", "CREATE TABLE a (id bigint);");
    await write("0002_b.sql", "CREATE TABLE b (id int);");

    await expect(migrate(db.client, await readMigrations(dir))).rejects.toThrow(/0001_a\.sql was changed after it was applied/);
    expect(await tableExists("b")).toBe(false);
  });

  it("refuses to run when an applied file is missing", async () => {
    await write("0001_a.sql", "CREATE TABLE a (id int);");
    await migrate(db.client, await readMigrations(dir));
    await rm(join(dir, "0001_a.sql"));
    await expect(migrate(db.client, await readMigrations(dir))).rejects.toThrow(/migration 1 \(a\) was applied .* file is missing/);
  });

  it("rolls back a failing file completely and stops before the next one", async () => {
    await write("0001_a.sql", "CREATE TABLE a (id int);");
    await write("0002_broken.sql", "CREATE TABLE b (id int);\nINSERT INTO no_such_table VALUES (1);");
    await write("0003_c.sql", "CREATE TABLE c (id int);");

    const error = await migrate(db.client, await readMigrations(dir)).catch((e) => e);
    expect(error).toBeInstanceOf(MigrationError);
    expect(error.message).toMatch(/0002_broken\.sql failed and was rolled back.*no_such_table/);
    expect(await tableExists("a")).toBe(true);
    expect(await tableExists("b")).toBe(false); // the first statement of the failed file was undone too
    expect(await tableExists("c")).toBe(false);
    expect(await recorded()).toEqual([{ version: 1, name: "a" }]);
  });

  it("applies each file once when two runs start at the same time", async () => {
    await write("0001_a.sql", "CREATE TABLE a (id int);");
    await write("0002_b.sql", "CREATE TABLE b (id int);");
    const migrations = await readMigrations(dir);
    const other = await db.connect();

    const [one, two] = await Promise.all([migrate(db.client, migrations), migrate(other, migrations)]);
    // Between them they applied each file exactly once (CREATE TABLE twice would fail).
    expect([...one.ran, ...two.ran].map((m) => m.file).sort()).toEqual(["0001_a.sql", "0002_b.sql"]);
    expect(await recorded()).toHaveLength(2);
  });
});

describe("reading the folder", () => {
  it("refuses a file not named NNNN_description.sql", async () => {
    await write("1_a.sql", "");
    await expect(readMigrations(dir)).rejects.toThrow(/1_a\.sql is not named NNNN_description\.sql/);
  });

  it("refuses two files with the same number", async () => {
    await write("0001_a.sql", "");
    await write("0001_b.sql", "");
    await expect(readMigrations(dir)).rejects.toThrow(/two migrations have the number 0001/);
  });

  it("gives a file the same checksum with CRLF or LF line endings", async () => {
    await write("0001_a.sql", "SELECT 1;\nSELECT 2;\n");
    const lf = (await readMigrations(dir))[0].checksum;
    await write("0001_a.sql", "SELECT 1;\r\nSELECT 2;\r\n");
    expect((await readMigrations(dir))[0].checksum).toBe(lf);
  });

  it("ignores files that are not .sql", async () => {
    await write("0001_a.sql", "");
    await write("README.md", "");
    expect((await readMigrations(dir)).map((m) => m.file)).toEqual(["0001_a.sql"]);
  });
});
