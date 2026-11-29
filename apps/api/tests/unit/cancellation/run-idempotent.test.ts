import { describe, expect, it, vi } from "vitest";
import {
  parseIdempotencyKey,
  type StoredResponse,
} from "../../../src/domain/cancellation/idempotency";
import { AppError } from "../../../src/http/errors";
import { runIdempotent, type KeyStore } from "../../../src/services/idempotent";

const parsed = parseIdempotencyKey("3f0c6a4e-8a5b-4c1e-9d2f-0b7a6c5d4e3f");
if (!parsed.ok) throw new Error("test key must parse");
const KEY = parsed.key;

/** An in-memory key store that records the order of calls. */
function memoryStore() {
  const rows = new Map<string, { fingerprint: string; response: StoredResponse }>();
  const calls: string[] = [];
  const store: KeyStore = {
    lock: () => {
      calls.push("lock");
      return Promise.resolve();
    },
    find: (key) => {
      calls.push("find");
      return Promise.resolve(rows.get(key));
    },
    insert: (key, fingerprint, response) => {
      calls.push("insert");
      rows.set(key, { fingerprint, response });
      return Promise.resolve(response);
    },
  };
  return { store, rows, calls };
}

const ok = (body: unknown): StoredResponse => ({ status: 200, body });

describe("runIdempotent", () => {
  it("runs a new key once, under the lock, and stores its response", async () => {
    const { store, rows, calls } = memoryStore();
    const execute = vi.fn(() => Promise.resolve(ok({ applied: true })));
    const result = await runIdempotent(store, { key: KEY, fingerprint: "fp" }, execute);
    expect(result).toEqual({ status: 200, body: { applied: true }, replayed: false });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["lock", "find", "insert"]); // the lookup happens after the lock
    expect(rows.get(KEY)).toEqual({ fingerprint: "fp", response: ok({ applied: true }) });
  });

  it("replays a stored response without running anything", async () => {
    const { store } = memoryStore();
    await runIdempotent(store, { key: KEY, fingerprint: "fp" }, () => Promise.resolve(ok("first")));
    const execute = vi.fn(() => Promise.resolve(ok("second")));
    const result = await runIdempotent(store, { key: KEY, fingerprint: "fp" }, execute);
    expect(result).toEqual({ status: 200, body: "first", replayed: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses the key for another request with a 422, without running it", async () => {
    const { store } = memoryStore();
    await runIdempotent(store, { key: KEY, fingerprint: "fp" }, () => Promise.resolve(ok("first")));
    const execute = vi.fn(() => Promise.resolve(ok("other")));
    await expect(
      runIdempotent(store, { key: KEY, fingerprint: "another" }, execute),
    ).rejects.toMatchObject({ status: 422, code: "idempotency-key-reused" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("stores nothing when the command fails, so a retry runs again", async () => {
    const { store, rows } = memoryStore();
    const failure = new AppError({ status: 409, code: "attempt-expired", title: "Conflict" });
    await expect(
      runIdempotent(store, { key: KEY, fingerprint: "fp" }, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(rows.size).toBe(0);
    const retry = await runIdempotent(store, { key: KEY, fingerprint: "fp" }, () =>
      Promise.resolve(ok("now it works")),
    );
    expect(retry).toEqual({ status: 200, body: "now it works", replayed: false });
  });
});
