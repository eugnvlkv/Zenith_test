import {
  AttemptStateResponse,
  CurrentSubscriptionResponse,
  StartCancellationResponse,
  type ConfirmCancellationRequest,
} from "@zenith/shared";
import type { ApiClient, Result } from "../../lib/api-client";
import type { ReasonDraft } from "./machine";

/** The calls the flow makes. Every response is checked against the shared contract. */
export interface CancellationApi {
  current(signal: AbortSignal): Promise<Result<CurrentSubscriptionResponse>>;
  start(subscriptionId: string, signal: AbortSignal): Promise<Result<StartCancellationResponse>>;
  accept(
    attemptId: string,
    offerId: string,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<Result<AttemptStateResponse>>;
  confirm(
    attemptId: string,
    reason: ReasonDraft,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<Result<AttemptStateResponse>>;
}

export function cancellationApi(request: ApiClient): CancellationApi {
  const id = encodeURIComponent;
  return {
    current: (signal) =>
      request("/v1/subscriptions/current", { schema: CurrentSubscriptionResponse, signal }),
    start: (subscriptionId, signal) =>
      request(`/v1/subscriptions/${id(subscriptionId)}/cancellations`, {
        method: "POST",
        schema: StartCancellationResponse,
        signal,
      }),
    accept: (attemptId, offerId, idempotencyKey, signal) =>
      request(`/v1/cancellations/${id(attemptId)}/accept`, {
        method: "POST",
        body: { offer_id: offerId },
        idempotencyKey,
        schema: AttemptStateResponse,
        signal,
      }),
    confirm: (attemptId, reason, idempotencyKey, signal) =>
      request(`/v1/cancellations/${id(attemptId)}/confirm`, {
        method: "POST",
        body: confirmBody(reason),
        idempotencyKey,
        schema: AttemptStateResponse,
        signal,
      }),
  };
}

/** Only what the subscriber filled in. Blank text is no text (the API trims it as well). */
export function confirmBody(reason: ReasonDraft): ConfirmCancellationRequest {
  const body: ConfirmCancellationRequest = {};
  if (reason.code !== null) body.reason_code = reason.code;
  const text = reason.text.trim();
  if (text !== "") body.reason_text = text;
  return body;
}
