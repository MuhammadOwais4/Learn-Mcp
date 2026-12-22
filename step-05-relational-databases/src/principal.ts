import type { AuthInfo } from "@modelcontextprotocol/server";

/** Scope needed to read sales data: the list and get tools, sales_summary, the order resource, summarize_sales. */
export const SCOPE_READ = "sales:read";
/** Scope needed to change sales data: add_customer, add_product, record_sale, void_order. */
export const SCOPE_WRITE = "sales:write";

/**
 * The signed-in user behind one MCP request, taken from the verified access
 * token (see src/index.ts). Built per request and passed down explicitly; never
 * stored in module scope.
 */
export interface Principal {
  /** Better Auth user id (the token's `sub`). Saved as created_by on the orders this user records. */
  userId: string;
  /** Scopes granted to the token. */
  scopes: ReadonlySet<string>;
}

/** Better Auth ids are URL-safe; anything else means the token did not come from our auth server. */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** The key under which index.ts hands the user id to the MCP handler. */
export const USER_ID_EXTRA = "userId";

export function principalFromAuthInfo(authInfo: AuthInfo | undefined): Principal {
  const userId = authInfo?.extra?.[USER_ID_EXTRA];
  if (typeof userId !== "string" || !USER_ID_PATTERN.test(userId)) {
    // Every /mcp request passes requireMcpAuth first, so this means a wiring bug.
    throw new Error("MCP request reached the server without a verified user");
  }
  return { userId, scopes: new Set(authInfo?.scopes ?? []) };
}

/**
 * Tool error for a token that lacks a scope, or null when the scope is granted.
 * The message tells the user how to fix it rather than just failing.
 */
export function missingScope(principal: Principal, scope: string) {
  if (principal.scopes.has(scope)) return null;
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text:
          `This connection was not granted the "${scope}" permission. ` +
          "Reconnect the connector and approve that permission to use this.",
      },
    ],
  };
}

/** Tool `_meta` declaring the OAuth scopes a tool needs (read by ChatGPT; ignored by other clients). */
export const securitySchemes = (...scopes: string[]) => ({
  securitySchemes: [{ type: "oauth2", scopes }],
});
