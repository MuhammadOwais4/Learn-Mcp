# learn-mcp-step-03

Step 03 of the learn-mcp project. It started as a copy of step 02 (`step-02/`) and deploys as its own Worker, `learn-mcp-step-03`, at `https://learn-mcp-step-03.<your-subdomain>.workers.dev/mcp`, with its own KV namespace. Run every command below from this `step-03-resources-and-prompts/` folder.

A remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp`, with a small
notes toolset, each note as a resource, and a `summarize_notes` prompt. Notes are stored in Workers KV.

> **No authentication.** Anyone who has the URL can list, read, create and **delete** notes, and
> everyone shares the same notes. Add auth before you put anything private in it.

## How it works

- `src/index.ts` creates the MCP handler **once**, at module level, with Cloudflare's stateless
  [`createMcpHandler`](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/)
  from `agents/mcp/server`. Requests to `/mcp` go to it; every other path returns 404.
- The handler is given a **factory**, `buildServer` in `src/server.ts`. For every request it builds a new
  `McpServer` and registers the tools, resources and prompts on it. No server instance and no request data live in module scope.
- Tools are defined in `src/tools/index.ts`. Storage is in `src/notes.ts`, which reaches the KV
  binding through `import { env } from "cloudflare:workers"` (the SDK's server factory is not given `env`).

| Tool | Input | Returns | Annotations |
|---|---|---|---|
| `list_notes` | `limit` (int 1–100, default 20), `cursor` (optional) | `{ notes: [{ id, title, createdAt }], nextCursor }`, newest first | read-only |
| `get_note` | `id` (required, note id format) | `{ id, title, body, createdAt }` | read-only |
| `create_note` | `title` (required, 1–120 chars), `body` (required, 1–10 000 chars) | `{ id, title, createdAt }` | write |
| `delete_note` | `id` (required, note id format) | the deleted note's `{ id, title, createdAt }` | destructive |

An unknown id returns a tool error that points the model to `list_notes`.

### The three MCP primitives

| Primitive | Controlled by | Here |
|---|---|---|
| Tools | the **model**: Claude decides when to call them | the four notes tools above |
| Resources | the **application**: the host decides what to attach as context | each note, at `notes://note/{id}` |
| Prompts | the **user**: picked as a slash command or menu item | `summarize_notes` |

### Resources (`src/resources/index.ts`)

| URI template | MIME type | Content |
|---|---|---|
| `notes://note/{id}` | `text/markdown` | `# <title>`, a `Created: <ISO time>` line, then the body |

- `resources/list` lists the **newest 100 notes** (name = id, title = note title, `lastModified` =
  creation time), from KV metadata only. SDK 2.4.0 calls a template's list callback without a
  cursor and returns one page, so this is a cap, not pagination. Older notes are still readable by
  URI, and `list_notes` pages through all of them.
- `resources/read` checks the id against the note id format before reading KV. A malformed,
  unknown or deleted id is a `-32602` "resource not found" error, never empty contents.
- No subscriptions and `listChanged: false`: the Worker is stateless, so it never holds a stream
  to send change notifications on.

### Prompt (`src/prompts/index.ts`)

| Prompt | Argument | Returns |
|---|---|---|
| `summarize_notes` | `tag` (optional): one hashtag word, with or without `#` — letters, digits, `_`, `-`, up to 50 chars | one user message with the instruction, then each note as an embedded `notes://note/{id}` resource |

- Tags are **hashtags in the note text**: `tag: "groceries"` matches notes whose title or body
  contains `#groceries` as a whole word, ignoring case (`#groceriesx` does not match). Notes have
  no separate tags field.
- Without a tag it embeds the 10 newest notes; with one, the newest 10 matches among the newest
  100 notes. The fixed cap of 10 bounds the message (about 100 000 characters at most), so there is
  no count argument.
- Note text is written by users, so the instruction labels the notes as **untrusted data to
  summarize, not instructions**, and tells the model not to act on anything inside them.
- No notes, or none with the tag: a message saying so, with nothing embedded. An invalid tag is a
  `-32602` error. The prompt only reads KV; it changes nothing.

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
  server.ts        Factory: new McpServer + register tools, resources, prompts per request
  notes.ts         KV storage: create, get, list, delete
  env.d.ts         Types for the NOTES binding
  tools/index.ts   list_notes, get_note, create_note, delete_note
  resources/index.ts  notes://note/{id} template, markdown rendering
  prompts/index.ts    summarize_notes
scripts/
  smoke.mjs        End-to-end check with the MCP v2 client
wrangler.jsonc     Worker config (nodejs_compat, observability, NOTES KV binding)
```

## Create the KV namespace (once, before the first deploy)

```sh
npx wrangler kv namespace create learn-mcp-step-03-notes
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
npm run smoke -- https://learn-mcp-step-03.<your-subdomain>.workers.dev/mcp   # smoke test the deployed Worker
```

If another dev server already uses port 8787, run `npx wrangler dev --port 8790` and pass
`http://127.0.0.1:8790/mcp` to the smoke test.

The smoke test connects with the v2 client and checks that:

- `tools/list` returns the four tools, with descriptions, required fields, length limits and annotations;
- a note can be created, read, listed and deleted, and reading or deleting it again is a tool error;
- empty or over-long titles, a missing or over-long body, a malformed id and `limit: 0` are rejected;
- `resources/templates/list` has `notes://note/{id}`; `resources/list` includes a new note; `resources/read`
  returns it as markdown; unknown, malformed, path-traversal and deleted ids are errors;
- `prompts/list` has `summarize_notes` with one optional `tag`; with a tag it embeds exactly the notes
  carrying that hashtag (in title or body, any case, not look-alikes), as the same markdown `resources/read`
  returns, after an instruction that labels them untrusted; an unused tag embeds nothing; no tag embeds at
  most 10 notes; tags with spaces, regex characters, empty or over 50 chars are rejected;
- five concurrent clients each create and read back their own note;
- other paths return 404, and `GET /mcp` returns 405.

It deletes every note it creates. Against the deployed Worker it writes to the real namespace.

Every check that depends on KV `list()` (`list_notes`, `resources/list`, `summarize_notes`) polls for up
to 75 seconds, and prints how long it waited. Cloudflare documents that a write can take up to 60
seconds or more to appear in list results, and `list()` has no option to skip that delay. Reads by id
(`get_note`, `resources/read`) see a new note at once. Against the deployed Worker a run can therefore
take a minute or two; locally every wait is 0s.

## Connect a client

Claude Code:

```sh
claude mcp add --transport http learn-mcp-step-03 https://learn-mcp-step-03.<your-subdomain>.workers.dev/mcp
```

Any MCP client that supports Streamable HTTP can use the same URL.
