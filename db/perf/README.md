# Orders listing: index measurement (technical question Q3)

How Postgres runs `GET /v1/orders` for a merchant with 500,000 orders, before and after migrations
0003–0005. The query is the API's own statement, run as the runtime role `zenith_app` with the tenant
set, so row-level security is on.

| Request                           | Before: plan           | Before: time, buffers | After: plan                                     | After: time, buffers |
| --------------------------------- | ---------------------- | --------------------- | ----------------------------------------------- | -------------------- |
| first page, `status=paid`         | full scan + top-N sort | 65 ms, 12,436         | index scan `orders_merchant_status_created_idx` | 0.19 ms, 55          |
| first page, all statuses          | full scan + top-N sort | 87 ms, 12,436         | index scan `orders_merchant_created_idx`        | 0.12 ms, 54          |
| page one year deep, `status=paid` | full scan + top-N sort | 42 ms, 12,378         | index scan, cursor in `Index Cond`              | 0.15 ms, 54          |

Full plans: [explain-before.txt](explain-before.txt), [explain-after.txt](explain-after.txt) (Postgres
17, 1,000,000 orders over 20 merchants, warm cache). Before, the `(merchant_id)` index was not even used:
half the table matches, so Postgres scanned all of it and sorted. After, the index returns rows already
in page order and the scan stops after 51 rows, however deep the cursor is. The cost: two indexes
(65 MB and 56 MB here) to update on every insert, minus the dropped `(merchant_id)` index.

## Reproduce

On a throwaway database next to the dev one (after `yarn setup`):

```bash
PERF_URL=postgres://postgres:postgres_local_only@localhost:5432/zenith_perf
docker compose exec -T postgres createdb -U postgres zenith_perf
DATABASE_URL=$PERF_URL yarn db:migrate --to 0002
docker compose exec -T postgres psql -U postgres -d zenith_perf -q < db/perf/seed-orders.sql
docker compose exec -T postgres psql -U zenith_app -d zenith_perf -q < db/perf/orders-explain.sql
docker compose exec -T postgres psql -U zenith_app -d zenith_perf -q < db/perf/orders-explain.sql
DATABASE_URL=$PERF_URL yarn db:migrate
docker compose exec -T postgres psql -U zenith_app -d zenith_perf -q < db/perf/orders-explain.sql
docker compose exec -T postgres psql -U zenith_app -d zenith_perf -q < db/perf/orders-explain.sql
docker compose exec -T postgres dropdb -U postgres zenith_perf
```

The first `db:migrate` stops at 0002, the schema before the order list indexes; the second applies the
rest, including the indexes of 0003–0005. `orders-explain.sql` runs twice on each schema: read the
second run of each pair, because the first one warms the cache.
