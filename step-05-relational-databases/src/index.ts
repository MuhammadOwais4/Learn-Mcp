import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AUTH_BASE_PATH, CONSENT_PAGE, LOGIN_PAGE, MCP_PATH } from "./auth-options.js";
import { getAuth } from "./auth.js";
import { consentPage, signInPage } from "./pages.js";
import { SCOPE_READ, SCOPE_WRITE, USER_ID_EXTRA } from "./principal.js";
import { buildServer } from "./server.js";

// Created once per isolate. It holds only the factory and static options —
// no request data. Each request gets a new McpServer from buildServer().
const mcpHandler = createMcpHandler(buildServer, { route: MCP_PATH });

/**
 * /mcp behind Better Auth: requireMcpAuth checks the bearer token's signature,
 * issuer, expiry and audience (it must be this server's /mcp URL) and answers
 * 401 with a WWW-Authenticate pointing at the protected-resource metadata when
 * the token is missing or bad. A valid token's user and scopes go to the MCP
 * handler as authInfo, which buildServer turns into the request's Principal.
 */
function protectMcp(resource: string) {
  return requireMcpAuth(
    getAuth(),
    (request, claims) => {
      const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      const authInfo: AuthInfo = {
        token,
        clientId: String(claims.azp ?? ""),
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
        resource: new URL(resource),
        extra: { [USER_ID_EXTRA]: claims.sub },
      };
      return mcpHandler.fetch(request, { authInfo });
    },
    // Hint both sales scopes in the 401 so clients ask for them up front.
    { resource, challengeScopes: [SCOPE_READ, SCOPE_WRITE] },
  );
}

let protectedMcp: ((request: Request) => Promise<Response>) | undefined;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_PATH) {
      protectedMcp ??= protectMcp(`${env.BETTER_AUTH_URL.replace(/\/+$/, "")}${MCP_PATH}`);
      return protectedMcp(request);
    }
    // Better Auth's API (sign-in, OAuth authorize/token/register, JWKS) and the
    // discovery documents clients look for at the root: authorization-server and
    // OpenID metadata, and the protected-resource metadata for /mcp.
    if (pathname.startsWith(`${AUTH_BASE_PATH}/`) || pathname.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }
    if (request.method === "GET" && pathname === LOGIN_PAGE) return signInPage();
    if (request.method === "GET" && pathname === CONSENT_PAGE) return consentPage();

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Cloudflare.Env>;
