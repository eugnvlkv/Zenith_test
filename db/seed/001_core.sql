-- Deterministic demo data for local development and e2e. `yarn db:seed` truncates the tenant tables
-- first, so this file can be re-run at any time.
--
-- Ids are fixed, RFC 9562 version-4 shaped UUIDs. 1st hex digit = merchant (a = Acme, b = Globex),
-- 2nd = entity (0 merchant, 1 plan, 2 subscriber, 3 subscription). The mock login personas in
-- apps/api/src/dev/mock-personas.ts point at these ids: change both together.

INSERT INTO merchants (id, name) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'Acme Coffee Club'),
  ('b0000000-0000-4000-8000-000000000001', 'Globex Fitness');

INSERT INTO plans (id, merchant_id, code, name, price_cents, currency, billing_interval, rank) VALUES
  ('a1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'basic', 'Basic', 900, 'USD', 'month', 1),
  ('a1000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'pro', 'Pro', 2000, 'USD', 'month', 2),
  ('a1000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'premium', 'Premium', 3900, 'USD', 'month', 3),
  ('b1000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'starter', 'Starter', 1500, 'EUR', 'month', 1),
  ('b1000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'unlimited', 'Unlimited', 4900, 'EUR', 'month', 2);

INSERT INTO subscribers (id, merchant_id, email, name) VALUES
  ('a2000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'alice@example.com', 'Alice'),
  ('a2000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'bob@example.com', 'Bob'),
  ('a2000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'carol@example.com', 'Carol'),
  ('a2000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000001', 'dave@example.com', 'Dave'),
  ('a2000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-000000000001', 'erin@example.com', 'Erin'),
  ('a2000000-0000-4000-8000-000000000006', 'a0000000-0000-4000-8000-000000000001', 'frank@example.com', 'Frank'),
  ('b2000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'xavier@example.com', 'Xavier'),
  ('b2000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'yara@example.com', 'Yara');

-- Alice: Pro, active for 400 days. Bob: Basic. Carol: Premium, past due. Frank: Pro, only 10 days old.
-- Dave, Erin and Yara were cancelled by the v1 app, which kept the reason on the subscription row.
INSERT INTO subscriptions
  (id, merchant_id, subscriber_id, plan_id, status, current_period_end, canceled_at, cancel_reason, created_at)
VALUES
  ('a3000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000001',
   'a1000000-0000-4000-8000-000000000002', 'active', now() + interval '12 days', NULL, NULL, now() - interval '400 days'),
  ('a3000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000002',
   'a1000000-0000-4000-8000-000000000001', 'active', now() + interval '20 days', NULL, NULL, now() - interval '200 days'),
  ('a3000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000003',
   'a1000000-0000-4000-8000-000000000003', 'past_due', now() - interval '2 days', NULL, NULL, now() - interval '300 days'),
  ('a3000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000004',
   'a1000000-0000-4000-8000-000000000002', 'canceled', now() - interval '25 days', now() - interval '30 days', 'too expensive', now() - interval '180 days'),
  ('a3000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000005',
   'a1000000-0000-4000-8000-000000000001', 'canceled', now() - interval '55 days', now() - interval '60 days', NULL, now() - interval '120 days'),
  ('a3000000-0000-4000-8000-000000000006', 'a0000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000006',
   'a1000000-0000-4000-8000-000000000002', 'active', now() + interval '20 days', NULL, NULL, now() - interval '10 days'),
  ('b3000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000001',
   'b1000000-0000-4000-8000-000000000002', 'active', now() + interval '5 days', NULL, NULL, now() - interval '90 days'),
  ('b3000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'b2000000-0000-4000-8000-000000000002',
   'b1000000-0000-4000-8000-000000000001', 'canceled', now() - interval '10 days', now() - interval '15 days', 'moved away', now() - interval '150 days');

-- Orders: 200 for Acme, 100 for Globex. md5() gives a deterministic id; overlay() sets the version (4)
-- and variant (8) digits so the ids are valid version-4 UUIDs.
INSERT INTO orders (id, merchant_id, total_cents, currency, status, created_at)
SELECT overlay(overlay(md5('seed-order-a-' || g) PLACING '4' FROM 13) PLACING '8' FROM 17)::uuid,
       'a0000000-0000-4000-8000-000000000001',
       500 + (g * 37) % 9500,
       'USD',
       (ARRAY['pending', 'paid', 'paid', 'paid', 'failed', 'refunded'])[1 + g % 6],
       now() - make_interval(hours => g * 7)
FROM generate_series(1, 200) AS g;

INSERT INTO orders (id, merchant_id, total_cents, currency, status, created_at)
SELECT overlay(overlay(md5('seed-order-b-' || g) PLACING '4' FROM 13) PLACING '8' FROM 17)::uuid,
       'b0000000-0000-4000-8000-000000000001',
       1000 + (g * 53) % 20000,
       'EUR',
       (ARRAY['pending', 'paid', 'paid', 'failed', 'refunded'])[1 + g % 5],
       now() - make_interval(hours => g * 11)
FROM generate_series(1, 100) AS g;
