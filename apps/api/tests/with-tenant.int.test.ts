// db.withTenant(): the only path from the API to Postgres, running as the runtime role zenith_app.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MerchantId, type MerchantPrincipal } from "../src/auth/principal";
import { createDatabase, type Database, type Tx } from "../src/db";
import { silentLogger, testConfig } from "./helpers/app";
import { createMerchant, createOrders, fixturePool, testAppDatabaseUrl } from "./helpers/db";

let fixtures: pg.Pool;
let db: Database;

beforeAll(() => {
  fixtures = fixturePool();
  // One connection only: every unit of work reuses the same connection, the worst case for leaks.
  db = createDatabase(
    testConfig({ APP_DATABASE_URL: testAppDatabaseUrl(), DB_POOL_MAX: "1" }).db,
    silentLogger,
  );
});

afterAll(async () => {
  await db.close();
  await fixtures.end();
});

const merchant = (id: string): MerchantPrincipal => ({
  role: "merchant",
  merchantId: MerchantId.parse(id),
  actorId: "test",
});

const merchantsWithOrders = (tx: Tx) =>
  tx
    .query<{ merchant_id: string }>("SELECT DISTINCT merchant_id FROM orders")
    .then((rows) => rows.map((row) => row.merchant_id));

describe("db.withTenant", () => {
  it("scopes the whole unit of work to the principal's merchant", async () => {
    const a = await createMerchant(fixtures);
    const b = await createMerchant(fixtures);
    await createOrders(fixtures, a, [{}]);
    await createOrders(fixtures, b, [{}]);
    expect(await db.withTenant(merchant(a), merchantsWithOrders)).toEqual([a]);
  });

  it("keeps interleaved units of work apart on one shared connection", async () => {
    const a = await createMerchant(fixtures);
    const b = await createMerchant(fixtures);
    await createOrders(fixtures, a, [{}]);
    await createOrders(fixtures, b, [{}]);
    const results = await Promise.all(
      [a, b, a, b].map((id) => db.withTenant(merchant(id), merchantsWithOrders)),
    );
    expect(results).toEqual([[a], [b], [a], [b]]);
  });

  it("rolls back everything when the callback throws", async () => {
    const a = await createMerchant(fixtures);
    await expect(
      db.withTenant(merchant(a), async (tx) => {
        await tx.query(
          "INSERT INTO subscribers (merchant_id, email) VALUES ($1, 'rollback@example.com')",
          [tx.principal.merchantId],
        );
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const { rows } = await fixtures.query(
      "SELECT count(*)::int AS n FROM subscribers WHERE merchant_id = $1",
      [a],
    );
    expect(rows).toEqual([{ n: 0 }]);
  });

  it("refuses writes in a read-only unit of work", async () => {
    const a = await createMerchant(fixtures);
    await expect(
      db.withTenant(
        merchant(a),
        (tx) =>
          tx.query("INSERT INTO subscribers (merchant_id, email) VALUES ($1, 'ro@example.com')", [
            tx.principal.merchantId,
          ]),
        { readOnly: true },
      ),
    ).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });

  it("refuses to run a query on a Tx that escaped its callback", async () => {
    const a = await createMerchant(fixtures);
    const leaked = await db.withTenant(merchant(a), (tx) => Promise.resolve(tx));
    await expect(leaked.query("SELECT 1")).rejects.toThrow(/This Tx is closed/);
  });

  it("returns bigint money as a number and refuses values JS cannot hold exactly", async () => {
    const a = await createMerchant(fixtures);
    expect(await db.withTenant(merchant(a), (tx) => tx.query("SELECT 1999::bigint AS v"))).toEqual([
      { v: 1999 },
    ]);
    await expect(
      db.withTenant(merchant(a), (tx) => tx.query("SELECT 9007199254740993::bigint AS v")),
    ).rejects.toThrow(RangeError);
  });
});
