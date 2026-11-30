import { useEffect, useEffectEvent, useMemo, useReducer, useState } from "react";
import type { CancellationApi } from "./api";
import { INITIAL_STATE, transition, type Event, type ReasonDraft, type State } from "./machine";

/** Plain functions (no `this`), safe to pass straight to onClick. */
export interface FlowActions {
  readonly start: () => void;
  readonly accept: (offerId: string) => void;
  readonly decline: () => void;
  readonly back: () => void;
  readonly keep: () => void;
  readonly confirm: (reason: ReasonDraft) => void;
  readonly retry: () => void;
  readonly dismissError: () => void;
}

type InFlight = Extract<State, { readonly requestId: string }>;

const inFlight = (state: State): InFlight | null => ("requestId" in state ? state : null);

/**
 * The one request of an in-flight state, as the event that answers it (with the same requestId). The
 * events take named fields only: a tolerated unknown field in a newer API's answer (even one called
 * `type`) can never overwrite the event's own fields.
 */
export async function runRequest(
  state: InFlight,
  api: CancellationApi,
  signal: AbortSignal,
): Promise<Event> {
  const { requestId } = state;
  switch (state.status) {
    case "loading": {
      const result = await api.current(signal);
      return result.ok
        ? { type: "LOAD_SUCCEEDED", requestId, subscription: result.value.subscription }
        : { type: "LOAD_FAILED", requestId, error: result.error };
    }
    case "starting": {
      const result = await api.start(state.subscription.id, signal);
      return result.ok
        ? {
            type: "START_SUCCEEDED",
            requestId,
            attempt: result.value.attempt,
            offers: result.value.offers,
          }
        : { type: "START_FAILED", requestId, error: result.error };
    }
    case "accepting": {
      const { attempt, offer, idempotencyKey } = state;
      const result = await api.accept(attempt.id, offer.id, idempotencyKey, signal);
      return result.ok
        ? {
            type: "ACCEPT_SUCCEEDED",
            requestId,
            attempt: result.value.attempt,
            subscription: result.value.subscription,
          }
        : { type: "ACCEPT_FAILED", requestId, error: result.error };
    }
    case "confirming": {
      const { attempt, reason, idempotencyKey } = state;
      const result = await api.confirm(attempt.id, reason, idempotencyKey, signal);
      return result.ok
        ? {
            type: "CONFIRM_SUCCEEDED",
            requestId,
            attempt: result.value.attempt,
            subscription: result.value.subscription,
          }
        : { type: "CONFIRM_FAILED", requestId, error: result.error };
    }
  }
}

/**
 * The machine plus its side effects: exactly one request each time it enters an in-flight state.
 * `touched`: the subscriber has done something on the page, so moving the focus is expected (never on
 * the first load).
 */
export function useCancellationFlow(api: CancellationApi): {
  state: State;
  actions: FlowActions;
  touched: boolean;
} {
  const [state, dispatch] = useReducer(transition, INITIAL_STATE);
  const [touched, setTouched] = useState(false);
  const requestId = inFlight(state)?.requestId ?? null;

  // Reads the latest state without being an effect dependency: the effect below runs again only when a
  // new request starts (a new requestId).
  const send = useEffectEvent((signal: AbortSignal) => {
    const request = inFlight(state);
    if (request === null) return;
    void runRequest(request, api, signal).then((event) => {
      if (!signal.aborted) dispatch(event);
    });
  });

  useEffect(() => {
    if (requestId === null) return;
    const controller = new AbortController();
    send(controller.signal);
    // Unmounting (or StrictMode's second mount in development) cancels the request in flight.
    return () => controller.abort();
  }, [requestId]);

  const actions = useMemo<FlowActions>(() => {
    const id = () => crypto.randomUUID(); // secure contexts only: HTTPS or localhost
    const act = (event: Event) => {
      setTouched(true);
      dispatch(event);
    };
    return {
      start: () => act({ type: "START", requestId: id() }),
      accept: (offerId) => act({ type: "ACCEPT", offerId, requestId: id(), freshKey: id() }),
      decline: () => act({ type: "DECLINE_OFFERS" }),
      back: () => act({ type: "BACK" }),
      keep: () => act({ type: "KEEP_SUBSCRIPTION", requestId: id() }),
      confirm: (reason) => act({ type: "CONFIRM", reason, requestId: id(), freshKey: id() }),
      retry: () => act({ type: "RETRY", requestId: id() }),
      dismissError: () => act({ type: "DISMISS_ERROR" }),
    };
  }, []);

  return { state, actions, touched };
}
