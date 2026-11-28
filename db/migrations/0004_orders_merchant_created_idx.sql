-- migrate:no-transaction
-- The same listing without a status filter (GET /v1/orders): the status index above cannot return all
-- statuses in created_at order, so this one serves "newest first for one merchant" directly.
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_merchant_created_idx
  ON orders (merchant_id, created_at DESC, id DESC);
