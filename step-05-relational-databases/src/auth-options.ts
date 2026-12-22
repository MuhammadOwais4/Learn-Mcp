import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import type { BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins";

/**
 * Better Auth configuration, shared by the Worker (src/auth.ts) and the schema
 * generator (scripts/generate-auth-schema.ts). It imports nothing from
 * "cloudflare:workers", so Node can load it too.
 */

/** Where Better Auth's own routes live. The OAuth issuer is `${baseURL}${AUTH_BASE_PATH}`. */
export const AUTH_BASE_PATH = "/api/auth";
/** The MCP endpoint, the protected resource. */
export const MCP_PATH = "/mcp";
export const LOGIN_PAGE = "/sign-in";
export const CONSENT_PAGE = "/consent";

/**
 * Every scope a client may ask for. sales:* gate the tools (src/principal.ts);
 * openid and email identify the user; offline_access gives a refresh token.
 */
export const SCOPES = ["openid", "email", "offline_access", "sales:read", "sales:write"];

/**
 * Only these hosts may serve a Client ID Metadata Document: Claude (claude.ai,
 * and Anthropic's other domains) and ChatGPT (chatgpt.com, openai.com). Any
 * other client registers with DCR instead. This keeps the Worker from fetching
 * arbitrary URLs on a stranger's behalf.
 */
const CIMD_HOSTS = ["claude.ai", "claude.com", "anthropic.com", "chatgpt.com", "openai.com"];

export function isAllowedCimdUrl(clientIdUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(clientIdUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return CIMD_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

export interface AuthOptionsInput {
  /** A Cloudflare D1 binding in the Worker; a node:sqlite database in the schema generator. */
  database: BetterAuthOptions["database"];
  /** Public origin, e.g. https://learn-mcp-step-05.owais-mcp.workers.dev or http://localhost:8787. */
  baseURL: string;
  secret: string | undefined;
  fetchClientMetadataResource: ClientMetadataResourceFetch;
}

export function authOptions({ database, baseURL, secret, fetchClientMetadataResource }: AuthOptionsInput) {
  const origin = baseURL.replace(/\/+$/, "");
  return {
    appName: "learn-mcp-step-05",
    database,
    baseURL: origin,
    basePath: AUTH_BASE_PATH,
    secret,

    // Open sign-up: anyone may create an account. The sales data is shared, so what a
    // new account can do depends on the sales:read / sales:write scopes it is granted.
    emailAndPassword: { enabled: true, minPasswordLength: 8, autoSignIn: true },

    // Counters live in D1 so every Worker instance shares them.
    rateLimit: { enabled: true, storage: "database" },
    advanced: {
      // Cloudflare sets this header itself and overwrites any value a client sends.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    // /token would hand out session JWTs; only OAuth access tokens may reach /mcp.
    disabledPaths: ["/token"],

    plugins: [
      // Signs access tokens (RFC 9068 JWTs) and serves the JWKS that /mcp checks them against.
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: `${origin}${MCP_PATH}`,
        loginPage: LOGIN_PAGE,
        consentPage: CONSENT_PAGE,
        scopes: SCOPES,
        // DCR, for clients that don't use CIMD. Open, as MCP clients register themselves.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Lets native clients (Claude Code's loopback callback) register without application_type.
        clientRegistrationDefaultApplicationType: "infer",
        // Strict refresh-token rotation: a used refresh token never works again.
        refreshTokenReuseInterval: 0,
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        isMetadataDocumentUrlAllowed: isAllowedCimdUrl,
      }),
    ],
  } satisfies BetterAuthOptions;
}
