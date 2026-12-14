import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  BODY_MAX,
  LIST_LIMIT_DEFAULT,
  LIST_LIMIT_MAX,
  NOTE_ID_PATTERN,
  TITLE_MAX,
  createNote,
  deleteNote,
  getNote,
  listNotes,
} from "../notes.js";
import { type Principal, SCOPE_READ, SCOPE_WRITE, missingScope, securitySchemes } from "../principal.js";

// ---- Shared schemas -------------------------------------------------------

const noteId = z
  .string()
  .regex(NOTE_ID_PATTERN, "id must be a note id as returned by list_notes or create_note")
  .describe('Note id as returned by list_notes or create_note, e.g. "2g7k0z9qa1c-3f9a1b2c"');

const noteSummary = z.object({
  id: z.string().describe("Note id, for get_note and delete_note"),
  title: z.string().describe("Note title"),
  createdAt: z.string().describe("When the note was created, ISO 8601 UTC"),
});

const note = noteSummary.extend({
  body: z.string().describe("Full text of the note"),
});

/** Tool error result with a hint that points the model to its next step. */
function notFound(id: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `No note with id "${id}". Call list_notes to see the ids of existing notes.`,
      },
    ],
  };
}

const asText = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value, null, 2) }];

/**
 * Registers every tool on the given server, for one signed-in user.
 * Called once per request on a freshly built McpServer: keep this free of
 * module-level mutable state. All note data is in KV (see ../notes.ts), under
 * the user's own prefix, so each tool only ever sees that user's notes.
 */
export function registerTools(server: McpServer, principal: Principal): void {
  const { userId } = principal;

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Lists saved notes, newest first, showing each note's id, title and creation time. " +
        "Use it to browse notes or to find the id of a note before calling get_note or delete_note. " +
        "Does not return note bodies: call get_note for the full text. Returns at most `limit` notes; " +
        "if nextCursor is not null, call again with that cursor for the next page. " +
        "A note created or deleted in the last minute may not be reflected yet.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIST_LIMIT_MAX)
          .default(LIST_LIMIT_DEFAULT)
          .describe(`How many notes to return, 1 to ${LIST_LIMIT_MAX}. Defaults to ${LIST_LIMIT_DEFAULT}.`),
        cursor: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe("nextCursor from a previous list_notes call, to get the next page. Omit for the first page."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummary).describe("Notes on this page, newest first"),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass as cursor to get the next page; null when there are no more notes"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: securitySchemes(SCOPE_READ),
    },
    async ({ limit, cursor }) => {
      const denied = missingScope(principal, SCOPE_READ);
      if (denied) return denied;
      const output = await listNotes(userId, limit, cursor);
      return { content: asText(output), structuredContent: output };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Returns one note in full (id, title, body, creation time) by its id. " +
        "Use it when you need a note's text. If you don't know the id, call list_notes first; " +
        "this tool does not search by title or content.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: note,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: securitySchemes(SCOPE_READ),
    },
    async ({ id }) => {
      const denied = missingScope(principal, SCOPE_READ);
      if (denied) return denied;
      const found = await getNote(userId, id);
      if (!found) return notFound(id);
      return { content: asText(found), structuredContent: found };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Saves a new note with a title and a body and returns its id. " +
        "Use it when the user asks to write down, save or remember something. " +
        "Every call creates a separate note, even with the same title; it does not edit existing notes.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1, "title must not be empty")
          .max(TITLE_MAX, `title must be at most ${TITLE_MAX} characters`)
          .describe(`Short title for the note, 1 to ${TITLE_MAX} characters, e.g. "Groceries"`),
        body: z
          .string()
          .trim()
          .min(1, "body must not be empty")
          .max(BODY_MAX, `body must be at most ${BODY_MAX} characters`)
          .describe(`Text of the note, 1 to ${BODY_MAX} characters. Plain text or Markdown.`),
      }),
      outputSchema: noteSummary,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: securitySchemes(SCOPE_WRITE),
    },
    async ({ title, body }) => {
      const denied = missingScope(principal, SCOPE_WRITE);
      if (denied) return denied;
      const created = await createNote(userId, title, body);
      const output = { id: created.id, title: created.title, createdAt: created.createdAt };
      return {
        content: [{ type: "text", text: `Created note ${output.id}: "${output.title}"` }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently deletes one note by its id. This cannot be undone. " +
        "Use it only when the user asks to delete or remove a specific note; " +
        "call list_notes first if you don't know the id. Deletes exactly one note, never several.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: noteSummary.describe("The note that was deleted"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      _meta: securitySchemes(SCOPE_WRITE),
    },
    async ({ id }) => {
      const denied = missingScope(principal, SCOPE_WRITE);
      if (denied) return denied;
      const deleted = await deleteNote(userId, id);
      if (!deleted) return notFound(id);
      const output = { id: deleted.id, title: deleted.title, createdAt: deleted.createdAt };
      return {
        content: [{ type: "text", text: `Deleted note ${output.id}: "${output.title}"` }],
        structuredContent: output,
      };
    },
  );
}
