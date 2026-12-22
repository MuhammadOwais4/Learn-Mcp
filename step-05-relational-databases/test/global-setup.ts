// Gives the test run a Postgres server that it owns.
//
// - By default it starts a throwaway Postgres (embedded-postgres) in a new
//   temp folder on a free port, and deletes it when the run ends.
// - With TEST_DATABASE_URL set (a local Postgres, or a Neon branch made for
//   testing) it uses that server instead. The tests never touch the database
//   in that URL: each test file creates its own new database on the server and
//   drops it when done (see helpers.ts), so the role needs CREATEDB.
//
// The tests never connect to DATABASE_URL, and refuse a TEST_DATABASE_URL equal to it,
// so a test run cannot write to the dev or step-05 branch by mistake.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** A connection string to the run's server, used only to create and drop test databases. */
    adminUrl: string;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export default async function setup(project: TestProject) {
  const external = process.env.TEST_DATABASE_URL;
  if (external) {
    if (external === process.env.DATABASE_URL) {
      throw new Error("TEST_DATABASE_URL is the same as DATABASE_URL. Point the tests at a server or branch made for testing.");
    }
    project.provide("adminUrl", external);
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), "learn-mcp-pg-"));
  const port = await freePort();
  const password = randomUUID();
  const pg = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user: "postgres",
    password,
    // The folder is deleted below rather than by stop(): on Windows the files
    // stay locked for a moment after Postgres exits, so the delete is retried.
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
    onError: (e) => console.error("[test postgres]", e),
  });
  await pg.initialise();
  await pg.start();
  project.provide("adminUrl", `postgres://postgres:${password}@127.0.0.1:${port}/postgres`);

  return async () => {
    try {
      await pg.stop();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  };
}
