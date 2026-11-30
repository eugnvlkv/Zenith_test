// Part 4: start → accept a discount → confirm the state. Real browser, real API, real Postgres. Prices
// and terms come from the API's answers, not from constants of the seed.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const API_URL = "http://localhost:3000";

interface Subscription {
  next_charge_cents: number | null;
  active_discount: { percent_off: number } | null;
}
interface Offer {
  id: string;
  type: "discount" | "pause" | "downgrade";
  terms: { discount_percent?: number };
  preview: { next_charge_cents?: number };
}

declare global {
  interface Window {
    __vitals?: { name: string; value: number; rating: string }[];
  }
}

/** An oracle independent of the app's own formatting code. */
const usd = (cents: number | null | undefined) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    (cents ?? NaN) / 100,
  );

test("start a cancellation, accept a discount, and the new state holds", async ({
  page,
  request,
}) => {
  // A new subscriber for this run (active Pro, every offer eligible), signed in like the app does it.
  const fixture = await request.post(`${API_URL}/dev/fixtures/subscriber`);
  expect(fixture.status()).toBe(201);
  const { token } = (await fixture.json()) as { token: string };
  await page.addInitScript((value) => sessionStorage.setItem("zenith.session", value), token);

  const loaded = page.waitForResponse((r) => r.url().endsWith("/v1/subscriptions/current"));
  await page.goto("/?vitals-debug"); // ?vitals-debug: the page records INP in window.__vitals
  const { subscription: before } = (await (await loaded).json()) as { subscription: Subscription };
  const summary = page.getByTestId("summary");
  const nextCharge = summary.getByTestId("next-charge");
  await expect(nextCharge).toContainText(usd(before.next_charge_cents));

  // Start: the offers screen opens and takes the focus.
  const started = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/cancellations"),
  );
  await page.getByRole("button", { name: "Cancel subscription" }).click();
  const { attempt, offers } = (await (await started).json()) as {
    attempt: { id: string };
    offers: Offer[];
  };
  const discount = offers.find((offer) => offer.type === "discount");
  if (discount === undefined) throw new Error("the fixture subscriber was offered no discount");
  await expect(page.getByRole("heading", { level: 2, name: "Before you go" })).toBeFocused();

  // Accessibility of the key step: no WCAG 2.2 A/AA violation found by axe.
  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axe.violations).toEqual([]);

  // Accept, holding the request: the page shows the offer's preview before the server answers.
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route("**/v1/cancellations/*/accept", async (route) => {
    await held;
    await route.continue();
  });
  const accepted = page.waitForResponse((r) => r.url().endsWith("/accept"));
  await page
    .getByRole("button", { name: `Accept ${discount.terms.discount_percent}% off` })
    .click();
  await expect(summary).toHaveAttribute("aria-busy", "true");
  await expect(summary.getByTestId("optimistic-chip")).toBeVisible();
  await expect(nextCharge).toContainText(usd(discount.preview.next_charge_cents));
  release();
  expect((await accepted).status()).toBe(200);

  // Confirmed by the server: the success screen takes the focus, the summary is no longer optimistic.
  await expect(page.getByRole("heading", { level: 2, name: "You're all set" })).toBeFocused();
  await expect(summary).toHaveAttribute("aria-busy", "false");
  await expect(summary.getByTestId("discount-chip")).toContainText(
    `${discount.terms.discount_percent}% off`,
  );
  await expect(nextCharge).toContainText(usd(discount.preview.next_charge_cents));

  // The Core Web Vital the page measures: INP, the slowest of the clicks above. web-vitals updates it when
  // the browser is idle, and every update is larger than the one before: give it two idle moments, then
  // take the latest reading. Wait for a reading to exist rather than for a non-zero one: 0 ms is valid.
  for (let i = 0; i < 2; i++) {
    await page.evaluate(
      () => new Promise<void>((resolve) => requestIdleCallback(() => resolve(), { timeout: 1000 })),
    );
  }
  await page.waitForFunction(() => window.__vitals?.some((r) => r.name === "INP") === true);
  const inp = await page.evaluate(
    () => window.__vitals?.filter((r) => r.name === "INP").at(-1)?.value ?? NaN,
  );
  // Printed on every run (list reporter locally, dot reporter in CI) and kept in the HTML report.
  console.log(`INP ${Math.round(inp)} ms (headless Chromium, no CPU throttling)`);
  test.info().annotations.push({ type: "INP", description: `${Math.round(inp)} ms` });

  // The state on the server, straight from the API.
  const res = await request.get(`${API_URL}/v1/cancellations/${attempt.id}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toBe("no-store");
  const after = (await res.json()) as {
    attempt: { status: string; accepted_offer_id: string | null };
    subscription: Subscription;
  };
  expect(after.attempt).toMatchObject({ status: "offer_accepted", accepted_offer_id: discount.id });
  expect(after.subscription.active_discount?.percent_off).toBe(discount.terms.discount_percent);
  expect(after.subscription.next_charge_cents).toBe(discount.preview.next_charge_cents);

  // And it survives a reload: the page shows what the server stored.
  await page.reload();
  await expect(summary.getByTestId("discount-chip")).toBeVisible();
  await expect(nextCharge).toContainText(usd(discount.preview.next_charge_cents));
});
