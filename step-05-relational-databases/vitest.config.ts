import { defineConfig } from "vitest/config";

// Tests of the SQL (src/sales.ts), the schema, the migration runner and the
// seed, against a real Postgres that the run owns (test/global-setup.ts).
// The Worker end to end (OAuth, MCP, tools) is tested by npm run smoke.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    environment: "node",
    // Starting Postgres and creating databases is slow on some machines.
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
