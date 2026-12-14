import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { LIST_LIMIT_MAX, NOTE_ID_PATTERN, type Note, getNote, listNotes } from "../notes.js";
import { type Principal, SCOPE_READ } from "../principal.js";

/** URI template for one note. `{id}` is a note id as returned by list_notes. */
export const NOTE_URI_TEMPLATE = "notes://note/{id}";
export const NOTE_MIME_TYPE = "text/markdown";

export const noteUri = (id: string) => `notes://note/${id}`;

/** A note rendered as markdown: title as a heading, creation time, then the body. */
export function noteToMarkdown(note: Note): string {
  return `# ${note.title}\n\nCreated: ${note.createdAt}\n\n${note.body}\n`;
}

/**
 * Registers the notes resources on the given server, for one signed-in user.
 * Called once per request on a freshly built McpServer, like registerTools.
 * Without the notes:read scope the user's notes are neither listed nor readable.
 */
export function registerResources(server: McpServer, principal: Principal): void {
  const canRead = principal.scopes.has(SCOPE_READ);

  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      // resources/list in SDK 2.4.0 calls this without a cursor and returns one
      // page, so it lists the newest LIST_LIMIT_MAX notes only. Older notes stay
      // readable by URI and through the list_notes tool.
      list: async () => {
        if (!canRead) return { resources: [] };
        const { notes } = await listNotes(principal.userId, LIST_LIMIT_MAX);
        return {
          resources: notes.map((n) => ({
            uri: noteUri(n.id),
            name: n.id,
            title: n.title,
            mimeType: NOTE_MIME_TYPE,
            ...(n.createdAt ? { annotations: { lastModified: n.createdAt } } : {}),
          })),
        };
      },
    }),
    {
      title: "Note",
      description:
        "One saved note as markdown: its title as a heading, its creation time, then its body. " +
        "Lists the newest 100 notes; any note can be read by its URI.",
      mimeType: NOTE_MIME_TYPE,
    },
    async (uri, { id }) => {
      // Validate before touching KV: the template matches any path segment.
      if (typeof id !== "string" || !NOTE_ID_PATTERN.test(id)) {
        throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}: "${id}" is not a note id`);
      }
      if (!canRead) {
        throw new ResourceNotFoundError(uri.href, `Reading notes needs the "${SCOPE_READ}" permission`);
      }
      const note = await getNote(principal.userId, id);
      if (!note) throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}`);
      return { contents: [{ uri: uri.href, mimeType: NOTE_MIME_TYPE, text: noteToMarkdown(note) }] };
    },
  );
}
