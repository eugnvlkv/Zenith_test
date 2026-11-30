import { CurrentSubscriptionResponse } from "@zenith/shared";
import { describe, expect, it, vi } from "vitest";
import { SUBSCRIPTION } from "../features/cancellation/test-data";
import { createApiClient, isRetryable, needsResync, type ApiError } from "./api-client";

const schema = CurrentSubscriptionResponse;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function client(respond: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const fetch = vi.fn(respond);
  const onUnauthorized = vi.fn();
  let token: string | null = "t1";
  const request = createApiClient({
    getToken: () => token,
    onUnauthorized,
    fetch,
    timeoutMs: 50,
  });
  return { request, fetch, onUnauthorized, setToken: (t: string | null) => (token = t) };
}

describe("createApiClient", () => {
  it("sends the current token, the idempotency key and JSON, and never caches", async () => {
    const { request, fetch, setToken } = client(() =>
      Promise.resolve(json({ subscription: SUBSCRIPTION })),
    );
    setToken("t2"); // read at call time, not when the client was created
    await request("/v1/x", { method: "POST", body: { a: 1 }, idempotencyKey: "k1", schema });
    const init = fetch.mock.calls[0]?.[1];
    expect(init).toMatchObject({
      method: "POST",
      body: '{"a":1}',
      cache: "no-store",
      credentials: "omit",
    });
    expect(init?.headers).toMatchObject({
      authorization: "Bearer t2",
      "idempotency-key": "k1",
      "content-type": "application/json",
    });
  });

  it("returns the parsed body, and accepts fields it does not know yet", async () => {
    const ok = client(() => Promise.resolve(json({ subscription: SUBSCRIPTION })));
    expect(await ok.request("/v1/x", { schema })).toEqual({
      ok: true,
      value: { subscription: SUBSCRIPTION },
    });

    const newer = { subscription: { ...SUBSCRIPTION, loyalty_tier: "gold" }, region: "eu" };
    const tolerant = client(() => Promise.resolve(json(newer)));
    expect(await tolerant.request("/v1/x", { schema })).toMatchObject({ ok: true });
  });

  it("refuses a body that breaks the contract", async () => {
    const broken = { subscription: { ...SUBSCRIPTION, next_charge_cents: "16.00" } };
    const { request } = client(() => Promise.resolve(json(broken)));
    expect(await request("/v1/x", { schema })).toMatchObject({
      ok: false,
      error: { kind: "invalid_response" },
    });
    const notJson = client(() => Promise.resolve(new Response("<html>", { status: 200 })));
    expect(await notJson.request("/v1/x", { schema })).toMatchObject({
      error: { kind: "invalid_response" },
    });
  });

  it("maps HTTP errors with Retry-After, and reports a 401", async () => {
    const busy = client(() => Promise.resolve(json({}, 409, { "retry-after": "1" })));
    expect(await busy.request("/v1/x", { schema })).toEqual({
      ok: false,
      error: { kind: "http", status: 409, retryAfterSec: 1 },
    });
    const expired = client(() => Promise.resolve(json({}, 401)));
    await expired.request("/v1/x", { schema });
    expect(expired.onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("tells a network failure from its own deadline", async () => {
    const offline = client(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await offline.request("/v1/x", { schema })).toEqual({
      ok: false,
      error: { kind: "network" },
    });

    const hanging = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    const slow = client(hanging);
    expect(await slow.request("/v1/x", { schema })).toEqual({
      ok: false,
      error: { kind: "timeout" },
    });

    // The caller cancelled (the page moved on): not a timeout.
    const cancelled = client(hanging);
    const controller = new AbortController();
    const pending = cancelled.request("/v1/x", { schema, signal: controller.signal });
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: { kind: "network" } });
  });
});

describe("error policy", () => {
  const http = (status: number, retryAfterSec: number | null = null): ApiError => ({
    kind: "http",
    status,
    retryAfterSec,
  });

  it.each([
    ["network", { kind: "network" }, true, false],
    ["timeout", { kind: "timeout" }, true, false],
    ["500", http(500), true, false],
    ["503 + Retry-After", http(503, 1), true, false],
    ["429", http(429), true, false],
    ["409 + Retry-After (still in progress)", http(409, 1), true, false],
    ["409 (state conflict)", http(409), false, true],
    ["422", http(422), false, true],
    ["invalid body", { kind: "invalid_response", detail: "" }, false, true],
    ["400", http(400), false, false],
    ["401", http(401), false, false],
    ["404", http(404), false, false],
  ] satisfies [string, ApiError, boolean, boolean][])("%s", (_name, error, retry, resync) => {
    expect(isRetryable(error)).toBe(retry);
    expect(needsResync(error)).toBe(resync);
  });
});
