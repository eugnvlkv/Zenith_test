import { describe, expect, it } from "vitest";
import {
  addMonthsUTC,
  applyPercentOff,
  nextChargeCents,
  wholeDaysBetween,
} from "../../../src/domain/cancellation/calendar";

describe("addMonthsUTC", () => {
  it.each([
    ["2026-01-31T10:30:00.000Z", 1, "2026-02-28T10:30:00.000Z"], // clamped to the end of February
    ["2028-01-31T00:00:00.000Z", 1, "2028-02-29T00:00:00.000Z"], // leap year
    ["2026-12-31T00:00:00.000Z", 2, "2027-02-28T00:00:00.000Z"], // across the year
    ["2026-03-31T00:00:00.000Z", -1, "2026-02-28T00:00:00.000Z"], // backwards
    ["2026-03-15T23:59:59.999Z", 12, "2027-03-15T23:59:59.999Z"], // time of day kept
  ])("%s + %i months = %s", (from, months, expected) => {
    expect(addMonthsUTC(new Date(from), months).toISOString()).toBe(expected);
  });
});

describe("wholeDaysBetween", () => {
  it("counts whole days only", () => {
    const from = new Date("2026-01-01T00:00:00.000Z");
    expect(wholeDaysBetween(from, new Date(from.getTime() + 29.99 * 86_400_000))).toBe(29);
  });
});

describe("applyPercentOff", () => {
  it.each([
    [1999, 30, 1399],
    [2000, 20, 1600],
    [999, 50, 500], // 499.5 rounds half-up
    [1900, 50, 950],
    [1999, 100, 0],
  ])("%i cents at %i%% off = %i", (cents, percent, expected) => {
    expect(applyPercentOff(cents, percent)).toBe(expected);
  });
});

describe("nextChargeCents", () => {
  const periodEnd = new Date("2026-03-31T00:00:00.000Z");
  const discount = (startsAt: string) => ({
    startsAt: new Date(startsAt),
    cycles: 3,
    percentOff: 20,
  });

  it.each([
    ["no discount", [], 2000],
    ["a discount that starts at the period end", [discount("2026-03-31T00:00:00.000Z")], 1600],
    [
      "a discount whose last cycle ended at the period end",
      [discount("2025-12-31T00:00:00.000Z")],
      2000,
    ],
    ["a discount that starts after it", [discount("2026-04-30T00:00:00.000Z")], 2000],
  ])("%s", (_name, discounts, expected) => {
    expect(nextChargeCents(2000, periodEnd, "month", discounts)).toBe(expected);
  });
});
