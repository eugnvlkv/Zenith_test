// Test data shaped by the shared contract (used by the *.test.ts files only).
import type { AttemptDto, OfferDto, SubscriptionSummary } from "@zenith/shared";

export const SUBSCRIPTION: SubscriptionSummary = {
  id: "5b1a2c3d-0000-4000-8000-000000000001",
  status: "active",
  plan: { id: "p-pro", name: "Pro", price_cents: 2000, currency: "USD", interval: "month" },
  current_period_end: "2030-01-31T00:00:00.000Z",
  next_charge_cents: 2000,
  pause_resumes_at: null,
  canceled_at: null,
  active_discount: null,
};

export const ATTEMPT: AttemptDto = {
  id: "a77e0000-0000-4000-8000-000000000001",
  subscription_id: SUBSCRIPTION.id,
  status: "pending",
  accepted_offer_id: null,
  started_at: "2029-12-31T10:00:00.000Z",
  expires_at: "2030-01-01T10:00:00.000Z",
  resolved_at: null,
};

export const DISCOUNT: OfferDto = {
  id: "0ffe0000-0000-4000-8000-00000000000d",
  type: "discount",
  title: "20% off for 3 months",
  description: null,
  terms: { discount_percent: 20, discount_cycles: 3 },
  preview: { next_charge_cents: 1600, ends_at: "2030-04-30T00:00:00.000Z" },
};

export const PAUSE: OfferDto = {
  id: "0ffe0000-0000-4000-8000-00000000000e",
  type: "pause",
  title: "Pause for a month",
  description: "Take a break, keep your plan.",
  terms: { pause_cycles: 1 },
  preview: { resumes_at: "2030-02-28T00:00:00.000Z" },
};

export const DOWNGRADE: OfferDto = {
  id: "0ffe0000-0000-4000-8000-00000000000f",
  type: "downgrade",
  title: "Switch to Basic",
  description: null,
  terms: { target_plan_id: "p-basic" },
  preview: {
    target_plan: {
      id: "p-basic",
      name: "Basic",
      price_cents: 900,
      currency: "USD",
      interval: "month",
    },
    next_charge_cents: 900,
  },
};

export const OFFERS: readonly OfferDto[] = [DISCOUNT, PAUSE, DOWNGRADE];

export const DISCOUNTED: SubscriptionSummary = {
  ...SUBSCRIPTION,
  next_charge_cents: 1600,
  active_discount: {
    percent_off: 20,
    starts_at: "2030-01-31T00:00:00.000Z",
    ends_at: "2030-04-30T00:00:00.000Z",
  },
};

export const ACCEPTED: AttemptDto = {
  ...ATTEMPT,
  status: "offer_accepted",
  accepted_offer_id: DISCOUNT.id,
  resolved_at: "2029-12-31T10:01:00.000Z",
};
