// Backfill of the live migration: copies the cancellations v1 recorded on subscription rows (status,
// canceled_at, cancel_reason) into cancellation_attempts, without downtime. Short autocommit batches with a
// checkpoint, so it can be stopped at any time and resumed; already recorded cancellations are skipped, so
// it can also be re-run from scratch. A migration step over every tenant: it must run as a role that
// bypasses row-level security (the owner here is a superuser). Any other role gets an error, not zeros.
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

export const BACKFILL_JOB = "cancellation_attempts_from_legacy_v1";
const FIRST_CURSOR = "00000000-0000-0000-0000-000000000000";

export interface BackfillOptions {
  databaseUrl: string;
  /** Subscriptions scanned per batch (default 1000). */
  batchSize?: number;
  /** Pause between batches, so the backfill never hogs the database (default 50 ms). */
  pauseMs?: number;
  /** Forget the checkpoint and scan from the start. Safe: recorded cancellations are skipped. */
  restart?: boolean;
  log?: (message: string) => void;
  /** Stops after the current batch; the next run resumes from the checkpoint. */
  signal?: AbortSignal;
}

export interface BackfillResult {
  scanned: number;
  inserted: number;
  batches: number;
  done: boolean;
}

/** Zero everywhere = every v1 cancellation is in cancellation_attempts exactly once, reason included. */
export interface ParityReport {
  /** Canceled subscriptions without an attempt for that cancellation. */
  missing: number;
  /** Cancellations recorded more than once. */
  duplicates: number;
  /**
   * Attempts whose reason differs from the subscription's cancel_reason: a legacy attempt's text, or, when
   * the subscription has a reason, an app attempt's text or code (up to 2000 characters, the cap of app
   * reasons). Zero means no reason on a subscription row is missing from its attempt.
   */
  reasonMismatch: number;
}

// One statement per batch, in autocommit: a short transaction holding only row locks, and the checkpoint
// is written by the same statement, so a crash can neither lose nor repeat progress. Keyset over the
// primary key: every batch costs the same, wherever it is in the table. A subscription canceled after the
// scan has passed it is recorded by the capture trigger (0010), which was installed before the backfill.
const BATCH = `
  WITH batch AS (
    SELECT id, merchant_id, subscriber_id, status, canceled_at, cancel_reason
    FROM subscriptions
    WHERE id > $1::uuid
    ORDER BY id
    LIMIT $2
  ), recorded AS (
    INSERT INTO cancellation_attempts
      (merchant_id, subscription_id, subscriber_id, status, source, presented_offers, reason_text,
       started_at, resolved_at)
    SELECT b.merchant_id, b.id, b.subscriber_id, 'canceled', 'legacy', '[]'::jsonb, b.cancel_reason,
           b.canceled_at, b.canceled_at
    FROM batch b
    WHERE b.status = 'canceled'
      AND NOT EXISTS (                      -- already recorded by v2 or by the capture trigger
        SELECT 1 FROM cancellation_attempts a
        WHERE a.merchant_id = b.merchant_id AND a.subscription_id = b.id
          AND a.status = 'canceled' AND a.resolved_at = b.canceled_at)
    ON CONFLICT (merchant_id, subscription_id, resolved_at) WHERE source = 'legacy' DO NOTHING
    RETURNING 1
  ), counts AS (
    SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last_id,
           (SELECT count(*) FROM batch)::int AS scanned,
           (SELECT count(*) FROM recorded)::int AS inserted
  )
  INSERT INTO backfill_progress AS p (job, last_id, scanned, inserted, done)
  SELECT $3, coalesce(c.last_id, $1::uuid), c.scanned, c.inserted, c.scanned < $2 FROM counts c
  ON CONFLICT (job) DO UPDATE
    SET last_id = EXCLUDED.last_id, scanned = p.scanned + EXCLUDED.scanned,
        inserted = p.inserted + EXCLUDED.inserted, done = EXCLUDED.done, updated_at = now()
  RETURNING p.last_id, p.done,
            (SELECT scanned FROM counts) AS batch_scanned, (SELECT inserted FROM counts) AS batch_inserted`;

interface BatchRow {
  last_id: string;
  done: boolean;
  batch_scanned: number;
  batch_inserted: number;
}

const PARITY = `
  SELECT
    (SELECT count(*) FROM subscriptions s
      WHERE s.status = 'canceled'
        AND NOT EXISTS (
          SELECT 1 FROM cancellation_attempts a
          WHERE a.merchant_id = s.merchant_id AND a.subscription_id = s.id
            AND a.status = 'canceled' AND a.resolved_at = s.canceled_at))::int AS missing,
    (SELECT count(*) FROM (
       SELECT 1 FROM cancellation_attempts a
       WHERE a.status = 'canceled'
       GROUP BY a.merchant_id, a.subscription_id, a.resolved_at
       HAVING count(*) > 1) d)::int AS duplicates,
    (SELECT count(*) FROM cancellation_attempts a
       JOIN subscriptions s ON s.merchant_id = a.merchant_id AND s.id = a.subscription_id
      WHERE s.status = 'canceled' AND a.status = 'canceled' AND a.resolved_at = s.canceled_at
        AND CASE WHEN a.source = 'legacy'
                 THEN a.reason_text IS DISTINCT FROM s.cancel_reason
                 ELSE s.cancel_reason IS NOT NULL
                      AND coalesce(a.reason_text, a.reason_code)
                          IS DISTINCT FROM left(s.cancel_reason, 2000)
            END)::int AS reason_mismatch`;

/** Where the live migration stands: before the expand, in the transition, or finished by the contract. */
export type TransitionState = "before-expand" | "in-transition" | "finished";

const TRANSITION_STATE = `
  SELECT to_regclass('public.cancellation_attempts') IS NOT NULL AS expanded,
         to_regclass('public.backfill_progress') IS NOT NULL AS has_checkpoint,
         EXISTS (SELECT 1 FROM pg_attribute
                 WHERE attrelid = to_regclass('public.subscriptions') AND attname = 'cancel_reason'
                   AND NOT attisdropped) AS has_legacy_column`;

const EXPAND_MISSING =
  "the expand migrations (0006–0010) are not applied to this database: run yarn db:migrate first";

/**
 * Finished means expanded (the attempts table exists) with the transition machinery gone. A database that
 * was never migrated has neither the checkpoint nor the legacy column, and is before the expand.
 */
export async function transitionState(client: pg.ClientBase): Promise<TransitionState> {
  const { rows } = await client.query<{
    expanded: boolean;
    has_checkpoint: boolean;
    has_legacy_column: boolean;
  }>(TRANSITION_STATE);
  const row = rows[0];
  if (row?.expanded !== true) return "before-expand";
  if (row.has_checkpoint) return "in-transition";
  return row.has_legacy_column ? "before-expand" : "finished";
}

/**
 * The connection of the backfill and the parity check. row_security = off: a role that does not bypass
 * row-level security (the policies are written for zenith_app only) gets an error on the first query,
 * instead of silently seeing no rows and reporting "done" and 0/0/0. A superuser is not affected.
 */
async function connect(databaseUrl: string, applicationName: string): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    application_name: applicationName,
  });
  await client.connect();
  try {
    await client.query("SET row_security = off");
    // Below the API's own lock_timeout (2 s): a v1 write waiting for a batch must not time out first.
    await client.query("SET lock_timeout = '1s'");
    await client.query("SET statement_timeout = '30s'");
    return client;
  } catch (err) {
    await client.end();
    throw err;
  }
}

function pgErrorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

/** One batch, retried on a lock timeout or a deadlock: the statement is atomic, so a retry is safe. */
async function runBatch(
  client: pg.Client,
  params: [cursor: string, batchSize: number, job: string],
  log: (message: string) => void,
): Promise<BatchRow> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { rows } = await client.query<BatchRow>(BATCH, params);
      const row = rows[0];
      if (row === undefined) throw new Error("backfill batch returned no row");
      return row;
    } catch (err) {
      const code = pgErrorCode(err);
      if ((code !== "55P03" && code !== "40P01") || attempt >= 5) throw err;
      log(`batch hit a lock conflict (${code}), retry ${attempt}/4`);
      await sleep(200 * attempt);
    }
  }
}

export async function parityReport(client: pg.ClientBase): Promise<ParityReport> {
  const { rows } = await client.query<{
    missing: number;
    duplicates: number;
    reason_mismatch: number;
  }>(PARITY);
  const row = rows[0];
  if (row === undefined) throw new Error("parity query returned no row");
  return { missing: row.missing, duplicates: row.duplicates, reasonMismatch: row.reason_mismatch };
}

/** The parity report, or undefined when the transition is already finished. */
export async function readParity(databaseUrl: string): Promise<ParityReport | undefined> {
  const client = await connect(databaseUrl, "zenith-parity");
  try {
    // One statement that reads every canceled subscription, like the gate of 0011: the same time limit as
    // the gate, not the 30 s of a backfill batch (a timeout here would read as "not clean").
    await client.query("SET statement_timeout = '10min'");
    const state = await transitionState(client);
    if (state === "before-expand") throw new Error(EXPAND_MISSING);
    return state === "finished" ? undefined : await parityReport(client);
  } finally {
    await client.end();
  }
}

export async function backfillCancellationAttempts(
  options: BackfillOptions,
): Promise<BackfillResult> {
  const { databaseUrl, batchSize = 1000, pauseMs = 50, restart = false, signal } = options;
  const log = options.log ?? ((message: string) => console.log(message));
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error("batchSize must be >= 1");
  if (!Number.isSafeInteger(pauseMs) || pauseMs < 0) throw new Error("pauseMs must be >= 0");

  const result: BackfillResult = { scanned: 0, inserted: 0, batches: 0, done: false };
  const client = await connect(databaseUrl, "zenith-backfill");
  try {
    const state = await transitionState(client);
    if (state === "before-expand") throw new Error(EXPAND_MISSING);
    if (state === "finished") {
      log("the legacy transition is finished: nothing to backfill");
      return { ...result, done: true };
    }
    if (restart) {
      await client.query("DELETE FROM backfill_progress WHERE job = $1", [BACKFILL_JOB]);
    }
    const saved = await client.query<{ last_id: string | null; done: boolean }>(
      "SELECT last_id, done FROM backfill_progress WHERE job = $1",
      [BACKFILL_JOB],
    );
    const checkpoint = saved.rows[0];
    if (checkpoint?.done === true) {
      log("backfill already done (--restart scans again)");
      return { ...result, done: true };
    }
    let cursor = checkpoint?.last_id ?? FIRST_CURSOR;
    if (checkpoint !== undefined) log(`resuming after ${cursor}`);

    const started = performance.now();
    for (;;) {
      if (signal?.aborted === true) {
        log(`paused at cursor ${cursor}: run again to resume`);
        return result;
      }
      const row = await runBatch(client, [cursor, batchSize, BACKFILL_JOB], log);
      result.batches += 1;
      result.scanned += row.batch_scanned;
      result.inserted += row.batch_inserted;
      cursor = row.last_id;
      const perSecond = Math.round(
        result.scanned / Math.max((performance.now() - started) / 1000, 0.001),
      );
      log(
        `batch ${result.batches}: scanned ${result.scanned}, inserted ${result.inserted} ` +
          `(+${row.batch_inserted}), ${perSecond} rows/s, cursor ${cursor}`,
      );
      if (row.done) {
        log(`backfill done: scanned ${result.scanned}, inserted ${result.inserted}`);
        return { ...result, done: true };
      }
      if (pauseMs > 0) await sleep(pauseMs);
    }
  } finally {
    await client.end();
  }
}
