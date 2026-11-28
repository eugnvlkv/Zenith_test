import type { OrderStatus } from "@zenith/shared";
import pg from "pg";
import { buildApp } from "../../src/app";
import { MerchantId, SubscriberId } from "../../src/auth/principal";
import { mintToken } from "../../src/auth/tokens";
import type { AppConfig } from "../../src/config";
import { bindPool, createDatabase } from "../../src/db";
import { silentLogger, testConfig } from "./app";

/** Integration tests only ever use TEST_DATABASE_URL: no fallback to the dev database. */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (url === undefined || url === "") {
    throw new Error("TEST_DATABASE_URL is not set: run `yarn db:test:prepare`");
  }
  return url;
}

/** The real app on the test database, wired the same way as server.ts. */
export function appWithDatabase() {
  const config = testConfig({ DATABASE_URL: testDatabaseUrl() });
  const db = createDatabase(config.db, silentLogger);
  bindPool(db.pool);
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

export async function merchantToken(config: AppConfig, merchantId: MerchantId): Promise<string> {
  return (await mintToken(config.auth, { role: "merchant", merchantId, actorId: "test-staff" }))
    .token;
}

export async function subscriberToken(config: AppConfig, merchantId: MerchantId): Promise<string> {
  const subscriberId = SubscriberId.parse("a2000000-0000-4000-8000-000000000001");
  return (await mintToken(config.auth, { role: "subscriber", merchantId, subscriberId })).token;
}
