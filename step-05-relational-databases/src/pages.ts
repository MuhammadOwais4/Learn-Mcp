import { AUTH_BASE_PATH } from "./auth-options.js";

/**
 * The two pages Better Auth's OAuth provider sends the user to during sign-in.
 *
 * /authorize redirects here with a signed query string (client_id, scope,
 * redirect_uri, ..., sig). The page sends that query back as `oauth_query`
 * with the form, Better Auth checks the signature, and its JSON reply says
 * where to go next: the consent page, or the client's redirect_uri with a code.
 *
 * Every value from the URL or the server is shown with textContent, never as
 * HTML. The pages cannot be framed (no clickjacking of the consent button) and
 * run only their own inline script (CSP nonce).
 */

const SCOPE_LABELS: Record<string, string> = {
  "sales:read": "Read the sales data: customers, products, orders and reports",
  "sales:write": "Add customers and products, record sales and void orders",
  openid: "Know who you are",
  email: "See your email address",
  offline_access: "Stay connected when you are not using it",
};

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  form { display: grid; gap: .75rem; margin-top: 1rem; }
  label { display: grid; gap: .25rem; font-size: .9rem; }
  input { font: inherit; padding: .5rem; }
  button { font: inherit; padding: .6rem; cursor: pointer; }
  .row { display: flex; gap: .75rem; } .row button { flex: 1; }
  .error { color: #c00; min-height: 1.5em; }
  .muted { opacity: .75; font-size: .9rem; }
  ul { padding-left: 1.2rem; }
`;

/** Sends `body` plus the signed OAuth query to a Better Auth endpoint and follows its redirect. */
const SUBMIT_SCRIPT = `
  const errorBox = document.getElementById("error");
  const oauthQuery = location.search.slice(1);
  async function submit(path, body) {
    errorBox.textContent = "";
    const res = await fetch(${JSON.stringify(AUTH_BASE_PATH)} + path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.url) { location.assign(data.url); return; }
    errorBox.textContent = data.message || data.error_description || "Something went wrong. Please try again.";
  }
`;

function page(title: string, nonce: string, body: string, script: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
${body}
<p id="error" class="error" role="alert"></p>
<script nonce="${nonce}">${SUBMIT_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
}

const newNonce = () => crypto.randomUUID().replace(/-/g, "");

export function signInPage(): Response {
  return page(
    "Sign in · learn-mcp",
    newNonce(),
    `<h1>Sign in to learn-mcp sales</h1>
<p class="muted">An app wants to connect to the sales data. Sign in, or create an account if you don't have one.</p>
<form id="sign-in">
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" minlength="8" required></label>
  <button type="submit">Sign in</button>
</form>
<details>
  <summary>Create an account</summary>
  <form id="sign-up">
    <label>Name <input name="name" autocomplete="name" required maxlength="100"></label>
    <label>Email <input name="email" type="email" autocomplete="email" required></label>
    <label>Password (8+ characters) <input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
    <button type="submit">Create account</button>
  </form>
</details>`,
    `
  const fields = (form) => Object.fromEntries(new FormData(form));
  document.getElementById("sign-in").addEventListener("submit", (e) => {
    e.preventDefault(); submit("/sign-in/email", fields(e.target));
  });
  document.getElementById("sign-up").addEventListener("submit", (e) => {
    e.preventDefault(); submit("/sign-up/email", fields(e.target));
  });`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access · learn-mcp",
    newNonce(),
    `<h1>Allow <span id="client">this app</span> to use the sales data?</h1>
<p>It is asking to:</p>
<ul id="scopes"></ul>
<p class="muted">You can revoke access later by removing the connector.</p>
<div class="row">
  <button id="deny" type="button">Deny</button>
  <button id="allow" type="button">Allow</button>
</div>`,
    `
  const labels = ${JSON.stringify(SCOPE_LABELS)};
  const params = new URLSearchParams(location.search);
  const list = document.getElementById("scopes");
  for (const scope of (params.get("scope") || "").split(" ").filter(Boolean)) {
    const li = document.createElement("li");
    li.textContent = labels[scope] || scope;
    list.append(li);
  }
  const clientId = params.get("client_id") || "";
  const clientEl = document.getElementById("client");
  clientEl.textContent = clientId || "this app";
  fetch(${JSON.stringify(AUTH_BASE_PATH)} + "/oauth2/public-client?client_id=" + encodeURIComponent(clientId), {
    credentials: "same-origin", headers: { accept: "application/json" },
  }).then((r) => r.ok ? r.json() : null).then((c) => { if (c && c.client_name) clientEl.textContent = c.client_name; })
    .catch(() => {});
  document.getElementById("allow").addEventListener("click", () => submit("/oauth2/consent", { accept: true }));
  document.getElementById("deny").addEventListener("click", () => submit("/oauth2/consent", { accept: false }));`,
  );
}
