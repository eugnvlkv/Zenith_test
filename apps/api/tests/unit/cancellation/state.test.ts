import { describe, expect, it } from "vitest";
import {
  effectiveStatus,
  planStart,
  transition,
  type AttemptCommand,
  type AttemptState,
  type Transition,
} from "../../../src/domain/cancellation/state";

const NOW = new Date("2026-03-15T12:00:00.000Z");
const LATER = new Date(NOW.getTime() + 60_000);
const EARLIER = new Date(NOW.getTime() - 60_000);

const attempt = (extra: Partial<AttemptState> = {}): AttemptState => ({
  status: "pending",
  acceptedOfferId: null,
  expiresAt: LATER,
  presentedOfferIds: ["a", "b"],
  ...extra,
});

const accept = (offerId: string): AttemptCommand => ({ type: "accept", offerId });
const confirm: AttemptCommand = { type: "confirm" };

describe("transition", () => {
  it.each<[string, AttemptState, AttemptCommand, Transition]>([
    [
      "pending: accept a shown offer",
      attempt(),
      accept("a"),
      { kind: "apply", to: "offer_accepted" },
    ],
    [
      "pending: accept an offer not shown",
      attempt(),
      accept("x"),
      { kind: "reject", error: "offer_not_presented" },
    ],
    ["pending: confirm", attempt(), confirm, { kind: "apply", to: "canceled" }],
    [
      "pending past expiry: accept",
      attempt({ expiresAt: EARLIER }),
      accept("a"),
      { kind: "reject", error: "attempt_expired" },
    ],
    [
      "pending past expiry: confirm",
      attempt({ expiresAt: NOW }),
      confirm,
      { kind: "reject", error: "attempt_expired" },
    ],
    [
      "expired: confirm",
      attempt({ status: "expired" }),
      confirm,
      { kind: "reject", error: "attempt_expired" },
    ],
    [
      "accepted a: accept a again",
      attempt({ status: "offer_accepted", acceptedOfferId: "a" }),
      accept("a"),
      { kind: "noop" },
    ],
    [
      "accepted a: accept b",
      attempt({ status: "offer_accepted", acceptedOfferId: "a" }),
      accept("b"),
      { kind: "reject", error: "invalid_transition" },
    ],
    [
      "accepted a: confirm",
      attempt({ status: "offer_accepted", acceptedOfferId: "a" }),
      confirm,
      { kind: "reject", error: "invalid_transition" },
    ],
    ["canceled: confirm again", attempt({ status: "canceled" }), confirm, { kind: "noop" }],
    [
      "canceled: accept",
      attempt({ status: "canceled" }),
      accept("a"),
      { kind: "reject", error: "invalid_transition" },
    ],
  ])("%s", (_name, state, command, expected) => {
    expect(transition(state, command, NOW)).toEqual(expected);
  });
});

describe("effectiveStatus", () => {
  it("reads a pending attempt as expired from its expiry on, without writing anything", () => {
    expect(effectiveStatus(attempt({ expiresAt: LATER }), NOW)).toBe("pending");
    expect(effectiveStatus(attempt({ expiresAt: NOW }), NOW)).toBe("expired");
  });
});

describe("planStart", () => {
  it("rejects a canceled subscription", () => {
    expect(planStart(null, "canceled", NOW)).toEqual({ kind: "reject" });
  });
  it("creates an attempt when none is open", () => {
    expect(planStart(null, "active", NOW)).toEqual({ kind: "create", expireExisting: false });
  });
  it("reuses the open attempt (a second tab, a retry)", () => {
    expect(planStart(attempt(), "active", NOW)).toEqual({ kind: "reuse" });
  });
  it("replaces a stale attempt", () => {
    expect(planStart(attempt({ expiresAt: EARLIER }), "paused", NOW)).toEqual({
      kind: "create",
      expireExisting: true,
    });
  });
});
