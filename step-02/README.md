# learn-mcp-step-02

Step 02 of the learn-mcp project. It started as a copy of step 01 (the repo root) and deploys as its own Worker, `learn-mcp-step-02`, at `https://learn-mcp-step-02.<your-subdomain>.workers.dev/mcp`. Run every command below from this `step-02/` folder.

A remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp`, with a small
notes toolset. Notes are stored in Workers KV.

> **No authentication.** Anyone who has the URL can list, read, create and **delete** notes, and
> everyone shares the same notes. Add auth before you put anything private in it.

## How it works

- `src/index.ts` creates the MCP handler **once**, at module level, with Cloudflare's stateless
  [`createMcpHandler`](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/)
  from `agents/mcp/server`. Requests to `/mcp` go to it; every other path returns 404.
- The handler is given a **factory**, `buildServer` in `src/server.ts`. For every request it builds a new
  `McpServer` and registers the tools on it. No server instance and no request data live in module scope.
- Tools are defined in `src/tools/index.ts`. Storage is in `src/notes.ts`, which reaches the KV
  binding through `import { env } from "cloudflare:workers"` (the SDK's server factory is not given `env`).

| Tool | Input | Returns | Annotations |
|---|---|---|---|
| `list_notes` | `limit` (int 1–100, default 20), `cursor` (optional) | `{ notes: [{ id, title, createdAt }], nextCursor }`, newest first | read-only |
| `get_note` | `id` (required, note id format) | `{ id, title, body, createdAt }` | read-only |
| `create_note` | `title` (required, 1–120 chars), `body` (required, 1–10 000 chars) | `{ id, title, createdAt }` | write |
| `delete_note` | `id` (required, note id format) | the deleted note's `{ id, title, createdAt }` | destructive |

An unknown id returns a tool error that points the model to `list_notes`.

### Why KV and not memory

A Worker is not one long-running process. Cloudflare runs your code in many isolates, in many
data centres, and starts, reuses and evicts them as it likes. A `Map` in module scope would be
local to one isolate: a note created through one isolate would be missing from the next request
served by another, and it would disappear when that isolate is evicted or you deploy. KV is
shared by every isolate and survives restarts and deploys.

### KV layout and consistency

- Key `note:<id>`, value the note as JSON, metadata `{ id, title, createdAt }`, so `list_notes`
  answers from `KV.list()` without reading each note.
- Ids begin with an inverted timestamp, so KV's key order is newest first.
- KV is eventually consistent: a write is visible at once where it was made, but can take up to
  about 60 seconds to appear in other locations. A note created or deleted moments ago may not
  show in `list_notes` yet.

The server uses MCP SDK v2 (`@modelcontextprotocol/server`), not the v1 `@modelcontextprotocol/sdk`.
Its version is pinned to the exact version `agents` lists as its peer dependency:

| Package | Version | Why |
|---|---|---|
| `agents` | `0.35.0` | Provides `createMcpHandler` |
| `@modelcontextprotocol/server` | `2.4.0` | Exact peer dependency of `agents@0.35.0` |
| `@modelcontextprotocol/client` | `2.4.0` (dev) | Used only by the smoke test |

When you upgrade `agents`, check its peer dependency (`npm view agents peerDependencies`) and move
`@modelcontextprotocol/server` to match.

## Layout

```
src/
  index.ts         Worker entry: module-level handler, 404 outside /mcp
  server.ts        Factory: new McpServer + registerTools on every request
  notes.ts         KV storage: create, get, list, delete
  env.d.ts         Types for the NOTES binding
  tools/index.ts   list_notes, get_note, create_note, delete_note
scripts/
  smoke.mjs        End-to-end check with the MCP v2 client
wrangler.jsonc     Worker config (nodejs_compat, observability, NOTES KV binding)
```

## Create the KV namespace (once, before the first deploy)

```sh
npx wrangler kv namespace create learn-mcp-step-02-notes
```

It prints the new namespace's `id`. Put it in the existing `NOTES` entry in `wrangler.jsonc`:

```jsonc
"kv_namespaces": [
  { "binding": "NOTES", "id": "<the id it printed>" }
]
```

`npm run dev` does not need the id: it uses a local KV simulation stored under `.wrangler/`.

## Commands

```sh
npm install
npm run typecheck      # tsc --noEmit
npm run dev            # wrangler dev → http://localhost:8787/mcp (local KV)
npm run smoke          # smoke test against http://localhost:8787/mcp (run dev first)
npm run deploy         # wrangler deploy (needs `npx wrangler login` once, and the KV id above)
npm run smoke -- https://learn-mcp-step-02.<your-subdomain>.workers.dev/mcp   # smoke test the deployed Worker
```

If another dev server already uses port 8787, run `npx wrangler dev --port 8790` and pass
`http://127.0.0.1:8790/mcp` to the smoke test.

The smoke test connects with the v2 client and checks that:

- `tools/list` returns the four tools, with descriptions, required fields, length limits and annotations;
- a note can be created, read, listed and deleted, and reading or deleting it again is a tool error;
- empty or over-long titles, a missing or over-long body, a malformed id and `limit: 0` are rejected;
- five concurrent clients each create and read back their own note;
- other paths return 404, and `GET /mcp` returns 405.

It deletes every note it creates. Against the deployed Worker it writes to the real namespace.

## Connect a client

Claude Code:

```sh
claude mcp add --transport http learn-mcp-step-02 https://learn-mcp-step-02.<your-subdomain>.workers.dev/mcp
```

Any MCP client that supports Streamable HTTP can use the same URL.
