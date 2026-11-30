import type {
  CancellationReasonCode,
  OfferDto,
  SubscriptionStatus,
  SubscriptionSummary,
} from "@zenith/shared";
import { isRetryable, needsResync } from "../../lib/api-client";
import { formatDate, formatMoney } from "../../lib/format";
import type { Failure, State } from "./machine";
import type { SummaryView } from "./selectors";

// Every text the flow shows. Apostrophes are plain ASCII, so tests can match them as typed.

const STATUS_LABELS: Record<SubscriptionStatus, string> = {
  active: "Active",
  past_due: "Payment overdue",
  paused: "Paused",
  canceled: "Canceled",
};

export const statusLabel = (status: SubscriptionStatus): string => STATUS_LABELS[status];

export const planPrice = (view: SummaryView): string =>
  `${formatMoney(view.priceCents, view.currency)} / ${view.interval}`;

export function nextChargeLine(view: SummaryView): string {
  // The API cancels at once (status canceled, canceled_at = now): no access period is promised here.
  if (view.status === "canceled") {
    return view.canceledAt === null
      ? "Canceled: no more payments"
      : `Canceled on ${formatDate(view.canceledAt)}: no more payments`;
  }
  if (view.status === "paused") {
    return view.pauseResumesAt === null
      ? "Paused"
      : `Paused until ${formatDate(view.pauseResumesAt)}`;
  }
  if (view.nextChargeCents === null) return "No upcoming payment";
  const amount = formatMoney(view.nextChargeCents, view.currency);
  // past_due: the charge at the period end failed and is retried; its date can be in the past.
  if (view.status === "past_due")
    return `Payment overdue: ${amount} (due ${formatDate(view.periodEnd)})`;
  return `Next payment: ${amount} on ${formatDate(view.periodEnd)}`;
}

/** After a confirmed cancellation. The API cancels at once: no access period is promised. */
export const canceledMessage = (subscription: SubscriptionSummary): string =>
  `Your ${subscription.plan.name} plan has ended, and you won't be charged again.`;

export const discountLabel = (discount: NonNullable<SummaryView["discount"]>): string =>
  `${discount.percent}% off until ${formatDate(discount.endsAt)}`;

const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? "" : "s"}`;

/** The button: names the action, so three "Accept" buttons are never confused. */
export function offerCta(offer: OfferDto): string {
  switch (offer.type) {
    case "discount":
      return `Accept ${offer.terms.discount_percent}% off`;
    case "pause":
      return `Pause until ${formatDate(offer.preview.resumes_at)}`;
    case "downgrade":
      return `Switch to ${offer.preview.target_plan.name}`;
  }
}

/** The terms under each offer, from the server's preview. */
export function offerTerms(offer: OfferDto, view: SummaryView): string {
  switch (offer.type) {
    case "discount":
      return (
        `Pay ${formatMoney(offer.preview.next_charge_cents, view.currency)} instead of ` +
        `${formatMoney(view.priceCents, view.currency)} for the next ` +
        `${plural(offer.terms.discount_cycles, view.interval)}.`
      );
    case "pause":
      return `No payments until ${formatDate(offer.preview.resumes_at)}. Your plan stays the same.`;
    case "downgrade": {
      // The API switches the plan at once (no proration), and a running discount carries over: the
      // preview's next charge says what is really charged.
      const target = offer.preview.target_plan;
      return (
        `You move to ${target.name} (${formatMoney(target.price_cents, target.currency)} / ` +
        `${target.interval}) now, and your next payment is ` +
        `${formatMoney(offer.preview.next_charge_cents, target.currency)}. ` +
        `The rest of this period is not refunded.`
      );
    }
  }
}

export const REASON_LABELS: Record<CancellationReasonCode, string> = {
  too_expensive: "It's too expensive",
  not_using: "I don't use it enough",
  missing_features: "It's missing something I need",
  switching_provider: "I'm switching to another provider",
  temporary: "I only needed it for a while",
  other: "Something else",
};

/** The heading of each screen; it takes the focus when the screen changes. */
export function stepHeading(state: State): string {
  switch (state.status) {
    case "offers":
    case "accepting":
      return "Before you go";
    case "review":
    case "confirming":
      return "Confirm cancellation";
    case "saved":
      return "You're all set";
    case "canceled":
      return "Your subscription is canceled";
    case "loading":
    case "load_failed":
    case "idle":
    case "starting":
      return "";
  }
}

/** Read out by the live region. Errors are not here: their alert announces itself. */
export function announcement(state: State): string {
  switch (state.status) {
    case "loading":
      return "Loading your subscription...";
    case "starting":
      return "Loading your options...";
    case "accepting":
      return `Applying ${state.offer.title}...`;
    case "saved":
      return `${state.offer.title} applied.`;
    case "confirming":
      return "Canceling your subscription...";
    case "canceled":
      // The focused heading already says "canceled": the live region adds what it means.
      return state.attempt === null ? "" : canceledMessage(state.subscription);
    case "load_failed":
    case "idle":
    case "offers":
    case "review":
      return "";
  }
}

export function failureMessage({ error, action }: Failure): string {
  if (error.kind === "http" && error.status === 401)
    return "Your session has expired. Sign in again.";
  if (error.kind === "invalid_response") {
    return action === "accept" || action === "confirm"
      ? "We couldn't read the server's answer. Refresh to see where your subscription stands."
      : "We couldn't read the server's answer. Refresh, and if it keeps happening, try again later.";
  }
  if (needsResync(error)) {
    return "Your subscription changed since this page was loaded. Refresh to see where it stands.";
  }
  if (isRetryable(error)) {
    switch (action) {
      case "accept":
        return "We couldn't confirm that the offer was applied. Try again: it is never applied twice.";
      case "confirm":
        return "We couldn't confirm the cancellation. Try again: it is safe to retry.";
      case "load":
      case "start":
        return "We couldn't reach the server. Try again in a moment.";
    }
  }
  if (action === "load" && error.kind === "http" && error.status === 404) {
    return "We couldn't find a subscription for your account.";
  }
  return "Something went wrong. Reload the page and try again.";
}
