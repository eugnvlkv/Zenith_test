// Tenant isolation enforced by Postgres itself. These tests talk to the database directly as the
// runtime role zenith_app, bypassing all API code: the guarantees hold even if the code forgets them.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createMerchant,
  createOrders,
  createSubscription,
  fixturePool,
  testAppDatabaseUrl,
} from "./helpers/db";

let owner: pg.Pool;
let runtime: pg.Pool;

beforeAll(() => {
  owner = fixturePool();
  runtime = new pg.Pool({ connectionString: testAppDatabaseUrl(), max: 2 });
});

afterAll(async () => {
  await owner.end();
  await runtime.end();
});

interface TenantContext {
  merchantId?: string;
  subscriberId?: string;
}

/** Runs `fn` as zenith_app in one transaction with the given tenant context, then rolls back. */
async function asRuntime<T>(
  context: TenantContext,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await runtime.connect();
  try {
    await client.query("BEGIN");
    if (context.merchantId !== undefined) {
      await client.query(
        "SELECT set_config('app.merchant_id', $1, true), set_config('app.subscriber_id', $2, true)",
        [context.merchantId, context.subscriberId ?? ""],
      );
    }
    return await fn(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const VISIBLE_ROWS = `
  SELECT (SELECT count(*) FROM merchants)::int     AS merchants,
         (SELECT count(*) FROM plans)::int         AS plans,
         (SELECT count(*) FROM subscribers)::int   AS subscribers,
         (SELECT count(*) FROM subscriptions)::int AS subscriptions,
         (SELECT count(*) FROM orders)::int        AS orders`;

describe("tenant isolation in Postgres (row-level security)", () => {
  it("runs the API as a role that is not superuser, cannot bypass RLS and owns no table", async () => {
    const { rows } = await owner.query(`
      SELECT r.rolsuper, r.rolbypassrls,
             (SELECT count(*) FROM pg_class c WHERE c.relowner = r.oid)::int AS owned_tables
      FROM pg_roles r WHERE r.rolname = 'zenith_app'`);
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false, owned_tables: 0 }]);
  });

  it("has RLS enabled and forced on every tenant table (including future ones)", async () => {
    const { rows } = await owner.query(`
      SELECT c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND (c.relname = 'merchants' OR EXISTS (
              SELECT 1 FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attname = 'merchant_id' AND NOT a.attisdropped))
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`);
    expect(rows).toEqual([]);
  });

  it("shows nothing and accepts no writes without a tenant context", async () => {
    const merchant = await createMerchant(owner);
    await createOrders(owner, merchant, [{}]);
    await createSubscription(owner, merchant);
    await asRuntime({}, async (c) => {
      const { rows } = await c.query(VISIBLE_ROWS);
      expect(rows).toEqual([
        { merchants: 0, plans: 0, subscribers: 0, subscriptions: 0, orders: 0 },
      ]);
      await expect(
        c.query("INSERT INTO subscribers (merchant_id, email) VALUES ($1, 'x@example.com')", [
          merchant,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("shows a merchant only its own rows, even for a query without WHERE", async () => {
    const mine = await createMerchant(owner);
    const other = await createMerchant(owner);
    await createOrders(owner, mine, [{}, {}]);
    await createOrders(owner, other, [{}, {}, {}]);
    const rows = await asRuntime({ merchantId: mine }, async (c) => {
      const result = await c.query<{ merchant_id: string; n: number }>(
        "SELECT merchant_id, count(*)::int AS n FROM orders GROUP BY merchant_id",
      );
      return result.rows;
    });
    expect(rows).toEqual([{ merchant_id: mine, n: 2 }]);
  });

  it("never lets a merchant write into or change another tenant's rows", async () => {
    const mine = await createMerchant(owner);
    const other = await createMerchant(owner);
    const theirs = await createSubscription(owner, other);
    await asRuntime({ merchantId: mine }, async (c) => {
      const updated = await c.query("UPDATE subscriptions SET status = 'past_due' WHERE id = $1", [
        theirs.subscriptionId,
      ]);
      expect(updated.rowCount).toBe(0); // invisible, so nothing to update
      await expect(
        c.query(
          "INSERT INTO subscribers (merchant_id, email) VALUES ($1, 'intruder@example.com')",
          [other],
        ),
      ).rejects.toMatchObject({ code: "42501" }); // new row violates row-level security policy
    });
  });

  it("shows a subscriber only their own subscription and no orders", async () => {
    const merchant = await createMerchant(owner);
    const mine = await createSubscription(owner, merchant);
    await createSubscription(owner, merchant); // another subscriber of the same merchant
    await createOrders(owner, merchant, [{}]);
    const seen = await asRuntime(
      { merchantId: merchant, subscriberId: mine.subscriberId },
      async (c) => {
        const subscriptions = await c.query<{ id: string }>("SELECT id FROM subscriptions");
        const { rows } = await c.query<{ orders: number; plans: number }>(
          "SELECT (SELECT count(*) FROM orders)::int AS orders, (SELECT count(*) FROM plans)::int AS plans",
        );
        return { subscriptions: subscriptions.rows.map((r) => r.id), ...rows[0] };
      },
    );
    expect(seen).toEqual({ subscriptions: [mine.subscriptionId], orders: 0, plans: 2 });
  });

  it("forgets the tenant when the transaction ends, on the same connection", async () => {
    const merchant = await createMerchant(owner);
    await createOrders(owner, merchant, [{}]);
    const client = await runtime.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.merchant_id', $1, true)", [merchant]);
      await client.query("COMMIT");
      const { rows } = await client.query(
        "SELECT current_setting('app.merchant_id', true) AS setting, (SELECT count(*) FROM orders)::int AS orders",
      );
      expect(rows).toEqual([{ setting: "", orders: 0 }]);
    } finally {
      client.release();
    }
  });

  it("rejects a subscription that points to another merchant's plan (composite foreign key)", async () => {
    const mine = await createMerchant(owner);
    const other = await createMerchant(owner);
    const theirs = await createSubscription(owner, other);
    const subscriber = await owner.query<{ id: string }>(
      "INSERT INTO subscribers (merchant_id, email) VALUES ($1, 'cross@example.com') RETURNING id",
      [mine],
    );
    await expect(
      owner.query(
        `INSERT INTO subscriptions (merchant_id, subscriber_id, plan_id, current_period_end)
         VALUES ($1, $2, $3, now())`,
        [mine, subscriber.rows[0]?.id, theirs.planId],
      ),
    ).rejects.toMatchObject({ code: "23503" }); // foreign key violation
  });
});
