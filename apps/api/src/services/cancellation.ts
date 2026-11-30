import type {
  AcceptOfferRequest,
  AttemptDto,
  AttemptStateResponse,
  ConfirmCancellationRequest,
  CurrentSubscriptionResponse,
  OfferDto,
  OffersResponse,
  PlanDto,
  StartCancellationResponse,
  SubscriptionSummary,
} from "@zenith/shared";
import type { SubscriberPrincipal } from "../auth/principal";
import type { Database, Tx } from "../db";
import { addCyclesUTC, discountEndsAt, nextChargeCents } from "../domain/cancellation/calendar";
import {
  evaluateOffers,
  recheckOffer,
  type PresentedOffer,
} from "../domain/cancellation/eligibility";
import { requestFingerprint, type IdempotencyKey } from "../domain/cancellation/idempotency";
import {
  ATTEMPT_TTL_MS,
  effectiveStatus,
  planStart,
  transition,
  type AttemptState,
  type Rejection,
} from "../domain/cancellation/state";
import type { OfferProposal } from "../domain/cancellation/types";
import { cancellationProblems as problemsOf } from "../http/cancellation-problems";
import { problems } from "../http/errors";
import * as repo from "../repositories/cancellation";
import * as keys from "../repositories/idempotency";
import { runIdempotent, type CommandResult, type KeyStore } from "./idempotent";

type SubscriberTx = Tx<SubscriberPrincipal>;

const ACCEPT_ROUTE = "/v1/cancellations/:attempt_id/accept";
const CONFIRM_ROUTE = "/v1/cancellations/:attempt_id/confirm";

// --- mapping to the wire contract -------------------------------------------------------------------

const iso = (date: Date): string => date.toISOString();
const isoOrNull = (date: Date | null): string | null => (date === null ? null : date.toISOString());

function toPlanDto(plan: repo.SubscriptionSummaryRecord["plan"]): PlanDto {
  return {
    id: plan.id,
    name: plan.name,
    price_cents: plan.priceCents,
    currency: plan.currency,
    interval: plan.interval,
  };
}

function toOfferDto(proposal: OfferProposal): OfferDto {
  const shown = { id: proposal.offerId, title: proposal.title, description: proposal.description };
  switch (proposal.type) {
    case "discount":
      return {
        ...shown,
        type: "discount",
        terms: {
          discount_percent: proposal.discountPercent,
          discount_cycles: proposal.discountCycles,
        },
        preview: { next_charge_cents: proposal.nextChargeCents, ends_at: iso(proposal.endsAt) },
      };
    case "pause":
      return {
        ...shown,
        type: "pause",
        terms: { pause_cycles: proposal.pauseCycles },
        preview: { resumes_at: iso(proposal.resumesAt) },
      };
    case "downgrade":
      return {
        ...shown,
        type: "downgrade",
        terms: { target_plan_id: proposal.targetPlan.id },
        preview: {
          target_plan: toPlanDto(proposal.targetPlan),
          next_charge_cents: proposal.nextChargeCents,
        },
      };
  }
}

function attemptState(attempt: repo.AttemptRecord): AttemptState {
  return {
    status: attempt.status,
    acceptedOfferId: attempt.acceptedOfferId,
    expiresAt: attempt.expiresAt,
    presentedOfferIds: attempt.presentedOffers.map((offer) => offer.id),
  };
}

function toAttemptDto(attempt: repo.AttemptRecord, now: Date): AttemptDto {
  return {
    id: attempt.id,
    subscription_id: attempt.subscriptionId,
    status: effectiveStatus(attemptState(attempt), now), // an expired attempt reads as expired
    accepted_offer_id: attempt.acceptedOfferId,
    started_at: iso(attempt.startedAt),
    expires_at: isoOrNull(attempt.expiresAt),
    resolved_at: isoOrNull(attempt.resolvedAt),
  };
}

function toSummaryDto(summary: repo.SubscriptionSummaryRecord, now: Date): SubscriptionSummary {
  const { discount, plan } = summary;
  const endsAt = discount === null ? null : discountEndsAt(discount, plan.interval);
  const active = discount !== null && endsAt !== null && endsAt > now;
  const charges = summary.status !== "canceled" && summary.status !== "paused";
  return {
    id: summary.id,
    status: summary.status,
    plan: toPlanDto(plan),
    current_period_end: iso(summary.currentPeriodEnd),
    // The next charge happens at the end of the current period: discounted if a discount covers it.
    next_charge_cents: charges
      ? nextChargeCents(
          plan.priceCents,
          summary.currentPeriodEnd,
          plan.interval,
          discount === null ? [] : [discount],
        )
      : null,
    // Only what still applies: a canceled subscription has no resume date and no running discount.
    pause_resumes_at: summary.status === "paused" ? isoOrNull(summary.pauseResumesAt) : null,
    canceled_at: isoOrNull(summary.canceledAt),
    active_discount:
      summary.status !== "canceled" && active && discount !== null && endsAt !== null
        ? {
            percent_off: discount.percentOff,
            starts_at: iso(discount.startsAt),
            ends_at: iso(endsAt),
          }
        : null,
  };
}

function rejection(error: Rejection, attempt: repo.AttemptRecord, now: Date) {
  switch (error) {
    case "attempt_expired":
      return problemsOf.attemptExpired();
    case "offer_not_presented":
      return problemsOf.offerNotPresented();
    case "invalid_transition":
      return problemsOf.invalidStateTransition(effectiveStatus(attemptState(attempt), now));
  }
}

async function stateBody(
  tx: SubscriberTx,
  attemptId: string,
  subscriptionId: string,
  now: Date,
): Promise<AttemptStateResponse> {
  const attempt = await repo.findAttempt(tx, attemptId);
  const summary = await repo.subscriptionSummary(tx, subscriptionId);
  if (attempt === undefined || summary === undefined) throw problems.notFound();
  return { attempt: toAttemptDto(attempt, now), subscription: toSummaryDto(summary, now) };
}

/** The idempotency keys of this transaction: stored with the effect, so they commit or roll back with it. */
function keyStore(tx: SubscriberTx): KeyStore {
  return {
    lock: () => keys.lockSubscriberCommands(tx),
    find: (key) => keys.findKey(tx, key),
    insert: (key, fingerprint, response) => keys.insertKey(tx, key, fingerprint, response),
  };
}

/** The snapshot's offer as the domain checks it. */
function toPresentedOffer(offer: OfferDto): PresentedOffer {
  switch (offer.type) {
    case "discount":
      return {
        type: "discount",
        discountPercent: offer.terms.discount_percent,
        discountCycles: offer.terms.discount_cycles,
        nextChargeCents: offer.preview.next_charge_cents,
        endsAt: new Date(offer.preview.ends_at),
      };
    case "pause":
      return {
        type: "pause",
        pauseCycles: offer.terms.pause_cycles,
        resumesAt: new Date(offer.preview.resumes_at),
      };
    case "downgrade":
      return {
        type: "downgrade",
        targetPlanId: offer.terms.target_plan_id,
        nextChargeCents: offer.preview.next_charge_cents,
      };
  }
}

// --- the service ------------------------------------------------------------------------------------

export function createCancellationService(db: Database, clock: () => Date = () => new Date()) {
  return {
    async currentSubscription(
      principal: SubscriberPrincipal,
    ): Promise<CurrentSubscriptionResponse> {
      const now = clock();
      return db.withTenant(
        principal,
        async (tx) => {
          const summary = await repo.subscriptionSummary(tx, null);
          if (summary === undefined) throw problems.notFound();
          return { subscription: toSummaryDto(summary, now) };
        },
        { readOnly: true },
      );
    },

    /** Starts a cancellation (201) or returns the open one (200). Naturally idempotent: no key needed. */
    async start(
      principal: SubscriberPrincipal,
      subscriptionId: string,
    ): Promise<{ created: boolean; body: StartCancellationResponse }> {
      const now = clock();
      return db.withTenant(principal, async (tx) => {
        // Serialises concurrent starts for this subscription; unknown, foreign and other subscribers'
        // ids all look the same: 404.
        const subscription = await repo.lockSubscription(tx, subscriptionId);
        if (subscription === undefined) throw problems.notFound();
        const open = await repo.findPendingAttempt(tx, subscriptionId);
        const plan = planStart(
          open === undefined ? null : attemptState(open),
          subscription.status,
          now,
        );
        if (plan.kind === "reject") throw problemsOf.subscriptionNotCancellable();
        const plans = await repo.loadPlans(tx);
        const discounts = await repo.loadDiscounts(tx, subscription.id);
        // The open attempt is reused only while every offer it shows still holds on today's data. After
        // a change of plan, price or status, accept would refuse those offers (409) again and again
        // until the attempt expired: such an attempt is closed and the offers are worked out afresh.
        if (
          plan.kind === "reuse" &&
          open !== undefined &&
          open.presentedOffers.every(
            (offer) =>
              recheckOffer(toPresentedOffer(offer), subscription, plans, discounts, now) === null,
          )
        ) {
          return {
            created: false,
            body: { attempt: toAttemptDto(open, now), offers: open.presentedOffers },
          };
        }
        // Lazy expiry, or an open attempt whose offers no longer hold.
        if (open !== undefined) await repo.expireAttempt(tx, open.id, now);

        const { eligible } = evaluateOffers({
          now,
          subscription,
          plans,
          offers: await repo.loadActiveOffers(tx),
          redemptions: await repo.loadRedemptions(tx),
          discounts,
        });
        // The snapshot: exactly what the subscriber is shown, and the only offers accept will take.
        const offers = eligible.map(toOfferDto);
        const attempt = await repo.insertAttempt(tx, {
          subscriptionId,
          offers,
          startedAt: now,
          expiresAt: new Date(now.getTime() + ATTEMPT_TTL_MS),
        });
        return { created: true, body: { attempt: toAttemptDto(attempt, now), offers } };
      });
    },

    async getAttempt(
      principal: SubscriberPrincipal,
      attemptId: string,
    ): Promise<AttemptStateResponse> {
      const now = clock();
      return db.withTenant(
        principal,
        async (tx) => {
          const attempt = await repo.findAttempt(tx, attemptId);
          if (attempt === undefined) throw problems.notFound();
          return stateBody(tx, attempt.id, attempt.subscriptionId, now);
        },
        { readOnly: true },
      );
    },

    /** The eligible offers of this attempt while it is open (the snapshot taken when it started). */
    async getOffers(principal: SubscriberPrincipal, attemptId: string): Promise<OffersResponse> {
      const now = clock();
      return db.withTenant(
        principal,
        async (tx) => {
          const attempt = await repo.findAttempt(tx, attemptId);
          if (attempt === undefined) throw problems.notFound();
          const open = effectiveStatus(attemptState(attempt), now) === "pending";
          return { offers: open ? attempt.presentedOffers : [] };
        },
        { readOnly: true },
      );
    },

    async accept(
      principal: SubscriberPrincipal,
      attemptId: string,
      body: AcceptOfferRequest,
      key: IdempotencyKey,
    ): Promise<CommandResult> {
      const now = clock();
      const fingerprint = requestFingerprint({
        method: "POST",
        route: ACCEPT_ROUTE,
        resourceId: attemptId,
        body,
      });
      return db.withTenant(principal, (tx) =>
        runIdempotent(keyStore(tx), { key, fingerprint }, async () => {
          // Lock order everywhere: subscriber (advisory) -> subscription -> attempt.
          const subscription = await repo.lockSubscriptionOfAttempt(tx, attemptId);
          const attempt =
            subscription === undefined ? undefined : await repo.lockAttempt(tx, attemptId);
          if (subscription === undefined || attempt === undefined) throw problems.notFound();

          const step = transition(
            attemptState(attempt),
            { type: "accept", offerId: body.offer_id },
            now,
          );
          if (step.kind === "reject") throw rejection(step.error, attempt, now);
          if (step.kind === "apply") {
            const offer = attempt.presentedOffers.find((shown) => shown.id === body.offer_id);
            if (offer === undefined)
              throw new Error("the state machine accepted an offer not shown");
            // On fresh data under the lock: the money rules, and the preview shown must still hold.
            const blocked = recheckOffer(
              toPresentedOffer(offer),
              subscription,
              await repo.loadPlans(tx),
              await repo.loadDiscounts(tx, subscription.id),
              now,
            );
            if (blocked !== null) throw problemsOf.offerNoLongerEligible(blocked);
            // The attempt first: the discount's foreign key requires the attempt to have accepted it.
            if (!(await repo.resolveAccepted(tx, attemptId, offer.id, now))) {
              throw problemsOf.offerNoLongerEligible("state_changed");
            }
            const applied = await applyOffer(tx, offer, subscription, attemptId);
            if (!applied) throw problemsOf.offerNoLongerEligible("state_changed");
          }
          return { status: 200, body: await stateBody(tx, attemptId, subscription.id, now) };
        }),
      );
    },

    async confirm(
      principal: SubscriberPrincipal,
      attemptId: string,
      body: ConfirmCancellationRequest,
      key: IdempotencyKey,
    ): Promise<CommandResult> {
      const now = clock();
      const fingerprint = requestFingerprint({
        method: "POST",
        route: CONFIRM_ROUTE,
        resourceId: attemptId,
        body,
      });
      return db.withTenant(principal, (tx) =>
        runIdempotent(keyStore(tx), { key, fingerprint }, async () => {
          const subscription = await repo.lockSubscriptionOfAttempt(tx, attemptId);
          const attempt =
            subscription === undefined ? undefined : await repo.lockAttempt(tx, attemptId);
          if (subscription === undefined || attempt === undefined) throw problems.notFound();

          const step = transition(attemptState(attempt), { type: "confirm" }, now);
          if (step.kind === "reject") throw rejection(step.error, attempt, now);
          if (step.kind === "apply") {
            if (subscription.status === "canceled") throw problemsOf.subscriptionNotCancellable();
            // The live-migration contract: the attempt first, then the subscription, with one timestamp
            // for resolved_at and canceled_at, and the v2 marker (set by cancelSubscription).
            const reason = { code: body.reason_code ?? null, text: body.reason_text ?? null };
            if (!(await repo.resolveCanceled(tx, attemptId, reason, now))) {
              throw problemsOf.invalidStateTransition(attempt.status);
            }
            const canceled = await repo.cancelSubscription(
              tx,
              subscription.id,
              now,
              reason.text ?? reason.code,
            );
            if (!canceled) throw problemsOf.subscriptionNotCancellable();
          }
          return { status: 200, body: await stateBody(tx, attemptId, subscription.id, now) };
        }),
      );
    },
  };
}

export type CancellationService = ReturnType<typeof createCancellationService>;

/** The effect of an accepted offer, with the terms of the snapshot. false if the subscription changed. */
async function applyOffer(
  tx: SubscriberTx,
  offer: OfferDto,
  subscription: { id: string; planId: string; interval: "month" | "year"; currentPeriodEnd: Date },
  attemptId: string,
): Promise<boolean> {
  switch (offer.type) {
    case "discount":
      // From the next invoice: the current period is already paid.
      await repo.insertDiscount(tx, {
        subscriptionId: subscription.id,
        attemptId,
        offerId: offer.id,
        percentOff: offer.terms.discount_percent,
        cycles: offer.terms.discount_cycles,
        startsAt: subscription.currentPeriodEnd,
      });
      return true;
    case "pause":
      return repo.pauseSubscription(
        tx,
        subscription.id,
        addCyclesUTC(
          subscription.currentPeriodEnd,
          offer.terms.pause_cycles,
          subscription.interval,
        ),
      );
    case "downgrade":
      // Immediate; proration is the billing provider's job (mocked).
      return repo.changePlan(tx, subscription.id, subscription.planId, offer.terms.target_plan_id);
  }
}
