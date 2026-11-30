import type {
  AttemptDto,
  CancellationReasonCode,
  OfferDto,
  SubscriptionSummary,
} from "@zenith/shared";
import { isRetryable, needsResync, type ApiError } from "../../lib/api-client";

// The cancellation flow as one pure state machine: every screen, every request and every error is a
// state of the `State` union below, never a combination of booleans. The main path:
//
//   loading ─▶ idle ─START─▶ starting ─▶ offers ─ACCEPT─▶ accepting ─▶ saved
//                                         │   ▲
//                              DECLINE_OFFERS BACK
//                                         ▼   │
//                                        review ─CONFIRM─▶ confirming ─▶ canceled
//
// Every transition (machine.test.ts checks the reducer against this table):
//
//   loading      ─▶ idle, canceled (it already was), load_failed
//   load_failed  ─▶ loading (Refresh)
//   idle         ─▶ starting (START, Try again), loading (Refresh)
//   starting     ─▶ offers, review (no offers), idle (failed)
//   offers       ─▶ accepting (ACCEPT, Try again), review (DECLINE_OFFERS), loading (Keep, Refresh)
//   accepting    ─▶ saved, offers (failed: the rollback)
//   review       ─▶ confirming (CONFIRM, Try again), offers (BACK), loading (Keep, Refresh)
//   confirming   ─▶ canceled, review (failed)
//   saved, canceled: final. DISMISS_ERROR keeps the status.
//
// A request is a state too (loading, starting, accepting, confirming). useCancellationFlow sends exactly
// one request when the machine enters one, and only the answer to THAT request (the same requestId)
// moves it on: a late answer or a second click changes nothing. Random ids arrive inside the events, so
// this reducer stays pure. Leaving the flow (Keep) and Refresh re-read the server: after a request with
// an unknown outcome, the page must not keep showing a state the server may already have changed.

export type Action = "load" | "start" | "accept" | "confirm";

export interface ReasonDraft {
  readonly code: CancellationReasonCode | null;
  readonly text: string;
}

/** What "Try again" does after a failure. null: nothing to retry. */
export type RetryIntent =
  | { readonly kind: "load" }
  | { readonly kind: "start" }
  | { readonly kind: "accept"; readonly offer: OfferDto; readonly idempotencyKey: string }
  | { readonly kind: "confirm"; readonly reason: ReasonDraft; readonly idempotencyKey: string };

export interface Failure {
  readonly error: ApiError;
  readonly action: Action;
  readonly retry: RetryIntent | null;
}

interface WithSubscription {
  /** The last state the server confirmed. Never edited on the client: the optimistic view is derived. */
  readonly subscription: SubscriptionSummary;
}

interface WithLastKnown {
  /** While re-reading: the last state the server confirmed, still shown. null on the first load. */
  readonly subscription: SubscriptionSummary | null;
}

interface WithAttempt extends WithSubscription {
  readonly attempt: AttemptDto;
  readonly offers: readonly OfferDto[];
}

export type State =
  | ({ readonly status: "loading"; readonly requestId: string } & WithLastKnown)
  | ({ readonly status: "load_failed"; readonly failure: Failure } & WithLastKnown)
  | ({ readonly status: "idle"; readonly failure: Failure | null } & WithSubscription)
  | ({ readonly status: "starting"; readonly requestId: string } & WithSubscription)
  | ({ readonly status: "offers"; readonly failure: Failure | null } & WithAttempt)
  | ({
      readonly status: "accepting";
      readonly offer: OfferDto;
      readonly idempotencyKey: string;
      readonly requestId: string;
    } & WithAttempt)
  | ({
      readonly status: "saved";
      readonly attempt: AttemptDto;
      readonly offer: OfferDto;
    } & WithSubscription)
  | ({ readonly status: "review"; readonly failure: Failure | null } & WithAttempt)
  | ({
      readonly status: "confirming";
      readonly reason: ReasonDraft;
      readonly idempotencyKey: string;
      readonly requestId: string;
    } & WithAttempt)
  | ({ readonly status: "canceled"; readonly attempt: AttemptDto | null } & WithSubscription);

export type Status = State["status"];

export type Event =
  | {
      readonly type: "LOAD_SUCCEEDED";
      readonly requestId: string;
      readonly subscription: SubscriptionSummary;
    }
  | { readonly type: "LOAD_FAILED"; readonly requestId: string; readonly error: ApiError }
  | { readonly type: "START"; readonly requestId: string }
  | {
      readonly type: "START_SUCCEEDED";
      readonly requestId: string;
      readonly attempt: AttemptDto;
      readonly offers: readonly OfferDto[];
    }
  | { readonly type: "START_FAILED"; readonly requestId: string; readonly error: ApiError }
  | {
      readonly type: "ACCEPT";
      readonly offerId: string;
      readonly requestId: string;
      readonly freshKey: string;
    }
  | {
      readonly type: "ACCEPT_SUCCEEDED";
      readonly requestId: string;
      readonly attempt: AttemptDto;
      readonly subscription: SubscriptionSummary;
    }
  | { readonly type: "ACCEPT_FAILED"; readonly requestId: string; readonly error: ApiError }
  | { readonly type: "DECLINE_OFFERS" }
  | { readonly type: "BACK" }
  | { readonly type: "KEEP_SUBSCRIPTION"; readonly requestId: string }
  | {
      readonly type: "CONFIRM";
      readonly reason: ReasonDraft;
      readonly requestId: string;
      readonly freshKey: string;
    }
  | {
      readonly type: "CONFIRM_SUCCEEDED";
      readonly requestId: string;
      readonly attempt: AttemptDto;
      readonly subscription: SubscriptionSummary;
    }
  | { readonly type: "CONFIRM_FAILED"; readonly requestId: string; readonly error: ApiError }
  | { readonly type: "RETRY"; readonly requestId: string }
  | { readonly type: "DISMISS_ERROR" };

/** The first request needs no random id: ids only have to differ within one page. */
export const INITIAL_STATE: State = {
  status: "loading",
  requestId: "initial-load",
  subscription: null,
};

/**
 * After a failure: resync (re-read the server) when our picture is stale, the same request again when
 * its outcome is unknown or the server was busy, nothing for a final error.
 */
function failureFor(error: ApiError, action: Action, same: RetryIntent): Failure {
  const retry = needsResync(error) ? { kind: "load" as const } : isRetryable(error) ? same : null;
  return { error, action, retry };
}

/** The API trims the reason text: " too pricey " and "too pricey" are the same request. */
function sameReason(a: ReasonDraft, b: ReasonDraft): boolean {
  return a.code === b.code && a.text.trim() === b.text.trim();
}

function loaded(subscription: SubscriptionSummary): State {
  return subscription.status === "canceled"
    ? { status: "canceled", subscription, attempt: null }
    : { status: "idle", subscription, failure: null };
}

export function transition(state: State, event: Event): State {
  switch (state.status) {
    case "loading":
      if (event.type === "LOAD_SUCCEEDED" && event.requestId === state.requestId) {
        return loaded(event.subscription);
      }
      if (event.type === "LOAD_FAILED" && event.requestId === state.requestId) {
        return {
          status: "load_failed",
          subscription: state.subscription,
          failure: failureFor(event.error, "load", { kind: "load" }),
        };
      }
      return state;

    case "load_failed":
      if (event.type === "RETRY" && state.failure.retry !== null) {
        return { status: "loading", requestId: event.requestId, subscription: state.subscription };
      }
      return state;

    case "idle": {
      const { subscription } = state;
      if (event.type === "START")
        return { status: "starting", subscription, requestId: event.requestId };
      if (event.type === "RETRY") {
        const intent = state.failure?.retry;
        if (intent?.kind === "start") {
          return { status: "starting", subscription, requestId: event.requestId };
        }
        if (intent?.kind === "load") {
          return { status: "loading", requestId: event.requestId, subscription };
        }
        return state;
      }
      if (event.type === "DISMISS_ERROR" && state.failure !== null)
        return { ...state, failure: null };
      return state;
    }

    case "starting":
      if (event.type === "START_SUCCEEDED" && event.requestId === state.requestId) {
        const flow = {
          subscription: state.subscription,
          attempt: event.attempt,
          offers: event.offers,
          failure: null,
        };
        // No offer for this subscriber: straight to the confirmation step.
        return event.offers.length > 0
          ? { status: "offers", ...flow }
          : { status: "review", ...flow };
      }
      if (event.type === "START_FAILED" && event.requestId === state.requestId) {
        return {
          status: "idle",
          subscription: state.subscription,
          failure: failureFor(event.error, "start", { kind: "start" }),
        };
      }
      return state;

    case "offers": {
      const { subscription, attempt, offers } = state;
      if (event.type === "ACCEPT") {
        const offer = offers.find((candidate) => candidate.id === event.offerId);
        if (offer === undefined) return state;
        // One key per user intent: accepting the same offer again after a failure is the same intent,
        // so it reuses the key, and a request that did commit gets its stored answer, not a second
        // discount. Another offer is a new intent with a new key.
        const previous = state.failure?.retry;
        const idempotencyKey =
          previous?.kind === "accept" && previous.offer.id === offer.id
            ? previous.idempotencyKey
            : event.freshKey;
        return {
          status: "accepting",
          subscription,
          attempt,
          offers,
          offer,
          idempotencyKey,
          requestId: event.requestId,
        };
      }
      if (event.type === "RETRY") {
        const intent = state.failure?.retry;
        if (intent?.kind === "accept") {
          return {
            status: "accepting",
            subscription,
            attempt,
            offers,
            offer: intent.offer,
            idempotencyKey: intent.idempotencyKey,
            requestId: event.requestId,
          };
        }
        if (intent?.kind === "load") {
          return { status: "loading", requestId: event.requestId, subscription };
        }
        return state;
      }
      if (event.type === "DECLINE_OFFERS") {
        return { status: "review", subscription, attempt, offers, failure: null };
      }
      if (event.type === "KEEP_SUBSCRIPTION") {
        return { status: "loading", requestId: event.requestId, subscription };
      }
      if (event.type === "DISMISS_ERROR" && state.failure !== null)
        return { ...state, failure: null };
      return state;
    }

    case "accepting":
      if (event.type === "ACCEPT_SUCCEEDED" && event.requestId === state.requestId) {
        return {
          status: "saved",
          subscription: event.subscription,
          attempt: event.attempt,
          offer: state.offer,
        };
      }
      if (event.type === "ACCEPT_FAILED" && event.requestId === state.requestId) {
        // The rollback. The optimistic view was only ever derived from `subscription`, which was never
        // edited: going back to the offers with the same object restores exactly what the server said.
        return {
          status: "offers",
          subscription: state.subscription,
          attempt: state.attempt,
          offers: state.offers,
          failure: failureFor(event.error, "accept", {
            kind: "accept",
            offer: state.offer,
            idempotencyKey: state.idempotencyKey,
          }),
        };
      }
      return state;

    case "review": {
      const { subscription, attempt, offers } = state;
      if (event.type === "CONFIRM") {
        const previous = state.failure?.retry;
        const idempotencyKey =
          previous?.kind === "confirm" && sameReason(previous.reason, event.reason)
            ? previous.idempotencyKey
            : event.freshKey;
        return {
          status: "confirming",
          subscription,
          attempt,
          offers,
          reason: event.reason,
          idempotencyKey,
          requestId: event.requestId,
        };
      }
      if (event.type === "RETRY") {
        const intent = state.failure?.retry;
        if (intent?.kind === "confirm") {
          return {
            status: "confirming",
            subscription,
            attempt,
            offers,
            reason: intent.reason,
            idempotencyKey: intent.idempotencyKey,
            requestId: event.requestId,
          };
        }
        if (intent?.kind === "load") {
          return { status: "loading", requestId: event.requestId, subscription };
        }
        return state;
      }
      if (event.type === "BACK" && offers.length > 0) {
        return { status: "offers", subscription, attempt, offers, failure: null };
      }
      if (event.type === "KEEP_SUBSCRIPTION") {
        return { status: "loading", requestId: event.requestId, subscription };
      }
      if (event.type === "DISMISS_ERROR" && state.failure !== null)
        return { ...state, failure: null };
      return state;
    }

    case "confirming":
      // Not optimistic: a cancellation is shown only once the server has done it.
      if (event.type === "CONFIRM_SUCCEEDED" && event.requestId === state.requestId) {
        return { status: "canceled", subscription: event.subscription, attempt: event.attempt };
      }
      if (event.type === "CONFIRM_FAILED" && event.requestId === state.requestId) {
        return {
          status: "review",
          subscription: state.subscription,
          attempt: state.attempt,
          offers: state.offers,
          failure: failureFor(event.error, "confirm", {
            kind: "confirm",
            reason: state.reason,
            idempotencyKey: state.idempotencyKey,
          }),
        };
      }
      return state;

    case "saved":
    case "canceled":
      return state;
  }
}
