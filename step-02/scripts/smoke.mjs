// End-to-end smoke test for the notes MCP server, using the MCP SDK v2 client.
//
//   npm run smoke                                  # http://localhost:8787/mcp (local KV)
//   npm run smoke -- https://<worker>.workers.dev/mcp
//
// It creates notes and deletes them again. Against a deployed Worker this
// writes to the real NOTES namespace. Exits non-zero if any check fails.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const url = new URL(process.argv[2] ?? process.env.MCP_URL ?? "http://localhost:8787/mcp");

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}

async function connect() {
  const client = new Client({ name: "learn-mcp-step-02-smoke", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(url));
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
const createdIds = [];

console.log(`Target: ${url.href}\n`);

const client = await connect();
try {
  const server = client.getServerVersion();
  check("connect + server info", server?.name === "learn-mcp-step-02", `${server?.name} ${server?.version}`);

  // ---- tools/list and schemas
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const names = Object.keys(byName).sort();
  check(
    "tools/list returns the four notes tools",
    names.join(",") === "create_note,delete_note,get_note,list_notes",
    names.join(", "),
  );
  check("every tool has a description", tools.every((t) => Boolean(t.description)));

  const create = byName.create_note?.inputSchema;
  check(
    "create_note requires title and body, with length limits",
    ["title", "body"].every((f) => (create?.required ?? []).includes(f)) &&
      create?.properties?.title?.maxLength === 120 &&
      create?.properties?.body?.maxLength === 10000,
    JSON.stringify({ required: create?.required, title: create?.properties?.title?.maxLength }),
  );
  const list = byName.list_notes?.inputSchema;
  check(
    "list_notes has an optional limit (1-100) and cursor",
    !(list?.required ?? []).includes("limit") &&
      list?.properties?.limit?.minimum === 1 &&
      list?.properties?.limit?.maximum === 100 &&
      list?.properties?.cursor?.type === "string",
    JSON.stringify(list?.properties?.limit),
  );
  check(
    "delete_note is marked destructive, the read tools read-only",
    byName.delete_note?.annotations?.destructiveHint === true &&
      byName.list_notes?.annotations?.readOnlyHint === true &&
      byName.get_note?.annotations?.readOnlyHint === true,
  );

  // ---- create → get → list → delete → get
  const title = `${runTag} groceries`;
  const created = await client.callTool({ name: "create_note", arguments: { title, body: "milk, eggs" } });
  const id = created.structuredContent?.id;
  if (id) createdIds.push(id);
  check("create_note returns an id", !created.isError && typeof id === "string", textOf(created));

  const got = await client.callTool({ name: "get_note", arguments: { id } });
  check(
    "get_note returns the note just created",
    !got.isError && got.structuredContent?.title === title && got.structuredContent?.body === "milk, eggs",
    JSON.stringify(got.structuredContent),
  );

  // KV list is eventually consistent; retry briefly (local dev is immediate).
  let listed = false;
  for (let attempt = 0; attempt < 5 && !listed; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000));
    const page = await client.callTool({ name: "list_notes", arguments: { limit: 100 } });
    listed = (page.structuredContent?.notes ?? []).some((n) => n.id === id && n.title === title);
  }
  check("list_notes includes the new note", listed);

  const deleted = await client.callTool({ name: "delete_note", arguments: { id } });
  check("delete_note deletes it", !deleted.isError && deleted.structuredContent?.id === id, textOf(deleted));
  if (!deleted.isError) createdIds.pop();

  const gone = await client.callTool({ name: "get_note", arguments: { id } });
  check("get_note after delete is a tool error", gone.isError === true, textOf(gone));

  const again = await client.callTool({ name: "delete_note", arguments: { id } });
  check("deleting again is a tool error", again.isError === true, textOf(again));

  // ---- input validation
  for (const [label, name, args] of [
    ["create_note rejects an empty title", "create_note", { title: "   ", body: "x" }],
    ["create_note rejects a title over 120 chars", "create_note", { title: "t".repeat(121), body: "x" }],
    ["create_note rejects a missing body", "create_note", { title: "no body" }],
    ["create_note rejects a body over 10000 chars", "create_note", { title: "big", body: "b".repeat(10001) }],
    ["get_note rejects a malformed id", "get_note", { id: "../etc/passwd" }],
    ["list_notes rejects limit 0", "list_notes", { limit: 0 }],
  ]) {
    const { rejected, detail } = await rejects(client, name, args);
    check(label, rejected, detail);
  }
} finally {
  // Remove anything this run created, even if a check failed.
  for (const id of createdIds) await client.callTool({ name: "delete_note", arguments: { id } }).catch(() => {});
  await client.close();
}

// ---- concurrent clients each create and read back their own note
const people = ["Ali", "Sara", "Bilal", "Hina", "Usman"];
const results = await Promise.all(
  people.map(async (person) => {
    const c = await connect();
    try {
      const made = await c.callTool({
        name: "create_note",
        arguments: { title: `${runTag} ${person}`, body: `note for ${person}` },
      });
      const id = made.structuredContent?.id;
      const read = await c.callTool({ name: "get_note", arguments: { id } });
      await c.callTool({ name: "delete_note", arguments: { id } });
      return { person, id, body: read.structuredContent?.body };
    } finally {
      await c.close();
    }
  }),
);
check(
  "5 concurrent clients each get their own note back, with distinct ids",
  results.every((r) => r.body === `note for ${r.person}`) && new Set(results.map((r) => r.id)).size === 5,
  results.map((r) => `${r.person}:${r.body === `note for ${r.person}` ? "ok" : r.body}`).join(" | "),
);

// ---- HTTP-level behaviour of the Worker outside the MCP protocol
const notFoundRes = await fetch(new URL("/nope", url));
check("other paths return 404", notFoundRes.status === 404, `status ${notFoundRes.status}`);

const getRes = await fetch(url, { headers: { accept: "text/event-stream" } });
check("GET /mcp is not served (405)", getRes.status === 405, `status ${getRes.status}`);

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
