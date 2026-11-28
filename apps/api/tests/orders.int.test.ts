// One test per issue of the Part 1 module (numbers as in docs/part1-bugfixes.md). Run against the
// original module from the previous commit, every test except #10 fails.
import { OrdersPage } from "@zenith/shared";
import type pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MerchantId } from "../src/auth/principal";
import { jsonBody } from "./helpers/app";
import {
  appWithDatabase,
  createMerchant,
  createOrders,
  fixturePool,
  merchantToken,
  subscriberToken,
} from "./helpers/db";

let ctx: ReturnType<typeof appWithDatabase>;
let fixtures: pg.Pool;

beforeAll(() => {
  ctx = appWithDatabase();
  fixtures = fixturePool();
});

afterAll(async () => {
  await ctx.db.close();
  await fixtures.end();
});

async function list(merchantId: MerchantId, query = "") {
  const token = await merchantToken(ctx.config, merchantId);
  return request(ctx.app).get(`/v1/orders${query}`).set("Authorization", `Bearer ${token}`);
}

async function idsInDatabaseOrder(merchantId: string): Promise<string[]> {
  const { rows } = await fixtures.query<{ id: string }>(
    "SELECT id FROM orders WHERE merchant_id = $1 ORDER BY created_at DESC, id DESC",
    [merchantId],
  );
  return rows.map((row) => row.id);
}

describe("GET /v1/orders (Part 1, fixed)", () => {
  it('#1 returns the merchant\'s orders (the original answered {"orders":{}})', async () => {
    const merchant = await createMerchant(fixtures);
    const ids = await createOrders(fixtures, merchant, [{ status: "paid" }, { status: "pending" }]);
    const res = await list(merchant);
    expect(res.status).toBe(200);
    expect(OrdersPage.parse(res.body).orders.map((o) => o.id)).toEqual(
      await idsInDatabaseOrder(merchant),
    );
    expect(ids).toHaveLength(2);
  });

  it("#2 never returns another merchant's orders", async () => {
    const mine = await createMerchant(fixtures);
    const other = await createMerchant(fixtures);
    await createOrders(fixtures, mine, [{ status: "paid" }, { status: "paid" }]);
    await createOrders(fixtures, other, [
      { status: "paid" },
      { status: "paid" },
      { status: "paid" },
    ]);

    const page = OrdersPage.parse((await list(mine, "?status=paid")).body);
    expect(page.orders.map((o) => o.id)).toEqual(await idsInDatabaseOrder(mine));
  });

  // A harmless stacked statement on purpose: run against the original module, a destructive payload
  // would wreck the shared test database and make every later test fail for the wrong reason.
  it.each(["' OR '1'='1", "x'; SELECT 1; --"])(
    "#3 rejects the injection payload %j with 400",
    async (payload) => {
      const merchant = await createMerchant(fixtures);
      const res = await list(merchant, `?status=${encodeURIComponent(payload)}`);
      expect(res.status).toBe(400);
      expect(jsonBody(res)).toMatchObject({ code: "validation-error" });
    },
  );

  it("#3 never runs a stacked statement", async () => {
    const attacker = await createMerchant(fixtures);
    const victim = await createMerchant(fixtures);
    const [victimOrder] = await createOrders(fixtures, victim, [{ status: "paid" }]);
    const payload = `x'; UPDATE orders SET status = 'failed' WHERE merchant_id = '${victim}'; --`;

    const res = await list(attacker, `?status=${encodeURIComponent(payload)}`);
    // The original fired the query without awaiting it: give it time to run before checking the data.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { rows } = await fixtures.query<{ status: string }>(
      "SELECT status FROM orders WHERE id = $1",
      [victimOrder],
    );
    expect(rows[0]?.status).toBe("paid");
    expect(res.status).toBe(400);
  });

  it("#4 turns a database error into a 500 and keeps serving", async () => {
    const merchant = await createMerchant(fixtures);
    const failure = Object.assign(new Error('relation "orders" does not exist'), { code: "42P01" });
    vi.spyOn(ctx.db.pool, "query").mockRejectedValueOnce(failure);

    const failed = await list(merchant);
    expect(failed.status).toBe(500);
    expect(jsonBody(failed)).toMatchObject({ code: "internal" });
    expect(failed.text).not.toContain("relation");
    expect(failed.text).not.toContain("42P01");
    expect((await list(merchant)).status).toBe(200); // the process is still alive
  });

  it("#5 lets only a merchant list orders", async () => {
    const merchant = await createMerchant(fixtures);
    expect((await request(ctx.app).get("/v1/orders")).status).toBe(401);
    const token = await subscriberToken(ctx.config, merchant);
    const res = await request(ctx.app).get("/v1/orders").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it.each([
    ["a repeated status", "?status=paid&status=pending"],
    ["an empty status", "?status="],
    ["an unknown status", "?status=shipped"],
    ["a limit of 0", "?limit=0"],
    ["a limit above 100", "?limit=101"],
    ["a non-numeric limit", "?limit=ten"],
    ["a malformed cursor", "?cursor=not-a-cursor"],
    ["a merchant_id from the client", "?merchant_id=b0000000-0000-4000-8000-000000000001"],
  ])("#6 rejects %s with 400", async (_name, query) => {
    const merchant = await createMerchant(fixtures);
    expect((await list(merchant, query)).status).toBe(400);
  });

  it("#6 lists every status when none is given (the original filtered on 'undefined')", async () => {
    const merchant = await createMerchant(fixtures);
    await createOrders(fixtures, merchant, [{ status: "paid" }, { status: "refunded" }]);
    expect(OrdersPage.parse((await list(merchant)).body).orders).toHaveLength(2);
  });

  it("#7 pages newest first without gaps or duplicates, even within one millisecond", async () => {
    const merchant = await createMerchant(fixtures);
    await createOrders(fixtures, merchant, [
      { createdAt: "2026-01-01T00:00:00.000101Z" },
      { createdAt: "2026-01-01T00:00:00.000102Z" }, // same millisecond, different microseconds
      { createdAt: "2026-01-01T00:00:00.000103Z" },
      { createdAt: "2026-01-02T00:00:00Z" },
      { createdAt: "2026-01-02T00:00:00Z" }, // identical timestamp: the id breaks the tie
    ]);

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 10; pages++) {
      const query: string = cursor === null ? "?limit=2" : `?limit=2&cursor=${cursor}`;
      const page = OrdersPage.parse((await list(merchant, query)).body);
      seen.push(...page.orders.map((o) => o.id));
      cursor = page.next_cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual(await idsInDatabaseOrder(merchant));
    expect(new Set(seen).size).toBe(5);
  });

  it("#7 returns at most 50 orders by default and 100 at most", async () => {
    const merchant = await createMerchant(fixtures);
    await fixtures.query(
      "INSERT INTO orders (merchant_id, total_cents, status) SELECT $1, 100, 'paid' FROM generate_series(1, 120)",
      [merchant],
    );
    const firstPage = OrdersPage.parse((await list(merchant)).body);
    expect(firstPage.orders).toHaveLength(50);
    expect(firstPage.next_cursor).not.toBeNull();
    expect(OrdersPage.parse((await list(merchant, "?limit=100")).body).orders).toHaveLength(100);
  });

  it("#8 returns money as a number of cents, not a string", async () => {
    const merchant = await createMerchant(fixtures);
    await createOrders(fixtures, merchant, [{ totalCents: 1999 }]);
    const page = OrdersPage.parse((await list(merchant)).body);
    expect(page.orders[0]?.total_cents).toBe(1999);
  });

  it("#9 returns exactly { orders, next_cursor }, nothing from the database driver", async () => {
    const merchant = await createMerchant(fixtures);
    await createOrders(fixtures, merchant, [{ status: "paid" }]);
    const body = jsonBody(await list(merchant));
    expect(Object.keys(body).sort()).toEqual(["next_cursor", "orders"]);
    // strictObject: any extra field (rowCount, fields, command, created_at_key…) fails the parse
    expect(() => OrdersPage.parse(body)).not.toThrow();
  });

  it("#10 tells caches not to store tenant data", async () => {
    const merchant = await createMerchant(fixtures);
    expect((await list(merchant)).get("Cache-Control")).toBe("no-store");
  });
});
