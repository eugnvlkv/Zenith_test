import { describe, expect, it } from "vitest";
import type { Result } from "../../lib/api-client";
import type { CancellationApi } from "./api";
import { ACCEPTED, ATTEMPT, DISCOUNT, DISCOUNTED, OFFERS, SUBSCRIPTION } from "./test-data";
import { runRequest } from "./use-cancellation-flow";

// A newer API may add fields this page does not know yet, and the tolerant reader lets them through.
// Even fields called `type` or `requestId` must not change the event built from the answer.
const extra = { type: "attempt_state", requestId: "from-the-server" };
const ok = <T>(value: T): Promise<Result<T>> => Promise.resolve({ ok: true, value });

const api: CancellationApi = {
  current: () => ok({ subscription: SUBSCRIPTION, ...extra }),
  start: () => ok({ attempt: ATTEMPT, offers: [...OFFERS], ...extra }),
  accept: () => ok({ attempt: ACCEPTED, subscription: DISCOUNTED, ...extra }),
  confirm: () => ok({ attempt: ACCEPTED, subscription: DISCOUNTED, ...extra }),
};

const signal = new AbortController().signal;
const flow = { subscription: SUBSCRIPTION, attempt: ATTEMPT, offers: OFFERS };
const accepting = {
  ...flow,
  status: "accepting",
  offer: DISCOUNT,
  idempotencyKey: "k",
  requestId: "3",
} as const;

describe("runRequest", () => {
  it("builds each answer from named fields, whatever else a newer API sends", async () => {
    expect(
      await runRequest({ status: "loading", requestId: "1", subscription: null }, api, signal),
    ).toEqual({ type: "LOAD_SUCCEEDED", requestId: "1", subscription: SUBSCRIPTION });
    expect(
      await runRequest(
        { status: "starting", requestId: "2", subscription: SUBSCRIPTION },
        api,
        signal,
      ),
    ).toEqual({ type: "START_SUCCEEDED", requestId: "2", attempt: ATTEMPT, offers: OFFERS });
    expect(await runRequest(accepting, api, signal)).toEqual({
      type: "ACCEPT_SUCCEEDED",
      requestId: "3",
      attempt: ACCEPTED,
      subscription: DISCOUNTED,
    });
    expect(
      await runRequest(
        {
          ...flow,
          status: "confirming",
          reason: { code: null, text: "" },
          idempotencyKey: "k",
          requestId: "4",
        },
        api,
        signal,
      ),
    ).toEqual({
      type: "CONFIRM_SUCCEEDED",
      requestId: "4",
      attempt: ACCEPTED,
      subscription: DISCOUNTED,
    });
  });

  it("turns a failed call into the failure event of the same request", async () => {
    const failing: CancellationApi = {
      ...api,
      accept: () => Promise.resolve({ ok: false, error: { kind: "timeout" } }),
    };
    expect(await runRequest(accepting, failing, signal)).toEqual({
      type: "ACCEPT_FAILED",
      requestId: "3",
      error: { kind: "timeout" },
    });
  });
});
