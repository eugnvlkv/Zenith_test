import { SignJWT } from "jose";
import type { AuthConfig } from "../config";
import type { Principal } from "./principal";

/**
 * Signs a short-lived HS256 token. Used only by the dev/test endpoints and the local CLI: in production
 * an identity provider issues the tokens and the API only verifies them.
 */
export async function mintToken(
  cfg: AuthConfig,
  principal: Principal,
  ttlSeconds = 3600,
): Promise<{ token: string; expiresAt: Date }> {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ttlSeconds;
  const subject = principal.role === "merchant" ? principal.actorId : principal.subscriberId;
  const token = await new SignJWT({ role: principal.role, merchant_id: principal.merchantId })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(subject)
    .setIssuer(cfg.issuer)
    .setAudience(cfg.audience)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(cfg.secret);
  return { token, expiresAt: new Date(exp * 1000) };
}
