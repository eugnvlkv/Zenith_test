// POST /dev/fixtures/subscriber (dev and test only), which the e2e test uses to start from a clean
// subscriber: on a real Postgres, as the runtime role zenith_app under row-level security.
import { CurrentSubscriptionResponse } from "@zenith/shared";
import type pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as z from "zod";
import { ACME_MERCHANT_ID } from "../src/dev/mock-personas";
import { appWithDatabase, fixturePool } from "./helpers/db";

let ctx: ReturnType<typeof appWithDatabase>;
let owner: pg.Pool;

// The fixture writes under the seeded demo merchant, and the test database has no seed: create that
// merchant and its Pro plan here. Idempotent, and no other test file uses this merchant.
const SEED_MERCHANT =
  "INSERT INTO merchants (id, name) VALUES ($1, 'Acme Coffee Club') ON CONFLICT (id) DO NOTHING";
const SEED_PRO_PLAN = `
  INSERT INTO plans (merchant_id, code, name, price_cents, currency, billing_interval, rank)
  VALUES ($1, 'pro', 'Pro', 2000, 'USD', 'month', 2) ON CONFLICT DO NOTHING`;
const SUBSCRIPTION_ROW = `
  SELECT merchant_id, subscriber_id, status, created_at <= now() - interval '400 days' AS long_tenure
  FROM subscriptions WHERE id = $1`;

const Created = z.strictObject({
  token: z.string(),
  expires_at: z.iso.datetime(),
  merchant_id: z.uuid(),
  subscriber_id: z.uuid(),
  subscription_id: z.uuid(),
});

beforeAll(async () => {
  ctx = appWithDatabase();
  owner = fixturePool();
  await owner.query(SEED_MERCHANT, [ACME_MERCHANT_ID]);
  await owner.query(SEED_PRO_PLAN, [ACME_MERCHANT_ID]);
});

afterAll(async () => {
  await ctx.db.close();
  await owner.end();
});

const createSubscriber = async () => {
  const res = await request(ctx.app).post("/dev/fixtures/subscriber");
  expect(res.status).toBe(201);
  return Created.parse(res.body);
};

describe("POST /dev/fixtures/subscriber", () => {
  it("creates a new subscriber on every call, with an active Pro subscription and a working token", async () => {
    const first = await createSubscriber();
    const second = await createSubscriber();
    expect(second.subscriber_id).not.toBe(first.subscriber_id);
    expect(first.merchant_id).toBe(ACME_MERCHANT_ID);

    const current = await request(ctx.app)
      .get("/v1/subscriptions/current")
      .set("Authorization", `Bearer ${first.token}`);
    expect(current.status).toBe(200);
    const { subscription } = CurrentSubscriptionResponse.parse(current.body);
    expect(subscription).toMatchObject({ id: first.subscription_id, status: "active" });
    expect(subscription.plan).toMatchObject({ name: "Pro", price_cents: 2000 });

    // Written under the merchant, and old enough for the seeded offers' tenure rules.
    const row = (await owner.query(SUBSCRIPTION_ROW, [first.subscription_id])).rows[0] as unknown;
    expect(row).toEqual({
      merchant_id: ACME_MERCHANT_ID,
      subscriber_id: first.subscriber_id,
      status: "active",
      long_tenure: true,
    });
  });
});
