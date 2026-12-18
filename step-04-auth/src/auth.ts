import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { authOptions } from "./auth-options.js";
import { fetchClientMetadataResource } from "./cimd-fetch.js";

function createAuth() {
  if (!env.BETTER_AUTH_SECRET) {
    throw new Error(
      "BETTER_AUTH_SECRET is not set. Locally, add it to .dev.vars; in production, run: npx wrangler secret put BETTER_AUTH_SECRET",
    );
  }
  return betterAuth(
    authOptions({
      // Better Auth recognises a D1 binding and talks to it directly.
      database: env.learn_mcp_step_04_auth,
      baseURL: env.BETTER_AUTH_URL,
      secret: env.BETTER_AUTH_SECRET,
      fetchClientMetadataResource,
    }),
  );
}

export type Auth = ReturnType<typeof createAuth>;

let auth: Auth | undefined;

/**
 * The Better Auth instance, created on the first request and reused by later
 * requests in the same isolate. It holds configuration and the D1 binding
 * only — no user or request data — so sharing it between requests is safe.
 * It is not built at module load because Better Auth starts database work
 * as soon as it is created, and Workers allow I/O only inside a request.
 */
export function getAuth(): Auth {
  auth ??= createAuth();
  return auth;
}
