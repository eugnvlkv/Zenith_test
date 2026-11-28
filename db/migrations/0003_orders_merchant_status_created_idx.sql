-- migrate:no-transaction
-- Q3: the tenant-scoped listing filtered by status (GET /v1/orders?status=paid):
--   WHERE merchant_id = $1 AND status = $2 ORDER BY created_at DESC, id DESC LIMIT n
-- Equality columns first (merchant_id, status), then the sort columns in the query's order, so Postgres
-- reads the first n index entries already sorted and stops: no sort, no scan of the merchant's history.
-- CONCURRENTLY: built without blocking writes to a live table (hence outside a transaction).
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_merchant_status_created_idx
  ON orders (merchant_id, status, created_at DESC, id DESC);
