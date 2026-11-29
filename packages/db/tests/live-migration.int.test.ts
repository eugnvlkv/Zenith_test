// The live migration of the cancellation-save flow on a copy of "production v1": the schema of 0001–0005
// with legacy cancellations, while v1 keeps writing between the steps. Sequential on purpose: every v1
// write happens at a known point (before the expand, between expand and backfill, while the backfill is
// paused, after it), so the test is deterministic. The tests share one scenario database and run in order.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseIfMissing, dropDatabase } from "../src/admin";
import {
  BACKFILL_JOB,
  backfillCancellationAttempts,
  parityReport,
  readParity,
  type BackfillOptions,
} from "../src/backfill";
import { migrate } from "../src/migrate";
import { MIGRATIONS_DIR } from "../src/paths";

const silent = (): void => undefined;
const CLEAN = { missing: 0, duplicates: 0, reasonMismatch: 0 };

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

/** The same server and role as `url`, another database. */
function onDatabase(url: string, name: string): string {
  const next = new URL(url);
  next.pathname = `/${name}`;
  return next.toString();
}

const database = `livemig_${randomBytes(6).toString("hex")}`;
const ownerUrl = (): string => onDatabase(requireEnv("TEST_DATABASE_URL"), database);
const appUrl = (): string => onDatabase(requireEnv("TEST_APP_DATABASE_URL"), database);
let created = false;
let ownerClient: pg.Client | undefined; // migrations, checks; a superuser, like the backfill's owner
let appPool: pg.Pool | undefined; // v1 and v2 writes, as zenith_app under row-level security

function owner(): pg.Client {
  if (ownerClient === undefined) throw new Error("the scenario database is not ready");
  return ownerClient;
}

function app(): pg.Pool {
  if (appPool === undefined) throw new Error("the scenario database is not ready");
  return appPool;
}

const backfill = (options: Partial<BackfillOptions> = {}) =>
  backfillCancellationAttempts({ databaseUrl: ownerUrl(), pauseMs: 0, log: silent, ...options });

// Production v1 data: 2 merchants with 60 subscriptions each. v1 canceled every third one and kept a
// reason on every sixth.
const LEGACY_DATA = `
  INSERT INTO merchants (id, name) VALUES
    ('d0000000-0000-4000-8000-000000000001', 'Live A'),
    ('e0000000-0000-4000-8000-000000000001', 'Live B');
  INSERT INTO plans (merchant_id, code, name, price_cents, currency, billing_interval, rank)
  SELECT id, 'pro', 'Pro', 2000, 'USD', 'month', 1 FROM merchants;
  INSERT INTO subscribers (merchant_id, email)
  SELECT m.id, 'subscriber-' || g || '@example.com' FROM merchants m, generate_series(1, 60) AS g;
  INSERT INTO subscriptions
    (merchant_id, subscriber_id, plan_id, status, current_period_end, canceled_at, cancel_reason)
  SELECT s.merchant_id, s.id, p.id,
         CASE WHEN s.n % 3 = 0 THEN 'canceled' ELSE 'active' END,
         now() + interval '10 days',
         CASE WHEN s.n % 3 = 0 THEN now() - make_interval(days => s.n) END,
         CASE WHEN s.n % 6 = 0 THEN 'legacy reason ' || s.n END
  FROM (SELECT id, merchant_id, (row_number() OVER (ORDER BY merchant_id, email))::int AS n
        FROM subscribers) s
  JOIN plans p ON p.merchant_id = s.merchant_id`;

const ACTIVE_SUBSCRIPTIONS = `
  SELECT id, merchant_id, subscriber_id FROM subscriptions
  WHERE status = 'active' ORDER BY id LIMIT $1`;
const ACTIVE_BEFORE = `
  SELECT id, merchant_id, subscriber_id FROM subscriptions
  WHERE status = 'active' AND id < $1 ORDER BY id DESC LIMIT 1`;
const ACTIVE_AFTER = `
  SELECT id, merchant_id, subscriber_id FROM subscriptions
  WHERE status = 'active' AND id > $1 ORDER BY id LIMIT 1`;
const ROWS_BY_SOURCE = `
  SELECT source, count(*)::int AS n FROM cancellation_attempts GROUP BY source ORDER BY source`;
const ATTEMPTS_OF = `
  SELECT source, reason_text FROM cancellation_attempts WHERE subscription_id = $1 ORDER BY created_at`;
const COUNT_ATTEMPTS_OF =
  "SELECT count(*)::int AS n FROM cancellation_attempts WHERE subscription_id = $1";
const CHECKPOINT = "SELECT last_id FROM backfill_progress WHERE job = $1";
const SOME_LEGACY_ROWS =
  "SELECT id FROM cancellation_attempts WHERE source = 'legacy' ORDER BY id LIMIT 3";
const DELETE_ATTEMPT = "DELETE FROM cancellation_attempts WHERE id = $1";
const INSERT_APP_TWIN = `
  INSERT INTO cancellation_attempts
    (merchant_id, subscription_id, subscriber_id, status, source, expires_at, resolved_at)
  SELECT merchant_id, subscription_id, subscriber_id, 'canceled', 'app', now(), resolved_at
  FROM cancellation_attempts WHERE id = $1`;
const CHANGE_REASON = "UPDATE cancellation_attempts SET reason_text = 'changed' WHERE id = $1";

// The tenant context the API sets for every transaction: a subscriber, or a merchant's staff.
const SET_TENANT =
  "SELECT set_config('app.merchant_id', $1, true), set_config('app.subscriber_id', $2, true)";
const MARK_V2_WRITER = "SELECT set_config('app.writer', 'cancellation_v2', true)";
// What v1 does when a subscription is canceled: one UPDATE of the subscription row, no status guard.
const V1_CANCEL =
  "UPDATE subscriptions SET status = 'canceled', canceled_at = now(), cancel_reason = $2 WHERE id = $1";
const V1_SET_REASON = "UPDATE subscriptions SET cancel_reason = $2 WHERE id = $1";
// What v2 (the switch) does on confirm: the attempt first, then the subscription. now() is fixed for the
// transaction, so resolved_at = canceled_at. cancel_reason is still written (dual-write until contract).
const V2_START_ATTEMPT = `
  INSERT INTO cancellation_attempts (merchant_id, subscription_id, subscriber_id, expires_at)
  VALUES ($1, $2, $3, now() + interval '30 minutes') RETURNING id`;
const V2_CONFIRM_ATTEMPT =
  "UPDATE cancellation_attempts SET status = 'canceled', reason_code = $2, resolved_at = now() WHERE id = $1";
const V2_CANCEL_SUBSCRIPTION =
  "UPDATE subscriptions SET status = 'canceled', canceled_at = now(), cancel_reason = $2 WHERE id = $1";

interface Subscription {
  id: string;
  merchant_id: string;
  subscriber_id: string;
}

async function activeSubscriptions(count: number): Promise<Subscription[]> {
  const { rows } = await owner().query<Subscription>(ACTIVE_SUBSCRIPTIONS, [count]);
  if (rows.length !== count) throw new Error(`expected ${count} active subscriptions`);
  return rows;
}

async function oneActive(sql: string, cursor: string): Promise<Subscription> {
  const row = (await owner().query<Subscription>(sql, [cursor])).rows[0];
  if (row === undefined) throw new Error("no active subscription on that side of the cursor");
  return row;
}

/** One transaction as zenith_app, as the subscriber (default) or as the merchant's staff. */
async function asTenant(
  sub: Subscription,
  fn: (client: pg.PoolClient) => Promise<void>,
  options: { staff?: boolean; v2Marker?: boolean } = {},
): Promise<void> {
  const client = await app().connect();
  try {
    await client.query("BEGIN");
    await client.query(SET_TENANT, [
      sub.merchant_id,
      options.staff === true ? "" : sub.subscriber_id,
    ]);
    if (options.v2Marker === true) await client.query(MARK_V2_WRITER);
    await fn(client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function v1Cancel(sub: Subscription, reason: string | null, staff = false): Promise<void> {
  await asTenant(
    sub,
    async (client) => {
      expect((await client.query(V1_CANCEL, [sub.id, reason])).rowCount).toBe(1);
    },
    { staff },
  );
}

async function v1SetReason(sub: Subscription, reason: string): Promise<void> {
  await asTenant(sub, async (client) => {
    expect((await client.query(V1_SET_REASON, [sub.id, reason])).rowCount).toBe(1);
  });
}

async function v2Confirm(sub: Subscription, reasonCode: string, v2Marker: boolean): Promise<void> {
  await asTenant(
    sub,
    async (client) => {
      const started = await client.query<{ id: string }>(V2_START_ATTEMPT, [
        sub.merchant_id,
        sub.id,
        sub.subscriber_id,
      ]);
      await client.query(V2_CONFIRM_ATTEMPT, [started.rows[0]?.id, reasonCode]);
      expect((await client.query(V2_CANCEL_SUBSCRIPTION, [sub.id, reasonCode])).rowCount).toBe(1);
    },
    { v2Marker },
  );
}

async function attemptsOf(
  sub: Subscription,
): Promise<{ source: string; reason_text: string | null }[]> {
  return (
    await owner().query<{ source: string; reason_text: string | null }>(ATTEMPTS_OF, [sub.id])
  ).rows;
}

beforeAll(async () => {
  await createDatabaseIfMissing(ownerUrl());
  created = true;
  await migrate({ databaseUrl: ownerUrl(), dir: MIGRATIONS_DIR, to: "0005", log: silent });
  ownerClient = new pg.Client({ connectionString: ownerUrl() });
  await ownerClient.connect();
  await ownerClient.query(LEGACY_DATA);
  appPool = new pg.Pool({ connectionString: appUrl(), max: 2 });
}, 60_000);

afterAll(async () => {
  await appPool?.end();
  await ownerClient?.end();
  if (created) await dropDatabase(ownerUrl());
});

// Vitest runs the tests of a file one after another, in this order: each builds on the previous one.
describe("live migration: expand, backfill, switch", () => {
  it("refuses to backfill or report parity before the expand", async () => {
    await expect(readParity(ownerUrl())).rejects.toThrow(/expand migrations/);
    await expect(backfill()).rejects.toThrow(/expand migrations/);
  });

  it("records every v1 cancellation exactly once, whenever and however v1 wrote it", async () => {
    const [s1, s2, s3, s4, s5, s6] = await activeSubscriptions(6);
    if (s1 === undefined || s2 === undefined || s3 === undefined) throw new Error("no fixtures");
    if (s4 === undefined || s5 === undefined || s6 === undefined) throw new Error("no fixtures");

    await v1Cancel(s1, "before the expand");
    await migrate({ databaseUrl: ownerUrl(), dir: MIGRATIONS_DIR, log: silent }); // expand: 0006–0010

    // v1 keeps working on the expanded schema; the capture trigger records its writes.
    await v1Cancel(s2, "during the transition");
    await v1Cancel(s3, null);
    await v1SetReason(s3, "reason added later");
    // Parity sees what is not migrated yet: the 40 historical cancellations and s1.
    expect(await parityReport(owner())).toEqual({ missing: 41, duplicates: 0, reasonMismatch: 0 });

    const result = await backfill({ batchSize: 7 });
    // 40 historical cancellations + s1. s2 and s3 were already recorded by the trigger.
    expect(result).toMatchObject({ done: true, scanned: 120, inserted: 41, batches: 18 });

    await v1Cancel(s4, "after the backfill", true); // by the merchant's staff; only the trigger sees it
    await v1Cancel(s2, "submitted twice"); // a retry moves canceled_at: still one row for s2
    await v2Confirm(s5, "not_using", true); // the switch: v2 marks its writes
    await v2Confirm(s6, "other", false); // a v2 without the marker: the trigger's guard holds
    await v1SetReason(s6, "edited by a v1 pod"); // during a rolling deploy: kept on v2's attempt

    expect(await parityReport(owner())).toEqual(CLEAN);
    // Legacy: 40 + s1, s2, s3, s4. App: s5 and s6, none of them duplicated as legacy.
    expect((await owner().query(ROWS_BY_SOURCE)).rows).toEqual([
      { source: "app", n: 2 },
      { source: "legacy", n: 44 },
    ]);
    expect(await attemptsOf(s2)).toEqual([{ source: "legacy", reason_text: "submitted twice" }]);
    expect(await attemptsOf(s6)).toEqual([{ source: "app", reason_text: "edited by a v1 pod" }]);
  });

  it("leaves writes marked by v2 to v2: the marker alone keeps the trigger out", async () => {
    const [sub] = await activeSubscriptions(1);
    if (sub === undefined) throw new Error("no fixtures");
    const client = await app().connect();
    try {
      await client.query("BEGIN");
      await client.query(SET_TENANT, [sub.merchant_id, sub.subscriber_id]);
      await client.query(MARK_V2_WRITER);
      // No attempt first, so the guard cannot match: only the marker can skip this write.
      await client.query(V1_CANCEL, [sub.id, "marked"]);
      expect((await client.query(COUNT_ATTEMPTS_OF, [sub.id])).rows).toEqual([{ n: 0 }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("resumes from its checkpoint, and records v1 writes on both sides of the cursor once", async () => {
    const controller = new AbortController();
    const first = await backfill({
      batchSize: 50,
      restart: true,
      signal: controller.signal,
      log: (message) => {
        if (message.startsWith("batch 1:")) controller.abort(); // Ctrl-C after the first batch
      },
    });
    expect(first).toMatchObject({ done: false, batches: 1, scanned: 50, inserted: 0 });

    // While the backfill is paused, v1 cancels one subscription it has passed and one it has not.
    const cursor = (await owner().query<{ last_id: string }>(CHECKPOINT, [BACKFILL_JOB])).rows[0];
    if (cursor === undefined) throw new Error("no checkpoint");
    await v1Cancel(await oneActive(ACTIVE_BEFORE, cursor.last_id), "behind the cursor");
    await v1Cancel(await oneActive(ACTIVE_AFTER, cursor.last_id), "ahead of the cursor");

    const rest = await backfill({ batchSize: 50 });
    expect(rest).toMatchObject({ done: true, scanned: 70, inserted: 0 }); // the trigger had both

    expect(await backfill()).toMatchObject({ done: true, batches: 0 }); // already done
    expect(await parityReport(owner())).toEqual(CLEAN);
  });

  it("keeps v1 working with the new paused status (N-1)", async () => {
    const [paused, other] = await activeSubscriptions(2);
    if (paused === undefined || other === undefined) throw new Error("no fixtures");
    await owner().query(
      "UPDATE subscriptions SET status = 'paused', pause_resumes_at = now() + interval '30 days' WHERE id = $1",
      [paused.id],
    );
    // v1 does not know pause_resumes_at and leaves it set: the one-directional CHECK lets it cancel.
    await v1Cancel(paused, "canceled while paused");
    // A paused subscription without a resume date is still refused.
    await expect(
      owner().query("UPDATE subscriptions SET status = 'paused' WHERE id = $1", [other.id]),
    ).rejects.toMatchObject({ code: "23514", constraint: "subscriptions_pause_check" });

    expect(await parityReport(owner())).toEqual(CLEAN);
  });

  it("reports a missing, a duplicated and a changed cancellation", async () => {
    await owner().query("BEGIN");
    try {
      const rows = (await owner().query<{ id: string }>(SOME_LEGACY_ROWS)).rows;
      const [a, b, c] = rows.map((row) => row.id);
      if (a === undefined || b === undefined || c === undefined)
        throw new Error("need 3 legacy rows");
      await owner().query(DELETE_ATTEMPT, [a]);
      await owner().query(INSERT_APP_TWIN, [b]);
      await owner().query(CHANGE_REASON, [c]);
      expect(await parityReport(owner())).toEqual({ missing: 1, duplicates: 1, reasonMismatch: 1 });
    } finally {
      await owner().query("ROLLBACK");
    }
    expect(await parityReport(owner())).toEqual(CLEAN);
  });

  it("fails loudly instead of reporting zeros for a role that does not bypass row-level security", async () => {
    await expect(readParity(appUrl())).rejects.toMatchObject({ code: "42501" });
  });
});
