import type { MerchantPrincipal } from "../auth/principal";
import type { Tx } from "../db";

// Dev and test only: POST /dev/fixtures/subscriber. The rows are written as the merchant's staff, through
// row-level security like every other write of the API.

const FIND_PRO_PLAN = "SELECT id FROM plans WHERE merchant_id = $1 AND code = 'pro'";

const INSERT_SUBSCRIBER = `
  INSERT INTO subscribers (merchant_id, email, name)
  VALUES ($1, 'e2e-' || gen_random_uuid() || '@example.com', 'E2E subscriber')
  RETURNING id`;

// Active on Pro and a customer for 400 days, like the persona Alice: every seeded offer is eligible.
const INSERT_SUBSCRIPTION = `
  INSERT INTO subscriptions (merchant_id, subscriber_id, plan_id, status, current_period_end, created_at)
  VALUES ($1, $2, $3, 'active', now() + interval '20 days', now() - interval '400 days')
  RETURNING id`;

export interface FixtureSubscriber {
  subscriberId: string;
  subscriptionId: string;
}

/** A new subscriber with an active Pro subscription; undefined when the merchant has no Pro plan. */
export async function createFixtureSubscriber(
  tx: Tx<MerchantPrincipal>,
): Promise<FixtureSubscriber | undefined> {
  const merchantId = tx.principal.merchantId;
  const [plan] = await tx.query<{ id: string }>(FIND_PRO_PLAN, [merchantId]);
  if (plan === undefined) return undefined;
  const [subscriber] = await tx.query<{ id: string }>(INSERT_SUBSCRIBER, [merchantId]);
  if (subscriber === undefined) throw new Error("insert into subscribers returned no row");
  const [subscription] = await tx.query<{ id: string }>(INSERT_SUBSCRIPTION, [
    merchantId,
    subscriber.id,
    plan.id,
  ]);
  if (subscription === undefined) throw new Error("insert into subscriptions returned no row");
  return { subscriberId: subscriber.id, subscriptionId: subscription.id };
}
