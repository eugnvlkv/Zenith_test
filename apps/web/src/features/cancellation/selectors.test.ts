import type { OfferDto } from "@zenith/shared";
import { describe, expect, it } from "vitest";
import { confirmBody } from "./api";
import { announcement, failureMessage, nextChargeLine, offerCta, offerTerms } from "./copy";
import type { State } from "./machine";
import { projectOffer, selectScreen, selectSummary, toSummaryView } from "./selectors";
import { ATTEMPT, DISCOUNT, DOWNGRADE, OFFERS, PAUSE, SUBSCRIPTION } from "./test-data";

const view = toSummaryView(SUBSCRIPTION);
const accepting = (offer: (typeof OFFERS)[number]): State => ({
  status: "accepting",
  subscription: SUBSCRIPTION,
  attempt: ATTEMPT,
  offers: OFFERS,
  offer,
  idempotencyKey: "k",
  requestId: "r",
});

describe("optimistic projection", () => {
  it("takes the next charge and the discount from the server's preview", () => {
    expect(projectOffer(view, DISCOUNT)).toEqual({
      ...view,
      nextChargeCents: 1600,
      discount: { percent: 20, endsAt: "2030-04-30T00:00:00.000Z" },
    });
  });

  it("pauses: no next charge until the preview's resume date", () => {
    expect(projectOffer(view, PAUSE)).toEqual({
      ...view,
      status: "paused",
      nextChargeCents: null,
      pauseResumesAt: "2030-02-28T00:00:00.000Z",
    });
  });

  it("downgrades to the preview's target plan", () => {
    expect(projectOffer(view, DOWNGRADE)).toMatchObject({
      planName: "Basic",
      priceCents: 900,
      nextChargeCents: 900,
    });
  });

  it("is shown, marked optimistic, only while the offer is being accepted", () => {
    expect(selectSummary(accepting(DISCOUNT))).toEqual({
      view: projectOffer(view, DISCOUNT),
      optimistic: true,
    });
    const offers: State = {
      status: "offers",
      subscription: SUBSCRIPTION,
      attempt: ATTEMPT,
      offers: OFFERS,
      failure: null,
    };
    expect(selectSummary(offers)).toEqual({ view, optimistic: false });
  });
});

describe("screens and texts", () => {
  it("keeps the offers screen while accepting, so the focus is not moved", () => {
    expect(selectScreen(accepting(DISCOUNT))).toBe("offers");
    expect(
      selectScreen({ status: "canceled", subscription: SUBSCRIPTION, attempt: null }),
    ).toBeNull();
  });

  it("names each offer's action and terms from the preview", () => {
    expect(OFFERS.map(offerCta)).toEqual([
      "Accept 20% off",
      "Pause until Feb 28, 2030",
      "Switch to Basic",
    ]);
    expect(offerTerms(DISCOUNT, view)).toBe("Pay $16.00 instead of $20.00 for the next 3 months.");
    expect(announcement(accepting(PAUSE))).toBe("Applying Pause for a month...");
  });

  it("says a downgrade happens now, at the next charge the server will really take", () => {
    if (DOWNGRADE.type !== "downgrade") throw new Error("test data: DOWNGRADE is a downgrade");
    // With a discount still running, the API previews Basic at 20 % off: $7.20, not the $9.00 list price.
    const withDiscount: OfferDto = {
      ...DOWNGRADE,
      preview: { ...DOWNGRADE.preview, next_charge_cents: 720 },
    };
    expect(offerTerms(withDiscount, view)).toBe(
      "You move to Basic ($9.00 / month) now, and your next payment is $7.20. " +
        "The rest of this period is not refunded.",
    );
  });

  it("shows an overdue payment as overdue, not as a next payment in the past", () => {
    const pastDue = toSummaryView({ ...SUBSCRIPTION, status: "past_due" });
    expect(nextChargeLine(pastDue)).toBe("Payment overdue: $20.00 (due Jan 31, 2030)");
  });

  it("keeps the last confirmed summary on screen while the server is re-read", () => {
    expect(
      selectSummary({ status: "loading", requestId: "r", subscription: SUBSCRIPTION }),
    ).toEqual({ view, optimistic: false });
    expect(selectSummary({ status: "loading", requestId: "r", subscription: null })).toBeNull();
  });

  it("tells the subscriber a failed accept is safe to retry", () => {
    expect(failureMessage({ error: { kind: "timeout" }, action: "accept", retry: null })).toMatch(
      /never applied twice/,
    );
  });

  it("does not claim the subscription changed when it could not read the answer", () => {
    const unreadable = { kind: "invalid_response", detail: "not JSON" } as const;
    expect(failureMessage({ error: unreadable, action: "load", retry: { kind: "load" } })).toBe(
      "We couldn't read the server's answer. Refresh, and if it keeps happening, try again later.",
    );
  });

  it("describes a canceled subscription as the API leaves it: ended, no more payments", () => {
    const canceled = toSummaryView({
      ...SUBSCRIPTION,
      status: "canceled",
      canceled_at: "2029-12-31T10:05:00.000Z",
      next_charge_cents: null,
    });
    expect(nextChargeLine(canceled)).toBe("Canceled on Dec 31, 2029: no more payments");
  });

  it("sends only the reason fields that were filled in", () => {
    expect(confirmBody({ code: null, text: "  " })).toEqual({});
    expect(confirmBody({ code: "other", text: " moving abroad " })).toEqual({
      reason_code: "other",
      reason_text: "moving abroad",
    });
  });
});
