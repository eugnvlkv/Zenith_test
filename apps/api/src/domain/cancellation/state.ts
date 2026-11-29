import type { SubscriptionStatus } from "./types";

// The state machine of one cancellation attempt:
//
//   pending ──accept(offer shown)──▶ offer_accepted
//      │  └────────confirm─────────▶ canceled
//      └──(expires_at passed)──────▶ expired
//
// A repeated command that is already done is a no-op (200), not an error: a second tab or a lost
// response must not fail. A different decision on a decided attempt is a conflict (409).

export type AttemptStatus = "pending" | "offer_accepted" | "canceled" | "expired";

export interface AttemptState {
  readonly status: AttemptStatus;
  readonly acceptedOfferId: string | null;
  readonly expiresAt: Date | null;
  /** The ids of the offers shown when the attempt started: only those can be accepted. */
  readonly presentedOfferIds: readonly string[];
}

export type AttemptCommand =
  { readonly type: "accept"; readonly offerId: string } | { readonly type: "confirm" };

export type Rejection = "invalid_transition" | "attempt_expired" | "offer_not_presented";

export type Transition =
  | { readonly kind: "apply"; readonly to: "offer_accepted" | "canceled" }
  | { readonly kind: "noop" }
  | { readonly kind: "reject"; readonly error: Rejection };

export type StartPlan =
  | { readonly kind: "reuse" }
  | { readonly kind: "create"; readonly expireExisting: boolean }
  | { readonly kind: "reject" };

/** An open attempt lives 24 hours, as long as its idempotency keys are kept. */
export const ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;

/** A pending attempt past its expiry reads as expired; nothing is written until the next start. */
export function effectiveStatus(attempt: AttemptState, now: Date): AttemptStatus {
  return attempt.status === "pending" && attempt.expiresAt !== null && now >= attempt.expiresAt
    ? "expired"
    : attempt.status;
}

export function transition(attempt: AttemptState, command: AttemptCommand, now: Date): Transition {
  const status = effectiveStatus(attempt, now);
  switch (status) {
    case "pending":
      if (command.type === "confirm") return { kind: "apply", to: "canceled" };
      return attempt.presentedOfferIds.includes(command.offerId)
        ? { kind: "apply", to: "offer_accepted" }
        : { kind: "reject", error: "offer_not_presented" };
    case "expired":
      return { kind: "reject", error: "attempt_expired" };
    case "offer_accepted":
      return command.type === "accept" && command.offerId === attempt.acceptedOfferId
        ? { kind: "noop" }
        : { kind: "reject", error: "invalid_transition" };
    case "canceled":
      return command.type === "confirm"
        ? { kind: "noop" }
        : { kind: "reject", error: "invalid_transition" };
  }
}

/** Start: reuse the open attempt, or create one (expiring a stale one first). */
export function planStart(
  open: AttemptState | null,
  subscription: SubscriptionStatus,
  now: Date,
): StartPlan {
  if (subscription === "canceled") return { kind: "reject" };
  if (open === null) return { kind: "create", expireExisting: false };
  return effectiveStatus(open, now) === "pending"
    ? { kind: "reuse" }
    : { kind: "create", expireExisting: true };
}
