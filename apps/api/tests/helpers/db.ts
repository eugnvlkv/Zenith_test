import type { OrderStatus } from "@zenith/shared";
import pg from "pg";
import { buildApp } from "../../src/app";
import { MerchantId, SubscriberId } from "../../src/auth/principal";
import { mintToken } from "../../src/auth/tokens";
import type { AppConfig } from "../../src/config";
import { createDatabase } from "../../src/db";
import { silentLogger, testConfig } from "./app";

function requireEnv(name: string): string {
  const url = process.env[name];
  if (url === undefined || url === "") {
    throw new Error(`${name} is not set: see .env.example and run \`yarn db:test:prepare\``);
  }
  return url;
}

/** The owner connection to the test database: fixtures and checks. No fallback to the dev database. */
export const testDatabaseUrl = (): string => requireEnv("TEST_DATABASE_URL");

/** The runtime role (zenith_app) on the test database: row-level security applies. */
export const testAppDatabaseUrl = (): string => requireEnv("TEST_APP_DATABASE_URL");

/** The real app on the test database as the runtime role, wired the same way as server.ts. */
export function appWithDatabase(overrides: Record<string, string> = {}) {
  const config = testConfig({ APP_DATABASE_URL: testAppDatabaseUrl(), ...overrides });
  const db = createDatabase(config.db, silentLogger);
  const app = buildApp({ config, logger: silentLogger, db, lifecycle: { draining: false } });
  return { app, config, db };
}

/** A separate connection for fixtures and checks, so tests never go through the code under test. */
export function fixturePool(): pg.Pool {
  return new pg.Pool({ connectionString: testDatabaseUrl(), max: 2 });
}

/** Every test creates its own merchant: no shared state, no truncation, tests stay independent. */
export async function createMerchant(db: pg.Pool): Promise<MerchantId> {
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO merchants (name) VALUES ('Test merchant') RETURNING id",
  );
  return MerchantId.parse(rows[0]?.id);
}

export interface OrderFixture {
  status?: OrderStatus;
  totalCents?: number;
  /** ISO-8601; microseconds are kept. */
  createdAt?: string;
}

export async function createOrders(
  db: pg.Pool,
  merchantId: string,
  orders: OrderFixture[],
): Promise<string[]> {
  const ids: string[] = [];
  for (const order of orders) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO orders (merchant_id, total_cents, status, created_at)
       VALUES ($1, $2, $3, coalesce($4::timestamptz, now())) RETURNING id`,
      [merchantId, order.totalCents ?? 1000, order.status ?? "paid", order.createdAt ?? null],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error("insert returned no id");
    ids.push(id);
  }
  return ids;
}

let sequence = 0;

/** A subscriber with an active monthly subscription on a new plan of the merchant. */
export async function createSubscription(
  db: pg.Pool,
  merchantId: string,
): Promise<{ planId: string; subscriberId: string; subscriptionId: string }> {
  sequence += 1;
  const plan = await db.query<{ id: string }>(
    `INSERT INTO plans (merchant_id, code, name, price_cents, currency, billing_interval, rank)
     VALUES ($1, $2, 'Pro', 2000, 'USD', 'month', $3) RETURNING id`,
    [merchantId, `plan-${sequence}`, sequence],
  );
  const subscriber = await db.query<{ id: string }>(
    "INSERT INTO subscribers (merchant_id, email) VALUES ($1, $2) RETURNING id",
    [merchantId, `subscriber-${sequence}@example.com`],
  );
  const planId = plan.rows[0]?.id;
  const subscriberId = subscriber.rows[0]?.id;
  if (planId === undefined || subscriberId === undefined) throw new Error("fixture insert failed");
  const subscription = await db.query<{ id: string }>(
    `INSERT INTO subscriptions (merchant_id, subscriber_id, plan_id, current_period_end)
     VALUES ($1, $2, $3, now() + interval '30 days') RETURNING id`,
    [merchantId, subscriberId, planId],
  );
  const subscriptionId = subscription.rows[0]?.id;
  if (subscriptionId === undefined) throw new Error("fixture insert failed");
  return { planId, subscriberId, subscriptionId };
}

export async function merchantToken(config: AppConfig, merchantId: MerchantId): Promise<string> {
  return (await mintToken(config.auth, { role: "merchant", merchantId, actorId: "test-staff" }))
    .token;
}

export async function subscriberToken(config: AppConfig, merchantId: MerchantId): Promise<string> {
  const subscriberId = SubscriberId.parse("a2000000-0000-4000-8000-000000000001");
  return (await mintToken(config.auth, { role: "subscriber", merchantId, subscriberId })).token;
}
