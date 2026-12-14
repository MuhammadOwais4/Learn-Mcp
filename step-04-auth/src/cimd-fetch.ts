import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { isAllowedCimdUrl } from "./auth-options.js";

/**
 * Fetch transport for Client ID Metadata Documents (and a CIMD client's
 * jwks_uri), for the Workers runtime.
 *
 * Better Auth asks for a transport that resolves DNS once, rejects private
 * addresses and pins the connection. Workers expose no DNS or socket control,
 * so that cannot be built here (its Node transport, @better-auth/cimd/node,
 * does not run on Workers). Instead this transport:
 *   - only fetches HTTPS URLs on the allowlisted Claude and ChatGPT hosts
 *     (isAllowedCimdUrl), checked again here so jwks_uri fetches are bounded too;
 *   - never follows redirects (redirect: "manual"), so an allowed host cannot
 *     bounce the request elsewhere;
 *   - gives up after 5 seconds.
 * Workers' outbound fetch also cannot reach private network addresses.
 */
const TIMEOUT_MS = 5_000;

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!isAllowedCimdUrl(url)) {
    throw new TypeError(`Client metadata host is not allowed: ${new URL(url).host}`);
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, redirect: "manual", signal });
};
