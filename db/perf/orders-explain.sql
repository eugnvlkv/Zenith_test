-- Q3: how Postgres runs the API's order listing for the big perf merchant (500,000 orders). Runs as the
-- runtime role zenith_app with the tenant set, exactly like a request, so row-level security is on.
-- The statement is LIST_ORDERS from apps/api/src/repositories/orders.ts. Like node-postgres (unnamed
-- statements), each EXECUTE below is planned with its actual parameter values.
BEGIN READ ONLY;
-- What db.withTenant() sets with set_config(..., true): values for this transaction only.
SET LOCAL app.merchant_id = 'c0000000-0000-4000-8000-000000000001';
SET LOCAL app.subscriber_id = '';

PREPARE list_orders(uuid, text, timestamptz, uuid, int) AS
  SELECT id, total_cents, status,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_key
  FROM orders
  WHERE merchant_id = $1
    AND ($2::text IS NULL OR status = $2)
    AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
  ORDER BY created_at DESC, id DESC
  LIMIT $5;

\echo '=== 1. first page, status = paid (GET /v1/orders?status=paid&limit=50) ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
  EXECUTE list_orders('c0000000-0000-4000-8000-000000000001', 'paid', NULL, NULL, 51);

\echo '=== 2. first page, all statuses (GET /v1/orders?limit=50) ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
  EXECUTE list_orders('c0000000-0000-4000-8000-000000000001', NULL, NULL, NULL, 51);

\echo '=== 3. a page deep in the history (cursor one year back), status = paid ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
  EXECUTE list_orders('c0000000-0000-4000-8000-000000000001', 'paid',
                      now() - interval '1 year', 'ffffffff-ffff-4fff-bfff-ffffffffffff', 51);

COMMIT;
