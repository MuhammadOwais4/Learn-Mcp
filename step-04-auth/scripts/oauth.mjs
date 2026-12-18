// OAuth helpers for the smoke test: discovery, Dynamic Client Registration,
// and the full sign-in → consent → code → token flow, done the way Claude and
// ChatGPT do it (PKCE S256, RFC 8707 resource), but driven from code.
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const b64url = (buf) => Buffer.from(buf).toString("base64url");

/** The payload of a JWT, without verifying it (the server does that). */
export const jwtPayload = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));

/** A cookie jar for one browser user: keeps the session cookie between requests. */
class Browser {
  #cookies = new Map();
  constructor(origin) {
    this.origin = origin;
  }
  async fetch(input, init = {}) {
    const headers = new Headers(init.headers);
    if (this.#cookies.size) headers.set("cookie", [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    // Better Auth checks Origin on cookie-carrying POSTs (CSRF); a real browser sends it.
    if ((init.method ?? "GET") !== "GET") headers.set("origin", this.origin);
    const res = await fetch(input, { ...init, headers, redirect: "manual" });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value) this.#cookies.set(name, value);
      else this.#cookies.delete(name);
    }
    return res;
  }
  /**
   * A top-level page navigation (GET, no redirect following), the way a browser
   * opens the authorize URL. Node's fetch() always sends `sec-fetch-mode: cors`,
   * which Better Auth answers with JSON meant for fetch() callers, so this uses
   * node:http, which sends only the headers given here. Returns status and Location.
   */
  navigate(target) {
    const headers = { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    if (this.#cookies.size) headers.cookie = [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = send(target, { method: "GET", headers }, (res) => {
        res.resume();
        resolve({ status: res.statusCode, location: res.headers.location });
      });
      req.on("error", reject);
      req.end();
    });
  }
  /** POST JSON the way the sign-in and consent pages do, and return the parsed reply. */
  async postJson(path, body) {
    const res = await this.fetch(new URL(path, this.origin), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }
}

/** Reads the protected-resource and authorization-server metadata, starting from an unauthenticated /mcp call. */
export async function discover(mcpUrl) {
  const challengeRes = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const challenge = challengeRes.headers.get("www-authenticate") ?? "";
  const prmUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  const prm = prmUrl ? await (await fetch(prmUrl)).json() : undefined;
  const issuer = prm?.authorization_servers?.[0];
  // RFC 8414: insert the well-known segment before the issuer's path.
  const issuerUrl = issuer ? new URL(issuer) : undefined;
  const asUrl = issuerUrl
    ? `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerUrl.pathname.replace(/\/$/, "")}`
    : undefined;
  const asRes = asUrl ? await fetch(asUrl) : undefined;
  const as = asRes?.ok ? await asRes.json() : undefined;
  const oidcRes = issuer ? await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`) : undefined;
  const oidc = oidcRes?.ok ? await oidcRes.json() : undefined;
  return { challengeStatus: challengeRes.status, challenge, prmUrl, prm, issuer, asUrl, as, oidc };
}

/** Registers a public client with DCR, like a client that doesn't use CIMD. */
export async function registerClient(as, redirectUri) {
  const res = await fetch(as.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "learn-mcp smoke test",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  return { status: res.status, client: await res.json().catch(() => ({})) };
}

async function tokenRequest(as, params) {
  const res = await fetch(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

/**
 * Signs a new user up through the sign-in page's flow and returns their tokens:
 * /authorize → /sign-in (sign up) → /consent (allow) → redirect with code → /token.
 * Returns every intermediate step so the smoke test can check them.
 */
export async function signUpAndAuthorize({ as, origin, resource, client, redirectUri, scope, email }) {
  const browser = new Browser(origin);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(12));

  const authorize = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  }))
    authorize.searchParams.set(k, v);

  const steps = {};
  // Claude and ChatGPT open this URL as a page in the user's browser: a top-level
  // navigation, which gets a 302. (A fetch() would get JSON instead.)
  const first = await browser.navigate(authorize);
  steps.authorizeStatus = first.status;
  steps.loginRedirect = new URL(first.location ?? "/", origin);

  const signUp = await browser.postJson("/api/auth/sign-up/email", {
    name: email.split("@")[0],
    email,
    password: `pw-${b64url(randomBytes(9))}`,
    oauth_query: steps.loginRedirect.search.slice(1),
  });
  steps.signUp = signUp;
  let next = signUp.data.url ? new URL(signUp.data.url, origin) : undefined;

  if (next?.pathname === "/consent") {
    steps.consentUrl = next;
    const consent = await browser.postJson("/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: next.search.slice(1),
    });
    steps.consent = consent;
    next = consent.data.url ? new URL(consent.data.url, origin) : undefined;
  }
  steps.callback = next;
  const code = next?.searchParams.get("code");
  steps.stateOk = next?.searchParams.get("state") === state;
  steps.iss = next?.searchParams.get("iss");

  const token = code
    ? await tokenRequest(as, {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        code_verifier: verifier,
        resource,
      })
    : { status: 0, body: {} };
  steps.token = token;
  return steps;
}

export const refresh = (as, client, refreshToken, resource) =>
  tokenRequest(as, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id, resource });
