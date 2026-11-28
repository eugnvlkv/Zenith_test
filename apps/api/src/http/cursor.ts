import * as z from "zod";
import { problems } from "./errors";

/** Where the previous page ended, in the sort order `created_at DESC, id DESC`. */
export interface KeysetPosition {
  /** ISO-8601 UTC with microseconds, formatted by SQL: a JS Date would cut it to milliseconds. */
  createdAt: string;
  id: string;
}

const CursorPayload = z.strictObject({
  t: z.iso.datetime({ precision: 6 }),
  i: z.guid(),
});

/** The cursor is opaque to clients: base64url of a small JSON object. */
export function encodeCursor(position: KeysetPosition): string {
  return Buffer.from(JSON.stringify({ t: position.createdAt, i: position.id })).toString(
    "base64url",
  );
}

/** Anything that is not a cursor we issued is a 400, never an error deeper in SQL. */
export function decodeCursor(cursor: string): KeysetPosition {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw problems.badRequest("invalid-cursor");
  }
  const parsed = CursorPayload.safeParse(payload);
  if (!parsed.success) throw problems.badRequest("invalid-cursor");
  return { createdAt: parsed.data.t, id: parsed.data.i };
}
