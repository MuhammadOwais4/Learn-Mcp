import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools/index.js";

/**
 * Server factory passed to createMcpHandler. The handler invokes it for every
 * request, so each request gets its own McpServer with tools registered fresh.
 */
export function buildServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.1.0" });
  registerTools(server);
  return server;
}
