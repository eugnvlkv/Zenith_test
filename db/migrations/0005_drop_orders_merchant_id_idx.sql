-- migrate:no-transaction
-- orders (merchant_id) is now a prefix of both new indexes: anything it served, they serve too. Dropping
-- it saves one index update on every write to the busiest table. In production: drop it only after
-- pg_stat_user_indexes shows its idx_scan no longer growing.
DROP INDEX CONCURRENTLY IF EXISTS orders_merchant_id_idx;
