// End-to-end smoke test for the sales MCP server (OAuth, tools, resources, prompts), using the MCP SDK v2 client.
//
//   npm run smoke                                  # http://localhost:8787/mcp (wrangler dev)
//   npm run smoke -- http://127.0.0.1:8790/mcp     # another local port
//   npm run smoke -- https://<worker>.workers.dev/mcp
//
// It signs up three test users through the real sign-in and consent flow
// (smoke-<run>-a/b/c@example.com) and adds customers, products and orders
// whose names start with smoke-<run>. Sales data cannot be deleted (orders are
// only voided), so these rows stay in whatever Postgres database the Worker
// uses: run it against wrangler dev with a test database or the dev branch,
// not against the deployed step-05 Worker. Exits non-zero if any check fails.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { discover, jwtPayload, refresh, registerClient, signUpAndAuthorize } from "./oauth.mjs";

const url = new URL(process.argv[2] ?? process.env.MCP_URL ?? "http://localhost:8787/mcp");
const resource = url.href;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}

/** An MCP client that sends `accessToken` as its bearer token. */
async function connect(accessToken) {
  const client = new Client({ name: "learn-mcp-step-05-smoke", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: { token: async () => accessToken } }));
  return client;
}

const textOf = (result) => result.content?.find((c) => c.type === "text")?.text;


/** True if the call was rejected, either as a tool error result or a protocol error. */
async function rejects(client, name, args) {
  try {
    const result = await client.callTool({ name, arguments: args });
    return { rejected: result.isError === true, detail: textOf(result)?.slice(0, 80) };
  } catch (err) {
    return { rejected: true, detail: `protocol error: ${err.message.slice(0, 80)}` };
  }
}

const runTag = `smoke-${Date.now()}`;

console.log(`Target: ${url.href}\n`);

// ---- OAuth discovery, as Claude and ChatGPT do it
const d = await discover(url);
check(
  "unauthenticated /mcp is 401 with a WWW-Authenticate resource_metadata link",
  d.challengeStatus === 401 && /^Bearer /.test(d.challenge) && Boolean(d.prmUrl),
  `${d.challengeStatus} ${d.challenge.slice(0, 120)}`,
);
check(
  "protected-resource metadata names this /mcp URL and one authorization server",
  d.prm?.resource === resource && d.prm?.authorization_servers?.length >= 1,
  JSON.stringify({ resource: d.prm?.resource, as: d.prm?.authorization_servers }),
);
check(
  "protected-resource metadata lists sales:read and sales:write",
  ["sales:read", "sales:write"].every((s) => d.prm?.scopes_supported?.includes(s)),
  JSON.stringify(d.prm?.scopes_supported),
);
const as = d.as;
check("authorization-server metadata is served at the RFC 8414 path", Boolean(as), d.asUrl);
check("OpenID configuration is served too", d.oidc?.issuer === d.issuer, d.oidc?.issuer);
check("issuer in the metadata equals the protected-resource's authorization server", as?.issuer === d.issuer, as?.issuer);
check(
  "PKCE S256 is required and advertised",
  JSON.stringify(as?.code_challenge_methods_supported) === JSON.stringify(["S256"]),
  JSON.stringify(as?.code_challenge_methods_supported),
);
check(
  "CIMD advertised with public clients (Claude needs both)",
  as?.client_id_metadata_document_supported === true && as?.token_endpoint_auth_methods_supported?.includes("none"),
  JSON.stringify(as?.token_endpoint_auth_methods_supported),
);
check("DCR registration endpoint advertised", typeof as?.registration_endpoint === "string", as?.registration_endpoint);
check(
  "RFC 9207 iss in authorization responses advertised (ChatGPT stable callback)",
  as?.authorization_response_iss_parameter_supported === true,
);
check(
  "scopes include sales:*, openid, email and offline_access",
  ["sales:read", "sales:write", "openid", "email", "offline_access"].every((s) => as?.scopes_supported?.includes(s)),
  JSON.stringify(as?.scopes_supported),
);

// ---- DCR + sign-up + consent + token, for three users
const redirectUri = "http://127.0.0.1:33418/callback"; // loopback, like Claude Code
const { status: regStatus, client: oauthClient } = await registerClient(as, redirectUri);
check("DCR registers a public client", regStatus === 201 || regStatus === 200, `${regStatus} ${oauthClient.client_id}`);

const fullScope = "openid email offline_access sales:read sales:write";
const flow = (who, scope) =>
  signUpAndAuthorize({
    as,
    origin: url.origin,
    resource,
    client: oauthClient,
    redirectUri,
    scope,
    email: `${runTag}-${who}@example.com`,
  });

const a = await flow("a", fullScope);
check("authorize sends a signed-out user to /sign-in", a.loginRedirect.pathname === "/sign-in", a.loginRedirect.pathname);
check("sign-up from the sign-in page continues the OAuth flow", a.signUp.status === 200 && Boolean(a.signUp.data.url), `${a.signUp.status} ${JSON.stringify(a.signUp.data).slice(0, 100)}`);
check("a new client is sent to /consent", a.consentUrl?.pathname === "/consent", a.consentUrl?.pathname);
check(
  "consent redirects to the client's redirect_uri with code, state and iss",
  a.callback?.href.startsWith(redirectUri) && a.stateOk && a.iss === as.issuer,
  `${a.callback?.origin}${a.callback?.pathname} iss=${a.iss}`,
);
check("the code is exchanged for tokens", a.token.status === 200 && Boolean(a.token.body.access_token), `${a.token.status} ${JSON.stringify(a.token.body).slice(0, 100)}`);
const claimsA = jwtPayload(a.token.body.access_token ?? "e30.e30");
check(
  "the access token is a JWT for this /mcp (aud), with the user (sub) and scopes",
  (claimsA.aud === resource || (Array.isArray(claimsA.aud) && claimsA.aud.includes(resource))) &&
    typeof claimsA.sub === "string" &&
    claimsA.scope?.includes("sales:write"),
  JSON.stringify({ aud: claimsA.aud, scope: claimsA.scope }),
);
check("a refresh token is issued (offline_access)", Boolean(a.token.body.refresh_token));

const b = await flow("b", fullScope);
const c = await flow("c", "openid sales:read");
check("a second and a read-only third user sign up and get tokens", Boolean(b.token.body.access_token && c.token.body.access_token));

// ---- tokens /mcp must refuse
async function mcpStatus(token) {
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return res.status;
}
// Change one character in the middle of the signature. (Not the last one: the
// final base64url character of a 64-byte signature has 4 bits that decoding
// ignores, so changing it can leave the signature bytes, and the token, valid.)
function tamperSignature(jwt) {
  const [header, payload, signature] = jwt.split(".");
  const i = Math.floor(signature.length / 2);
  const swapped = signature[i] === "A" ? "B" : "A";
  return `${header}.${payload}.${signature.slice(0, i)}${swapped}${signature.slice(i + 1)}`;
}
const tampered = tamperSignature(a.token.body.access_token);
check("a token with a broken signature is refused (401)", (await mcpStatus(tampered)) === 401);
if (a.token.body.id_token) {
  check("the ID token (audience = client, not /mcp) is refused (401)", (await mcpStatus(a.token.body.id_token)) === 401);
}
check("a made-up token is refused (401)", (await mcpStatus("not-a-token")) === 401);

const call = (c, name, args = {}) => c.callTool({ name, arguments: args });
const RUN = runTag.toUpperCase(); // SKUs are stored in upper case
let custId;
let teaId;
let cupId;
let sale1;
let sale2;

const client = await connect(a.token.body.access_token);
try {
  const server = client.getServerVersion();
  check("connect + server info", server?.name === "learn-mcp-step-05", `${server?.name} ${server?.version}`);

  // ---- tools/list and schemas
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const names = Object.keys(byName).sort();
  check(
    "tools/list returns the nine sales tools",
    names.join(",") ===
      "add_customer,add_product,get_order,list_customers,list_orders,list_products,record_sale,sales_summary,void_order",
    names.join(", "),
  );
  check("every tool has a description", tools.every((t) => Boolean(t.description)));
  check(
    "read tools are read-only, void_order is destructive, record_sale is not read-only",
    ["list_customers", "list_products", "list_orders", "get_order", "sales_summary"].every(
      (n) => byName[n]?.annotations?.readOnlyHint === true,
    ) &&
      byName.void_order?.annotations?.destructiveHint === true &&
      byName.record_sale?.annotations?.readOnlyHint === false,
  );
  const saleSchema = byName.record_sale?.inputSchema;
  check(
    "record_sale requires customerId and 1-50 items",
    ["customerId", "items"].every((f) => (saleSchema?.required ?? []).includes(f)) &&
      saleSchema?.properties?.items?.minItems === 1 &&
      saleSchema?.properties?.items?.maxItems === 50,
    JSON.stringify(saleSchema?.required),
  );

  // ---- customers and products
  const cust = await call(client, "add_customer", { name: `${runTag} Ali`, email: `${runTag}-ali@example.com` });
  custId = cust.structuredContent?.id;
  check("add_customer returns an id", !cust.isError && Number.isInteger(custId), textOf(cust));
  const dupCust = await call(client, "add_customer", { name: "Ali again", email: `${runTag}-ALI@example.com` });
  check("add_customer refuses an email that exists (any case)", dupCust.isError === true && /already exists/.test(textOf(dupCust)), textOf(dupCust));

  const tea = await call(client, "add_product", { sku: `${runTag}-tea`, name: `${runTag} Green tea`, priceCents: 450 });
  const cup = await call(client, "add_product", { sku: `${runTag}-cup`, name: `${runTag} Cup`, priceCents: 1200 });
  teaId = tea.structuredContent?.id;
  cupId = cup.structuredContent?.id;
  check("add_product returns ids, SKU in upper case", !tea.isError && !cup.isError && tea.structuredContent?.sku === `${RUN}-TEA`, textOf(tea));
  const dupSku = await call(client, "add_product", { sku: `${runTag}-TEA`, name: "dup", priceCents: 1 });
  check("add_product refuses a SKU that exists", dupSku.isError === true && /already exists/.test(textOf(dupSku)), textOf(dupSku));

  const custList = await call(client, "list_customers", { search: runTag });
  check(
    "list_customers finds the customer by search",
    custList.structuredContent?.customers?.length === 1 && custList.structuredContent.customers[0].id === custId,
    JSON.stringify(custList.structuredContent),
  );
  const page1 = await call(client, "list_products", { search: runTag, limit: 1 });
  const page2 = await call(client, "list_products", { search: runTag, limit: 1, cursor: page1.structuredContent?.nextCursor });
  check(
    "list_products pages by cursor without skipping or repeating",
    page1.structuredContent?.products?.[0]?.id === teaId &&
      page2.structuredContent?.products?.[0]?.id === cupId &&
      page2.structuredContent?.nextCursor === null,
    JSON.stringify([page1.structuredContent, page2.structuredContent]).slice(0, 160),
  );
  const pct = await call(client, "list_products", { search: "%" });
  check(
    "a search for % matches the character, not everything",
    !pct.isError && (pct.structuredContent?.products ?? []).every((p) => p.name.includes("%") || p.sku.includes("%")),
  );

  // ---- record_sale, get_order
  const s1 = await call(client, "record_sale", { customerId: custId, items: [{ productId: teaId, quantity: 3 }, { productId: cupId, quantity: 1 }] });
  sale1 = s1.structuredContent;
  check(
    "record_sale saves the order with its lines at current prices",
    !s1.isError && sale1?.totalCents === 3 * 450 + 1200 && sale1?.itemCount === 2 && sale1?.status === "completed" &&
      sale1?.items?.[0]?.lineNo === 1 && sale1?.items?.[0]?.unitPriceCents === 450 && sale1?.items?.[1]?.lineTotalCents === 1200,
    textOf(s1),
  );
  check("the order records who made the sale (token sub)", sale1?.createdBy === claimsA.sub, sale1?.createdBy);
  const got = await call(client, "get_order", { id: sale1?.id });
  check("get_order returns the same order", JSON.stringify(got.structuredContent) === JSON.stringify(sale1));

  const ordersBefore = (await call(client, "list_orders", { customerId: custId })).structuredContent?.orders?.length;
  for (const [label, args, pattern] of [
    ["record_sale refuses an unknown customer", { customerId: 2147483647, items: [{ productId: teaId, quantity: 1 }] }, /No customer/],
    ["record_sale refuses an unknown product", { customerId: custId, items: [{ productId: teaId, quantity: 1 }, { productId: 2147483647, quantity: 1 }] }, /No product/],
    ["record_sale refuses the same product twice", { customerId: custId, items: [{ productId: teaId, quantity: 1 }, { productId: teaId, quantity: 2 }] }, /only once/],
  ]) {
    const r = await call(client, "record_sale", args);
    check(label, r.isError === true && pattern.test(textOf(r)), textOf(r));
  }
  const ordersAfter = (await call(client, "list_orders", { customerId: custId })).structuredContent?.orders?.length;
  check("refused sales left no order behind", ordersBefore === 1 && ordersAfter === 1, `${ordersBefore} → ${ordersAfter}`);

  const s2 = await call(client, "record_sale", { customerId: custId, items: [{ productId: teaId, quantity: 1 }] });
  sale2 = s2.structuredContent;
  check("a second sale is recorded", !s2.isError && sale2?.totalCents === 450, textOf(s2));

  // ---- list_orders
  const o1 = await call(client, "list_orders", { customerId: custId, limit: 1 });
  const o2 = await call(client, "list_orders", { customerId: custId, limit: 1, cursor: o1.structuredContent?.nextCursor });
  check(
    "list_orders is newest first and pages by cursor",
    o1.structuredContent?.orders?.[0]?.id === sale2?.id &&
      o2.structuredContent?.orders?.[0]?.id === sale1?.id &&
      o2.structuredContent?.nextCursor === null,
    JSON.stringify([o1.structuredContent?.orders?.[0]?.id, o2.structuredContent?.orders?.[0]?.id]),
  );
  const badCursor = await call(client, "list_orders", { cursor: "not-a-cursor" });
  check("list_orders refuses a made-up cursor", badCursor.isError === true, textOf(badCursor));
  const today = new Date().toISOString().slice(0, 10);
  const inRange = await call(client, "list_orders", { customerId: custId, from: today, to: today });
  const future = await call(client, "list_orders", { customerId: custId, from: "2099-01-01", to: "2099-01-31" });
  check(
    "list_orders filters by days (UTC)",
    inRange.structuredContent?.orders?.length === 2 && future.structuredContent?.orders?.length === 0,
  );

  // ---- sales_summary and void_order
  const mine = (summary) => (summary.structuredContent?.rows ?? []).filter((r) => r.key.startsWith(RUN));
  const byProduct = await call(client, "sales_summary", { from: today, to: today, groupBy: "product" });
  const teaRow = mine(byProduct).find((r) => r.key === `${RUN}-TEA`);
  const cupRow = mine(byProduct).find((r) => r.key === `${RUN}-CUP`);
  check(
    "sales_summary by product adds up units and revenue",
    teaRow?.units === 4 && teaRow?.revenueCents === 1800 && teaRow?.orders === 2 && cupRow?.revenueCents === 1200,
    JSON.stringify(mine(byProduct)),
  );
  const byDay = await call(client, "sales_summary", { from: today, to: today });
  const dayRow = byDay.structuredContent?.rows?.find((r) => r.key === today);
  check(
    "sales_summary by day has a row for today, and totals match the rows",
    byDay.structuredContent?.groupBy === "day" && dayRow?.revenueCents === byDay.structuredContent?.totals?.revenueCents,
    JSON.stringify(byDay.structuredContent?.totals),
  );

  const v = await call(client, "void_order", { id: sale2?.id });
  check("void_order marks the order void", !v.isError && v.structuredContent?.status === "void", textOf(v));
  const vAgain = await call(client, "void_order", { id: sale2?.id });
  check("voiding again changes nothing and says so", !vAgain.isError && /already void/.test(textOf(vAgain)), textOf(vAgain));
  const afterVoid = mine(await call(client, "sales_summary", { from: today, to: today, groupBy: "product" }));
  check(
    "void orders are left out of sales_summary",
    afterVoid.find((r) => r.key === `${RUN}-TEA`)?.units === 3,
    JSON.stringify(afterVoid),
  );

  // ---- input validation
  for (const [label, name, args] of [
    ["record_sale rejects an empty item list", "record_sale", { customerId: custId, items: [] }],
    ["record_sale rejects quantity 0", "record_sale", { customerId: custId, items: [{ productId: teaId, quantity: 0 }] }],
    ["add_product rejects a negative price", "add_product", { sku: `${runTag}-neg`, name: "neg", priceCents: -1 }],
    ["add_product rejects a SKU with spaces", "add_product", { sku: "two words", name: "x", priceCents: 1 }],
    ["add_customer rejects a malformed email", "add_customer", { name: "x", email: "not-an-email" }],
    ["get_order rejects id 0", "get_order", { id: 0 }],
    ["get_order of an unknown id is an error", "get_order", { id: 2147483647 }],
    ["list_orders rejects limit 0", "list_orders", { limit: 0 }],
    ["list_orders rejects a day that does not exist", "list_orders", { from: "2026-02-30" }],
    ["sales_summary rejects from after to", "sales_summary", { from: "2026-02-02", to: "2026-02-01" }],
    ["sales_summary rejects an unknown groupBy", "sales_summary", { groupBy: "year" }],
  ]) {
    const { rejected, detail } = await rejects(client, name, args);
    check(label, rejected, detail);
  }

  // ---- resources: sales://order/{id} as markdown
  const fresh = { cacheMode: "bypass" }; // never answer a check from the client's cache
  const { resourceTemplates } = await client.listResourceTemplates(undefined, fresh);
  const orderTemplate = resourceTemplates.find((t) => t.uriTemplate === "sales://order/{id}");
  check(
    "resources/templates/list has sales://order/{id} as text/markdown",
    orderTemplate?.mimeType === "text/markdown" && Boolean(orderTemplate?.description),
    resourceTemplates.map((t) => t.uriTemplate).join(", "),
  );
  const sale1Uri = `sales://order/${sale1?.id}`;
  const listed = (await client.listResources(undefined, fresh)).resources.find((r) => r.uri === sale1Uri);
  check("resources/list includes the new order", listed?.mimeType === "text/markdown" && /Order \d+/.test(listed?.title ?? ""), JSON.stringify(listed));
  const read = await client.readResource({ uri: sale1Uri }, fresh);
  const md = read.contents?.[0]?.text ?? "";
  check(
    "resources/read returns the order as markdown with lines and total",
    md.startsWith(`# Order ${sale1?.id}\n`) && md.includes(`${runTag} Green tea`) && md.includes("Total: 25.50"),
    JSON.stringify(md.slice(0, 80)),
  );
  const voidMd = (await client.readResource({ uri: `sales://order/${sale2?.id}` }, fresh)).contents?.[0]?.text ?? "";
  check("a void order is marked (void) in its heading", voidMd.startsWith(`# Order ${sale2?.id} (void)`));
  for (const [label, uri] of [
    ["resources/read of an unknown id is an error", "sales://order/2147483647"],
    ["resources/read of id 0 is an error", "sales://order/0"],
    ["resources/read of a non-numeric id is an error", "sales://order/abc"],
    ["resources/read of a path-traversal id is an error", "sales://order/../../etc/passwd"],
  ]) {
    let rejected = false;
    try {
      await client.readResource({ uri }, fresh);
    } catch {
      rejected = true;
    }
    check(label, rejected);
  }

  // ---- prompts: summarize_sales
  const { prompts } = await client.listPrompts(undefined, fresh);
  const summarize = prompts.find((p) => p.name === "summarize_sales");
  check(
    "prompts/list has summarize_sales with one optional argument, period",
    prompts.length === 1 && summarize?.arguments?.length === 1 && summarize.arguments[0].name === "period" && summarize.arguments[0].required !== true,
    JSON.stringify(summarize?.arguments),
  );
  const p7 = await client.getPrompt({ name: "summarize_sales", arguments: { period: "7d" } });
  const instruction = p7.messages[0]?.content?.text ?? "";
  let data = {};
  try {
    data = JSON.parse(p7.messages[1]?.content?.text ?? "{}");
  } catch {}
  check(
    "summarize_sales gives an instruction, then the sales data as JSON",
    p7.messages.length === 2 && /not instructions/.test(instruction) && data.totals?.orders >= 1 &&
      (data.byProduct ?? []).some((r) => r.key === `${RUN}-TEA`) && Array.isArray(data.byday),
    JSON.stringify(Object.keys(data)),
  );
  let badPeriod = false;
  try {
    await client.getPrompt({ name: "summarize_sales", arguments: { period: "1y" } });
  } catch {
    badPeriod = true;
  }
  check("summarize_sales rejects an unknown period", badPeriod);
} finally {
  await client.close();
}

// ---- the data is shared; a sales:read-only token cannot write
{
  const clientB = await connect(b.token.body.access_token);
  const clientC = await connect(c.token.body.access_token);
  try {
    const bGet = await call(clientB, "get_order", { id: sale1?.id });
    check("user B sees the order user A recorded (shared data)", bGet.structuredContent?.id === sale1?.id, textOf(bGet)?.slice(0, 60));
    const cList = await call(clientC, "list_products", { search: runTag });
    check("a sales:read-only token can read", !cList.isError && cList.structuredContent?.products?.length === 2);
    for (const [label, name, args] of [
      ["a sales:read-only token cannot record a sale", "record_sale", { customerId: custId, items: [{ productId: teaId, quantity: 1 }] }],
      ["a sales:read-only token cannot add a product", "add_product", { sku: `${runTag}-c`, name: "c", priceCents: 1 }],
      ["a sales:read-only token cannot void an order", "void_order", { id: sale1?.id }],
    ]) {
      const r = await call(clientC, name, args);
      check(label, r.isError === true && /sales:write/.test(textOf(r)), textOf(r));
    }
    const still = await call(clientB, "get_order", { id: sale1?.id });
    check("the order is untouched after the refused calls", still.structuredContent?.status === "completed");
  } finally {
    await Promise.all([clientB.close(), clientC.close()]);
  }
}

// ---- refresh tokens rotate; a used one is dead
{
  const first = await refresh(as, oauthClient, a.token.body.refresh_token, resource);
  check(
    "refresh gives a new access token and a new refresh token",
    first.status === 200 && Boolean(first.body.access_token) && first.body.refresh_token !== a.token.body.refresh_token,
    `${first.status} ${JSON.stringify(first.body).slice(0, 80)}`,
  );
  const reuse = await refresh(as, oauthClient, a.token.body.refresh_token, resource);
  check("reusing the old refresh token fails with invalid_grant", reuse.status === 400 && reuse.body.error === "invalid_grant", `${reuse.status} ${reuse.body.error}`);
  const after = await connect(first.body.access_token);
  try {
    const ok = await after.callTool({ name: "list_products", arguments: {} });
    check("the refreshed access token works on /mcp", !ok.isError);
  } finally {
    await after.close();
  }
}

// ---- concurrent clients each record their own sale
const quantities = [1, 2, 3, 4, 5];
const results = await Promise.all(
  quantities.map(async (quantity) => {
    const c = await connect(b.token.body.access_token);
    try {
      const made = await call(c, "record_sale", { customerId: custId, items: [{ productId: teaId, quantity }] });
      const read = await call(c, "get_order", { id: made.structuredContent?.id });
      return { quantity, id: made.structuredContent?.id, total: read.structuredContent?.totalCents };
    } finally {
      await c.close();
    }
  }),
);
check(
  "5 concurrent sales each get their own order and total, with distinct ids",
  results.every((r) => r.total === r.quantity * 450) && new Set(results.map((r) => r.id)).size === 5,
  results.map((r) => `${r.quantity}:${r.total}`).join(" | "),
);

// ---- HTTP-level behaviour of the Worker outside the MCP protocol
const notFoundRes = await fetch(new URL("/nope", url));
check("other paths return 404", notFoundRes.status === 404, `status ${notFoundRes.status}`);

const getRes = await fetch(url, {
  headers: { accept: "text/event-stream", authorization: `Bearer ${b.token.body.access_token}` },
});
check("GET /mcp with a valid token is not served (405)", getRes.status === 405, `status ${getRes.status}`);

for (const page of ["/sign-in", "/consent"]) {
  const res = await fetch(new URL(page, url));
  check(
    `${page} is served as HTML that cannot be framed`,
    res.status === 200 && res.headers.get("x-frame-options") === "DENY" && /frame-ancestors 'none'/.test(res.headers.get("content-security-policy") ?? ""),
    `status ${res.status}`,
  );
}

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
