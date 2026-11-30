import type { SubscriptionSummary } from "@zenith/shared";
import { describe, expect, it } from "vitest";
import type { ApiError } from "../../lib/api-client";
import { INITIAL_STATE, transition, type Event, type State, type Status } from "./machine";
import { ACCEPTED, ATTEMPT, DISCOUNT, DISCOUNTED, OFFERS, PAUSE, SUBSCRIPTION } from "./test-data";

const NETWORK: ApiError = { kind: "network" };
const BUSY: ApiError = { kind: "http", status: 409, retryAfterSec: 1 };
const CONFLICT: ApiError = { kind: "http", status: 409, retryAfterSec: null };
const BAD_REQUEST: ApiError = { kind: "http", status: 400, retryAfterSec: null };

const CANCELED: SubscriptionSummary = {
  ...SUBSCRIPTION,
  status: "canceled",
  canceled_at: "2029-12-31T10:05:00.000Z",
  next_charge_cents: null,
};

const run = (state: State, ...events: Event[]): State => events.reduce(transition, state);

const idle: State = { status: "idle", subscription: SUBSCRIPTION, failure: null };
const offers: State = {
  status: "offers",
  subscription: SUBSCRIPTION,
  attempt: ATTEMPT,
  offers: OFFERS,
  failure: null,
};
const review: State = { ...offers, status: "review" };

const accept = (offerId: string, n: number): Event => ({
  type: "ACCEPT",
  offerId,
  requestId: `accept-${n}`,
  freshKey: `key-${n}`,
});

function expectStatus<S extends Status>(state: State, status: S): Extract<State, { status: S }> {
  expect(state.status).toBe(status);
  return state as Extract<State, { status: S }>;
}

describe("loading", () => {
  it("shows an active subscription, and a canceled one as canceled without opening the flow", () => {
    const loaded = run(INITIAL_STATE, {
      type: "LOAD_SUCCEEDED",
      requestId: "initial-load",
      subscription: SUBSCRIPTION,
    });
    expect(loaded).toEqual(idle);
    const canceled = run(INITIAL_STATE, {
      type: "LOAD_SUCCEEDED",
      requestId: "initial-load",
      subscription: CANCELED,
    });
    expect(expectStatus(canceled, "canceled").attempt).toBeNull();
  });

  it("ignores the answer to another request: the same object comes back", () => {
    const event: Event = { type: "LOAD_SUCCEEDED", requestId: "old", subscription: SUBSCRIPTION };
    expect(transition(INITIAL_STATE, event)).toBe(INITIAL_STATE);
  });
});

describe("start", () => {
  it("opens the offers, or goes straight to the confirmation when there are none", () => {
    const starting = run(idle, { type: "START", requestId: "s1" });
    const withOffers = run(starting, {
      type: "START_SUCCEEDED",
      requestId: "s1",
      attempt: ATTEMPT,
      offers: OFFERS,
    });
    expect(withOffers).toEqual(offers);
    const none = run(starting, {
      type: "START_SUCCEEDED",
      requestId: "s1",
      attempt: ATTEMPT,
      offers: [],
    });
    expect(none.status).toBe("review");
    expect(transition(none, { type: "BACK" })).toBe(none); // no offers to go back to
  });

  it("retries a start that failed on the network, and gives up on a final error", () => {
    const starting = run(idle, { type: "START", requestId: "s1" });
    const failed = expectStatus(
      run(starting, { type: "START_FAILED", requestId: "s1", error: NETWORK }),
      "idle",
    );
    expect(failed.failure?.retry).toEqual({ kind: "start" });
    expect(run(failed, { type: "RETRY", requestId: "s2" })).toMatchObject({
      status: "starting",
      requestId: "s2",
    });
    const final = expectStatus(
      run(starting, { type: "START_FAILED", requestId: "s1", error: BAD_REQUEST }),
      "idle",
    );
    expect(final.failure?.retry).toBeNull();
  });
});

describe("accept: optimistic, rolled back on failure", () => {
  it("rolls back to the same server snapshot, and a retry reuses the key", () => {
    const accepting = expectStatus(run(offers, accept(DISCOUNT.id, 1)), "accepting");
    expect(accepting).toMatchObject({
      offer: DISCOUNT,
      idempotencyKey: "key-1",
      requestId: "accept-1",
    });

    const rolledBack = expectStatus(
      run(accepting, { type: "ACCEPT_FAILED", requestId: "accept-1", error: NETWORK }),
      "offers",
    );
    expect(rolledBack.subscription).toBe(SUBSCRIPTION); // the very object the server sent
    expect(rolledBack.failure?.retry).toEqual({
      kind: "accept",
      offer: DISCOUNT,
      idempotencyKey: "key-1",
    });

    // "Try again" and a second click on the same offer are the same intent: the same key.
    expect(run(rolledBack, { type: "RETRY", requestId: "r" })).toMatchObject({
      idempotencyKey: "key-1",
    });
    expect(run(rolledBack, accept(DISCOUNT.id, 2))).toMatchObject({ idempotencyKey: "key-1" });
    // Another offer is another intent: a new key.
    expect(run(rolledBack, accept(PAUSE.id, 3))).toMatchObject({
      offer: PAUSE,
      idempotencyKey: "key-3",
    });
  });

  it("shows the server's state once it confirms", () => {
    const saved = run(offers, accept(DISCOUNT.id, 1), {
      type: "ACCEPT_SUCCEEDED",
      requestId: "accept-1",
      attempt: ACCEPTED,
      subscription: DISCOUNTED,
    });
    expect(saved).toEqual({
      status: "saved",
      subscription: DISCOUNTED,
      attempt: ACCEPTED,
      offer: DISCOUNT,
    });
  });

  it("retries the same request while the server is busy, and re-reads the server on a conflict", () => {
    const accepting = run(offers, accept(DISCOUNT.id, 1));
    const busy = expectStatus(
      run(accepting, { type: "ACCEPT_FAILED", requestId: "accept-1", error: BUSY }),
      "offers",
    );
    expect(busy.failure?.retry).toMatchObject({ kind: "accept", idempotencyKey: "key-1" });

    for (const error of [
      CONFLICT,
      { kind: "http", status: 422, retryAfterSec: null },
      { kind: "invalid_response", detail: "x" },
    ] satisfies ApiError[]) {
      const stale = expectStatus(
        run(accepting, { type: "ACCEPT_FAILED", requestId: "accept-1", error }),
        "offers",
      );
      expect(stale.failure?.retry).toEqual({ kind: "load" });
      // Refresh re-reads the server and keeps showing the last confirmed state meanwhile.
      expect(run(stale, { type: "RETRY", requestId: "reload" })).toEqual({
        status: "loading",
        requestId: "reload",
        subscription: SUBSCRIPTION,
      });
    }
    const final = expectStatus(
      run(accepting, { type: "ACCEPT_FAILED", requestId: "accept-1", error: BAD_REQUEST }),
      "offers",
    );
    expect(final.failure?.retry).toBeNull();
  });

  it("ignores everything but its own answer while the request is in flight", () => {
    const accepting = run(offers, accept(DISCOUNT.id, 1));
    for (const event of [
      accept(PAUSE.id, 2),
      { type: "DECLINE_OFFERS" },
      { type: "KEEP_SUBSCRIPTION", requestId: "k" },
      { type: "RETRY", requestId: "r" },
      { type: "ACCEPT_SUCCEEDED", requestId: "stale", attempt: ACCEPTED, subscription: DISCOUNTED },
      { type: "ACCEPT_FAILED", requestId: "stale", error: NETWORK },
    ] satisfies Event[]) {
      expect(transition(accepting, event)).toBe(accepting);
    }
  });

  it("refuses an offer that was not shown", () => {
    expect(transition(offers, accept("not-shown", 1))).toBe(offers);
  });
});

describe("confirm", () => {
  const reason = { code: "too_expensive", text: "too pricey" } as const;
  const confirm = (n: number, text: string = reason.text): Event => ({
    type: "CONFIRM",
    reason: { ...reason, text },
    requestId: `c${n}`,
    freshKey: `ckey-${n}`,
  });

  it("reuses the key for the same reason after a failure, and takes a new one for another reason", () => {
    const failed = run(review, confirm(1), {
      type: "CONFIRM_FAILED",
      requestId: "c1",
      error: NETWORK,
    });
    expect(failed.status).toBe("review");
    expect(run(failed, confirm(2, " too pricey "))).toMatchObject({ idempotencyKey: "ckey-1" });
    expect(run(failed, confirm(3, "no longer needed"))).toMatchObject({ idempotencyKey: "ckey-3" });
  });

  it("shows the cancellation only after the server confirms it", () => {
    const confirming = run(review, confirm(1));
    expect(confirming.status).toBe("confirming");
    const canceled = run(confirming, {
      type: "CONFIRM_SUCCEEDED",
      requestId: "c1",
      attempt: { ...ATTEMPT, status: "canceled" },
      subscription: CANCELED,
    });
    expect(canceled.status).toBe("canceled");
  });
});

describe("Keep my subscription", () => {
  it("re-reads the server, still showing the last confirmed state meanwhile", () => {
    for (const from of [offers, review]) {
      expect(run(from, { type: "KEEP_SUBSCRIPTION", requestId: "k" })).toEqual({
        status: "loading",
        requestId: "k",
        subscription: SUBSCRIPTION,
      });
    }
  });

  it("after a confirm with an unknown outcome, shows what the server did, not the old state", () => {
    const unknown = run(
      review,
      { type: "CONFIRM", reason: { code: null, text: "" }, requestId: "c1", freshKey: "ck" },
      { type: "CONFIRM_FAILED", requestId: "c1", error: NETWORK },
      { type: "DISMISS_ERROR" },
    );
    const reloading = run(unknown, { type: "KEEP_SUBSCRIPTION", requestId: "k" });
    expect(reloading.status).toBe("loading");
    // The cancellation did commit on the server: the page now says so, instead of "Active".
    expect(
      run(reloading, { type: "LOAD_SUCCEEDED", requestId: "k", subscription: CANCELED }),
    ).toEqual({ status: "canceled", subscription: CANCELED, attempt: null });
  });
});

// Every event in every state. The machine either keeps the very same object, or moves to a status that
// the transition table at the top of machine.ts allows; only DISMISS_ERROR may change a state and keep
// its status. The table is exact: every arrow in it is taken. And an answer to an older request (another
// requestId) changes nothing, in any state.
describe("transition graph", () => {
  const ALLOWED: Record<Status, readonly Status[]> = {
    loading: ["idle", "canceled", "load_failed"],
    load_failed: ["loading"],
    idle: ["starting", "loading"],
    starting: ["offers", "review", "idle"],
    offers: ["accepting", "review", "loading"],
    accepting: ["saved", "offers"],
    review: ["confirming", "offers", "loading"],
    confirming: ["canceled", "review"],
    saved: [],
    canceled: [],
  };

  const reload = { error: NETWORK, action: "load", retry: { kind: "load" } } as const;
  const STATES: readonly State[] = [
    { status: "loading", requestId: "r", subscription: SUBSCRIPTION },
    { status: "load_failed", subscription: null, failure: reload },
    { ...idle, failure: { error: NETWORK, action: "start", retry: { kind: "start" } } },
    { ...idle, failure: reload },
    { status: "starting", subscription: SUBSCRIPTION, requestId: "r" },
    { ...offers, failure: reload },
    {
      ...offers,
      failure: {
        error: NETWORK,
        action: "accept",
        retry: { kind: "accept", offer: DISCOUNT, idempotencyKey: "k" },
      },
    },
    { ...offers, status: "accepting", offer: DISCOUNT, idempotencyKey: "k", requestId: "r" },
    { status: "saved", subscription: DISCOUNTED, attempt: ACCEPTED, offer: DISCOUNT },
    { ...review, failure: reload },
    {
      ...review,
      failure: {
        error: NETWORK,
        action: "confirm",
        retry: { kind: "confirm", reason: { code: null, text: "" }, idempotencyKey: "k" },
      },
    },
    {
      ...offers,
      status: "confirming",
      reason: { code: null, text: "" },
      idempotencyKey: "k",
      requestId: "r",
    },
    { status: "canceled", subscription: CANCELED, attempt: ATTEMPT },
    { status: "canceled", subscription: CANCELED, attempt: null },
  ];

  // One event of each type; the mapped type turns a forgotten event type into a compile error.
  const EVENTS: { readonly [K in Event["type"]]: Extract<Event, { type: K }> } = {
    LOAD_SUCCEEDED: { type: "LOAD_SUCCEEDED", requestId: "r", subscription: SUBSCRIPTION },
    LOAD_FAILED: { type: "LOAD_FAILED", requestId: "r", error: NETWORK },
    START: { type: "START", requestId: "n" },
    START_SUCCEEDED: { type: "START_SUCCEEDED", requestId: "r", attempt: ATTEMPT, offers: OFFERS },
    START_FAILED: { type: "START_FAILED", requestId: "r", error: NETWORK },
    ACCEPT: { type: "ACCEPT", offerId: DISCOUNT.id, requestId: "n", freshKey: "f" },
    ACCEPT_SUCCEEDED: {
      type: "ACCEPT_SUCCEEDED",
      requestId: "r",
      attempt: ACCEPTED,
      subscription: DISCOUNTED,
    },
    ACCEPT_FAILED: { type: "ACCEPT_FAILED", requestId: "r", error: NETWORK },
    DECLINE_OFFERS: { type: "DECLINE_OFFERS" },
    BACK: { type: "BACK" },
    KEEP_SUBSCRIPTION: { type: "KEEP_SUBSCRIPTION", requestId: "n" },
    CONFIRM: { type: "CONFIRM", reason: { code: null, text: "" }, requestId: "n", freshKey: "f" },
    CONFIRM_SUCCEEDED: {
      type: "CONFIRM_SUCCEEDED",
      requestId: "r",
      attempt: ATTEMPT,
      subscription: CANCELED,
    },
    CONFIRM_FAILED: { type: "CONFIRM_FAILED", requestId: "r", error: NETWORK },
    RETRY: { type: "RETRY", requestId: "n" },
    DISMISS_ERROR: { type: "DISMISS_ERROR" },
  };
  const ALL_EVENTS: readonly Event[] = [
    ...Object.values(EVENTS),
    // Two more answers that take other arrows: an already canceled subscription, no offers.
    { type: "LOAD_SUCCEEDED", requestId: "r", subscription: CANCELED },
    { type: "START_SUCCEEDED", requestId: "r", attempt: ATTEMPT, offers: [] },
  ];
  const ANSWERS = [
    EVENTS.LOAD_SUCCEEDED,
    EVENTS.LOAD_FAILED,
    EVENTS.START_SUCCEEDED,
    EVENTS.START_FAILED,
    EVENTS.ACCEPT_SUCCEEDED,
    EVENTS.ACCEPT_FAILED,
    EVENTS.CONFIRM_SUCCEEDED,
    EVENTS.CONFIRM_FAILED,
  ];
  const cases = STATES.map((state) => [state.status, state] as const);

  it("covers every status", () => {
    expect(new Set(STATES.map((s) => s.status)).size).toBe(Object.keys(ALLOWED).length);
  });

  it.each(cases)("%s: every event keeps the state or follows an allowed arrow", (_s, state) => {
    for (const event of ALL_EVENTS) {
      const next = transition(state, event);
      if (next === state) continue;
      if (next.status === state.status) expect(event.type).toBe("DISMISS_ERROR");
      else expect(ALLOWED[state.status]).toContain(next.status);
    }
  });

  it.each(cases)("%s: an answer to an older request changes nothing", (_s, state) => {
    for (const answer of ANSWERS) {
      expect(transition(state, { ...answer, requestId: "older" })).toBe(state);
    }
  });

  it("takes every arrow of the table", () => {
    const taken = new Set<string>();
    for (const state of STATES) {
      for (const event of ALL_EVENTS) {
        const next = transition(state, event);
        if (next.status !== state.status) taken.add(`${state.status} -> ${next.status}`);
      }
    }
    const arrows = Object.entries(ALLOWED).flatMap(([from, to]) =>
      to.map((s) => `${from} -> ${s}`),
    );
    expect([...taken].sort()).toEqual(arrows.sort());
  });
});
