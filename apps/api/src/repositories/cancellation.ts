import { OfferDto } from "@zenith/shared";
import * as zm from "zod/mini";
import type { SubscriberPrincipal } from "../auth/principal";
import type { Tx } from "../db";
import type { AttemptStatus } from "../domain/cancellation/state";
import type {
  BillingInterval,
  CatalogOffer,
  DiscountRecord,
  Plan,
  SubscriptionFacts,
  SubscriptionStatus,
} from "../domain/cancellation/types";

// Data access of the cancellation-save flow. Every statement is a constant with $n parameters, and the
// merchant and subscriber always come from the transaction's principal (the verified token), never from
// an argument: ids from the client are only lookup keys inside that scope. Row-level security backs it up.

type SubscriberTx = Tx<SubscriberPrincipal>;
const scope = (tx: SubscriberTx): [string, string] => [
  tx.principal.merchantId,
  tx.principal.subscriberId,
];

export interface AttemptRecord {
  readonly id: string;
  readonly subscriptionId: string;
  readonly status: AttemptStatus;
  readonly acceptedOfferId: string | null;
  /** Exactly what the subscriber was shown when the attempt started. */
  readonly presentedOffers: OfferDto[];
  readonly startedAt: Date;
  readonly expiresAt: Date | null;
  readonly resolvedAt: Date | null;
}

export interface SubscriptionSummaryRecord {
  readonly id: string;
  readonly status: SubscriptionStatus;
  readonly currentPeriodEnd: Date;
  readonly canceledAt: Date | null;
  readonly pauseResumesAt: Date | null;
  readonly plan: Omit<Plan, "rank" | "active">;
  readonly discount: {
    readonly percentOff: number;
    readonly startsAt: Date;
    readonly cycles: number;
  } | null;
}

// --- subscriptions ---------------------------------------------------------------------------------

// FOR NO KEY UPDATE: concurrent commands on one subscription run one after another. Not FOR UPDATE: no
// key column changes, and FOR UPDATE would also block the FK checks of inserts that reference the row.
// No join in the locking statement: if the row changed while we waited, Postgres re-checks it against
// the joined rows it read before the wait, and a changed plan_id would silently drop the row (a false
// 404). The plan is read in its own statement, once the lock is held.
const LOCK_SUBSCRIPTION = `
  SELECT id, plan_id, status, current_period_end, created_at FROM subscriptions
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3
  FOR NO KEY UPDATE`;

// The attempt's subscription never changes, so the subquery is safe to evaluate before the lock.
const LOCK_SUBSCRIPTION_OF_ATTEMPT = `
  SELECT id, plan_id, status, current_period_end, created_at FROM subscriptions
  WHERE merchant_id = $1 AND subscriber_id = $2
    AND id = (SELECT a.subscription_id FROM cancellation_attempts a
              WHERE a.merchant_id = $1 AND a.subscriber_id = $2 AND a.id = $3)
  FOR NO KEY UPDATE`;

const PLAN_INTERVAL = "SELECT billing_interval FROM plans WHERE merchant_id = $1 AND id = $2";

// $3 NULL = the current subscription: a live one first, else the newest.
const SUBSCRIPTION_SUMMARY = `
  SELECT s.id, s.status, s.current_period_end, s.canceled_at, s.pause_resumes_at,
         p.id AS plan_id, p.name AS plan_name, p.price_cents, p.currency, p.billing_interval,
         d.percent_off, d.starts_at AS discount_starts_at, d.cycles AS discount_cycles
  FROM subscriptions s
  JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
  LEFT JOIN LATERAL (
    SELECT percent_off, starts_at, cycles FROM subscription_discounts sd
    WHERE sd.merchant_id = s.merchant_id AND sd.subscription_id = s.id
    ORDER BY sd.created_at DESC
    LIMIT 1
  ) d ON true
  WHERE s.merchant_id = $1 AND s.subscriber_id = $2 AND ($3::uuid IS NULL OR s.id = $3::uuid)
  ORDER BY (s.status = 'canceled'), s.created_at DESC
  LIMIT 1`;

const PAUSE_SUBSCRIPTION = `
  UPDATE subscriptions SET status = 'paused', pause_resumes_at = $4
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3 AND status = 'active'
  RETURNING id`;

const CHANGE_PLAN = `
  UPDATE subscriptions SET plan_id = $5
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3 AND plan_id = $4 AND status <> 'canceled'
  RETURNING id`;

// cancel_reason: the transitional dual-write, so a rollback to v1 still sees the reason (removed by the
// contract step, together with the column). A paused subscription that is canceled loses its resume date.
const CANCEL_SUBSCRIPTION = `
  UPDATE subscriptions
  SET status = 'canceled', canceled_at = $4, cancel_reason = $5, pause_resumes_at = NULL
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3 AND status <> 'canceled'
  RETURNING id`;

// The live migration's marker: the capture trigger (0010) leaves this transaction's writes to v2.
const MARK_V2_WRITER = "SELECT set_config('app.writer', 'cancellation_v2', true)";

// --- catalog ----------------------------------------------------------------------------------------

const LOAD_PLANS = `
  SELECT id, name, price_cents, currency, billing_interval, rank, active
  FROM plans WHERE merchant_id = $1`;

const LOAD_ACTIVE_OFFERS = `
  SELECT id, type, title, description, pause_cycles, discount_percent, discount_cycles, target_plan_id,
         min_tenure_days, min_plan_rank, max_redemptions_per_subscriber, priority, active
  FROM cancellation_offers WHERE merchant_id = $1 AND active`;

// Across all of the subscriber's subscriptions: cancel and resubscribe does not reset the limit.
const LOAD_REDEMPTIONS = `
  SELECT accepted_offer_id, count(*)::int AS n FROM cancellation_attempts
  WHERE merchant_id = $1 AND subscriber_id = $2 AND status = 'offer_accepted'
  GROUP BY accepted_offer_id`;

const LOAD_DISCOUNTS = `
  SELECT starts_at, cycles, percent_off FROM subscription_discounts
  WHERE merchant_id = $1 AND subscriber_id = $2 AND subscription_id = $3`;

// The terms come from the attempt's snapshot. The composite FK ties the discount to this attempt, its
// subscription and the offer it accepted; UNIQUE (source_attempt_id) allows one per attempt.
const INSERT_DISCOUNT = `
  INSERT INTO subscription_discounts
    (merchant_id, subscriber_id, subscription_id, source_attempt_id, offer_id, percent_off, cycles, starts_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;

// --- attempts ---------------------------------------------------------------------------------------

const FIND_PENDING_ATTEMPT = `
  SELECT id, subscription_id, status, accepted_offer_id, presented_offers, started_at, expires_at,
         resolved_at
  FROM cancellation_attempts
  WHERE merchant_id = $1 AND subscriber_id = $2 AND subscription_id = $3 AND status = 'pending'`;

const FIND_ATTEMPT = `
  SELECT id, subscription_id, status, accepted_offer_id, presented_offers, started_at, expires_at,
         resolved_at
  FROM cancellation_attempts
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3`;

const LOCK_ATTEMPT = `
  SELECT id, subscription_id, status, accepted_offer_id, presented_offers, started_at, expires_at,
         resolved_at
  FROM cancellation_attempts
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3
  FOR NO KEY UPDATE`;

const INSERT_ATTEMPT = `
  INSERT INTO cancellation_attempts
    (merchant_id, subscriber_id, subscription_id, status, source, presented_offers, started_at, expires_at)
  VALUES ($1, $2, $3, 'pending', 'app', $4::jsonb, $5, $6)
  RETURNING id, subscription_id, status, accepted_offer_id, presented_offers, started_at, expires_at,
            resolved_at`;

const EXPIRE_ATTEMPT = `
  UPDATE cancellation_attempts SET status = 'expired', resolved_at = $4
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3 AND status = 'pending'`;

const RESOLVE_ACCEPTED = `
  UPDATE cancellation_attempts SET status = 'offer_accepted', accepted_offer_id = $4, resolved_at = $5
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3 AND status = 'pending'
  RETURNING id`;

const RESOLVE_CANCELED = `
  UPDATE cancellation_attempts SET status = 'canceled', reason_code = $4, reason_text = $5, resolved_at = $6
  WHERE merchant_id = $1 AND subscriber_id = $2 AND id = $3 AND status = 'pending'
  RETURNING id`;

// --- rows -------------------------------------------------------------------------------------------

interface SubscriptionRow {
  id: string;
  plan_id: string;
  status: SubscriptionStatus;
  current_period_end: Date;
  created_at: Date;
}

interface SummaryRow {
  id: string;
  status: SubscriptionStatus;
  current_period_end: Date;
  canceled_at: Date | null;
  pause_resumes_at: Date | null;
  plan_id: string;
  plan_name: string;
  price_cents: number;
  currency: string;
  billing_interval: BillingInterval;
  percent_off: number | null;
  discount_starts_at: Date | null;
  discount_cycles: number | null;
}

interface PlanRow {
  id: string;
  name: string;
  price_cents: number;
  currency: string;
  billing_interval: BillingInterval;
  rank: number;
  active: boolean;
}

interface OfferRow {
  id: string;
  type: CatalogOffer["type"];
  title: string;
  description: string | null;
  pause_cycles: number | null;
  discount_percent: number | null;
  discount_cycles: number | null;
  target_plan_id: string | null;
  min_tenure_days: number;
  min_plan_rank: number | null;
  max_redemptions_per_subscriber: number;
  priority: number;
  active: boolean;
}

interface AttemptRow {
  id: string;
  subscription_id: string;
  status: AttemptStatus;
  accepted_offer_id: string | null;
  presented_offers: unknown;
  started_at: Date;
  expires_at: Date | null;
  resolved_at: Date | null;
}

// The stored snapshot is parsed with the strict wire schema. An additive change to OfferDto will need a
// tolerant reader (or a versioned snapshot) for attempts stored before it; not needed while it is new.
const PresentedOffers = zm.array(OfferDto);

async function toSubscription(tx: SubscriberTx, row: SubscriptionRow): Promise<SubscriptionFacts> {
  const [plan] = await tx.query<{ billing_interval: BillingInterval }>(PLAN_INTERVAL, [
    tx.principal.merchantId,
    row.plan_id,
  ]);
  if (plan === undefined) throw new Error(`plan ${row.plan_id} not found`); // the FK forbids it
  return {
    id: row.id,
    planId: row.plan_id,
    status: row.status,
    interval: plan.billing_interval,
    currentPeriodEnd: row.current_period_end,
    createdAt: row.created_at,
  };
}

function toAttempt(row: AttemptRow): AttemptRecord {
  // jsonb has no type: a snapshot that does not match the contract is our bug (500), not a client error.
  const offers = PresentedOffers.safeParse(row.presented_offers);
  if (!offers.success) throw new Error(`cancellation attempt ${row.id}: invalid presented_offers`);
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    status: row.status,
    acceptedOfferId: row.accepted_offer_id,
    presentedOffers: offers.data,
    startedAt: row.started_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
  };
}

function required(value: number | null, column: string): number {
  if (value === null) throw new Error(`cancellation_offers.${column} is null`); // the CHECK forbids it
  return value;
}

function toOffer(row: OfferRow): CatalogOffer {
  const common = {
    id: row.id,
    title: row.title,
    description: row.description,
    priority: row.priority,
    minTenureDays: row.min_tenure_days,
    minPlanRank: row.min_plan_rank,
    maxRedemptionsPerSubscriber: row.max_redemptions_per_subscriber,
    active: row.active,
  };
  switch (row.type) {
    case "discount":
      return {
        ...common,
        type: "discount",
        discountPercent: required(row.discount_percent, "discount_percent"),
        discountCycles: required(row.discount_cycles, "discount_cycles"),
      };
    case "pause":
      return { ...common, type: "pause", pauseCycles: required(row.pause_cycles, "pause_cycles") };
    case "downgrade":
      return { ...common, type: "downgrade", targetPlanId: row.target_plan_id };
  }
}

// --- queries ----------------------------------------------------------------------------------------

export async function lockSubscription(
  tx: SubscriberTx,
  subscriptionId: string,
): Promise<SubscriptionFacts | undefined> {
  const [row] = await tx.query<SubscriptionRow>(LOCK_SUBSCRIPTION, [...scope(tx), subscriptionId]);
  return row === undefined ? undefined : toSubscription(tx, row);
}

export async function lockSubscriptionOfAttempt(
  tx: SubscriberTx,
  attemptId: string,
): Promise<SubscriptionFacts | undefined> {
  const [row] = await tx.query<SubscriptionRow>(LOCK_SUBSCRIPTION_OF_ATTEMPT, [
    ...scope(tx),
    attemptId,
  ]);
  return row === undefined ? undefined : toSubscription(tx, row);
}

export async function subscriptionSummary(
  tx: SubscriberTx,
  subscriptionId: string | null,
): Promise<SubscriptionSummaryRecord | undefined> {
  const [row] = await tx.query<SummaryRow>(SUBSCRIPTION_SUMMARY, [...scope(tx), subscriptionId]);
  if (row === undefined) return undefined;
  return {
    id: row.id,
    status: row.status,
    currentPeriodEnd: row.current_period_end,
    canceledAt: row.canceled_at,
    pauseResumesAt: row.pause_resumes_at,
    plan: {
      id: row.plan_id,
      name: row.plan_name,
      priceCents: row.price_cents,
      currency: row.currency,
      interval: row.billing_interval,
    },
    discount:
      row.percent_off === null || row.discount_starts_at === null || row.discount_cycles === null
        ? null
        : {
            percentOff: row.percent_off,
            startsAt: row.discount_starts_at,
            cycles: row.discount_cycles,
          },
  };
}

export async function pauseSubscription(
  tx: SubscriberTx,
  subscriptionId: string,
  resumesAt: Date,
): Promise<boolean> {
  return (
    (await tx.query(PAUSE_SUBSCRIPTION, [...scope(tx), subscriptionId, resumesAt])).length === 1
  );
}

export async function changePlan(
  tx: SubscriberTx,
  subscriptionId: string,
  fromPlanId: string,
  toPlanId: string,
): Promise<boolean> {
  const rows = await tx.query(CHANGE_PLAN, [...scope(tx), subscriptionId, fromPlanId, toPlanId]);
  return rows.length === 1;
}

/** v2's cancel: marks the transaction for the capture trigger, then writes the subscription. */
export async function cancelSubscription(
  tx: SubscriberTx,
  subscriptionId: string,
  canceledAt: Date,
  cancelReason: string | null,
): Promise<boolean> {
  await tx.query(MARK_V2_WRITER);
  const rows = await tx.query(CANCEL_SUBSCRIPTION, [
    ...scope(tx),
    subscriptionId,
    canceledAt,
    cancelReason,
  ]);
  return rows.length === 1;
}

export async function loadPlans(tx: SubscriberTx): Promise<Plan[]> {
  const rows = await tx.query<PlanRow>(LOAD_PLANS, [tx.principal.merchantId]);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    priceCents: row.price_cents,
    currency: row.currency,
    interval: row.billing_interval,
    rank: row.rank,
    active: row.active,
  }));
}

export async function loadActiveOffers(tx: SubscriberTx): Promise<CatalogOffer[]> {
  return (await tx.query<OfferRow>(LOAD_ACTIVE_OFFERS, [tx.principal.merchantId])).map(toOffer);
}

export async function loadRedemptions(tx: SubscriberTx): Promise<Record<string, number>> {
  const rows = await tx.query<{ accepted_offer_id: string; n: number }>(
    LOAD_REDEMPTIONS,
    scope(tx),
  );
  return Object.fromEntries(rows.map((row) => [row.accepted_offer_id, row.n]));
}

export async function loadDiscounts(
  tx: SubscriberTx,
  subscriptionId: string,
): Promise<DiscountRecord[]> {
  const rows = await tx.query<{ starts_at: Date; cycles: number; percent_off: number }>(
    LOAD_DISCOUNTS,
    [...scope(tx), subscriptionId],
  );
  return rows.map((row) => ({
    startsAt: row.starts_at,
    cycles: row.cycles,
    percentOff: row.percent_off,
  }));
}

export async function insertDiscount(
  tx: SubscriberTx,
  discount: {
    subscriptionId: string;
    attemptId: string;
    offerId: string;
    percentOff: number;
    cycles: number;
    startsAt: Date;
  },
): Promise<void> {
  await tx.query(INSERT_DISCOUNT, [
    ...scope(tx),
    discount.subscriptionId,
    discount.attemptId,
    discount.offerId,
    discount.percentOff,
    discount.cycles,
    discount.startsAt,
  ]);
}

export async function findPendingAttempt(
  tx: SubscriberTx,
  subscriptionId: string,
): Promise<AttemptRecord | undefined> {
  const [row] = await tx.query<AttemptRow>(FIND_PENDING_ATTEMPT, [...scope(tx), subscriptionId]);
  return row === undefined ? undefined : toAttempt(row);
}

export async function findAttempt(
  tx: SubscriberTx,
  attemptId: string,
): Promise<AttemptRecord | undefined> {
  const [row] = await tx.query<AttemptRow>(FIND_ATTEMPT, [...scope(tx), attemptId]);
  return row === undefined ? undefined : toAttempt(row);
}

export async function lockAttempt(
  tx: SubscriberTx,
  attemptId: string,
): Promise<AttemptRecord | undefined> {
  const [row] = await tx.query<AttemptRow>(LOCK_ATTEMPT, [...scope(tx), attemptId]);
  return row === undefined ? undefined : toAttempt(row);
}

export async function insertAttempt(
  tx: SubscriberTx,
  attempt: { subscriptionId: string; offers: OfferDto[]; startedAt: Date; expiresAt: Date },
): Promise<AttemptRecord> {
  const [row] = await tx.query<AttemptRow>(INSERT_ATTEMPT, [
    ...scope(tx),
    attempt.subscriptionId,
    JSON.stringify(attempt.offers),
    attempt.startedAt,
    attempt.expiresAt,
  ]);
  if (row === undefined) throw new Error("insert into cancellation_attempts returned no row");
  return toAttempt(row);
}

export async function expireAttempt(tx: SubscriberTx, attemptId: string, now: Date): Promise<void> {
  await tx.query(EXPIRE_ATTEMPT, [...scope(tx), attemptId, now]);
}

export async function resolveAccepted(
  tx: SubscriberTx,
  attemptId: string,
  offerId: string,
  now: Date,
): Promise<boolean> {
  const rows = await tx.query(RESOLVE_ACCEPTED, [...scope(tx), attemptId, offerId, now]);
  return rows.length === 1;
}

export async function resolveCanceled(
  tx: SubscriberTx,
  attemptId: string,
  reason: { code: string | null; text: string | null },
  now: Date,
): Promise<boolean> {
  const rows = await tx.query(RESOLVE_CANCELED, [
    ...scope(tx),
    attemptId,
    reason.code,
    reason.text,
    now,
  ]);
  return rows.length === 1;
}
