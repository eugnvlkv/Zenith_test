-- The save offers each merchant shows when a subscriber starts a cancellation. Id digit 2 = 4 (offer).
-- Acme's Pro is $20.00 a month, so the discount offer makes the next charge $16.00 (the e2e expects it).
INSERT INTO cancellation_offers
  (id, merchant_id, type, title, description, pause_cycles, discount_percent, discount_cycles,
   min_tenure_days, min_plan_rank, priority)
VALUES
  ('a4000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'discount',
   '20% off for 3 months', 'Stay and pay 20% less for your next 3 billing cycles.',
   NULL, 20, 3, 30, NULL, 10),
  ('a4000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'pause',
   'Pause for a month', 'Take a break: no charge for one billing cycle, then it resumes.',
   1, NULL, NULL, 0, NULL, 20),
  ('a4000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'downgrade',
   'Switch to a smaller plan', 'Keep your account on the next plan down for less.',
   NULL, NULL, NULL, 0, 2, 30),
  ('b4000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'discount',
   '20% off for 2 months', 'Stay and pay 20% less for your next 2 billing cycles.',
   NULL, 20, 2, 0, NULL, 10),
  ('b4000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'pause',
   'Pause for a month', 'Take a break: no charge for one billing cycle, then it resumes.',
   1, NULL, NULL, 0, NULL, 20);
