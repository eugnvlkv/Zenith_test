import {
  addCyclesUTC,
  applyPercentOff,
  discountEndsAt,
  nextChargeCents,
  wholeDaysBetween,
} from "./calendar";
import type {
  CatalogOffer,
  DiscountRecord,
  OfferProposal,
  OfferType,
  Plan,
  SubscriptionFacts,
  SubscriptionStatus,
} from "./types";

export type IneligibilityReason =
  | "offer_inactive"
  | "subscription_canceled"
  | "already_paused"
  | "status_not_allowed"
  | "discount_already_active"
  | "min_tenure_not_met"
  | "plan_rank_too_low"
  | "max_redemptions_reached"
  | "no_lower_plan";

export interface EligibilityInput {
  readonly now: Date;
  readonly subscription: SubscriptionFacts;
  /** The merchant's plans. */
  readonly plans: readonly Plan[];
  /** The merchant's active offers (at most one per type, enforced by the database). */
  readonly offers: readonly CatalogOffer[];
  /** offerId -> accepted attempts across ALL of the subscriber's subscriptions. */
  readonly redemptions: Readonly<Record<string, number>>;
  /** Discounts already applied to this subscription. */
  readonly discounts: readonly DiscountRecord[];
}

export interface EligibilityResult {
  readonly eligible: OfferProposal[];
  readonly ineligible: { readonly offerId: string; readonly reason: IneligibilityReason }[];
}

/** Which subscription statuses each offer type can apply to. */
const ALLOWED: Readonly<Record<OfferType, readonly SubscriptionStatus[]>> = {
  discount: ["active", "past_due"],
  pause: ["active"],
  downgrade: ["active", "past_due", "paused"],
};

/** Display order when priorities tie. */
const TYPE_ORDER: Readonly<Record<OfferType, number>> = { discount: 0, pause: 1, downgrade: 2 };

/**
 * The money rules: status and an active discount. Checked when the offers are shown, and again at accept
 * time on fresh data under a row lock, because both can change in between.
 */
export function guardOffer(
  type: OfferType,
  subscription: SubscriptionFacts,
  discounts: readonly DiscountRecord[],
  now: Date,
): IneligibilityReason | null {
  if (subscription.status === "canceled") return "subscription_canceled";
  if (!ALLOWED[type].includes(subscription.status)) {
    return type === "pause" && subscription.status === "paused"
      ? "already_paused"
      : "status_not_allowed";
  }
  if (
    type === "discount" &&
    discounts.some((discount) => discountEndsAt(discount, subscription.interval) > now)
  ) {
    return "discount_already_active";
  }
  return null;
}

/**
 * The plan a downgrade moves to: the explicit target, or else the next plan down. Either way it must be
 * active, on the same billing interval, lower ranked and cheaper than the current plan.
 */
export function downgradeTarget(
  current: Plan,
  plans: readonly Plan[],
  explicitId: string | null,
): Plan | undefined {
  const lower = plans.filter(
    (plan) =>
      plan.id !== current.id &&
      plan.active &&
      plan.interval === current.interval &&
      plan.rank < current.rank &&
      plan.priceCents < current.priceCents,
  );
  if (explicitId !== null) return lower.find((plan) => plan.id === explicitId);
  return [...lower].sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id))[0];
}

/** The terms and the preview the subscriber saw, as stored in the attempt's snapshot. */
export type PresentedOffer =
  | {
      readonly type: "discount";
      readonly discountPercent: number;
      readonly discountCycles: number;
      readonly nextChargeCents: number;
      readonly endsAt: Date;
    }
  | { readonly type: "pause"; readonly pauseCycles: number; readonly resumesAt: Date }
  | { readonly type: "downgrade"; readonly targetPlanId: string; readonly nextChargeCents: number };

/**
 * At accept time, on fresh data under the row lock: the money rules, and the preview the subscriber saw
 * must still be what accepting does. A plan, a price, a billing interval or a period end that changed
 * since the offers were shown makes it "state_changed": a downgrade could otherwise become an upgrade, or
 * a two-month pause a two-year one.
 */
export function recheckOffer(
  offer: PresentedOffer,
  subscription: SubscriptionFacts,
  plans: readonly Plan[],
  discounts: readonly DiscountRecord[],
  now: Date,
): IneligibilityReason | "state_changed" | null {
  const blocked = guardOffer(offer.type, subscription, discounts, now);
  if (blocked !== null) return blocked;
  const current = plans.find((plan) => plan.id === subscription.planId);
  if (current === undefined) return "state_changed";
  const { currentPeriodEnd, interval } = subscription;
  const unchanged = (() => {
    switch (offer.type) {
      case "discount":
        return (
          applyPercentOff(current.priceCents, offer.discountPercent) === offer.nextChargeCents &&
          addCyclesUTC(currentPeriodEnd, offer.discountCycles, interval).getTime() ===
            offer.endsAt.getTime()
        );
      case "pause":
        return (
          addCyclesUTC(currentPeriodEnd, offer.pauseCycles, interval).getTime() ===
          offer.resumesAt.getTime()
        );
      case "downgrade": {
        const target = downgradeTarget(current, plans, offer.targetPlanId);
        return (
          target !== undefined &&
          nextChargeCents(target.priceCents, currentPeriodEnd, interval, discounts) ===
            offer.nextChargeCents
        );
      }
    }
  })();
  return unchanged ? null : "state_changed";
}

/**
 * Which of the merchant's offers this subscription may take, each with a server-computed preview. The
 * first rule an offer breaks is reported for the ones that are not eligible.
 */
export function evaluateOffers(input: EligibilityInput): EligibilityResult {
  const { now, subscription, plans, offers, redemptions, discounts } = input;
  const current = plans.find((plan) => plan.id === subscription.planId);
  if (current === undefined) throw new Error("the subscription's plan is not in the plan list");

  const result: EligibilityResult = { eligible: [], ineligible: [] };
  const ordered = [...offers].sort(
    (a, b) =>
      a.priority - b.priority ||
      TYPE_ORDER[a.type] - TYPE_ORDER[b.type] ||
      a.id.localeCompare(b.id),
  );
  for (const offer of ordered) {
    const outcome = evaluate(offer, { now, subscription, current, plans, redemptions, discounts });
    if ("reason" in outcome) result.ineligible.push({ offerId: offer.id, reason: outcome.reason });
    else result.eligible.push(outcome.proposal);
  }
  return result;
}

interface Context {
  readonly now: Date;
  readonly subscription: SubscriptionFacts;
  readonly current: Plan;
  readonly plans: readonly Plan[];
  readonly redemptions: Readonly<Record<string, number>>;
  readonly discounts: readonly DiscountRecord[];
}

function evaluate(
  offer: CatalogOffer,
  ctx: Context,
): { readonly reason: IneligibilityReason } | { readonly proposal: OfferProposal } {
  const { now, subscription, current } = ctx;
  if (!offer.active) return { reason: "offer_inactive" };
  const blocked = guardOffer(offer.type, subscription, ctx.discounts, now);
  if (blocked !== null) return { reason: blocked };
  if (wholeDaysBetween(subscription.createdAt, now) < offer.minTenureDays) {
    return { reason: "min_tenure_not_met" };
  }
  if (offer.minPlanRank !== null && current.rank < offer.minPlanRank) {
    return { reason: "plan_rank_too_low" };
  }
  if ((ctx.redemptions[offer.id] ?? 0) >= offer.maxRedemptionsPerSubscriber) {
    return { reason: "max_redemptions_reached" };
  }

  const shown = { offerId: offer.id, title: offer.title, description: offer.description };
  switch (offer.type) {
    case "discount":
      // The current period is already paid: the discount starts with the next invoice.
      return {
        proposal: {
          ...shown,
          type: "discount",
          discountPercent: offer.discountPercent,
          discountCycles: offer.discountCycles,
          nextChargeCents: applyPercentOff(current.priceCents, offer.discountPercent),
          endsAt: addCyclesUTC(
            subscription.currentPeriodEnd,
            offer.discountCycles,
            subscription.interval,
          ),
        },
      };
    case "pause":
      // The next `pauseCycles` charges are skipped.
      return {
        proposal: {
          ...shown,
          type: "pause",
          pauseCycles: offer.pauseCycles,
          resumesAt: addCyclesUTC(
            subscription.currentPeriodEnd,
            offer.pauseCycles,
            subscription.interval,
          ),
        },
      };
    case "downgrade": {
      const target = downgradeTarget(current, ctx.plans, offer.targetPlanId);
      if (target === undefined) return { reason: "no_lower_plan" };
      return {
        proposal: {
          ...shown,
          type: "downgrade",
          targetPlan: target,
          // A discount that is still running carries over to the smaller plan.
          nextChargeCents: nextChargeCents(
            target.priceCents,
            subscription.currentPeriodEnd,
            subscription.interval,
            ctx.discounts,
          ),
        },
      };
    }
  }
}
