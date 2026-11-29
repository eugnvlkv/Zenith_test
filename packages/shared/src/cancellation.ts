import * as z from "zod/mini";

// The wire contract of the cancellation-save flow, shared by the API (it parses requests with these
// schemas and tests its responses against them) and the web app. snake_case, money in integer cents,
// timestamps as ISO-8601 strings.

/** Mirror the CHECKs of db/migrations/0007 and 0008: change both together. */
export const SUBSCRIPTION_STATUSES = ["active", "past_due", "paused", "canceled"] as const;
export const SubscriptionStatus = z.enum(SUBSCRIPTION_STATUSES);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatus>;

export const ATTEMPT_STATUSES = ["pending", "offer_accepted", "canceled", "expired"] as const;
export const AttemptStatus = z.enum(ATTEMPT_STATUSES);
export type AttemptStatus = z.infer<typeof AttemptStatus>;

export const CANCELLATION_REASON_CODES = [
  "too_expensive",
  "not_using",
  "missing_features",
  "switching_provider",
  "temporary",
  "other",
] as const;
export const CancellationReasonCode = z.enum(CANCELLATION_REASON_CODES);
export type CancellationReasonCode = z.infer<typeof CancellationReasonCode>;

const Id = z.string();
const Timestamp = z.iso.datetime();
const Cents = z.int().check(z.gte(0));

export const PlanDto = z.strictObject({
  id: Id,
  name: z.string(),
  price_cents: Cents,
  currency: z.string(),
  interval: z.enum(["month", "year"]),
});
export type PlanDto = z.infer<typeof PlanDto>;

/** An offer as shown to the subscriber: its terms and a server-computed preview of what changes. */
export const OfferDto = z.discriminatedUnion("type", [
  z.strictObject({
    id: Id,
    type: z.literal("discount"),
    title: z.string(),
    description: z.nullable(z.string()),
    terms: z.strictObject({ discount_percent: z.int(), discount_cycles: z.int() }),
    preview: z.strictObject({ next_charge_cents: Cents, ends_at: Timestamp }),
  }),
  z.strictObject({
    id: Id,
    type: z.literal("pause"),
    title: z.string(),
    description: z.nullable(z.string()),
    terms: z.strictObject({ pause_cycles: z.int() }),
    preview: z.strictObject({ resumes_at: Timestamp }),
  }),
  z.strictObject({
    id: Id,
    type: z.literal("downgrade"),
    title: z.string(),
    description: z.nullable(z.string()),
    terms: z.strictObject({ target_plan_id: Id }),
    preview: z.strictObject({ target_plan: PlanDto, next_charge_cents: Cents }),
  }),
]);
export type OfferDto = z.infer<typeof OfferDto>;

export const AttemptDto = z.strictObject({
  id: Id,
  subscription_id: Id,
  status: AttemptStatus,
  accepted_offer_id: z.nullable(Id),
  started_at: Timestamp,
  expires_at: z.nullable(Timestamp),
  resolved_at: z.nullable(Timestamp),
});
export type AttemptDto = z.infer<typeof AttemptDto>;

export const SubscriptionSummary = z.strictObject({
  id: Id,
  status: SubscriptionStatus,
  plan: PlanDto,
  current_period_end: Timestamp,
  /** null when nothing will be charged: canceled or paused. */
  next_charge_cents: z.nullable(Cents),
  pause_resumes_at: z.nullable(Timestamp),
  canceled_at: z.nullable(Timestamp),
  active_discount: z.nullable(
    z.strictObject({ percent_off: z.int(), starts_at: Timestamp, ends_at: Timestamp }),
  ),
});
export type SubscriptionSummary = z.infer<typeof SubscriptionSummary>;

export const CurrentSubscriptionResponse = z.strictObject({ subscription: SubscriptionSummary });
export type CurrentSubscriptionResponse = z.infer<typeof CurrentSubscriptionResponse>;

export const StartCancellationResponse = z.strictObject({
  attempt: AttemptDto,
  offers: z.array(OfferDto),
});
export type StartCancellationResponse = z.infer<typeof StartCancellationResponse>;

export const OffersResponse = z.strictObject({ offers: z.array(OfferDto) });
export type OffersResponse = z.infer<typeof OffersResponse>;

/** GET attempt, accept and confirm: the attempt and the subscription after it. */
export const AttemptStateResponse = z.strictObject({
  attempt: AttemptDto,
  subscription: SubscriptionSummary,
});
export type AttemptStateResponse = z.infer<typeof AttemptStateResponse>;

export const AcceptOfferRequest = z.strictObject({ offer_id: z.uuid() });
export type AcceptOfferRequest = z.infer<typeof AcceptOfferRequest>;

export const ConfirmCancellationRequest = z.strictObject({
  reason_code: z.optional(CancellationReasonCode),
  reason_text: z.optional(
    z.string().check(
      z.trim(),
      z.minLength(1),
      z.maxLength(500),
      // Postgres text cannot store U+0000: refuse it here as a 400, not as a database error.
      z.refine((text) => !text.includes("\u0000"), "must not contain NUL characters"),
    ),
  ),
});
export type ConfirmCancellationRequest = z.infer<typeof ConfirmCancellationRequest>;
