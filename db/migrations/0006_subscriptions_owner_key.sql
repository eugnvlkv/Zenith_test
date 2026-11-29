-- migrate:no-transaction
-- Expand, step 1 of 5 (cancellation-save flow). The new tables reference a subscription together with
-- its merchant AND its subscriber: (merchant_id, id, subscriber_id). That needs a unique key to point at.
-- Without it, a denormalised subscriber_id on a cancellation attempt could drift from the subscription's
-- real owner. CONCURRENTLY: built while v1 keeps reading and writing subscriptions.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS subscriptions_merchant_id_id_subscriber_id_key
  ON subscriptions (merchant_id, id, subscriber_id);
