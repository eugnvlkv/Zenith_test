-- Expand, step 2 of 5: the tables of the cancellation-save flow. New tables only, so v1 does not notice.
--
-- Locks: a foreign key takes SHARE ROW EXCLUSIVE on its parent table until COMMIT. Writes to the parents
-- wait for the few milliseconds this file takes; reads never wait. While this migration itself waits for a
-- lock, writes queue behind it for at most the runner's lock_timeout (1 s, below the API's 2 s); then it
-- gives up and retries. The parents are locked first, all at once, in the order v1 writes them
-- (subscribers before subscriptions), so a v1 signup and this migration cannot deadlock.
--
-- Every table carries merchant_id, references its parents through composite (merchant_id, …) keys and is
-- protected by row-level security exactly like the tables of 0002.

LOCK TABLE merchants, plans, subscribers, subscriptions IN SHARE ROW EXCLUSIVE MODE;

-- The merchant's catalog of save offers. Deactivated, never deleted: attempts keep pointing at them.
CREATE TABLE cancellation_offers (
  id                             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id                    uuid NOT NULL REFERENCES merchants (id),
  type                           text NOT NULL CHECK (type IN ('pause', 'downgrade', 'discount')),
  title                          text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  description                    text CHECK (length(description) <= 500),
  pause_cycles                   integer,
  discount_percent               integer,
  discount_cycles                integer,
  target_plan_id                 uuid, -- downgrade: an explicit target; NULL = the next lower-ranked plan
  min_tenure_days                integer NOT NULL DEFAULT 0 CHECK (min_tenure_days >= 0),
  min_plan_rank                  integer CHECK (min_plan_rank > 0),
  max_redemptions_per_subscriber integer NOT NULL DEFAULT 1 CHECK (max_redemptions_per_subscriber > 0),
  priority                       integer NOT NULL DEFAULT 100,
  active                         boolean NOT NULL DEFAULT true,
  created_at                     timestamptz NOT NULL DEFAULT now(),
  updated_at                     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cancellation_offers_merchant_id_id_key UNIQUE (merchant_id, id),
  CONSTRAINT cancellation_offers_target_plan_fkey FOREIGN KEY (merchant_id, target_plan_id)
    REFERENCES plans (merchant_id, id),
  -- The parameters must match the type. IS NOT NULL is explicit: a CHECK that evaluates to NULL passes.
  CONSTRAINT cancellation_offers_params_check CHECK (
       (type = 'pause' AND pause_cycles IS NOT NULL AND pause_cycles BETWEEN 1 AND 6
        AND discount_percent IS NULL AND discount_cycles IS NULL AND target_plan_id IS NULL)
    OR (type = 'discount' AND discount_percent IS NOT NULL AND discount_percent BETWEEN 1 AND 100
        AND discount_cycles IS NOT NULL AND discount_cycles BETWEEN 1 AND 24
        AND pause_cycles IS NULL AND target_plan_id IS NULL)
    OR (type = 'downgrade' AND pause_cycles IS NULL AND discount_percent IS NULL AND discount_cycles IS NULL))
);
CREATE UNIQUE INDEX cancellation_offers_one_active_per_type
  ON cancellation_offers (merchant_id, type) WHERE active;

-- One row per cancellation attempt: the source of truth for the reason and the outcome. Rows with
-- source = 'legacy' are cancellations v1 recorded on the subscription row, copied here by the backfill
-- and by the capture trigger of 0010.
CREATE TABLE cancellation_attempts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id      uuid NOT NULL,
  subscription_id  uuid NOT NULL,
  subscriber_id    uuid NOT NULL, -- denormalised for RLS without a join; the composite FK keeps it true
  status           text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'offer_accepted', 'canceled', 'expired')),
  source           text NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'legacy')),
  presented_offers jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(presented_offers) = 'array'),
  accepted_offer_id uuid,
  reason_code      text CHECK (reason_code IN
    ('too_expensive', 'not_using', 'missing_features', 'switching_provider', 'temporary', 'other')),
  reason_text      text,
  started_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz,
  resolved_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cancellation_attempts_merchant_id_id_key UNIQUE (merchant_id, id),
  -- The target of the discount's foreign key: a discount can only point at the attempt of the same
  -- subscription that accepted exactly that offer.
  CONSTRAINT cancellation_attempts_accepted_offer_key
    UNIQUE (merchant_id, id, subscription_id, accepted_offer_id),
  CONSTRAINT cancellation_attempts_subscription_fkey FOREIGN KEY (merchant_id, subscription_id, subscriber_id)
    REFERENCES subscriptions (merchant_id, id, subscriber_id),
  CONSTRAINT cancellation_attempts_offer_fkey FOREIGN KEY (merchant_id, accepted_offer_id)
    REFERENCES cancellation_offers (merchant_id, id),
  CONSTRAINT cancellation_attempts_resolution_check CHECK (
       (status = 'pending' AND resolved_at IS NULL AND accepted_offer_id IS NULL)
    OR (status = 'offer_accepted' AND resolved_at IS NOT NULL AND accepted_offer_id IS NOT NULL)
    OR (status IN ('canceled', 'expired') AND resolved_at IS NOT NULL AND accepted_offer_id IS NULL)),
  -- App rows need an expiry and a bounded reason. Legacy rows keep whatever v1 stored, verbatim: a CHECK
  -- that v1 data could violate would fail the capture trigger, and with it v1's own write.
  CONSTRAINT cancellation_attempts_app_check CHECK (
    source = 'legacy' OR (expires_at IS NOT NULL AND (reason_text IS NULL OR char_length(reason_text) <= 2000))),
  CONSTRAINT cancellation_attempts_legacy_check CHECK (
    source = 'app' OR (status = 'canceled' AND presented_offers = '[]'::jsonb))
);
-- At most one open attempt per subscription.
CREATE UNIQUE INDEX cancellation_attempts_one_pending_per_subscription
  ON cancellation_attempts (merchant_id, subscription_id) WHERE status = 'pending';
-- One legacy row per v1 cancellation: the backfill and the capture trigger can both try, only one wins.
CREATE UNIQUE INDEX cancellation_attempts_legacy_key
  ON cancellation_attempts (merchant_id, subscription_id, resolved_at) WHERE source = 'legacy';
CREATE INDEX cancellation_attempts_subscription_idx
  ON cancellation_attempts (merchant_id, subscription_id, resolved_at);
CREATE INDEX cancellation_attempts_subscriber_idx
  ON cancellation_attempts (merchant_id, subscriber_id, started_at DESC);

-- Discounts applied by accepted offers. Whatever happens in the API, the database itself guarantees:
-- one discount per attempt (UNIQUE source_attempt_id), for the subscription of that attempt and the offer
-- it accepted (the composite foreign key to cancellation_attempts).
CREATE TABLE subscription_discounts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id       uuid NOT NULL,
  subscription_id   uuid NOT NULL,
  subscriber_id     uuid NOT NULL,
  source_attempt_id uuid NOT NULL,
  offer_id          uuid NOT NULL,
  percent_off       integer NOT NULL CHECK (percent_off BETWEEN 1 AND 100),
  cycles            integer NOT NULL CHECK (cycles BETWEEN 1 AND 24),
  starts_at         timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT subscription_discounts_source_attempt_key UNIQUE (source_attempt_id),
  CONSTRAINT subscription_discounts_subscription_fkey FOREIGN KEY (merchant_id, subscription_id, subscriber_id)
    REFERENCES subscriptions (merchant_id, id, subscriber_id),
  CONSTRAINT subscription_discounts_attempt_fkey
    FOREIGN KEY (merchant_id, source_attempt_id, subscription_id, offer_id)
    REFERENCES cancellation_attempts (merchant_id, id, subscription_id, accepted_offer_id)
);
CREATE INDEX subscription_discounts_subscription_idx
  ON subscription_discounts (merchant_id, subscription_id, created_at DESC);

-- Idempotency keys of the API, written once and complete, in the same transaction as the effect.
CREATE TABLE idempotency_keys (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id         uuid NOT NULL REFERENCES merchants (id),
  subscriber_id       uuid, -- NULL: a merchant-staff request
  key                 text NOT NULL CHECK (length(key) BETWEEN 8 AND 255),
  request_fingerprint text NOT NULL,
  response_status     integer NOT NULL CHECK (response_status BETWEEN 200 AND 599),
  response_body       jsonb NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  CONSTRAINT idempotency_keys_scope_key UNIQUE NULLS NOT DISTINCT (merchant_id, subscriber_id, key),
  CONSTRAINT idempotency_keys_subscriber_fkey FOREIGN KEY (merchant_id, subscriber_id)
    REFERENCES subscribers (merchant_id, id)
);
CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);

CREATE TRIGGER cancellation_offers_set_updated_at BEFORE UPDATE ON cancellation_offers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER cancellation_attempts_set_updated_at BEFORE UPDATE ON cancellation_attempts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Least privilege for the runtime role; nothing at runtime deletes. UPDATE on attempts is also what
-- SELECT … FOR NO KEY UPDATE needs.
GRANT SELECT ON cancellation_offers TO zenith_app;
GRANT SELECT, INSERT, UPDATE ON cancellation_attempts TO zenith_app;
GRANT SELECT, INSERT ON subscription_discounts, idempotency_keys TO zenith_app;

-- On Supabase the public schema is also exposed over HTTP to anon/authenticated (see 0002).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON cancellation_offers, cancellation_attempts, subscription_discounts, idempotency_keys
      FROM anon, authenticated;
  END IF;
END
$$;

ALTER TABLE cancellation_offers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE cancellation_attempts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_discounts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- The same two principals as in 0002: a merchant's staff sees the whole merchant, a subscriber only
-- their own rows. Offers are a catalog both may read.
CREATE POLICY cancellation_offers_tenant ON cancellation_offers FOR SELECT TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_id()));

CREATE POLICY cancellation_attempts_merchant ON cancellation_attempts FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_principal_id()));
CREATE POLICY cancellation_attempts_subscriber ON cancellation_attempts FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_id()) AND subscriber_id = (SELECT tenant.subscriber_id()));

CREATE POLICY subscription_discounts_merchant ON subscription_discounts FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_principal_id()));
CREATE POLICY subscription_discounts_subscriber ON subscription_discounts FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_id()) AND subscriber_id = (SELECT tenant.subscriber_id()));

CREATE POLICY idempotency_keys_merchant ON idempotency_keys FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_principal_id()));
CREATE POLICY idempotency_keys_subscriber ON idempotency_keys FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_id()) AND subscriber_id = (SELECT tenant.subscriber_id()));
