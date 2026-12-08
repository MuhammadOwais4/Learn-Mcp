# learn-mcp

A minimal remote MCP server on Cloudflare Workers, served over Streamable HTTP at `/mcp`.

> **No authentication.** Anyone who has the URL can call the tools. Add auth before exposing anything that is not safe to make public.

## How it works

- `src/index.ts` creates the MCP handler **once**, at module level, with Cloudflare's stateless
  [`createMcpHandler`](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/)
  from `agents/mcp/server`. Requests to `/mcp` go to it; every other path returns 404.
- The handler is given a **factory**, `buildServer` in `src/server.ts`. For every request it builds a new
  `McpServer` and registers the tools on it. No server instance and no request data live in module scope.
- Tools are defined in `src/tools/index.ts`:
  - `greet` — input `name` (string, required). Returns a friendly greeting as text and
    `structuredContent` (`{ greeting }`).
  - `get_time` — input `timezone` (IANA name such as `Asia/Karachi`, optional, default `UTC`).
    Returns the current time as text and `structuredContent` (`{ timezone, iso, local }`).
    An unknown timezone returns a tool error.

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
  tools/index.ts   greet, get_time
scripts/
  smoke.mjs        End-to-end check with the MCP v2 client
wrangler.jsonc     Worker config (nodejs_compat, observability)
```

## Commands

```sh
npm install
npm run typecheck      # tsc --noEmit
npm run dev            # wrangler dev → http://localhost:8787/mcp
npm run smoke          # smoke test against http://localhost:8787/mcp (run dev first)
npm run deploy         # wrangler deploy (needs `npx wrangler login` once)
npm run smoke -- https://<your-worker>.workers.dev/mcp   # smoke test the deployed Worker
```

The smoke test connects with the v2 client and checks that:

- `tools/list` returns `greet` and `get_time`, with descriptions and input schemas
  (`name` required, `timezone` optional);
- `greet` greets by name, and a missing or empty name is rejected;
- `get_time` defaults to UTC, honours a given IANA timezone, and rejects an unknown one;
- five concurrent clients each get a greeting with their own name;
- other paths return 404;
- `GET /mcp` returns 405.

## Connect a client

Claude Code:

```sh
claude mcp add --transport http learn-mcp https://<your-worker>.workers.dev/mcp
```

Any MCP client that supports Streamable HTTP can use the same URL.
