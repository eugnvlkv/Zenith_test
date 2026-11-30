# Part 2 — the live migration: expand, backfill, switch, contract

The cancellation-save flow changes `subscriptions`, a table in use, so the schema change ships as a live
expand/contract migration: no downtime, no lost data, and the previous release (v1) keeps working at every
step.

**Assumptions.** Migration `0001` is v1 in production. v1 records a cancellation only on the subscription
row (`status`, `canceled_at`, `cancel_reason`), never inserts a subscription that is already canceled, and
never changes a subscription's `subscriber_id`. The feature moves the reason and the outcome into
`cancellation_attempts`; the contract step finally drops `cancel_reason`.

## The ordered steps

| #   | Step                           | Artifact                                                                                                                                   | Lock it takes                                                                                 | Why v1 keeps working                                                                               | Roll back                                                                                                                                                |
| --- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Pre-flight                     | no long transactions, a fresh restore point, replica lag, the owner role (queries below)                                                   | —                                                                                             | —                                                                                                  | —                                                                                                                                                        |
| 1   | Expand: owner key              | [0006](../db/migrations/0006_subscriptions_owner_key.sql): unique index `(merchant_id, id, subscriber_id)`, `CONCURRENTLY`                 | SHARE UPDATE EXCLUSIVE: reads and writes continue                                             | v1 does not use it                                                                                 | `DROP INDEX CONCURRENTLY`, only before step 2 (its FKs need it)                                                                                          |
| 2   | Expand: new tables             | [0007](../db/migrations/0007_cancellation_tables.sql): offers, attempts, discounts, idempotency keys; FKs, RLS, grants                     | SHARE ROW EXCLUSIVE on merchants, plans, subscribers, subscriptions: writes wait milliseconds | v1 does not know these tables                                                                      | leave them: harmless                                                                                                                                     |
| 3   | Expand: pause column and CHECK | [0008](../db/migrations/0008_subscriptions_pause_columns.sql): one `ALTER`, CHECKs `NOT VALID`                                             | ACCESS EXCLUSIVE, catalog only, milliseconds                                                  | the column is nullable; the statuses are a superset; the pause CHECK is one-directional            | leave them                                                                                                                                               |
| 4   | Expand: validate               | [0009](../db/migrations/0009_subscriptions_checks_validate.sql), in its own transaction                                                    | SHARE UPDATE EXCLUSIVE while it scans: reads and writes continue                              | nothing changes for v1                                                                             | not needed                                                                                                                                               |
| 5   | Expand: capture                | [0010](../db/migrations/0010_capture_legacy_cancellations.sql): trigger on `subscriptions` + `backfill_progress`                           | SHARE ROW EXCLUSIVE, milliseconds                                                             | the trigger never rejects a v1 write                                                               | `DROP TRIGGER`; re-create it, then `yarn db:backfill --restart`                                                                                          |
| 6   | Backfill                       | `yarn db:backfill`: batches of 1,000, 50 ms apart                                                                                          | row locks, one short autocommit statement per batch                                           | v1 keeps writing; what the scan has passed, the trigger records                                    | Ctrl-C pauses; a re-run resumes                                                                                                                          |
| 7   | Verify                         | `yarn db:parity` → `{"missing":0,"duplicates":0,"reasonMismatch":0}`                                                                       | reads only                                                                                    | —                                                                                                  | `yarn db:backfill --restart`, or the repairs below                                                                                                       |
| 8   | Switch                         | API v2 (`apps/api/src/services/cancellation.ts`): reads and writes `cancellation_attempts`, marks its writes, still writes `cancel_reason` | row locks                                                                                     | v1 and v2 run side by side during a rolling deploy; v1 ignores pauses and discounts accepted by v2 | roll back to v1: cancellations stay complete; pauses and discounts accepted by v2 are not applied by v1, so drain them or re-apply after rolling forward |
| 9   | Contract                       | `0011` (a later commit): parity gate, then drop the trigger, `backfill_progress` and `cancel_reason`                                       | ACCESS EXCLUSIVE, catalog only, milliseconds                                                  | v1 no longer runs anywhere                                                                         | planned with the contract commit                                                                                                                         |

## Why each step is safe

- **A bounded lock queue.** While a DDL waits for its lock, the requests behind it wait too. Every
  transactional migration runs with `lock_timeout = 1s`, below the API's own 2 s, and retries on a lock
  timeout (`55P03`) or a deadlock (`40P01`). A request waits at most about a second, never long enough
  to fail. 0007 locks its four parent tables up front, in the order v1 writes them, so a v1 signup and the
  migration cannot deadlock. The long operations (the index build, `VALIDATE`) take locks that let reads
  and writes run.
- **Concurrent builds.** `CREATE INDEX CONCURRENTLY` runs outside a transaction, one statement per file.
  If a build fails it leaves an INVALID index; the runner refuses to record such a migration until the
  index is dropped.
- **Trigger before backfill.** Otherwise a cancellation written between the scan of its row and the
  trigger's installation would be lost. Both may record the same cancellation; the unique index
  `cancellation_attempts_legacy_key` keeps exactly one row.
- **The trigger never rejects a v1 write.** It runs as the writer (`SECURITY INVOKER`), so its writes pass
  the same row-level security as the v1 write, and nothing in it checks v1's data. At most a v1 write
  waits for a backfill batch touching the same row; the backfill gives up after 1 s.
- **One row per cancellation.** v1 re-submitting a cancellation (a retry, a double click) moves
  `canceled_at`; the trigger moves the recorded attempt along instead of adding a second. v2 sets
  `app.writer = 'cancellation_v2'` for its transaction, writes the attempt first, then the subscription,
  with `resolved_at = canceled_at`: the trigger skips marked writes, and its guard also skips an unmarked
  write that already has its attempt. A reason a v1 instance writes later onto a v2 cancellation is kept
  on v2's attempt.
- **The backfill is idempotent and resumable.** It skips cancellations already recorded, keeps a checkpoint
  in `backfill_progress` after every batch, and retries a batch on a lock timeout or a deadlock. It runs
  with `lock_timeout = 1s`, `statement_timeout = 30s` and `row_security = off`: it must run as a role that
  bypasses row-level security, and any other role gets an error instead of silently seeing no rows.

## Commands

| Command                                    | What it does                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------- |
| `yarn db:migrate`                          | The expand: 0006–0010                                                       |
| `yarn db:backfill`                         | Logs scanned, inserted, rows/s and the cursor per batch                     |
| `yarn db:backfill --batch 500 --pause 200` | The same, gentler on a busy database                                        |
| `yarn db:backfill --restart`               | Scans from the start again; recorded rows are skipped                       |
| `yarn db:parity`                           | Exits 1 unless every current cancellation is recorded once, with its reason |

`yarn db:backfill` and `yarn db:parity` refuse to run before the expand, and report "finished" after
the contract.

Pre-flight:

```sql
-- the backfill and parity need a role that bypasses row-level security
SELECT rolsuper OR rolbypassrls AS bypasses_rls FROM pg_roles WHERE rolname = current_user;
-- long transactions: a DDL would queue behind them
SELECT pid, now() - xact_start AS age, state, left(query, 80)
FROM pg_stat_activity WHERE xact_start < now() - interval '1 minute';
-- replica lag
SELECT application_name, replay_lag FROM pg_stat_replication;
-- who blocks whom (a stuck migration)
SELECT pid, pg_blocking_pids(pid) AS blocked_by, left(query, 80)
FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;
```

A stuck migration: cancel the migration's own backend (`application_name = 'zenith-migrate'`), never
someone else's transaction. `yarn db:migrate` then fails and must be run again: only lock timeouts and
deadlocks are retried automatically. A cancelled concurrent build leaves an INVALID index: drop it first
with `DROP INDEX CONCURRENTLY <name>`.

Repairs, as the owner, when parity is not 0/0/0 after `yarn db:backfill --restart`:

```sql
-- duplicates: a legacy twin of a v2 attempt for the same cancellation
DELETE FROM cancellation_attempts l USING cancellation_attempts a
WHERE l.source = 'legacy' AND a.source = 'app' AND l.status = 'canceled' AND a.status = 'canceled'
  AND l.merchant_id = a.merchant_id AND l.subscription_id = a.subscription_id
  AND l.resolved_at = a.resolved_at;
-- reasonMismatch: copy the current reason; the subscription rows are locked, so v1 cannot change it meanwhile
UPDATE cancellation_attempts a SET reason_text = s.cancel_reason
FROM (SELECT merchant_id, id, canceled_at, cancel_reason FROM subscriptions
      WHERE status = 'canceled' FOR SHARE) s
WHERE a.merchant_id = s.merchant_id AND a.subscription_id = s.id AND a.source = 'legacy'
  AND a.resolved_at = s.canceled_at AND a.reason_text IS DISTINCT FROM s.cancel_reason;
```

## What parity checks

`missing`: a canceled subscription without an attempt for its current cancellation. `duplicates`: a
cancellation recorded more than once. `reasonMismatch`: a legacy attempt whose reason differs from the
subscription's `cancel_reason`. Parity compares against the current state of `subscriptions`, which keeps
no history: an extra row under another timestamp is invisible to it. The trigger prevents those rows.

## How it is tested

[packages/db/tests/live-migration.int.test.ts](../packages/db/tests/live-migration.int.test.ts) builds a
copy of production v1 (migrations 0001–0005, 120 subscriptions, 40 of them canceled by v1) in a throwaway
database, then:

- before the expand, the backfill and parity refuse to run;
- v1 cancels subscriptions before the expand, between the expand and the backfill (one reason set in a
  later update), after the backfill (as the merchant's staff), once twice, and while a subscription is
  paused; parity shows the 41 cancellations still to migrate before the backfill, and 0/0/0 after it;
- v2 confirms twice, with and without its marker, and a v1 instance then edits one of its reasons; a
  marked write without an attempt shows the marker alone keeps the trigger out;
- a from-scratch backfill is interrupted after one batch; v1 cancels one subscription behind the cursor
  and one ahead of it; the resumed run records neither again, and a further run is a no-op;
- parity reports a missing, a duplicated and a changed cancellation (in a rolled-back transaction), and
  refuses, with an error, to run as the runtime role, which does not bypass row-level security.

Each of these mutations makes a test fail: removing the trigger's insert, its guard, its marker check,
its re-submission handling or its copy of a v1 reason onto a v2 attempt; removing the backfill's
`row_security = off`; making the pause CHECK two-directional.

The test is sequential: every v1 write happens at a known point between the steps. Lock waits under real
concurrent load are argued from the lock table above, not measured. Not covered: a v1 re-submission that
races a backfill batch on the same row can leave two rows, which parity cannot see.
