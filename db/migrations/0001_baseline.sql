-- 0001 baseline: the "v1 in production" schema that existed before the cancellation-save feature.
--
-- Assumption (confirmed with the reviewers): the brief describes only `orders`, so this migration models
-- a representative pre-feature schema. Later migrations change it live with expand/contract.
--
-- Multi-tenancy: every tenant table carries merchant_id. Parents also expose UNIQUE (merchant_id, id),
-- the target of composite foreign keys, so a row can never reference another merchant's row.
-- Money is bigint minor units (cents). Statuses are text + a named CHECK rather than an ENUM: a CHECK can
-- be replaced online (NOT VALID, then VALIDATE), which the expand migration relies on.

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TABLE merchants (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE plans (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id      uuid NOT NULL REFERENCES merchants (id),
  code             text NOT NULL CHECK (code ~ '^[a-z0-9_-]{1,64}$'),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  price_cents      bigint NOT NULL CHECK (price_cents >= 0),
  currency         text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  billing_interval text NOT NULL CHECK (billing_interval IN ('month', 'year')),
  rank             integer NOT NULL CHECK (rank > 0), -- higher = bigger plan; "a smaller plan" = lower rank
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plans_merchant_id_id_key UNIQUE (merchant_id, id),
  CONSTRAINT plans_merchant_code_key UNIQUE (merchant_id, code),
  CONSTRAINT plans_merchant_interval_rank_key UNIQUE (merchant_id, billing_interval, rank)
);

CREATE TABLE subscribers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES merchants (id),
  email       text NOT NULL CHECK (length(email) <= 320 AND position('@' IN email) > 1),
  name        text CHECK (length(name) <= 200),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT subscribers_merchant_id_id_key UNIQUE (merchant_id, id)
);
CREATE UNIQUE INDEX subscribers_merchant_email_key ON subscribers (merchant_id, lower(email));

CREATE TABLE subscriptions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id        uuid NOT NULL REFERENCES merchants (id),
  subscriber_id      uuid NOT NULL,
  plan_id            uuid NOT NULL,
  status             text NOT NULL DEFAULT 'active',
  current_period_end timestamptz NOT NULL,
  canceled_at        timestamptz,
  cancel_reason      text, -- LEGACY: v1 stores the reason here; the cancellation feature moves it out
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT subscriptions_status_check CHECK (status IN ('active', 'past_due', 'canceled')),
  CONSTRAINT subscriptions_canceled_at_check CHECK ((status = 'canceled') = (canceled_at IS NOT NULL)),
  CONSTRAINT subscriptions_merchant_id_id_key UNIQUE (merchant_id, id),
  CONSTRAINT subscriptions_subscriber_fkey FOREIGN KEY (merchant_id, subscriber_id)
    REFERENCES subscribers (merchant_id, id),
  CONSTRAINT subscriptions_plan_fkey FOREIGN KEY (merchant_id, plan_id) REFERENCES plans (merchant_id, id)
);
CREATE INDEX subscriptions_merchant_subscriber_idx ON subscriptions (merchant_id, subscriber_id);
-- A subscriber has at most one live (not canceled) subscription.
CREATE UNIQUE INDEX subscriptions_one_live_per_subscriber
  ON subscriptions (merchant_id, subscriber_id) WHERE status <> 'canceled';

-- The Part 1 contract columns are id, merchant_id, total_cents and status.
CREATE TABLE orders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES merchants (id),
  total_cents bigint NOT NULL CHECK (total_cents >= 0),
  currency    text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  status      text NOT NULL CONSTRAINT orders_status_check
    CHECK (status IN ('pending', 'paid', 'failed', 'refunded')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_merchant_id_idx ON orders (merchant_id); -- v1's only tenant index

CREATE TRIGGER merchants_set_updated_at BEFORE UPDATE ON merchants
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER plans_set_updated_at BEFORE UPDATE ON plans
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER subscribers_set_updated_at BEFORE UPDATE ON subscribers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER subscriptions_set_updated_at BEFORE UPDATE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER orders_set_updated_at BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
