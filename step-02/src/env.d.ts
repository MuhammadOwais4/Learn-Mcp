// Types for the Worker's bindings, as declared in wrangler.jsonc.
// `import { env } from "cloudflare:workers"` is typed as Cloudflare.Env.
declare namespace Cloudflare {
  interface Env {
    /** Workers KV namespace holding the notes. See src/notes.ts for the key layout. */
    NOTES: KVNamespace;
  }
}
