import { env } from "cloudflare:workers";

/**
 * Notes live in the NOTES KV namespace, one prefix per user. Every function
 * takes the user id from the verified access token (see ../principal.ts), so a
 * user can only ever reach keys under their own prefix. Nothing is kept in
 * Worker memory.
 *
 * Key:      "user:<userId>:note:<id>"  (each user's notes live under their own prefix)
 * Value:    JSON Note (title, body, createdAt, id)
 * Metadata: NoteSummary (id, title, createdAt), so list_notes can answer from
 *           KV list() alone without reading every value. KV caps metadata at
 *           1024 bytes; the title limit below keeps it well under that.
 *
 * Ids start with an inverted timestamp, so KV's lexicographic key order is
 * newest first. The random suffix keeps ids unique within a millisecond.
 */

export const TITLE_MAX = 120; // ≤ 480 bytes of UTF-8, keeps metadata < 1024 bytes
export const BODY_MAX = 10_000;
export const LIST_LIMIT_MAX = 100;
export const LIST_LIMIT_DEFAULT = 20;

/** Matches ids made by newNoteId(): 11 base-36 chars, "-", 8 hex chars. */
export const NOTE_ID_PATTERN = /^[0-9a-z]{11}-[0-9a-f]{8}$/;

/** Every key of one user starts with this; list() never looks outside it. */
const userPrefix = (userId: string) => `user:${userId}:note:`;
/** Largest timestamp a JS Date can hold; subtracting from it inverts the order. */
const MAX_TIMESTAMP = 8_640_000_000_000_000;

export interface NoteSummary {
  id: string;
  title: string;
  createdAt: string;
}

export interface Note extends NoteSummary {
  body: string;
}

function newNoteId(now: number): string {
  const inverted = (MAX_TIMESTAMP - now).toString(36).padStart(11, "0");
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `${inverted}-${random}`;
}

const keyFor = (userId: string, id: string) => `${userPrefix(userId)}${id}`;

export async function createNote(userId: string, title: string, body: string): Promise<Note> {
  const now = Date.now();
  const note: Note = { id: newNoteId(now), title, body, createdAt: new Date(now).toISOString() };
  const summary: NoteSummary = { id: note.id, title: note.title, createdAt: note.createdAt };
  await env.NOTES.put(keyFor(userId, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

export async function getNote(userId: string, id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(keyFor(userId, id), "json");
}

/** Deletes the note and returns it, or returns null if there was no such note. */
export async function deleteNote(userId: string, id: string): Promise<Note | null> {
  const note = await getNote(userId, id);
  if (!note) return null;
  await env.NOTES.delete(keyFor(userId, id));
  return note;
}

export async function listNotes(
  userId: string,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const prefix = userPrefix(userId);
  const page = await env.NOTES.list<NoteSummary>({ prefix, limit, cursor });
  const notes = page.keys.map(
    (key) =>
      // Every key written by createNote has metadata; fall back to the key for safety.
      key.metadata ?? { id: key.name.slice(prefix.length), title: "(untitled)", createdAt: "" },
  );
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}
