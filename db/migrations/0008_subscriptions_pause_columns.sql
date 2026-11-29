-- Expand, step 3 of 5: the "pause" offer needs a paused status and a resume date on subscriptions.
-- One ALTER, catalog only: ACCESS EXCLUSIVE for milliseconds. While it waits for that lock, reads and writes
-- of subscriptions queue behind it for at most the runner's lock_timeout (1 s, below the API's 2 s); then it
-- gives up and retries. The status CHECK is swapped in the same statement, so a CHECK exists at every
-- moment; NOT VALID skips the scan of existing rows, which 0009 validates without blocking writes.
--
-- Compatible with v1 (N-1): the column is nullable, the statuses are a superset of v1's, and the pause
-- CHECK is one-directional on purpose: v1 canceling a paused row without clearing the date must pass.
ALTER TABLE subscriptions
  ADD COLUMN pause_resumes_at timestamptz,
  DROP CONSTRAINT subscriptions_status_check,
  ADD CONSTRAINT subscriptions_status_check
    CHECK (status IN ('active', 'past_due', 'paused', 'canceled')) NOT VALID,
  ADD CONSTRAINT subscriptions_pause_check
    CHECK (status <> 'paused' OR pause_resumes_at IS NOT NULL) NOT VALID;
