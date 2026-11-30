# Part 2 — the live migration: expand, backfill, switch, contract

The cancellation-save flow changes `subscriptions`, a table in use, so the schema change ships as a live
expand/contract migration: no downtime, no lost data, and the release before each step keeps working: v1
up to the switch, v2 while v3 rolls out, v3 at the contract.

**Assumptions.** Migration `0001` is v1 in production. v1 records a cancellation only on the subscription
row (`status`, `canceled_at`, `cancel_reason`), never inserts a subscription that is already canceled, and
never changes a subscription's `subscriber_id`. The feature moves the reason and the outcome into
`cancellation_attempts`; the contract step finally drops `cancel_reason`.

## The ordered steps

| #   | Step                           | Artifact                                                                                                                                                                                                                                                                       | Lock it takes                                                                                  | Why the running release keeps working                                                              | Roll back                                                                                                                                                |
| --- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Pre-flight                     | no long transactions, a fresh restore point, replica lag, the owner role (queries below)                                                                                                                                                                                       | —                                                                                              | —                                                                                                  | —                                                                                                                                                        |
| 1   | Expand: owner key              | [0006](../db/migrations/0006_subscriptions_owner_key.sql): unique index `(merchant_id, id, subscriber_id)`, `CONCURRENTLY`                                                                                                                                                     | SHARE UPDATE EXCLUSIVE: reads and writes continue                                              | v1 does not use it                                                                                 | `DROP INDEX CONCURRENTLY`, only before step 2 (its FKs need it)                                                                                          |
| 2   | Expand: new tables             | [0007](../db/migrations/0007_cancellation_tables.sql): offers, attempts, discounts, idempotency keys; FKs, RLS, grants                                                                                                                                                         | SHARE ROW EXCLUSIVE on merchants, plans, subscribers, subscriptions: writes wait milliseconds  | v1 does not know these tables                                                                      | leave them: harmless                                                                                                                                     |
| 3   | Expand: pause column and CHECK | [0008](../db/migrations/0008_subscriptions_pause_columns.sql): one `ALTER`, CHECKs `NOT VALID`                                                                                                                                                                                 | ACCESS EXCLUSIVE, catalog only, milliseconds                                                   | the column is nullable; the statuses are a superset; the pause CHECK is one-directional            | leave them                                                                                                                                               |
| 4   | Expand: validate               | [0009](../db/migrations/0009_subscriptions_checks_validate.sql), in its own transaction                                                                                                                                                                                        | SHARE UPDATE EXCLUSIVE while it scans: reads and writes continue                               | nothing changes for v1                                                                             | not needed                                                                                                                                               |
| 5   | Expand: capture                | [0010](../db/migrations/0010_capture_legacy_cancellations.sql): trigger on `subscriptions` + `backfill_progress`                                                                                                                                                               | SHARE ROW EXCLUSIVE, milliseconds                                                              | the trigger never rejects a v1 write                                                               | `DROP TRIGGER`; re-create it, then `yarn db:backfill --restart`                                                                                          |
| 6   | Backfill                       | `yarn db:backfill`: batches of 1,000, 50 ms apart                                                                                                                                                                                                                              | row locks, one short autocommit statement per batch                                            | v1 keeps writing; what the scan has passed, the trigger records                                    | Ctrl-C pauses; a re-run resumes                                                                                                                          |
| 7   | Verify                         | `yarn db:parity` → `{"missing":0,"duplicates":0,"reasonMismatch":0}`                                                                                                                                                                                                           | reads only                                                                                     | —                                                                                                  | `yarn db:backfill --restart`, or the repairs below                                                                                                       |
| 8   | Switch (R2)                    | API v2 (introduced in `898568f`, last released in `d55740f`): reads and writes `cancellation_attempts`, marks its writes, still writes `cancel_reason`                                                                                                                         | row locks                                                                                      | v1 and v2 run side by side during a rolling deploy; v1 ignores pauses and discounts accepted by v2 | roll back to v1: cancellations stay complete; pauses and discounts accepted by v2 are not applied by v1, so drain them or re-apply after rolling forward |
| 9   | Stop the dual-write (R3a)      | API v3 (`apps/api/src/repositories/cancellation.ts`): no marker, no `cancel_reason`; the attempt first, `resolved_at = canceled_at`. Deployed with the migration step pinned to `yarn db:migrate --to 0010`, which applies nothing. Bake: at least 7 days or one billing cycle | row locks                                                                                      | the trigger still records v1's writes; its guard recognizes v3's cancellations by their attempt    | roll back to v2 or v1: v3's cancellations have no `cancel_reason`, their reasons stay on their attempts                                                  |
| 10  | Contract (R3b)                 | [0011](../db/migrations/0011_cancellation_contract.sql): the parity gate, then drop the trigger and its function, `cancel_reason` and `backfill_progress` (see [Contract](#contract))                                                                                          | the gate reads (ACCESS SHARE); each DROP holds ACCESS EXCLUSIVE for milliseconds, catalog only | v1 and v2 no longer run anywhere: both would fail on the dropped column                            | only to v3; the column's data from `archive.subscriptions_cancel_reason` or PITR                                                                         |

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

## Contract

The contract ships last, as its own release, and it cannot be undone: `DROP COLUMN` discards the reasons v1
kept on the subscription rows. So it has preconditions, and the migration checks the most important one
itself.

1. **Code first (R3a).** v2 writes `cancel_reason` on every confirm, so after the drop it would fail with
   `42703 undefined_column`. v3 writes neither the column nor the marker, ships first and bakes. The
   trigger still records v1's writes. v3 needs no marker: it writes the attempt first, with
   `resolved_at = canceled_at`, and the trigger's guard recognizes the cancellation by it. Rolling back to
   v2 or v1 is still possible.

   In this repository v3 and 0011 are one commit, so R3a deploys it with the migration step pinned to
   `yarn db:migrate --to 0010`, which applies nothing on a database at 0010. Every deploy until R3b,
   hotfixes included, keeps that pin, and no new migration ships meanwhile: the runner applies migrations
   in order and cannot skip 0011, so a migration needed during the bake waits for R3b, or R3b moves
   earlier once its preconditions hold. The gate cannot tell v2 from v3 (parity stays 0/0/0 while v2
   serves), so applying 0011 too early is not refused: v2's confirms would then fail.

2. **Preconditions of 0011 (R3b).** No v1 or v2 runs anywhere, workers and cron included, and the
   database confirms it (below). The rollback window is closed: a bake of at least 7 days or one billing
   cycle. A fresh `yarn db:parity` reports 0/0/0. The column is archived. All of this, and 0011 itself,
   runs as a role that bypasses row-level security (the pre-flight query below): under any other role,
   FORCE row-level security hides every row. 0011 turns that into an error (it sets
   `row_security = off`), and so do these statements, run in psql with `r3a_at` set to the time R3a went
   live (`\set r3a_at '2026-12-01 10:00+00'`):

   ```sql
   SET row_security = off;
   -- 0 = no v1 since R3a: after the backfill only the trigger creates legacy attempts (unless the backfill
   -- itself was run again since)
   SELECT count(*) FROM cancellation_attempts WHERE source = 'legacy' AND created_at > :'r3a_at';
   -- 0 = no v2 since R3a: only v2, or v1 editing a reason, writes cancel_reason on a new cancellation
   SELECT count(*) FROM cancellation_attempts a
   JOIN subscriptions s ON s.merchant_id = a.merchant_id AND s.id = a.subscription_id
   WHERE a.source = 'app' AND a.status = 'canceled' AND a.resolved_at > :'r3a_at'
     AND s.canceled_at = a.resolved_at AND s.cancel_reason IS NOT NULL;
   -- the archive holds subscribers' free text across tenants: it stays inside the database (its access
   -- control, its backups), in a schema only the owner can read, and is dropped when the rollback window
   -- and the PITR retention end (DROP SCHEMA archive CASCADE)
   CREATE SCHEMA archive;
   CREATE TABLE archive.subscriptions_cancel_reason AS
     SELECT id, merchant_id, cancel_reason FROM subscriptions WHERE cancel_reason IS NOT NULL;
   ```

3. **0011 and its gate.** One transaction. It first counts what `yarn db:parity` counts, with
   `row_security = off` like it, and raises an exception unless all three numbers are 0, so a failing gate
   changes nothing. Then it drops `backfill_progress`, the trigger, its function and `cancel_reason`. The
   gate only reads, so writes keep running. Each DROP holds ACCESS EXCLUSIVE for milliseconds, catalog
   only (`DROP COLUMN` does not rewrite the table), under the runner's `lock_timeout`, which retries the
   whole file, gate included. The gate is the last line of defence, not the check: the fresh parity before
   the release is. If it fails anyway: run `yarn db:backfill --restart` and the repairs below until
   `yarn db:parity` reports 0/0/0, then migrate again.

4. **After it.** Roll back only to v3; the column's data comes back from
   `archive.subscriptions_cancel_reason` or from PITR. `yarn db:backfill` and `yarn db:parity` report
   "finished". The dev seed holds the v1 history as the backfill left it
   ([003_cancellation_history.sql](../db/seed/003_cancellation_history.sql)).

A fresh database (CI, a new developer) applies 0001–0011 in order, as a role that bypasses row-level
security (a superuser, locally and in CI): 0010 creates the transition machinery, 0011 removes it, and with
no data the gate passes trivially.

## Commands

| Command                                    | What it does                                                                                  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `yarn db:migrate --to 0010`                | The expand, 0006–0010 (release R1); also the migration step of R3a, where it applies nothing  |
| `yarn db:migrate`                          | Everything pending; in production 0011 is a release of its own (R3b), after its preconditions |
| `yarn db:backfill`                         | Logs scanned, inserted, rows/s and the cursor per batch                                       |
| `yarn db:backfill --batch 500 --pause 200` | The same, gentler on a busy database                                                          |
| `yarn db:backfill --restart`               | Scans from the start again; recorded rows are skipped                                         |
| `yarn db:parity`                           | Exits 1 unless every current cancellation is recorded once, with its reason                   |

`yarn db:backfill` and `yarn db:parity` refuse to run before the expand, and report "finished" after
the contract.

Pre-flight:

```sql
-- the backfill, parity, 0011 and the archive need a role that bypasses row-level security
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

Repairs before the contract, as the owner, when parity is not 0/0/0 after `yarn db:backfill --restart`:

```sql
-- duplicates: a legacy twin of a v2 attempt for the same cancellation
DELETE FROM cancellation_attempts l USING cancellation_attempts a
WHERE l.source = 'legacy' AND a.source = 'app' AND l.status = 'canceled' AND a.status = 'canceled'
  AND l.merchant_id = a.merchant_id AND l.subscription_id = a.subscription_id
  AND l.resolved_at = a.resolved_at;
-- reasonMismatch on a legacy attempt: copy the current reason; the subscription rows are locked, so v1
-- cannot change it meanwhile
UPDATE cancellation_attempts a SET reason_text = s.cancel_reason
FROM (SELECT merchant_id, id, canceled_at, cancel_reason FROM subscriptions
      WHERE status = 'canceled' FOR SHARE) s
WHERE a.merchant_id = s.merchant_id AND a.subscription_id = s.id AND a.source = 'legacy'
  AND a.resolved_at = s.canceled_at AND a.reason_text IS DISTINCT FROM s.cancel_reason;
-- reasonMismatch on an app attempt: a reason a v1 instance wrote onto a v2 cancellation that never reached
-- v2's attempt (the trigger was down); copied as the trigger copies it, at most 2000 characters
UPDATE cancellation_attempts a SET reason_text = left(s.cancel_reason, 2000)
FROM (SELECT merchant_id, id, canceled_at, cancel_reason FROM subscriptions
      WHERE status = 'canceled' AND cancel_reason IS NOT NULL FOR SHARE) s
WHERE a.merchant_id = s.merchant_id AND a.subscription_id = s.id AND a.source = 'app'
  AND a.status = 'canceled' AND a.resolved_at = s.canceled_at
  AND coalesce(a.reason_text, a.reason_code) IS DISTINCT FROM left(s.cancel_reason, 2000);
```

## What parity checks

`missing`: a canceled subscription without an attempt for its current cancellation. `duplicates`: a
cancellation recorded more than once. `reasonMismatch`: an attempt whose reason differs from the
subscription's `cancel_reason`: a legacy attempt's text or, when the subscription has a reason, an app
attempt's text or code (compared up to 2000 characters, the cap of app reasons). A v3 cancellation leaves
`cancel_reason` empty, so its attempt is not compared. Parity compares against the current state of
`subscriptions`, which keeps no history: an extra row under another timestamp is invisible to it. The
trigger prevents those rows.

## How it is tested

[packages/db/tests/live-migration.int.test.ts](../packages/db/tests/live-migration.int.test.ts) builds a
copy of production v1 (migrations 0001–0005, 120 subscriptions, 40 of them canceled by v1) in a throwaway
database, then:

- before the expand, and on a database that was never migrated, the backfill and parity refuse to run;
- v1 cancels subscriptions before the expand, between the expand and the backfill (one reason set in a
  later update), after the backfill (as the merchant's staff), once twice, and while a subscription is
  paused; parity shows the 41 cancellations still to migrate before the backfill, and 0/0/0 after it;
- v2 confirms twice, with and without its marker, and a v1 instance then edits one of its reasons; a
  marked write without an attempt shows the marker alone keeps the trigger out;
- a from-scratch backfill is interrupted after one batch; v1 cancels one subscription behind the cursor
  and one ahead of it; the resumed run records neither again, and a further run is a no-op;
- parity reports a missing, a duplicated and a changed cancellation (in a rolled-back transaction), and
  refuses, with an error, to run as the runtime role, which does not bypass row-level security;
- v3 (no marker, no dual-write) confirms on the transition schema: one attempt, parity stays 0/0/0;
- run as `zenith_app`, which does not bypass row-level security, 0011 fails on its gate with a row-level
  security error instead of counting zero rows;
- the gate refuses four problems, one at a time and each in the direction that loses data: a lost
  cancellation, a legacy copy of v3's attempt, a legacy attempt without v1's reason, and a v2 attempt
  without the reason a v1 instance wrote later. Each time it changes nothing: the column, the trigger, its
  function and the checkpoint table stay, and 0011 is not recorded. After each, the recovery the gate asks
  for (a backfill from the start, or the repair above copied verbatim) brings parity back to 0/0/0;
- 0011 then applies: the transition machinery is gone, every canceled subscription still has exactly one
  attempt for its cancellation, carrying the reason v1 or v2 wrote; the backfill and parity report
  "finished"; a v1 or v2 write fails on the dropped column, a v3 write works.

[apps/api/tests/contract-release.int.test.ts](../apps/api/tests/contract-release.int.test.ts) runs the
release order with the real API on a throwaway database: v3 confirms through HTTP while the schema is at
0010 (one attempt, no legacy copy, `cancel_reason` left empty, parity 0/0/0), then 0011 applies under the
running API and v3 keeps working. The live-migration test simulates v3's statements; this one checks the
service's own order, the one the trigger's guard depends on.

Each of these mutations makes a test fail: removing the trigger's insert, its guard, its marker check,
its re-submission handling or its copy of a v1 reason onto a v2 attempt; removing the backfill's
`row_security = off`; making the pause CHECK two-directional; removing any one of the gate's three checks,
or its `row_security = off`; comparing legacy reasons with `<>` instead of `IS DISTINCT FROM`; dropping
the app-attempt reasons from the gate or from parity; reporting "finished" for a database that was never
migrated; leaving the column or the checkpoint table in place; writing the subscription before the
attempt, or with another timestamp; writing `cancel_reason` again.

The test is sequential: every v1 write happens at a known point between the steps. Lock waits under real
concurrent load are argued from the lock table above, not measured. Not covered: a v1 re-submission that
races a backfill batch on the same row can leave two rows, which parity cannot see.
