-- Expand, step 5 of 5: capture the cancellations v1 keeps writing during the transition.
--
-- v1 is deployed and does not change: it records a cancellation only on the subscription row (status,
-- canceled_at, cancel_reason). From now until the contract step, this trigger copies every such write into
-- cancellation_attempts, on every v1 instance, during a rolling deploy and after a rollback to v1. Only the
-- database can do that; code cannot. It is installed BEFORE the backfill, so a cancellation written while
-- the backfill runs is never lost. Both may record the same cancellation: the unique
-- cancellation_attempts_legacy_key keeps exactly one row.
--
-- SECURITY INVOKER: the writes run as the writer (zenith_app) and pass the same row-level security as the
-- v1 write that fired them. Nothing here checks v1's data, so the trigger never rejects a v1 write; at most
-- the write waits for a backfill batch touching the same row, and the backfill gives up after 1 s.
CREATE FUNCTION capture_legacy_cancellation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  -- 1. The same cancellation submitted again (a retry, a double click): v1 moved canceled_at of a
  --    subscription that was already canceled. Move the recorded attempt along instead of adding a second.
  IF OLD.status = 'canceled' AND OLD.canceled_at IS DISTINCT FROM NEW.canceled_at THEN
    UPDATE public.cancellation_attempts a
       SET resolved_at = NEW.canceled_at,
           started_at = CASE WHEN a.source = 'legacy' THEN NEW.canceled_at ELSE a.started_at END
     WHERE a.merchant_id = NEW.merchant_id AND a.subscription_id = NEW.id
       AND a.status = 'canceled' AND a.resolved_at = OLD.canceled_at
       AND NOT EXISTS (SELECT 1 FROM public.cancellation_attempts b
                       WHERE b.merchant_id = NEW.merchant_id AND b.subscription_id = NEW.id
                         AND b.status = 'canceled' AND b.resolved_at = NEW.canceled_at);
  END IF;

  -- 2. The new API (v2) recorded this cancellation itself: its attempt has resolved_at = canceled_at.
  --    Covers a v2 release without the app.writer marker, and a v1 instance that edits the reason of a v2
  --    cancellation during a rolling deploy: that reason is kept (app rows cap it at 2000 characters).
  IF EXISTS (SELECT 1 FROM public.cancellation_attempts a
             WHERE a.merchant_id = NEW.merchant_id AND a.subscription_id = NEW.id AND a.source = 'app'
               AND a.status = 'canceled' AND a.resolved_at = NEW.canceled_at) THEN
    IF OLD.cancel_reason IS DISTINCT FROM NEW.cancel_reason THEN
      UPDATE public.cancellation_attempts a
         SET reason_text = left(NEW.cancel_reason, 2000)
       WHERE a.merchant_id = NEW.merchant_id AND a.subscription_id = NEW.id AND a.source = 'app'
         AND a.status = 'canceled' AND a.resolved_at = NEW.canceled_at;
    END IF;
    RETURN NULL;
  END IF;

  -- 3. A v1 cancellation: one legacy row per (subscription, canceled_at), its reason kept current
  --    (v1 may set the reason in a later UPDATE).
  INSERT INTO public.cancellation_attempts
    (merchant_id, subscription_id, subscriber_id, status, source, presented_offers, reason_text,
     started_at, resolved_at)
  VALUES (NEW.merchant_id, NEW.id, NEW.subscriber_id, 'canceled', 'legacy', '[]'::jsonb, NEW.cancel_reason,
          NEW.canceled_at, NEW.canceled_at)
  ON CONFLICT (merchant_id, subscription_id, resolved_at) WHERE source = 'legacy'
  DO UPDATE SET reason_text = EXCLUDED.reason_text;
  RETURN NULL;
END
$$;
REVOKE EXECUTE ON FUNCTION capture_legacy_cancellation() FROM PUBLIC;

-- Only v1 cancellations: v2 marks its writes with set_config('app.writer', 'cancellation_v2', true).
CREATE TRIGGER subscriptions_capture_legacy_cancellation
  AFTER UPDATE OF status, canceled_at, cancel_reason ON subscriptions
  FOR EACH ROW
  WHEN (NEW.status = 'canceled'
        AND (OLD.status IS DISTINCT FROM NEW.status
             OR OLD.canceled_at IS DISTINCT FROM NEW.canceled_at
             OR OLD.cancel_reason IS DISTINCT FROM NEW.cancel_reason)
        AND coalesce(current_setting('app.writer', true), '') <> 'cancellation_v2')
  EXECUTE FUNCTION capture_legacy_cancellation();

-- The backfill's checkpoint, so it can stop at any time and resume. Owner only; dropped by the contract.
CREATE TABLE backfill_progress (
  job        text PRIMARY KEY,
  last_id    uuid,
  scanned    bigint NOT NULL DEFAULT 0,
  inserted   bigint NOT NULL DEFAULT 0,
  done       boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON backfill_progress FROM anon, authenticated;
  END IF;
END
$$;
