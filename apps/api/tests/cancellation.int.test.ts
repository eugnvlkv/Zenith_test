// The cancellation-save flow end to end through the API, on a real Postgres, as the runtime role zenith_app
// under row-level security. The main 2xx bodies are parsed with the shared contract the web app uses.
import { randomUUID } from "node:crypto";
import {
  AttemptStateResponse,
  CurrentSubscriptionResponse,
  OffersResponse,
  StartCancellationResponse,
} from "@zenith/shared";
import type pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jsonBody } from "./helpers/app";
import { createSaveFlow, PERIOD_END, type SaveFlow } from "./helpers/cancellation";
import { appWithDatabase, fixturePool, merchantToken } from "./helpers/db";

let ctx: ReturnType<typeof appWithDatabase>;
let owner: pg.Pool;

beforeAll(() => {
  ctx = appWithDatabase();
  owner = fixturePool();
});

afterAll(async () => {
  await ctx.db.close();
  await owner.end();
});

const flow = (options: Parameters<typeof createSaveFlow>[2] = {}) =>
  createSaveFlow(owner, ctx.config, options);
const auth = (f: SaveFlow) => ({ Authorization: `Bearer ${f.token}` });

const start = (f: SaveFlow, subscriptionId = f.subscriptionId) =>
  request(ctx.app).post(`/v1/subscriptions/${subscriptionId}/cancellations`).set(auth(f));

async function startAttempt(f: SaveFlow) {
  const res = await start(f);
  expect(res.status).toBe(201);
  return StartCancellationResponse.parse(res.body);
}

function accept(
  f: SaveFlow,
  attemptId: string,
  offerId: string,
  key: string | null = randomUUID(),
) {
  const req = request(ctx.app).post(`/v1/cancellations/${attemptId}/accept`).set(auth(f));
  if (key !== null) void req.set("Idempotency-Key", key);
  return req.send({ offer_id: offerId });
}

function confirm(f: SaveFlow, attemptId: string, body?: object, key: string = randomUUID()) {
  const req = request(ctx.app)
    .post(`/v1/cancellations/${attemptId}/confirm`)
    .set(auth(f))
    .set("Idempotency-Key", key);
  return body === undefined ? req : req.send(body);
}

async function count(sql: string, params: unknown[]): Promise<number | undefined> {
  return (await owner.query<{ n: number }>(sql, params)).rows[0]?.n;
}

const DISCOUNTS_OF =
  "SELECT count(*)::int AS n FROM subscription_discounts WHERE subscription_id = $1";
const KEYS_OF = "SELECT count(*)::int AS n FROM idempotency_keys WHERE subscriber_id = $1";
const PENDING_OF =
  "SELECT count(*)::int AS n FROM cancellation_attempts WHERE subscription_id = $1 AND status = 'pending'";

describe("GET /v1/subscriptions/current", () => {
  it("shows the subscriber's plan and next charge", async () => {
    const f = await flow();
    const res = await request(ctx.app).get("/v1/subscriptions/current").set(auth(f));
    expect(res.status).toBe(200);
    expect(CurrentSubscriptionResponse.parse(res.body).subscription).toMatchObject({
      id: f.subscriptionId,
      status: "active",
      plan: { name: "Pro", price_cents: 1999, currency: "USD", interval: "month" },
      next_charge_cents: 1999,
      active_discount: null,
    });
  });

  it("needs a subscriber token: 401 without one, 403 for a merchant", async () => {
    const f = await flow();
    expect((await request(ctx.app).get("/v1/subscriptions/current")).status).toBe(401);
    const staff = await merchantToken(ctx.config, f.merchantId);
    const res = await request(ctx.app)
      .get("/v1/subscriptions/current")
      .set("Authorization", `Bearer ${staff}`);
    expect(res.status).toBe(403);
  });
});

describe("POST /v1/subscriptions/:id/cancellations (start)", () => {
  it("returns the eligible offers with server-computed previews, then the same open attempt", async () => {
    const f = await flow();
    const first = await start(f);
    expect(first.status).toBe(201);
    const body = StartCancellationResponse.parse(first.body);
    expect(first.headers.location).toBe(`/v1/cancellations/${body.attempt.id}`);
    expect(body.attempt).toMatchObject({ status: "pending", subscription_id: f.subscriptionId });
    expect(body.offers).toEqual([
      expect.objectContaining({
        id: f.offers.discount,
        type: "discount",
        terms: { discount_percent: 30, discount_cycles: 3 },
        preview: { next_charge_cents: 1399, ends_at: "2030-04-30T00:00:00.000Z" },
      }),
      expect.objectContaining({
        id: f.offers.pause,
        type: "pause",
        terms: { pause_cycles: 2 },
        preview: { resumes_at: "2030-03-31T00:00:00.000Z" },
      }),
      expect.objectContaining({
        id: f.offers.downgrade,
        type: "downgrade",
        terms: { target_plan_id: f.plans.basic },
        preview: {
          target_plan: {
            id: f.plans.basic,
            name: "Basic",
            price_cents: 999,
            currency: "USD",
            interval: "month",
          },
          next_charge_cents: 999,
        },
      }),
    ]);

    const again = await start(f); // a second tab, a retry
    expect(again.status).toBe(200);
    expect(StartCancellationResponse.parse(again.body).attempt.id).toBe(body.attempt.id);
    expect(await count(PENDING_OF, [f.subscriptionId])).toBe(1);

    const offers = await request(ctx.app)
      .get(`/v1/cancellations/${body.attempt.id}/offers`)
      .set(auth(f));
    expect(OffersResponse.parse(offers.body).offers).toEqual(body.offers);
  });

  it("takes eligibility from the data: tenure for the discount, status for the pause", async () => {
    const newcomer = await startAttempt(await flow({ tenureDays: 10 }));
    expect(newcomer.offers.map((offer) => offer.type)).toEqual(["pause", "downgrade"]);
    const pastDue = await startAttempt(await flow({ status: "past_due" }));
    expect(pastDue.offers.map((offer) => offer.type)).toEqual(["discount", "downgrade"]);
  });

  it("refuses a canceled subscription", async () => {
    const f = await flow();
    await owner.query(
      "UPDATE subscriptions SET status = 'canceled', canceled_at = now() WHERE id = $1",
      [f.subscriptionId],
    );
    const res = await start(f);
    expect(res.status).toBe(409);
    expect(jsonBody(res)).toMatchObject({ code: "subscription-not-cancellable" });
  });
});

describe("tenant scope", () => {
  it("answers the same 404 on every route for another merchant's, another subscriber's, malformed and unknown ids", async () => {
    const f = await flow();
    const otherMerchant = await flow();
    const sameMerchant = await flow({ sameMerchantAs: f });
    const { attempt } = await startAttempt(f);
    const get = (who: SaveFlow, path: string) => request(ctx.app).get(path).set(auth(who));

    const responses = [];
    for (const who of [otherMerchant, sameMerchant]) {
      responses.push(
        await start(who, f.subscriptionId),
        await get(who, `/v1/cancellations/${attempt.id}`),
        await get(who, `/v1/cancellations/${attempt.id}/offers`),
        await accept(who, attempt.id, f.offers.discount),
        await confirm(who, attempt.id),
      );
    }
    responses.push(
      await start(f, "not-a-uuid"),
      await start(f, randomUUID()),
      await get(f, "/v1/cancellations/not-a-uuid"),
      await get(f, "/v1/cancellations/%E0"), // a path the router cannot even decode
      await accept(f, "not-a-uuid", f.offers.discount),
      await confirm(f, randomUUID()),
    );
    for (const res of responses) {
      expect(res.status).toBe(404);
      expect(jsonBody(res)).toMatchObject({ code: "not-found" });
    }
    // Nothing happened to f: still active, the attempt still open, no discount, no stored key.
    const state = await owner.query(
      `SELECT s.status, a.status AS attempt_status FROM subscriptions s
       JOIN cancellation_attempts a ON a.subscription_id = s.id WHERE a.id = $1`,
      [attempt.id],
    );
    expect(state.rows).toEqual([{ status: "active", attempt_status: "pending" }]);
    expect(await count(DISCOUNTS_OF, [f.subscriptionId])).toBe(0);
    expect(await count(KEYS_OF, [f.subscriberId])).toBe(0);
  });

  it("shows the subscriber their own attempt", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const res = await request(ctx.app).get(`/v1/cancellations/${attempt.id}`).set(auth(f));
    expect(res.status).toBe(200);
    expect(AttemptStateResponse.parse(res.body)).toMatchObject({
      attempt: { id: attempt.id, status: "pending" },
      subscription: { id: f.subscriptionId, status: "active" },
    });
  });
});

describe("POST /v1/cancellations/:id/accept", () => {
  it("applies the discount from the next invoice", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const res = await accept(f, attempt.id, f.offers.discount);
    expect(res.status).toBe(200);
    const body = AttemptStateResponse.parse(res.body);
    expect(body.attempt).toMatchObject({
      status: "offer_accepted",
      accepted_offer_id: f.offers.discount,
    });
    expect(body.subscription).toMatchObject({
      status: "active",
      next_charge_cents: 1399,
      active_discount: {
        percent_off: 30,
        starts_at: PERIOD_END,
        ends_at: "2030-04-30T00:00:00.000Z",
      },
    });
    expect(await count(DISCOUNTS_OF, [f.subscriptionId])).toBe(1);
  });

  it("pauses the subscription until the resume date", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const body = AttemptStateResponse.parse((await accept(f, attempt.id, f.offers.pause)).body);
    expect(body.subscription).toMatchObject({
      status: "paused",
      pause_resumes_at: "2030-03-31T00:00:00.000Z",
      next_charge_cents: null,
    });
  });

  it("moves the subscription to the smaller plan", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const body = AttemptStateResponse.parse((await accept(f, attempt.id, f.offers.downgrade)).body);
    expect(body.subscription).toMatchObject({
      plan: { id: f.plans.basic, price_cents: 999 },
      next_charge_cents: 999,
    });
  });

  it("refuses an offer that was not shown in this attempt", async () => {
    const f = await flow({ tenureDays: 10 }); // the discount is not shown
    const { attempt } = await startAttempt(f);
    const res = await accept(f, attempt.id, f.offers.discount);
    expect(res.status).toBe(422);
    expect(jsonBody(res)).toMatchObject({ code: "offer-not-presented" });
  });

  it("re-checks the offer under the lock: a subscription that changed meanwhile is refused", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    await owner.query("UPDATE subscriptions SET status = 'past_due' WHERE id = $1", [
      f.subscriptionId,
    ]);
    const res = await accept(f, attempt.id, f.offers.pause);
    expect(res.status).toBe(409);
    expect(jsonBody(res)).toMatchObject({
      code: "offer-no-longer-eligible",
      reason: "status_not_allowed",
    });
  });

  it("refuses an expired attempt, and start replaces it", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    await owner.query(
      "UPDATE cancellation_attempts SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [attempt.id],
    );
    const res = await accept(f, attempt.id, f.offers.discount);
    expect(res.status).toBe(409);
    expect(jsonBody(res)).toMatchObject({ code: "attempt-expired" });

    const fresh = await start(f);
    expect(fresh.status).toBe(201);
    expect(StartCancellationResponse.parse(fresh.body).attempt.id).not.toBe(attempt.id);
    const old = await owner.query<{ status: string }>(
      "SELECT status FROM cancellation_attempts WHERE id = $1",
      [attempt.id],
    );
    expect(old.rows).toEqual([{ status: "expired" }]);
  });
});

describe("idempotency of accept and confirm", () => {
  it("replays a retry with the same key byte for byte", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const key = randomUUID();
    const first = await accept(f, attempt.id, f.offers.discount, key);
    const retry = await accept(f, attempt.id, f.offers.discount, key);
    expect(first.status).toBe(200);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(retry.status).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.text).toBe(first.text);
    expect(await count(DISCOUNTS_OF, [f.subscriptionId])).toBe(1);
  });

  it("refuses the same key for another request, and treats a decided attempt by its state", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const key = randomUUID();
    await accept(f, attempt.id, f.offers.discount, key);

    const reused = await accept(f, attempt.id, f.offers.pause, key);
    expect(reused.status).toBe(422);
    expect(jsonBody(reused)).toMatchObject({ code: "idempotency-key-reused" });

    const sameOffer = await accept(f, attempt.id, f.offers.discount); // a new key: a no-op
    expect(sameOffer.status).toBe(200);
    expect(sameOffer.headers["idempotent-replayed"]).toBeUndefined();

    const otherOffer = await accept(f, attempt.id, f.offers.pause);
    expect(otherOffer.status).toBe(409);
    expect(jsonBody(otherOffer)).toMatchObject({
      code: "invalid-state-transition",
      current_status: "offer_accepted",
    });
    expect(await count(DISCOUNTS_OF, [f.subscriptionId])).toBe(1);
  });

  it("requires the key to be a UUID, and stores nothing for a rejected request", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const missing = await accept(f, attempt.id, f.offers.discount, null);
    expect(missing.status).toBe(400);
    expect(jsonBody(missing)).toMatchObject({ code: "idempotency-key-required" });
    const invalid = await accept(f, attempt.id, f.offers.discount, "abc");
    expect(invalid.status).toBe(400);
    expect(jsonBody(invalid)).toMatchObject({ code: "idempotency-key-invalid" });
    expect(await count(KEYS_OF, [f.subscriberId])).toBe(0);
  });

  it("applies the discount once for ten parallel requests with one key", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => accept(f, attempt.id, f.offers.discount, key)),
    );
    expect(results.map((res) => res.status)).toEqual(Array<number>(10).fill(200));
    expect(results.filter((res) => res.headers["idempotent-replayed"] === undefined)).toHaveLength(
      1,
    );
    expect(new Set(results.map((res) => res.text)).size).toBe(1);
    expect(await count(DISCOUNTS_OF, [f.subscriptionId])).toBe(1);
    expect(await count(KEYS_OF, [f.subscriberId])).toBe(1);
  });

  it("applies the discount once for ten parallel requests with different keys", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => accept(f, attempt.id, f.offers.discount)),
    );
    expect(results.map((res) => res.status)).toEqual(Array<number>(10).fill(200));
    expect(await count(DISCOUNTS_OF, [f.subscriptionId])).toBe(1);
    expect(await count(KEYS_OF, [f.subscriberId])).toBe(10);
  });
});

describe("POST /v1/cancellations/:id/confirm", () => {
  it("cancels: the attempt first, the subscription with the same timestamp, no legacy copy", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const key = randomUUID();
    const res = await confirm(
      f,
      attempt.id,
      { reason_code: "too_expensive", reason_text: "  pricey  " },
      key,
    );
    expect(res.status).toBe(200);
    expect(AttemptStateResponse.parse(res.body)).toMatchObject({
      attempt: { status: "canceled" },
      subscription: { status: "canceled", next_charge_cents: null },
    });

    const { rows } = await owner.query(
      `SELECT a.reason_code, a.reason_text, a.resolved_at = s.canceled_at AS same_time,
              s.status, s.cancel_reason,
              (SELECT count(*)::int FROM cancellation_attempts x WHERE x.subscription_id = s.id) AS attempts
       FROM cancellation_attempts a JOIN subscriptions s ON s.id = a.subscription_id
       WHERE a.id = $1`,
      [attempt.id],
    );
    expect(rows).toEqual([
      {
        reason_code: "too_expensive",
        reason_text: "pricey",
        same_time: true,
        status: "canceled",
        cancel_reason: "pricey", // the transitional dual-write, removed by the contract step
        attempts: 1, // the v2 marker kept the capture trigger out
      },
    ]);

    const retry = await confirm(
      f,
      attempt.id,
      { reason_code: "too_expensive", reason_text: "  pricey  " },
      key,
    );
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.text).toBe(res.text);
    expect((await confirm(f, attempt.id)).status).toBe(200); // a new key: a no-op
  });

  it("does not let a decided attempt take the other decision", async () => {
    const accepted = await flow();
    const first = await startAttempt(accepted);
    await accept(accepted, first.attempt.id, accepted.offers.discount);
    const late = await confirm(accepted, first.attempt.id);
    expect(late.status).toBe(409);
    expect(jsonBody(late)).toMatchObject({ code: "invalid-state-transition" });

    const canceled = await flow();
    const second = await startAttempt(canceled);
    await confirm(canceled, second.attempt.id);
    const tooLate = await accept(canceled, second.attempt.id, canceled.offers.discount);
    expect(tooLate.status).toBe(409);
    expect(jsonBody(tooLate)).toMatchObject({ code: "invalid-state-transition" });
  });

  it("validates the body", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    for (const body of [
      { reason_code: "bored" },
      { reason_text: "x".repeat(501) },
      { reason_text: "a\u0000b" }, // Postgres text cannot hold NUL: a 400, not a database error
      { extra: 1 },
    ]) {
      const res = await confirm(f, attempt.id, body);
      expect(res.status).toBe(400);
      expect(jsonBody(res)).toMatchObject({ code: "validation-error" });
    }
    for (const body of [{}, { offer_id: "x" }, { offer_id: f.offers.discount, extra: 1 }]) {
      const res = await request(ctx.app)
        .post(`/v1/cancellations/${attempt.id}/accept`)
        .set(auth(f))
        .set("Idempotency-Key", randomUUID())
        .send(body);
      expect(res.status).toBe(400);
      expect(jsonBody(res)).toMatchObject({ code: "validation-error" });
    }
  });

  it("refuses a body that is not JSON instead of silently dropping the reason", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const res = await request(ctx.app)
      .post(`/v1/cancellations/${attempt.id}/confirm`)
      .set(auth(f))
      .set("Idempotency-Key", randomUUID())
      .set("Content-Type", "text/plain")
      .send(JSON.stringify({ reason_code: "too_expensive" }));
    expect(res.status).toBe(415);
    expect(jsonBody(res)).toMatchObject({ code: "unsupported-media-type" });
    expect(await count(PENDING_OF, [f.subscriptionId])).toBe(1); // nothing was canceled
  });
});

describe("what the review asked to prove", () => {
  it("refuses a downgrade when the plan changed after the offers were shown", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    await owner.query("UPDATE subscriptions SET plan_id = $2 WHERE id = $1", [
      f.subscriptionId,
      f.plans.basic,
    ]);
    const res = await accept(f, attempt.id, f.offers.downgrade);
    expect(res.status).toBe(409);
    expect(jsonBody(res)).toMatchObject({
      code: "offer-no-longer-eligible",
      reason: "state_changed",
    });
    const { rows } = await owner.query(
      `SELECT a.status, s.plan_id FROM cancellation_attempts a
       JOIN subscriptions s ON s.id = a.subscription_id WHERE a.id = $1`,
      [attempt.id],
    );
    expect(rows).toEqual([{ status: "pending", plan_id: f.plans.basic }]);
  });

  it("replaces an open attempt whose offers no longer hold, so a refused offer is not a dead end", async () => {
    const f = await flow();
    const first = await startAttempt(f);
    await owner.query("UPDATE subscriptions SET plan_id = $2 WHERE id = $1", [
      f.subscriptionId,
      f.plans.basic,
    ]);
    expect((await accept(f, first.attempt.id, f.offers.discount)).status).toBe(409);

    // Starting again closes the stale attempt and works the offers out on today's data.
    const again = await start(f);
    expect(again.status).toBe(201);
    const second = StartCancellationResponse.parse(again.body);
    expect(second.attempt.id).not.toBe(first.attempt.id);
    expect(second.offers.find((o) => o.type === "discount")?.preview).toMatchObject({
      next_charge_cents: 699, // Basic, 999 at 30 % off
    });
    expect(second.offers.some((o) => o.type === "downgrade")).toBe(false); // nothing below Basic
    expect((await accept(f, second.attempt.id, f.offers.discount)).status).toBe(200);
    const { rows } = await owner.query("SELECT status FROM cancellation_attempts WHERE id = $1", [
      first.attempt.id,
    ]);
    expect(rows).toEqual([{ status: "expired" }]);
  });

  it("previews a downgrade with a running discount at the price it will charge", async () => {
    const f = await flow();
    const first = await startAttempt(f);
    expect((await accept(f, first.attempt.id, f.offers.discount)).status).toBe(200);

    const second = await startAttempt(f); // the first attempt is decided: a new one
    const downgrade = second.offers.find((o) => o.type === "downgrade");
    expect(downgrade?.preview).toMatchObject({ next_charge_cents: 699 }); // the 30 % carries over
    const res = await accept(f, second.attempt.id, f.offers.downgrade);
    expect(res.status).toBe(200);
    const { subscription } = AttemptStateResponse.parse(res.body);
    expect(subscription.plan.id).toBe(f.plans.basic);
    expect(subscription.next_charge_cents).toBe(699); // what the preview promised
  });

  it("accepts an offer id in any letter case", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    expect((await accept(f, attempt.id, f.offers.pause.toUpperCase())).status).toBe(200);
  });

  it("refuses to confirm an expired attempt", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    await owner.query(
      "UPDATE cancellation_attempts SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [attempt.id],
    );
    const res = await confirm(f, attempt.id);
    expect(res.status).toBe(409);
    expect(jsonBody(res)).toMatchObject({ code: "attempt-expired" });
  });

  it("stores no key for a refused command, so a retry with that key runs", async () => {
    const f = await flow({ tenureDays: 10 }); // the discount is not shown
    const { attempt } = await startAttempt(f);
    const key = randomUUID();
    expect((await accept(f, attempt.id, f.offers.discount, key)).status).toBe(422);
    expect(await count(KEYS_OF, [f.subscriberId])).toBe(0);
    const retry = await accept(f, attempt.id, f.offers.pause, key);
    expect(retry.status).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBeUndefined();
  });

  it("answers 409 request-in-progress while another command of the subscriber holds the lock", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    const impatient = appWithDatabase({ DB_LOCK_TIMEOUT_MS: "200" });
    const holder = await owner.connect();
    const key = randomUUID();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('cancellation:' || $1::uuid::text || ':' || $2::uuid::text, 0))",
        [f.merchantId, f.subscriberId],
      );
      const res = await request(impatient.app)
        .post(`/v1/cancellations/${attempt.id}/accept`)
        .set(auth(f))
        .set("Idempotency-Key", key)
        .send({ offer_id: f.offers.discount });
      expect(res.status).toBe(409);
      expect(jsonBody(res)).toMatchObject({ code: "request-in-progress" });
      expect(res.headers["retry-after"]).toBe("1");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await impatient.db.close();
    }
    const retry = await accept(f, attempt.id, f.offers.discount, key); // the same key, once free
    expect(retry.status).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBeUndefined();
  });

  it("keeps the v1 capture trigger out by its marker: no reason copied onto v2's attempt", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    expect((await confirm(f, attempt.id, { reason_code: "too_expensive" })).status).toBe(200);
    const { rows } = await owner.query(
      "SELECT reason_code, reason_text FROM cancellation_attempts WHERE id = $1",
      [attempt.id],
    );
    // Without the marker, the trigger's guard would copy cancel_reason into reason_text.
    expect(rows).toEqual([{ reason_code: "too_expensive", reason_text: null }]);
  });

  it("counts an accepted offer across the subscriber's subscriptions", async () => {
    const f = await flow();
    const first = await startAttempt(f);
    expect((await accept(f, first.attempt.id, f.offers.discount)).status).toBe(200);
    await owner.query(
      "UPDATE subscriptions SET status = 'canceled', canceled_at = now() WHERE id = $1",
      [f.subscriptionId],
    );
    const resubscribed = (
      await owner.query<{ id: string }>(
        `INSERT INTO subscriptions
           (merchant_id, subscriber_id, plan_id, status, current_period_end, created_at)
         VALUES ($1, $2, $3, 'active', $4, now() - interval '400 days') RETURNING id`,
        [f.merchantId, f.subscriberId, f.plans.pro, PERIOD_END],
      )
    ).rows[0]?.id;
    if (resubscribed === undefined) throw new Error("no new subscription");
    const res = await start(f, resubscribed);
    expect(res.status).toBe(201);
    expect(StartCancellationResponse.parse(res.body).offers.map((offer) => offer.type)).toEqual([
      "pause",
      "downgrade",
    ]);
  });

  it("shows a canceled subscription without a resume date or a running discount", async () => {
    const f = await flow();
    const first = await startAttempt(f);
    await accept(f, first.attempt.id, f.offers.pause);
    const second = await startAttempt(f); // paused: only the downgrade is offered
    expect(second.offers.map((offer) => offer.type)).toEqual(["downgrade"]);
    const res = await confirm(f, second.attempt.id);
    expect(AttemptStateResponse.parse(res.body).subscription).toMatchObject({
      status: "canceled",
      pause_resumes_at: null,
      active_discount: null,
      next_charge_cents: null,
    });
  });

  it("lists offers only while the attempt is open", async () => {
    const f = await flow();
    const { attempt } = await startAttempt(f);
    await confirm(f, attempt.id);
    const res = await request(ctx.app).get(`/v1/cancellations/${attempt.id}/offers`).set(auth(f));
    expect(OffersResponse.parse(res.body).offers).toEqual([]);
  });
});
