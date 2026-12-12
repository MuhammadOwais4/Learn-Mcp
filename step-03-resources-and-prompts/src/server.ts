import { McpServer } from "@modelcontextprotocol/server";
import { registerPrompts } from "./prompts/index.js";
import { registerResources } from "./resources/index.js";
import { registerTools } from "./tools/index.js";

/**
 * Server factory passed to createMcpHandler. The handler invokes it for every
 * request, so each request gets its own McpServer with tools, resources and
 * prompts registered fresh.
 *
 * listChanged is off: the Worker is stateless (a new server per request), so it
 * never holds an open stream to send list-changed notifications on.
 */
export function buildServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-03", version: "0.1.0" },
    { capabilities: { resources: { listChanged: false }, prompts: { listChanged: false } } },
  );
  registerTools(server);
  registerResources(server);
  registerPrompts(server);
  return server;
}
