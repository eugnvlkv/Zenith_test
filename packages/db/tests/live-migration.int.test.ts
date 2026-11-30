// The live migration of the cancellation-save flow on a copy of "production v1": the schema of 0001–0005
// with legacy cancellations, while v1 keeps writing between the steps. Sequential on purpose: every v1
// write happens at a known point (before the expand, between expand and backfill, while the backfill is
// paused, after it), so the test is deterministic. Then the contract: v3 ships first, the gate of 0011
// refuses an unclean parity and changes nothing, the recovery, 0011 itself, and what is left after it.
// The tests share one scenario database and run in order.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseIfMissing, dropDatabase } from "../src/admin";
import {
  BACKFILL_JOB,
  backfillCancellationAttempts,
  parityReport,
  readParity,
  transitionState,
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
// Legacy attempts picked by what they hold, so that each check is hit in the direction that loses data: a
// reason on the subscription row that its attempt no longer carries.
const LEGACY_WITH_REASON = `
  SELECT a.id FROM cancellation_attempts a
  JOIN subscriptions s ON s.merchant_id = a.merchant_id AND s.id = a.subscription_id
  WHERE a.source = 'legacy' AND s.cancel_reason IS NOT NULL
  ORDER BY s.cancel_reason LIMIT 2`;
const LEGACY_WITHOUT_REASON = `
  SELECT a.id FROM cancellation_attempts a
  JOIN subscriptions s ON s.merchant_id = a.merchant_id AND s.id = a.subscription_id
  WHERE a.source = 'legacy' AND s.cancel_reason IS NULL
  ORDER BY s.id LIMIT 1`;
const DELETE_ATTEMPT = "DELETE FROM cancellation_attempts WHERE id = $1";
const INSERT_APP_TWIN = `
  INSERT INTO cancellation_attempts
    (merchant_id, subscription_id, subscriber_id, status, source, expires_at, resolved_at)
  SELECT merchant_id, subscription_id, subscriber_id, 'canceled', 'app', now(), resolved_at
  FROM cancellation_attempts WHERE id = $1`;
const DROP_REASON = "UPDATE cancellation_attempts SET reason_text = NULL WHERE id = $1";
// A legacy copy of an app attempt: the duplicate the runbook's repair is written for.
const INSERT_LEGACY_TWIN = `
  INSERT INTO cancellation_attempts
    (merchant_id, subscription_id, subscriber_id, status, source, presented_offers, reason_text,
     started_at, resolved_at)
  SELECT a.merchant_id, a.subscription_id, a.subscriber_id, 'canceled', 'legacy', '[]'::jsonb,
         s.cancel_reason, a.resolved_at, a.resolved_at
  FROM cancellation_attempts a
  JOIN subscriptions s ON s.merchant_id = a.merchant_id AND s.id = a.subscription_id
  WHERE a.id = $1`;
const V3_ATTEMPT =
  "SELECT id FROM cancellation_attempts WHERE source = 'app' AND reason_code = 'missing_features'";
const APP_WITH_V1_REASON =
  "SELECT id FROM cancellation_attempts WHERE source = 'app' AND reason_text = 'edited by a v1 pod'";
// The repairs of docs/part2-migrations.md, as written there.
const REPAIR_DUPLICATES = `
  DELETE FROM cancellation_attempts l USING cancellation_attempts a
  WHERE l.source = 'legacy' AND a.source = 'app' AND l.status = 'canceled' AND a.status = 'canceled'
    AND l.merchant_id = a.merchant_id AND l.subscription_id = a.subscription_id
    AND l.resolved_at = a.resolved_at`;
const REPAIR_REASONS = `
  UPDATE cancellation_attempts a SET reason_text = s.cancel_reason
  FROM (SELECT merchant_id, id, canceled_at, cancel_reason FROM subscriptions
        WHERE status = 'canceled' FOR SHARE) s
  WHERE a.merchant_id = s.merchant_id AND a.subscription_id = s.id AND a.source = 'legacy'
    AND a.resolved_at = s.canceled_at AND a.reason_text IS DISTINCT FROM s.cancel_reason`;
const REPAIR_APP_REASONS = `
  UPDATE cancellation_attempts a SET reason_text = left(s.cancel_reason, 2000)
  FROM (SELECT merchant_id, id, canceled_at, cancel_reason FROM subscriptions
        WHERE status = 'canceled' AND cancel_reason IS NOT NULL FOR SHARE) s
  WHERE a.merchant_id = s.merchant_id AND a.subscription_id = s.id AND a.source = 'app'
    AND a.status = 'canceled' AND a.resolved_at = s.canceled_at
    AND coalesce(a.reason_text, a.reason_code) IS DISTINCT FROM left(s.cancel_reason, 2000)`;
// What the contract removes, and what it must keep.
const LEGACY_MACHINERY = `
  SELECT EXISTS (SELECT 1 FROM pg_attribute
                 WHERE attrelid = 'subscriptions'::regclass AND attname = 'cancel_reason'
                   AND NOT attisdropped) AS legacy_column,
         EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgname = 'subscriptions_capture_legacy_cancellation') AS capture_trigger,
         to_regprocedure('capture_legacy_cancellation()') IS NOT NULL AS capture_function,
         to_regclass('backfill_progress') IS NOT NULL AS checkpoint_table`;
const ALL_THERE = {
  legacy_column: true,
  capture_trigger: true,
  capture_function: true,
  checkpoint_table: true,
};
const ALL_GONE = {
  legacy_column: false,
  capture_trigger: false,
  capture_function: false,
  checkpoint_table: false,
};
const APPLIED = "SELECT version FROM schema_migrations ORDER BY version";
// Every cancellation with its reason: on the subscription row before the contract, on its attempt after it
// (v1's free text on a legacy attempt; a v2 attempt's own text, or its code when it has no text).
const REASONS_BEFORE = `
  SELECT id, cancel_reason AS reason FROM subscriptions WHERE status = 'canceled' ORDER BY id`;
const REASONS_AFTER = `
  SELECT s.id, coalesce(a.reason_text, a.reason_code) AS reason
  FROM subscriptions s
  JOIN cancellation_attempts a
    ON a.merchant_id = s.merchant_id AND a.subscription_id = s.id
   AND a.status = 'canceled' AND a.resolved_at = s.canceled_at
  WHERE s.status = 'canceled'
  ORDER BY s.id`;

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
// v3, released before the contract (R3a): the same order as v2, without the marker and the dual-write, as
// apps/api/src/repositories/cancellation.ts cancels.
const V3_CANCEL_SUBSCRIPTION = `
  UPDATE subscriptions SET status = 'canceled', canceled_at = now(), pause_resumes_at = NULL
  WHERE id = $1 AND status <> 'canceled'`;

interface Subscription {
  id: string;
  merchant_id: string;
  subscriber_id: string;
}

interface Reason {
  id: string;
  reason: string | null;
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

async function v3Confirm(sub: Subscription, reasonCode: string): Promise<void> {
  await asTenant(sub, async (client) => {
    const started = await client.query<{ id: string }>(V2_START_ATTEMPT, [
      sub.merchant_id,
      sub.id,
      sub.subscriber_id,
    ]);
    await client.query(V2_CONFIRM_ATTEMPT, [started.rows[0]?.id, reasonCode]);
    expect((await client.query(V3_CANCEL_SUBSCRIPTION, [sub.id])).rowCount).toBe(1);
  });
}

const migrateAll = () => migrate({ databaseUrl: ownerUrl(), dir: MIGRATIONS_DIR, log: silent });

async function legacyMachinery(): Promise<Record<string, boolean>[]> {
  return (await owner().query<Record<string, boolean>>(LEGACY_MACHINERY)).rows;
}

/** 0011 refuses with these counts, and nothing has changed: the transition is still in place. */
async function expectGateToRefuse(counts: string): Promise<void> {
  await expect(migrateAll()).rejects.toThrow(
    `contract gate failed: ${counts}. Nothing was changed`,
  );
  expect(await legacyMachinery()).toEqual([ALL_THERE]);
  expect((await owner().query<{ version: string }>(APPLIED)).rows.at(-1)).toEqual({
    version: "0010",
  });
  expect(await transitionState(owner())).toBe("in-transition");
}

async function ids(sql: string): Promise<string[]> {
  return (await owner().query<{ id: string }>(sql)).rows.map((row) => row.id);
}

async function oneId(sql: string): Promise<string> {
  const [id] = await ids(sql);
  if (id === undefined) throw new Error("no such row in the scenario");
  return id;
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

  it("refuses on a database that was never migrated, too", async () => {
    const empty = onDatabase(requireEnv("TEST_DATABASE_URL"), `${database}_empty`);
    await createDatabaseIfMissing(empty);
    try {
      await expect(readParity(empty)).rejects.toThrow(/expand migrations/);
      await expect(
        backfillCancellationAttempts({ databaseUrl: empty, log: silent }),
      ).rejects.toThrow(/expand migrations/);
    } finally {
      await dropDatabase(empty);
    }
  });

  it("records every v1 cancellation exactly once, whenever and however v1 wrote it", async () => {
    const [s1, s2, s3, s4, s5, s6] = await activeSubscriptions(6);
    if (s1 === undefined || s2 === undefined || s3 === undefined) throw new Error("no fixtures");
    if (s4 === undefined || s5 === undefined || s6 === undefined) throw new Error("no fixtures");

    await v1Cancel(s1, "before the expand");
    await migrate({ databaseUrl: ownerUrl(), dir: MIGRATIONS_DIR, to: "0010", log: silent }); // expand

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
      const [lost, gone] = await ids(LEGACY_WITH_REASON);
      if (lost === undefined || gone === undefined)
        throw new Error("need 2 legacy rows with a reason");
      await owner().query(DELETE_ATTEMPT, [gone]);
      await owner().query(INSERT_APP_TWIN, [await oneId(LEGACY_WITHOUT_REASON)]);
      await owner().query(DROP_REASON, [lost]);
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

describe("live migration: contract", () => {
  it("ships v3 first (R3a): without the marker and the dual-write, its cancellations stay single", async () => {
    const [sub] = await activeSubscriptions(1);
    if (sub === undefined) throw new Error("no fixtures");
    await v3Confirm(sub, "missing_features");
    // The trigger still runs for v3's write; its guard finds v3's attempt and records nothing more.
    expect(await attemptsOf(sub)).toEqual([{ source: "app", reason_text: null }]);
    expect(await parityReport(owner())).toEqual(CLEAN);
  });

  it("runs its gate without row-level security: a role that does not bypass it gets an error, not zeros", async () => {
    const contract = await readFile(join(MIGRATIONS_DIR, "0011_cancellation_contract.sql"), "utf8");
    const client = await app().connect();
    try {
      await client.query("BEGIN");
      // zenith_app is subject to row-level security, as a table owner without BYPASSRLS is under FORCE.
      await expect(client.query(contract)).rejects.toThrow(/row-level security/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await legacyMachinery()).toEqual([ALL_THERE]);
  });

  it("refuses to contract while parity is not clean, and changes nothing", async () => {
    // One problem at a time, each in the direction that loses data, so that each check of the gate has to
    // fire on its own; after each, the recovery the gate's message asks for, as the runbook writes it.
    await owner().query(DELETE_ATTEMPT, [await oneId(LEGACY_WITH_REASON)]); // a cancellation lost
    await expectGateToRefuse("1 missing, 0 duplicated, 0 with another reason");
    expect(await backfill({ restart: true })).toMatchObject({ done: true, inserted: 1 });

    await owner().query(INSERT_LEGACY_TWIN, [await oneId(V3_ATTEMPT)]); // v3's cancellation, twice
    await expectGateToRefuse("0 missing, 1 duplicated, 0 with another reason");
    await owner().query(REPAIR_DUPLICATES);

    await owner().query(DROP_REASON, [await oneId(LEGACY_WITH_REASON)]); // v1's reason lost
    await expectGateToRefuse("0 missing, 0 duplicated, 1 with another reason");
    await owner().query(REPAIR_REASONS);

    // A reason a v1 instance wrote onto a v2 cancellation, missing from v2's attempt (say the trigger was
    // down while the runbook's step 5 was rolled back).
    await owner().query(DROP_REASON, [await oneId(APP_WITH_V1_REASON)]);
    expect(await parityReport(owner())).toEqual({ missing: 0, duplicates: 0, reasonMismatch: 1 });
    await expectGateToRefuse("0 missing, 0 duplicated, 1 with another reason");
    await owner().query(REPAIR_APP_REASONS);

    expect(await parityReport(owner())).toEqual(CLEAN);
  });

  it("contracts: the legacy machinery goes, and every cancellation keeps its reason", async () => {
    const before = (await owner().query<Reason>(REASONS_BEFORE)).rows;
    expect(before.filter((row) => row.reason !== null).length).toBeGreaterThan(20);

    expect(await migrateAll()).toEqual(["0011"]);

    expect(await legacyMachinery()).toEqual([ALL_GONE]);
    expect(await transitionState(owner())).toBe("finished");
    const after = (await owner().query<Reason>(REASONS_AFTER)).rows;
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id)); // each one, exactly once
    const onAttempt = new Map(after.map((row) => [row.id, row.reason]));
    expect(
      before.filter((row) => row.reason !== null && onAttempt.get(row.id) !== row.reason),
    ).toEqual([]);
  });

  it("after the contract: the tools report finished, v1 and v2 can no longer write, v3 can", async () => {
    expect(await readParity(ownerUrl())).toBeUndefined();
    const logged: string[] = [];
    expect(await backfill({ log: (message) => logged.push(message) })).toMatchObject({
      done: true,
      batches: 0,
    });
    expect(logged).toEqual(["the legacy transition is finished: nothing to backfill"]);

    const [v1Sub, v2Sub, v3Sub] = await activeSubscriptions(3);
    if (v1Sub === undefined || v2Sub === undefined || v3Sub === undefined) {
      throw new Error("no fixtures");
    }
    // Both still write the dropped column (42703 undefined_column): why they must be gone first.
    await expect(v1Cancel(v1Sub, "too late")).rejects.toMatchObject({ code: "42703" });
    await expect(v2Confirm(v2Sub, "other", true)).rejects.toMatchObject({ code: "42703" });
    await v3Confirm(v3Sub, "other");
    expect(await attemptsOf(v3Sub)).toEqual([{ source: "app", reason_text: null }]);
    expect(await migrateAll()).toEqual([]);
  });
});
