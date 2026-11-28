import { Router } from "express";
import * as z from "zod";
import type { AppDeps } from "../app";
import { MerchantId, SubscriberId } from "../auth/principal";
import { mintToken } from "../auth/tokens";
import { PERSONA_KEYS, PERSONAS } from "../dev/mock-personas";

const SessionBody = z.strictObject({ persona: z.enum(PERSONA_KEYS) });

/**
 * Dev and test only: tokens for the seeded demo subscribers. The client picks a persona and never sends
 * tenant ids, so even this endpoint cannot mint a token for an arbitrary merchant.
 */
export function devRouter(deps: Pick<AppDeps, "config">): Router {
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

  return router;
}
