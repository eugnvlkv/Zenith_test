import { Router } from "express";
import * as z from "zod";
import type { AppDeps } from "../app";
import { MerchantId, SubscriberId, type MerchantPrincipal } from "../auth/principal";
import { mintToken } from "../auth/tokens";
import { ACME_MERCHANT_ID, PERSONA_KEYS, PERSONAS } from "../dev/mock-personas";
import { problems } from "../http/errors";
import { createFixtureSubscriber } from "../repositories/dev-fixtures";

const SessionBody = z.strictObject({ persona: z.enum(PERSONA_KEYS) });

/**
 * Dev and test only: tokens for the seeded demo subscribers, and fresh subscribers for the e2e test. The
 * client never sends tenant ids, so even these endpoints cannot act for an arbitrary merchant.
 */
export function devRouter(deps: Pick<AppDeps, "config" | "db">): Router {
  if (deps.config.nodeEnv === "production") {
    throw new Error("dev routes must never be built in production");
  }
  const router = Router();

  router.get("/personas", (_req, res) => {
    res.json(PERSONA_KEYS.map((key) => ({ key, label: PERSONAS[key].label })));
  });

  router.post("/session", async (req, res) => {
    const { persona } = SessionBody.parse(req.body);
    const p = PERSONAS[persona];
    const { token, expiresAt } = await mintToken(deps.config.auth, {
      role: "subscriber",
      merchantId: MerchantId.parse(p.merchantId),
      subscriberId: SubscriberId.parse(p.subscriberId),
    });
    res.json({ token, expires_at: expiresAt.toISOString() });
  });

  // A new subscriber of the seeded merchant on every call (active Pro, all offers eligible): each e2e
  // run starts from a clean subscriber, whatever earlier runs left in the database.
  router.post("/fixtures/subscriber", async (_req, res) => {
    const merchant: MerchantPrincipal = {
      role: "merchant",
      merchantId: MerchantId.parse(ACME_MERCHANT_ID),
      actorId: "dev-fixtures",
    };
    const created = await deps.db.withTenant(merchant, createFixtureSubscriber);
    if (created === undefined) {
      throw problems.conflict(
        "seed-missing",
        "Run `yarn db:seed`: the demo merchant has no Pro plan.",
      );
    }
    const subscriberId = SubscriberId.parse(created.subscriberId);
    const { token, expiresAt } = await mintToken(deps.config.auth, {
      role: "subscriber",
      merchantId: merchant.merchantId,
      subscriberId,
    });
    res.status(201).json({
      token,
      expires_at: expiresAt.toISOString(),
      merchant_id: merchant.merchantId,
      subscriber_id: subscriberId,
      subscription_id: created.subscriptionId,
    });
  });

  return router;
}
