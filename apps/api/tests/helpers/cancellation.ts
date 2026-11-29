import { randomUUID } from "node:crypto";
import type pg from "pg";
import { SubscriberId, type MerchantId } from "../../src/auth/principal";
import { mintToken } from "../../src/auth/tokens";
import type { AppConfig } from "../../src/config";
import { createMerchant } from "./db";

/** A merchant with plans and offers, and one subscriber with a subscription and a token. */
export interface SaveFlow {
  merchantId: MerchantId;
  subscriberId: SubscriberId;
  subscriptionId: string;
  plans: { basic: string; pro: string };
  offers: { discount: string; pause: string; downgrade: string };
  token: string;
}

/** A fixed date far ahead, so the expected previews are plain constants (Jan 31: month-end clamping). */
export const PERIOD_END = "2030-01-31T00:00:00.000Z";

const INSERT_PLAN = `
  INSERT INTO plans (merchant_id, code, name, price_cents, currency, billing_interval, rank)
  VALUES ($1, $2, $3, $4, 'USD', 'month', $5) RETURNING id`;
const INSERT_OFFER = `
  INSERT INTO cancellation_offers
    (merchant_id, type, title, pause_cycles, discount_percent, discount_cycles, min_tenure_days, priority)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`;
const INSERT_SUBSCRIBER =
  "INSERT INTO subscribers (merchant_id, email) VALUES ($1, $2) RETURNING id";
const INSERT_SUBSCRIPTION = `
  INSERT INTO subscriptions (merchant_id, subscriber_id, plan_id, status, current_period_end, created_at)
  VALUES ($1, $2, $3, $4, $5, now() - make_interval(days => $6)) RETURNING id`;

async function insertId(db: pg.Pool, sql: string, params: unknown[]): Promise<string> {
  const id = (await db.query<{ id: string }>(sql, params)).rows[0]?.id;
  if (id === undefined) throw new Error("fixture insert returned no id");
  return id;
}

/**
 * Pro (1999, rank 2) and Basic (999, rank 1); offers: 30 % off for 3 cycles (priority 10, 30 days of
 * tenure), a 2-cycle pause (20), a downgrade to the next plan down (30). Every call creates a new
 * merchant unless `sameMerchantAs` is given, so test files can run in parallel.
 */
export async function createSaveFlow(
  owner: pg.Pool,
  config: AppConfig,
  options: { tenureDays?: number; status?: string; sameMerchantAs?: SaveFlow } = {},
): Promise<SaveFlow> {
  const shared = options.sameMerchantAs;
  let merchantId: MerchantId;
  let plans: SaveFlow["plans"];
  let offers: SaveFlow["offers"];
  if (shared === undefined) {
    merchantId = await createMerchant(owner);
    plans = {
      basic: await insertId(owner, INSERT_PLAN, [merchantId, "basic", "Basic", 999, 1]),
      pro: await insertId(owner, INSERT_PLAN, [merchantId, "pro", "Pro", 1999, 2]),
    };
    offers = {
      discount: await insertId(owner, INSERT_OFFER, [
        merchantId,
        "discount",
        "30% off for 3 months",
        null,
        30,
        3,
        30,
        10,
      ]),
      pause: await insertId(owner, INSERT_OFFER, [
        merchantId,
        "pause",
        "Pause for 2 months",
        2,
        null,
        null,
        0,
        20,
      ]),
      downgrade: await insertId(owner, INSERT_OFFER, [
        merchantId,
        "downgrade",
        "Switch to Basic",
        null,
        null,
        null,
        0,
        30,
      ]),
    };
  } else {
    ({ merchantId, plans, offers } = shared);
  }

  const subscriberId = SubscriberId.parse(
    await insertId(owner, INSERT_SUBSCRIBER, [
      merchantId,
      `subscriber-${randomUUID()}@example.com`,
    ]),
  );
  const subscriptionId = await insertId(owner, INSERT_SUBSCRIPTION, [
    merchantId,
    subscriberId,
    plans.pro,
    options.status ?? "active",
    PERIOD_END,
    options.tenureDays ?? 400,
  ]);
  const { token } = await mintToken(config.auth, { role: "subscriber", merchantId, subscriberId });
  return { merchantId, subscriberId, subscriptionId, plans, offers, token };
}
