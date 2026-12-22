import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { principalFromAuthInfo } from "./principal.js";
import { registerPrompts } from "./prompts/index.js";
import { registerResources } from "./resources/index.js";
import { registerTools } from "./tools/index.js";

/**
 * Server factory passed to createMcpHandler. The handler invokes it for every
 * request, so each request gets its own McpServer with tools, resources and
 * prompts registered fresh, bound to the user in that request's verified
 * access token (ctx.authInfo, set in src/index.ts after requireMcpAuth).
 *
 * listChanged is off: the Worker is stateless (a new server per request), so it
 * never holds an open stream to send list-changed notifications on.
 */
export function buildServer(ctx: McpRequestContext): McpServer {
  const principal = principalFromAuthInfo(ctx.authInfo);
  const server = new McpServer(
    { name: "learn-mcp-step-05", version: "0.1.0" },
    { capabilities: { resources: { listChanged: false }, prompts: { listChanged: false } } },
  );
  registerTools(server, principal);
  registerResources(server, principal);
  registerPrompts(server, principal);
  return server;
}
