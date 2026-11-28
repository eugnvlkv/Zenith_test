import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "../../src/http/cursor";
import { AppError } from "../../src/http/errors";

const position = {
  createdAt: "2026-01-01T00:00:00.000102Z",
  id: "4f9a1c2e-1b2c-4d3e-8f40-0a1b2c3d4e5f",
};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function rejection(cursor: string): AppError {
  try {
    decodeCursor(cursor);
  } catch (err) {
    if (err instanceof AppError) return err;
  }
  throw new Error("expected an AppError");
}

describe("cursor", () => {
  it("round-trips a position and keeps microseconds", () => {
    expect(decodeCursor(encodeCursor(position))).toEqual(position);
  });

  it("is opaque base64url", () => {
    expect(encodeCursor(position)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it.each([
    ["not base64 JSON", "not-a-cursor"],
    ["a millisecond timestamp", encode({ t: "2026-01-01T00:00:00.000Z", i: position.id })],
    ["an id that is not a UUID", encode({ t: position.createdAt, i: "1; DROP TABLE orders" })],
    ["an extra field", encode({ t: position.createdAt, i: position.id, merchant_id: position.id })],
  ])("rejects %s with 400 invalid-cursor", (_name, cursor) => {
    const err = rejection(cursor);
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid-cursor");
  });
});
