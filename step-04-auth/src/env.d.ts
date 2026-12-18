// Types for the Worker's bindings, as declared in wrangler.jsonc, plus its secret.
// `import { env } from "cloudflare:workers"` is typed as Cloudflare.Env.
declare namespace Cloudflare {
  interface Env {
    /** Workers KV namespace holding the notes. See src/notes.ts for the key layout. */
    NOTES: KVNamespace;
    /** D1 database holding Better Auth's tables (users, sessions, OAuth clients, tokens, keys). */
    learn_mcp_step_04_auth: D1Database;
    /** Public origin of this Worker (wrangler.jsonc `vars`; .dev.vars overrides it locally). */
    BETTER_AUTH_URL: string;
    /**
     * Secret that signs sessions and encrypts the token-signing keys.
     * Set with `npx wrangler secret put BETTER_AUTH_SECRET`, and in .dev.vars locally.
     */
    BETTER_AUTH_SECRET: string;
  }
}
