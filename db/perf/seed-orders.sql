-- Perf data for the Q3 measurement: 1,000,000 orders over 20 merchants. One big merchant owns half of
-- them; statuses and dates are spread over 2 years. Run as the owner on the throwaway database from
-- db/perf/README.md, never on the dev database.
INSERT INTO merchants (id, name)
SELECT ('c0000000-0000-4000-8000-' || lpad(m::text, 12, '0'))::uuid, 'Perf merchant ' || m
FROM generate_series(1, 20) AS m;

-- Merchant 1: 500,000 orders. Merchants 2-20: about 26,300 each.
INSERT INTO orders (merchant_id, total_cents, currency, status, created_at)
SELECT ('c0000000-0000-4000-8000-' || lpad((CASE WHEN g <= 500000 THEN 1 ELSE 2 + g % 19 END)::text, 12, '0'))::uuid,
       100 + (g::bigint * 7919) % 50000,
       'USD',
       -- 60% paid, 20% pending, 10% failed, 10% refunded
       (ARRAY['paid', 'paid', 'paid', 'paid', 'paid', 'paid', 'pending', 'pending', 'failed', 'refunded'])[1 + g % 10],
       -- a pseudo-random moment in the last 2 years (63,072,000 seconds)
       now() - make_interval(secs => (g::bigint * 2654435761 % 63072000)::double precision)
FROM generate_series(1, 1000000) AS g;

ANALYZE merchants, orders;
