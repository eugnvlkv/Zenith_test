import type { OfferDto, SubscriptionStatus, SubscriptionSummary } from "@zenith/shared";
import type { State } from "./machine";

/** What the summary card shows. The only place that maps the API's field names to the screen. */
export interface SummaryView {
  readonly planName: string;
  readonly priceCents: number;
  readonly currency: string;
  readonly interval: "month" | "year";
  readonly status: SubscriptionStatus;
  readonly nextChargeCents: number | null;
  readonly periodEnd: string;
  readonly pauseResumesAt: string | null;
  readonly canceledAt: string | null;
  readonly discount: { readonly percent: number; readonly endsAt: string } | null;
}

export function toSummaryView(subscription: SubscriptionSummary): SummaryView {
  const { plan, active_discount: discount } = subscription;
  return {
    planName: plan.name,
    priceCents: plan.price_cents,
    currency: plan.currency,
    interval: plan.interval,
    status: subscription.status,
    nextChargeCents: subscription.next_charge_cents,
    periodEnd: subscription.current_period_end,
    pauseResumesAt: subscription.pause_resumes_at,
    canceledAt: subscription.canceled_at,
    discount:
      discount === null ? null : { percent: discount.percent_off, endsAt: discount.ends_at },
  };
}

/**
 * The optimistic view while an offer is being accepted, built only from the server's preview: the page
 * does no money or date maths of its own, so it cannot show a price the server would not charge.
 */
export function projectOffer(view: SummaryView, offer: OfferDto): SummaryView {
  switch (offer.type) {
    case "discount":
      return {
        ...view,
        nextChargeCents: offer.preview.next_charge_cents,
        discount: { percent: offer.terms.discount_percent, endsAt: offer.preview.ends_at },
      };
    case "pause":
      return {
        ...view,
        status: "paused",
        nextChargeCents: null,
        pauseResumesAt: offer.preview.resumes_at,
      };
    case "downgrade":
      return {
        ...view,
        planName: offer.preview.target_plan.name,
        priceCents: offer.preview.target_plan.price_cents,
        nextChargeCents: offer.preview.next_charge_cents,
      };
  }
}

export function selectSummary(
  state: State,
): { readonly view: SummaryView; readonly optimistic: boolean } | null {
  switch (state.status) {
    case "loading":
    case "load_failed":
      // While re-reading the server, the last state it confirmed stays on screen.
      return state.subscription === null
        ? null
        : { view: toSummaryView(state.subscription), optimistic: false };
    case "accepting":
      return {
        view: projectOffer(toSummaryView(state.subscription), state.offer),
        optimistic: true,
      };
    case "idle":
    case "starting":
    case "offers":
    case "saved":
    case "review":
    case "confirming":
    case "canceled":
      return { view: toSummaryView(state.subscription), optimistic: false };
  }
}

/** The screen of the flow below the summary; null when the flow is not open. */
export type Screen = "starting" | "offers" | "review" | "saved" | "canceled";

export function selectScreen(state: State): Screen | null {
  switch (state.status) {
    case "loading":
    case "load_failed":
    case "idle":
      return null;
    case "starting":
      return "starting";
    case "offers":
    case "accepting":
      return "offers";
    case "review":
    case "confirming":
      return "review";
    case "saved":
      return "saved";
    case "canceled":
      // A subscription that was already canceled when the page loaded opens no flow.
      return state.attempt === null ? null : "canceled";
  }
}
