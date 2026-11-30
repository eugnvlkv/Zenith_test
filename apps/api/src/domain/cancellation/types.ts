// The domain of the cancellation-save flow: plain data and pure functions. No I/O lives here (no pg, no
// express, no process.env, no clock): the current time is always a parameter, so every rule is checked by
// table tests without a database or fake timers.

export type OfferType = "discount" | "pause" | "downgrade";
export type BillingInterval = "month" | "year";
export type SubscriptionStatus = "active" | "past_due" | "paused" | "canceled";

export interface Plan {
  readonly id: string;
  readonly name: string;
  readonly priceCents: number;
  readonly currency: string;
  readonly interval: BillingInterval;
  /** Higher = bigger plan; "a smaller plan" has a lower rank. */
  readonly rank: number;
  readonly active: boolean;
}

export interface SubscriptionFacts {
  readonly id: string;
  readonly planId: string;
  readonly status: SubscriptionStatus;
  readonly interval: BillingInterval;
  readonly currentPeriodEnd: Date;
  readonly createdAt: Date;
}

interface OfferBase {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly priority: number;
  readonly minTenureDays: number;
  readonly minPlanRank: number | null;
  readonly maxRedemptionsPerSubscriber: number;
  readonly active: boolean;
}

/** One row of the merchant's offer catalog (cancellation_offers). */
export type CatalogOffer =
  | (OfferBase & {
      readonly type: "discount";
      readonly discountPercent: number;
      readonly discountCycles: number;
    })
  | (OfferBase & { readonly type: "pause"; readonly pauseCycles: number })
  // targetPlanId null: the next lower-ranked plan.
  | (OfferBase & { readonly type: "downgrade"; readonly targetPlanId: string | null });

/** A discount already applied to the subscription (subscription_discounts). */
export interface DiscountRecord {
  readonly startsAt: Date;
  readonly cycles: number;
  readonly percentOff: number;
}

interface Shown {
  readonly offerId: string;
  readonly title: string;
  readonly description: string | null;
}

/** An eligible offer with its terms and a preview of what accepting it changes. */
export type OfferProposal =
  | (Shown & {
      readonly type: "discount";
      readonly discountPercent: number;
      readonly discountCycles: number;
      readonly nextChargeCents: number;
      readonly endsAt: Date;
    })
  | (Shown & { readonly type: "pause"; readonly pauseCycles: number; readonly resumesAt: Date })
  | (Shown & {
      readonly type: "downgrade";
      readonly targetPlan: Plan;
      readonly nextChargeCents: number;
    });
