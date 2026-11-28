-- 0002 tenant isolation: the database itself keeps tenants apart, so a query that forgets
-- `WHERE merchant_id = …` returns nothing instead of another merchant's data.
--
-- * The API connects as zenith_app: not the owner of the tables, no SUPERUSER, no BYPASSRLS.
--   Migrations, seed and backfill keep running as the owner.
-- * Every request runs in a transaction that first sets app.merchant_id (and app.subscriber_id for a
--   subscriber) with set_config(..., true): the value lives until the end of that transaction only, so
--   a pooled connection never carries a tenant over to the next request.
-- * Row-level security (RLS) policies compare each row with those settings. No setting = NULL = no row
--   matches: the default is "nothing", not "everything".
-- * zenith_app gets LOGIN and its password from `yarn db:app-role`, never from a migration.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zenith_app') THEN
    CREATE ROLE zenith_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zenith_app' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'zenith_app must be NOSUPERUSER and NOBYPASSRLS';
  END IF;
END
$$;

-- Helpers that read the tenant of the current transaction. '' (a setting that ended with its
-- transaction) and NULL (never set) both become NULL, and NULL matches no row.
CREATE SCHEMA tenant;
REVOKE ALL ON SCHEMA tenant FROM PUBLIC;
GRANT USAGE ON SCHEMA tenant TO zenith_app;

CREATE FUNCTION tenant.merchant_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(pg_catalog.current_setting('app.merchant_id', true), '')::uuid $$;

CREATE FUNCTION tenant.subscriber_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(pg_catalog.current_setting('app.subscriber_id', true), '')::uuid $$;

-- The merchant id only for a merchant's staff session (no subscriber set), NULL otherwise.
CREATE FUNCTION tenant.merchant_principal_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT CASE WHEN nullif(pg_catalog.current_setting('app.subscriber_id', true), '') IS NULL
              THEN nullif(pg_catalog.current_setting('app.merchant_id', true), '')::uuid
         END
$$;

REVOKE ALL ON FUNCTION tenant.merchant_id(), tenant.subscriber_id(), tenant.merchant_principal_id()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenant.merchant_id(), tenant.subscriber_id(), tenant.merchant_principal_id()
  TO zenith_app;

-- Least privilege: only what the API needs, and no DELETE anywhere.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO zenith_app;
GRANT SELECT ON merchants, plans, orders TO zenith_app;
GRANT SELECT, INSERT ON subscribers TO zenith_app;
GRANT SELECT, INSERT, UPDATE ON subscriptions TO zenith_app;

-- On Supabase the public schema is also exposed over HTTP (PostgREST) to anon/authenticated:
-- our tables are only for our API. A no-op on plain Postgres.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON merchants, plans, subscribers, subscriptions, orders FROM anon, authenticated;
  END IF;
END
$$;

-- FORCE applies RLS to the tables' owner too, unless it is a superuser or has BYPASSRLS.
ALTER TABLE merchants ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE plans ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE subscribers ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Policies. `(SELECT fn())` is evaluated once per query, not once per row. A FOR ALL policy without
-- WITH CHECK also checks inserted/updated rows with USING: a row can never be written into, or moved
-- to, another tenant. Two principals: a merchant's staff (sees the whole merchant) and a subscriber
-- (sees only their own data). Permissive policies are OR-ed.
CREATE POLICY merchants_tenant ON merchants FOR SELECT TO zenith_app
  USING (id = (SELECT tenant.merchant_id()));

CREATE POLICY plans_tenant ON plans FOR SELECT TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_id()));

CREATE POLICY subscribers_merchant ON subscribers FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_principal_id()));
CREATE POLICY subscribers_self ON subscribers FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_id()) AND id = (SELECT tenant.subscriber_id()));

CREATE POLICY subscriptions_merchant ON subscriptions FOR ALL TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_principal_id()));
CREATE POLICY subscriptions_subscriber ON subscriptions FOR ALL TO zenith_app
  USING (
    merchant_id = (SELECT tenant.merchant_id())
    AND subscriber_id = (SELECT tenant.subscriber_id())
  );

-- Orders belong to the merchant: a subscriber session sees none.
CREATE POLICY orders_merchant ON orders FOR SELECT TO zenith_app
  USING (merchant_id = (SELECT tenant.merchant_principal_id()));
