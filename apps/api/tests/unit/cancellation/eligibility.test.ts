import { describe, expect, it } from "vitest";
import {
  downgradeTarget,
  evaluateOffers,
  guardOffer,
  recheckOffer,
  type EligibilityInput,
  type PresentedOffer,
} from "../../../src/domain/cancellation/eligibility";
import type {
  CatalogOffer,
  OfferType,
  Plan,
  SubscriptionFacts,
  SubscriptionStatus,
} from "../../../src/domain/cancellation/types";

const NOW = new Date("2026-03-15T12:00:00.000Z");
const DAY = 86_400_000;
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * DAY);

const plan = (id: string, rank: number, priceCents: number, extra: Partial<Plan> = {}): Plan => ({
  id,
  name: id,
  priceCents,
  currency: "USD",
  interval: "month",
  rank,
  active: true,
  ...extra,
});
const basic = plan("basic", 1, 999);
const pro = plan("pro", 2, 1999);
const premium = plan("premium", 3, 3900);
const PLANS = [basic, pro, premium];

const subscription = (extra: Partial<SubscriptionFacts> = {}): SubscriptionFacts => ({
  id: "sub",
  planId: pro.id,
  status: "active",
  interval: "month",
  currentPeriodEnd: new Date("2026-03-31T00:00:00.000Z"),
  createdAt: daysAgo(400),
  ...extra,
});

const common = {
  description: null,
  minTenureDays: 0,
  minPlanRank: null,
  maxRedemptionsPerSubscriber: 1,
  active: true,
};
const discount: CatalogOffer = {
  ...common,
  id: "discount",
  type: "discount",
  title: "30% off for 3 months",
  priority: 10,
  minTenureDays: 30,
  discountPercent: 30,
  discountCycles: 3,
};
const pause: CatalogOffer = {
  ...common,
  id: "pause",
  type: "pause",
  title: "Pause",
  priority: 20,
  pauseCycles: 2,
};
const downgrade: CatalogOffer = {
  ...common,
  id: "downgrade",
  type: "downgrade",
  title: "Smaller plan",
  priority: 30,
  targetPlanId: null,
};

function evaluate(extra: Partial<EligibilityInput> = {}) {
  return evaluateOffers({
    now: NOW,
    subscription: subscription(),
    plans: PLANS,
    offers: [discount, pause, downgrade],
    redemptions: {},
    discounts: [],
    ...extra,
  });
}

const reasonOf = (result: ReturnType<typeof evaluate>, offerId: string) =>
  result.ineligible.find((entry) => entry.offerId === offerId)?.reason;

describe("evaluateOffers", () => {
  it("offers all three, in priority order, with server-computed previews", () => {
    expect(evaluate().eligible).toEqual([
      {
        offerId: "discount",
        title: "30% off for 3 months",
        description: null,
        type: "discount",
        discountPercent: 30,
        discountCycles: 3,
        nextChargeCents: 1399, // 1999 at 30 % off, half-up
        endsAt: new Date("2026-06-30T00:00:00.000Z"), // Mar 31 + 3 months, clamped to Jun 30
      },
      {
        offerId: "pause",
        title: "Pause",
        description: null,
        type: "pause",
        pauseCycles: 2,
        resumesAt: new Date("2026-05-31T00:00:00.000Z"),
      },
      {
        offerId: "downgrade",
        title: "Smaller plan",
        description: null,
        type: "downgrade",
        targetPlan: basic,
        nextChargeCents: 999,
      },
    ]);
  });

  it("does not depend on the order of its input", () => {
    const shuffled = evaluate({
      offers: [downgrade, discount, pause],
      plans: [premium, basic, pro],
    });
    expect(shuffled).toEqual(evaluate());
  });

  it.each([
    [29, "min_tenure_not_met"],
    [30, undefined],
  ])("needs the minimum tenure: %i days subscribed -> %s", (days, reason) => {
    expect(
      reasonOf(evaluate({ subscription: subscription({ createdAt: daysAgo(days) }) }), "discount"),
    ).toBe(reason);
  });

  it("needs the minimum plan rank", () => {
    const result = evaluate({ offers: [{ ...pause, minPlanRank: 3 }] });
    expect(reasonOf(result, "pause")).toBe("plan_rank_too_low");
  });

  it.each([
    [1, 1, "max_redemptions_reached"],
    [1, 2, undefined],
  ])(
    "counts redemptions across the subscriber: %i used of %i allowed -> %s",
    (used, max, reason) => {
      const result = evaluate({
        offers: [{ ...discount, maxRedemptionsPerSubscriber: max }],
        redemptions: { discount: used },
      });
      expect(reasonOf(result, "discount")).toBe(reason);
    },
  );

  it("does not stack discounts: a running one blocks a new one until its last cycle ends", () => {
    const running = { startsAt: new Date("2026-02-15T12:00:00.000Z"), cycles: 1, percentOff: 20 }; // ends Mar 15 12:00
    expect(
      reasonOf(evaluate({ discounts: [running], now: new Date(NOW.getTime() - 1) }), "discount"),
    ).toBe("discount_already_active");
    expect(reasonOf(evaluate({ discounts: [running] }), "discount")).toBeUndefined(); // ends exactly now
  });

  it("previews a downgrade at what will be charged: a discount still running carries over", () => {
    // 30 % off from the end of this period (Mar 31) for 3 cycles: it covers the next charge.
    const running = { startsAt: new Date("2026-03-31T00:00:00.000Z"), cycles: 3, percentOff: 30 };
    const proposal = evaluate({ discounts: [running] }).eligible.find(
      (o) => o.type === "downgrade",
    );
    expect(proposal).toMatchObject({ targetPlan: basic, nextChargeCents: 699 }); // 999 at 30 % off
  });

  it("finds no smaller plan below the lowest one", () => {
    const result = evaluate({ subscription: subscription({ planId: basic.id }) });
    expect(reasonOf(result, "downgrade")).toBe("no_lower_plan");
  });

  it("charges yearly plans per year", () => {
    const yearly = plan("pro-year", 2, 19990, { interval: "year" });
    const result = evaluate({
      plans: [yearly, plan("basic-year", 1, 9990, { interval: "year" })],
      subscription: subscription({ planId: yearly.id, interval: "year" }),
    });
    expect(result.eligible[0]).toMatchObject({
      type: "discount",
      nextChargeCents: 13993,
      endsAt: new Date("2029-03-31T00:00:00.000Z"),
    });
  });
});

describe("guardOffer (re-checked at accept time, under a lock)", () => {
  it.each<[SubscriptionStatus, OfferType, string | null]>([
    ["active", "discount", null],
    ["active", "pause", null],
    ["active", "downgrade", null],
    ["past_due", "discount", null],
    ["past_due", "pause", "status_not_allowed"],
    ["past_due", "downgrade", null],
    ["paused", "discount", "status_not_allowed"],
    ["paused", "pause", "already_paused"],
    ["paused", "downgrade", null],
    ["canceled", "discount", "subscription_canceled"],
    ["canceled", "pause", "subscription_canceled"],
    ["canceled", "downgrade", "subscription_canceled"],
  ])("a %s subscription and a %s offer -> %s", (status, type, reason) => {
    expect(guardOffer(type, subscription({ status }), [], NOW)).toBe(reason);
  });

  it("catches a discount applied after the offers were shown", () => {
    const applied = { startsAt: new Date("2026-03-31T00:00:00.000Z"), cycles: 3, percentOff: 20 };
    expect(guardOffer("discount", subscription(), [applied], NOW)).toBe("discount_already_active");
  });
});

describe("downgradeTarget", () => {
  it("takes the next plan down, or a valid explicit target only", () => {
    expect(downgradeTarget(premium, PLANS, null)).toBe(pro);
    expect(downgradeTarget(premium, PLANS, basic.id)).toBe(basic);
    expect(downgradeTarget(pro, PLANS, premium.id)).toBeUndefined(); // not lower
    expect(
      downgradeTarget(
        pro,
        [basic, pro].map((p) => ({ ...p, active: p !== basic })),
        null,
      ),
    ).toBeUndefined();
  });
});

describe("evaluateOffers: the rest of the rules table", () => {
  it("never shows an inactive offer, and reports that before any other rule", () => {
    const result = evaluate({
      offers: [{ ...discount, active: false }],
      subscription: subscription({ createdAt: daysAgo(1) }),
    });
    expect(reasonOf(result, "discount")).toBe("offer_inactive");
  });

  it.each([
    [2, undefined],
    [3, "plan_rank_too_low"],
  ])("takes min_plan_rank inclusively: min %i on a rank-2 plan -> %s", (min, reason) => {
    expect(reasonOf(evaluate({ offers: [{ ...pause, minPlanRank: min }] }), "pause")).toBe(reason);
  });

  it("orders equal priorities by type, then by id", () => {
    const tied = [
      { ...downgrade, priority: 5 },
      { ...pause, priority: 5 },
      { ...discount, priority: 5 },
    ];
    expect(evaluate({ offers: tied }).eligible.map((offer) => offer.type)).toEqual([
      "discount",
      "pause",
      "downgrade",
    ]);
  });

  it("downgrades only within the same billing interval", () => {
    const yearlyBasic = plan("basic-year", 1, 9990, { interval: "year" });
    expect(downgradeTarget(pro, [yearlyBasic, pro], null)).toBeUndefined();
    expect(downgradeTarget(pro, [yearlyBasic, pro], yearlyBasic.id)).toBeUndefined();
  });

  it("refuses an explicit target that is inactive or not cheaper", () => {
    const pricey = plan("pricey", 1, 2500); // lower rank, higher price
    const retired = plan("retired", 1, 500, { active: false });
    expect(downgradeTarget(pro, [pricey, retired, pro], pricey.id)).toBeUndefined();
    expect(downgradeTarget(pro, [pricey, retired, pro], retired.id)).toBeUndefined();
  });
});

describe("recheckOffer (at accept time, under the lock)", () => {
  const shown = (type: "discount" | "pause" | "downgrade") => {
    const proposal = evaluate().eligible.find((offer) => offer.type === type);
    if (proposal === undefined) throw new Error(`no ${type} offer`);
    return proposal;
  };
  const presented = (type: "discount" | "pause" | "downgrade"): PresentedOffer => {
    const proposal = shown(type);
    switch (proposal.type) {
      case "discount":
        return {
          type: "discount",
          discountPercent: proposal.discountPercent,
          discountCycles: proposal.discountCycles,
          nextChargeCents: proposal.nextChargeCents,
          endsAt: proposal.endsAt,
        };
      case "pause":
        return { type: "pause", pauseCycles: proposal.pauseCycles, resumesAt: proposal.resumesAt };
      case "downgrade":
        return {
          type: "downgrade",
          targetPlanId: proposal.targetPlan.id,
          nextChargeCents: proposal.nextChargeCents,
        };
    }
  };

  it("accepts what was shown when nothing changed", () => {
    for (const type of ["discount", "pause", "downgrade"] as const) {
      expect(recheckOffer(presented(type), subscription(), PLANS, [], NOW)).toBeNull();
    }
  });

  it("refuses a downgrade once the subscription is no longer above the target", () => {
    const movedDown = subscription({ planId: basic.id });
    expect(recheckOffer(presented("downgrade"), movedDown, PLANS, [], NOW)).toBe("state_changed");
  });

  it("refuses a pause whose resume date would differ (another interval, another period)", () => {
    const yearly = plan("pro", 2, 1999, { interval: "year" });
    const asYearly = subscription({ interval: "year" });
    expect(recheckOffer(presented("pause"), asYearly, [basic, yearly, premium], [], NOW)).toBe(
      "state_changed",
    );
    const renewed = subscription({ currentPeriodEnd: new Date("2026-04-30T00:00:00.000Z") });
    expect(recheckOffer(presented("pause"), renewed, PLANS, [], NOW)).toBe("state_changed");
  });

  it("re-checks a downgrade at the charge a running discount gives", () => {
    const running = { startsAt: new Date("2026-03-31T00:00:00.000Z"), cycles: 3, percentOff: 30 };
    const withDiscount: PresentedOffer = {
      type: "downgrade",
      targetPlanId: basic.id,
      nextChargeCents: 699,
    };
    expect(recheckOffer(withDiscount, subscription(), PLANS, [running], NOW)).toBeNull();
    // Shown before the discount was applied (999): accepting would now charge 699.
    expect(recheckOffer(presented("downgrade"), subscription(), PLANS, [running], NOW)).toBe(
      "state_changed",
    );
  });

  it("refuses a discount whose next charge would differ (the plan's price changed)", () => {
    const repriced = [basic, { ...pro, priceCents: 2499 }, premium];
    expect(recheckOffer(presented("discount"), subscription(), repriced, [], NOW)).toBe(
      "state_changed",
    );
  });

  it("applies the money rules first", () => {
    expect(
      recheckOffer(presented("pause"), subscription({ status: "past_due" }), PLANS, [], NOW),
    ).toBe("status_not_allowed");
  });
});
