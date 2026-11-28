import type { RequestHandler } from "express";
import { jwtVerify } from "jose";
import type { AuthConfig } from "../config";
import { problems } from "../http/errors";
import { Claims } from "./principal";

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

/**
 * Verifies the bearer token and sets req.auth. This is the only place a principal is created; tenant
 * scope is derived from it, never from ids in the URL or body.
 */
export function authenticate(cfg: AuthConfig): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get("authorization");
    if (header === undefined) throw problems.unauthenticated("missing");
    const token = BEARER.exec(header)?.[1];
    if (token === undefined) throw problems.unauthenticated("invalid");

    let payload: unknown;
    try {
      ({ payload } = await jwtVerify(token, cfg.secret, {
        algorithms: ["HS256"], // pinned: no "none", no algorithm switching
        issuer: cfg.issuer,
        audience: cfg.audience,
        clockTolerance: 5,
        maxTokenAge: "1h",
        requiredClaims: ["sub", "exp", "iat", "merchant_id", "role"],
      }));
    } catch (err) {
      // The exact reason (expired, bad signature, ...) goes to debug logs only, not to the client.
      req.log.debug({ reason: err instanceof Error ? err.name : "unknown" }, "token rejected");
      throw problems.unauthenticated("invalid");
    }

    // jose checked the signature and the time claims; zod checks the shape and types of our claims.
    const claims = Claims.safeParse(payload);
    if (!claims.success) throw problems.unauthenticated("invalid");
    const c = claims.data;
    req.auth =
      c.role === "merchant"
        ? { role: "merchant", merchantId: c.merchant_id, actorId: c.sub }
        : { role: "subscriber", merchantId: c.merchant_id, subscriberId: c.sub };
    next();
  };
}
