import type { BillingInterval, DiscountRecord } from "./types";

const DAY_MS = 86_400_000;

/**
 * Adds calendar months in UTC, keeping the time of day. The day is clamped to the last day of the target
 * month: Jan 31 + 1 month = Feb 28 (29 in a leap year). Always computed from an anchor, so repeated
 * cycles never drift.
 */
export function addMonthsUTC(date: Date, months: number): Date {
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
  const year = first.getUTCFullYear();
  const month = first.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(date.getUTCDate(), lastDay),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

export const monthsPerCycle = (interval: BillingInterval): number =>
  interval === "month" ? 1 : 12;

export const addCyclesUTC = (date: Date, cycles: number, interval: BillingInterval): Date =>
  addMonthsUTC(date, cycles * monthsPerCycle(interval));

export const wholeDaysBetween = (from: Date, to: Date): number =>
  Math.floor((to.getTime() - from.getTime()) / DAY_MS);

/** A discount covers `cycles` billing periods from its start. */
export const discountEndsAt = (discount: DiscountRecord, interval: BillingInterval): Date =>
  addCyclesUTC(discount.startsAt, discount.cycles, interval);

/** Whole cents, rounded half-up: 1999 at 30 % off is 1399.3, so 1399. */
export const applyPercentOff = (cents: number, percent: number): number =>
  Math.round((cents * (100 - percent)) / 100);

/**
 * The charge at the end of the current period (the next one): the price, less a discount whose cycles
 * cover that date. One rule for the summary, the downgrade preview and the re-check at accept, so the
 * price shown is the price charged.
 */
export function nextChargeCents(
  priceCents: number,
  periodEnd: Date,
  interval: BillingInterval,
  discounts: readonly DiscountRecord[],
): number {
  const covering = discounts.find(
    (discount) => discount.startsAt <= periodEnd && periodEnd < discountEndsAt(discount, interval),
  );
  return covering === undefined ? priceCents : applyPercentOff(priceCents, covering.percentOff);
}
