-- The cancellations v1 recorded before the cancellation-save flow, as the live migration left them: one
-- legacy attempt per cancellation, with v1's free-text reason. In production the backfill copied these from
-- subscriptions.cancel_reason, which the contract step (0011) then dropped; the backfill itself is tested in
-- packages/db/tests/live-migration.int.test.ts. Dave (Acme), Erin (Acme, no reason) and Yara (Globex).
-- This is the shape after the contract. On a database that still has the legacy column (before 0011) the
-- reasons would be on the attempts only, and parity and the gate of 0011 would count them as mismatches.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'public.subscriptions'::regclass AND attname = 'cancel_reason'
               AND NOT attisdropped) THEN
    RAISE EXCEPTION 'this seed needs migration 0011 (the contract): run yarn db:migrate first';
  END IF;
END
$$;

INSERT INTO cancellation_attempts
  (merchant_id, subscription_id, subscriber_id, status, source, presented_offers, reason_text,
   started_at, resolved_at)
SELECT s.merchant_id, s.id, s.subscriber_id, 'canceled', 'legacy', '[]'::jsonb, h.reason,
       s.canceled_at, s.canceled_at
FROM (VALUES
  ('a3000000-0000-4000-8000-000000000004'::uuid, 'too expensive'),
  ('a3000000-0000-4000-8000-000000000005'::uuid, NULL),
  ('b3000000-0000-4000-8000-000000000002'::uuid, 'moved away')
) AS h (subscription_id, reason)
JOIN subscriptions s ON s.id = h.subscription_id;
