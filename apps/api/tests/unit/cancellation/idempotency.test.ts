import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  decideIdempotency,
  parseIdempotencyKey,
  requestFingerprint,
} from "../../../src/domain/cancellation/idempotency";

const KEY = "3f0c6a4e-8a5b-4c1e-9d2f-0b7a6c5d4e3f";
const stored = { fingerprint: "fp-1", response: { status: 200, body: { ok: true } } };

describe("decideIdempotency", () => {
  it("executes a new key", () => {
    expect(decideIdempotency(undefined, "fp-1")).toEqual({ kind: "execute" });
  });
  it("replays the stored response for the same request", () => {
    expect(decideIdempotency(stored, "fp-1")).toEqual({
      kind: "replay",
      response: stored.response,
    });
  });
  it("refuses the same key for another request", () => {
    expect(decideIdempotency(stored, "fp-2")).toEqual({ kind: "mismatch" });
  });
});

describe("canonicalJson", () => {
  it("sorts keys at every level, drops undefined members and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: undefined } })).toBe('{"a":{"d":[2,1]},"b":1}');
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
});

describe("requestFingerprint", () => {
  const base = {
    method: "POST",
    route: "/v1/cancellations/:attempt_id/accept",
    resourceId: "attempt-1",
    body: { offer_id: "x", note: "y" },
  };

  it("ignores key order in the body", () => {
    expect(requestFingerprint({ ...base, body: { note: "y", offer_id: "x" } })).toBe(
      requestFingerprint(base),
    );
  });

  it.each([
    ["method", { method: "PUT" }],
    ["route", { route: "/v1/cancellations/:attempt_id/confirm" }],
    ["resource", { resourceId: "attempt-2" }],
    ["body", { body: { offer_id: "z", note: "y" } }],
  ])("changes with the %s", (_name, change) => {
    expect(requestFingerprint({ ...base, ...change })).not.toBe(requestFingerprint(base));
  });
});

describe("parseIdempotencyKey", () => {
  it.each([
    [undefined, { ok: false, reason: "missing" }],
    ["   ", { ok: false, reason: "missing" }],
    ["abc", { ok: false, reason: "invalid" }],
    [KEY, { ok: true, key: KEY }],
    [` "${KEY}" `, { ok: true, key: KEY }], // a quoted structured-field string
    [KEY.toUpperCase(), { ok: true, key: KEY }], // one key, whatever the case
  ])("%j -> %j", (raw, expected) => {
    expect(parseIdempotencyKey(raw)).toEqual(expected);
  });
});
