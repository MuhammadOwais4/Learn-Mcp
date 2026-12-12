import { createMcpHandler } from "agents/mcp/server";
import { buildServer } from "./server.js";

/** The one path this Worker serves. Shared by the handler and the 404 guard. */
const MCP_ROUTE = "/mcp";

// Created once per isolate. It holds only the factory and static options —
// no request data. Each request gets a new McpServer from buildServer().
const handler = createMcpHandler(buildServer, { route: MCP_ROUTE });

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === MCP_ROUTE) {
      return handler(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler;
