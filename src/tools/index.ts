import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/** Timezone used by get_time when the caller does not give one. */
const DEFAULT_TIMEZONE = "UTC";

/** True if the runtime recognises `timeZone` as an IANA timezone name. */
function isValidTimezone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Registers every tool on the given server.
 * Called once per request on a freshly built McpServer — keep this free of
 * module-level mutable state.
 */
export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet",
      description:
        "Returns a friendly greeting for the given person. Use it to say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "name must not be empty")
          .describe("Name of the person to greet, e.g. \"Ayesha\""),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Nice to meet you. 👋` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        "Returns the current date and time in an IANA timezone (e.g. \"Asia/Karachi\", " +
        "\"America/New_York\"). If no timezone is given, UTC is used.",
      inputSchema: z.object({
        timezone: z
          .string()
          .optional()
          .describe(
            "IANA timezone name, e.g. \"Asia/Karachi\" or \"Europe/London\". Defaults to \"UTC\".",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The IANA timezone the time is given in"),
        iso: z.string().describe("The current instant as an ISO 8601 UTC timestamp"),
        local: z.string().describe("The current date and time, formatted for the timezone"),
      }),
      // Not idempotent: the answer changes every time it is called.
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const timeZone = timezone?.trim() || DEFAULT_TIMEZONE;
      if (!isValidTimezone(timeZone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${timeZone}". Use an IANA name such as "Asia/Karachi" or "UTC".`,
            },
          ],
        };
      }

      const now = new Date();
      const local = new Intl.DateTimeFormat("en-US", {
        timeZone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const output = { timezone: timeZone, iso: now.toISOString(), local };
      return {
        content: [{ type: "text", text: `${local} (${timeZone})` }],
        structuredContent: output,
      };
    },
  );
}
