import type { Request } from "express";
import { problems } from "../http/errors";
import type { MerchantPrincipal, SubscriberPrincipal } from "./principal";

/** 401 without a principal, 403 for the wrong role. Returns the narrowed principal. */
export function requireMerchant(req: Request): MerchantPrincipal {
  const auth = req.auth;
  if (auth === undefined) throw problems.unauthenticated("missing");
  if (auth.role !== "merchant") throw problems.forbidden();
  return auth;
}

export function requireSubscriber(req: Request): SubscriberPrincipal {
  const auth = req.auth;
  if (auth === undefined) throw problems.unauthenticated("missing");
  if (auth.role !== "subscriber") throw problems.forbidden();
  return auth;
}
