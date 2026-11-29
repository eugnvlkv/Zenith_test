import { AppError, problems } from "./errors";

/** The problem responses of the cancellation-save flow. Clients switch on `code`. */
export const cancellationProblems = {
  subscriptionNotCancellable: () =>
    problems.conflict("subscription-not-cancellable", "This subscription is already canceled."),
  invalidStateTransition: (currentStatus: string) =>
    new AppError({
      status: 409,
      code: "invalid-state-transition",
      title: "Conflict",
      detail: "This cancellation attempt has already been decided differently.",
      extensions: { current_status: currentStatus },
    }),
  attemptExpired: () =>
    problems.conflict("attempt-expired", "This cancellation attempt has expired. Start again."),
  offerNotPresented: () =>
    problems.unprocessable("offer-not-presented", "This offer was not shown in this attempt."),
  offerNoLongerEligible: (reason: string) =>
    new AppError({
      status: 409,
      code: "offer-no-longer-eligible",
      title: "Conflict",
      detail: "The subscription changed since the offers were shown.",
      extensions: { reason },
    }),
  idempotencyKeyRequired: () =>
    problems.badRequest("idempotency-key-required", "Send an Idempotency-Key header (a UUID)."),
  idempotencyKeyInvalid: () =>
    problems.badRequest("idempotency-key-invalid", "The Idempotency-Key header must be a UUID."),
  idempotencyKeyReused: () =>
    problems.unprocessable(
      "idempotency-key-reused",
      "This Idempotency-Key was already used for a different request.",
    ),
} as const;
