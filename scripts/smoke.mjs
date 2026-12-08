// End-to-end smoke test for the MCP server, using the MCP SDK v2 client.
//
//   npm run smoke                                  # http://localhost:8787/mcp
//   npm run smoke -- https://<worker>.workers.dev/mcp
//
// Exits non-zero if any check fails.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const url = new URL(process.argv[2] ?? process.env.MCP_URL ?? "http://localhost:8787/mcp");

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}

async function connect() {
  const client = new Client({ name: "learn-mcp-smoke", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}

const textOf = (result) => result.content?.find((c) => c.type === "text")?.text;

console.log(`Target: ${url.href}\n`);

const client = await connect();
try {
  const server = client.getServerVersion();
  check("connect + server info", server?.name === "learn-mcp", `${server?.name} ${server?.version}`);

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  check("tools/list returns greet and get_time", names.join(",") === "get_time,greet", names.join(", "));

  const greetTool = tools.find((t) => t.name === "greet");
  const timeTool = tools.find((t) => t.name === "get_time");
  check(
    "greet has a description and requires name (string)",
    Boolean(greetTool?.description) &&
      greetTool?.inputSchema?.properties?.name?.type === "string" &&
      (greetTool?.inputSchema?.required ?? []).includes("name"),
    JSON.stringify(greetTool?.inputSchema?.required),
  );
  check(
    "get_time has a description and an optional timezone (string)",
    Boolean(timeTool?.description) &&
      timeTool?.inputSchema?.properties?.timezone?.type === "string" &&
      !(timeTool?.inputSchema?.required ?? []).includes("timezone"),
    JSON.stringify(timeTool?.inputSchema?.required ?? []),
  );

  const greet = await client.callTool({ name: "greet", arguments: { name: "Ayesha" } });
  check(
    "greet returns a greeting with the name",
    !greet.isError && textOf(greet)?.includes("Ayesha") && greet.structuredContent?.greeting === textOf(greet),
    JSON.stringify(textOf(greet)),
  );

  // Missing or empty name must be rejected, either as a tool error result or a protocol error.
  for (const [label, args] of [["missing", {}], ["empty", { name: "  " }]]) {
    try {
      const bad = await client.callTool({ name: "greet", arguments: args });
      check(`greet rejects ${label} name`, bad.isError === true, `isError=${bad.isError}`);
    } catch (err) {
      check(`greet rejects ${label} name`, true, `protocol error: ${err.message.slice(0, 80)}`);
    }
  }

  const before = Date.now();
  const utc = await client.callTool({ name: "get_time", arguments: {} });
  const utcIso = Date.parse(utc.structuredContent?.iso ?? "");
  check(
    "get_time defaults to UTC and returns the current time",
    !utc.isError && utc.structuredContent?.timezone === "UTC" && Math.abs(utcIso - before) < 60_000,
    textOf(utc),
  );

  const karachi = await client.callTool({ name: "get_time", arguments: { timezone: "Asia/Karachi" } });
  check(
    "get_time uses the given IANA timezone",
    !karachi.isError &&
      karachi.structuredContent?.timezone === "Asia/Karachi" &&
      /GMT\+5|PKT/.test(karachi.structuredContent?.local ?? ""),
    textOf(karachi),
  );

  try {
    const bad = await client.callTool({ name: "get_time", arguments: { timezone: "Mars/Olympus" } });
    check("get_time rejects an unknown timezone", bad.isError === true, textOf(bad));
  } catch (err) {
    check("get_time rejects an unknown timezone", true, `protocol error: ${err.message.slice(0, 80)}`);
  }
} finally {
  await client.close();
}

// Concurrent requests on separate clients must not see each other's data:
// each client greets its own name and must get its own name back.
const people = ["Ali", "Sara", "Bilal", "Hina", "Usman"];
const greetings = await Promise.all(
  people.map(async (name) => {
    const c = await connect();
    try {
      return textOf(await c.callTool({ name: "greet", arguments: { name } }));
    } finally {
      await c.close();
    }
  }),
);
check(
  "5 concurrent clients each get their own name",
  greetings.every((text, i) => text?.includes(people[i]) && people.every((p, j) => j === i || !text.includes(p))),
  greetings.join(" | "),
);

// HTTP-level behaviour of the Worker outside the MCP protocol.
const notFound = await fetch(new URL("/nope", url));
check("other paths return 404", notFound.status === 404, `status ${notFound.status}`);

const get = await fetch(url, { headers: { accept: "text/event-stream" } });
check("GET /mcp is not served (405)", get.status === 405, `status ${get.status}`);

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
