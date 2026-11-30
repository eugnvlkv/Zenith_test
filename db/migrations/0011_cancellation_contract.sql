-- Contract, the last step of the live migration (release R3b): the legacy column, the capture trigger and
-- the backfill checkpoint go. Before it, release R3a has shipped v3 of the API (no dual-write of
-- cancel_reason, no app.writer marker) and baked, no v1 or v2 runs anywhere (workers and cron included), a
-- fresh `yarn db:parity` is 0/0/0, and cancel_reason is archived, because DROP COLUMN cannot be undone
-- (docs/part2-migrations.md, "Contract").
--
-- One transaction: the gate first, then the drops; a failing gate changes nothing. The gate only reads
-- (ACCESS SHARE: reads and writes keep running). Each DROP then takes ACCESS EXCLUSIVE for milliseconds,
-- catalog only: DROP COLUMN marks the column dropped and does not rewrite the table. On a busy table the
-- runner's lock_timeout rolls the whole file back, gate included, and retries it.
--
-- A fresh database (CI, a new developer) applies 0010 and then this file: the transition machinery is
-- created and removed again, and with no data the gate passes trivially.

-- The gate reads every canceled subscription: give it more time than a migration role's default timeout.
SET LOCAL statement_timeout = '10min';
-- Like `yarn db:parity`: a role that does not bypass row-level security gets an error here (42501) instead
-- of seeing no rows, counting 0/0/0 and dropping the column. Superusers and BYPASSRLS roles are unaffected.
SET LOCAL row_security = off;

-- The same three numbers as `yarn db:parity`: before the column that holds v1's reasons is dropped, every
-- cancellation must be in cancellation_attempts exactly once, and every reason on a subscription row must
-- be on its attempt.
DO $$
DECLARE
  missing    bigint;
  duplicated bigint;
  mismatched bigint;
BEGIN
  SELECT count(*) INTO missing
  FROM subscriptions s
  WHERE s.status = 'canceled'
    AND NOT EXISTS (
      SELECT 1 FROM cancellation_attempts a
      WHERE a.merchant_id = s.merchant_id AND a.subscription_id = s.id
        AND a.status = 'canceled' AND a.resolved_at = s.canceled_at);

  SELECT count(*) INTO duplicated
  FROM (SELECT 1 FROM cancellation_attempts a
        WHERE a.status = 'canceled'
        GROUP BY a.merchant_id, a.subscription_id, a.resolved_at
        HAVING count(*) > 1) d;

  -- A legacy attempt carries v1's text as it is. An app attempt carries v2's own text or code, or a reason a
  -- v1 instance wrote later (the trigger copies it, capped at 2000 characters like every app reason).
  SELECT count(*) INTO mismatched
  FROM cancellation_attempts a
  JOIN subscriptions s ON s.merchant_id = a.merchant_id AND s.id = a.subscription_id
  WHERE s.status = 'canceled' AND a.status = 'canceled' AND a.resolved_at = s.canceled_at
    AND CASE WHEN a.source = 'legacy'
             THEN a.reason_text IS DISTINCT FROM s.cancel_reason
             ELSE s.cancel_reason IS NOT NULL
                  AND coalesce(a.reason_text, a.reason_code) IS DISTINCT FROM left(s.cancel_reason, 2000)
        END;

  IF missing > 0 OR duplicated > 0 OR mismatched > 0 THEN
    RAISE EXCEPTION '%', format(
      'contract gate failed: %s missing, %s duplicated, %s with another reason. Nothing was changed: '
      'run yarn db:backfill --restart and the repairs in docs/part2-migrations.md until yarn db:parity '
      'reports 0/0/0', missing, duplicated, mismatched);
  END IF;
END
$$;

-- The checkpoint table first: it does not involve subscriptions, so no lock wait for it can happen while
-- this transaction already holds ACCESS EXCLUSIVE on subscriptions.
DROP TABLE backfill_progress;
-- The trigger before the column: its column list references cancel_reason.
DROP TRIGGER subscriptions_capture_legacy_cancellation ON subscriptions;
DROP FUNCTION capture_legacy_cancellation();
ALTER TABLE subscriptions DROP COLUMN cancel_reason;
