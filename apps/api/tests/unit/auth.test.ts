import express from "express";
import { SignJWT, UnsecuredJWT } from "jose";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { authenticate } from "../../src/auth/authenticate";
import { requireMerchant, requireSubscriber } from "../../src/auth/guards";
import { MerchantId, SubscriberId } from "../../src/auth/principal";
import { mintToken } from "../../src/auth/tokens";
import { requestLogger } from "../../src/logger";
import { errorHandler } from "../../src/middleware/error";
import { jsonBody, silentLogger, testConfig } from "../helpers/app";

const config = testConfig();
const MERCHANT_ID = "a0000000-0000-4000-8000-000000000001";
const SUBSCRIBER_ID = "a2000000-0000-4000-8000-000000000001";

function authApp() {
  const app = express();
  app.use(requestLogger(silentLogger));
  app.use(authenticate(config.auth));
  app.get("/whoami", (req, res) => {
    res.json(req.auth);
  });
  app.get("/merchant-only", (req, res) => {
    res.json(requireMerchant(req));
  });
  app.get("/subscriber-only", (req, res) => {
    res.json(requireSubscriber(req));
  });
  app.use(errorHandler());
  return app;
}

interface SignOptions {
  alg?: string;
  issuer?: string;
  audience?: string;
  issuedAt?: number;
  expiresAt?: number;
}

/** Signs any claims with the test secret, so tests can build tokens that must be rejected. */
function sign(claims: Record<string, unknown>, opts: SignOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: opts.alg ?? "HS256" })
    .setSubject(SUBSCRIBER_ID)
    .setIssuer(opts.issuer ?? config.auth.issuer)
    .setAudience(opts.audience ?? config.auth.audience)
    .setIssuedAt(opts.issuedAt ?? now)
    .setExpirationTime(opts.expiresAt ?? now + 600)
    .sign(config.auth.secret);
}

const subscriberClaims = { role: "subscriber", merchant_id: MERCHANT_ID };
const get = (path: string, token?: string) => {
  const req = request(authApp()).get(path);
  return token === undefined ? req : req.set("Authorization", `Bearer ${token}`);
};

describe("authenticate", () => {
  it("turns a valid subscriber token into a subscriber principal", async () => {
    const { token } = await mintToken(config.auth, {
      role: "subscriber",
      merchantId: MerchantId.parse(MERCHANT_ID),
      subscriberId: SubscriberId.parse(SUBSCRIBER_ID),
    });
    const res = await get("/whoami", token);
    expect(res.status).toBe(200);
    expect(jsonBody(res)).toEqual({
      role: "subscriber",
      merchantId: MERCHANT_ID,
      subscriberId: SUBSCRIBER_ID,
    });
  });

  it("turns a valid merchant token into a merchant principal", async () => {
    const { token } = await mintToken(config.auth, {
      role: "merchant",
      merchantId: MerchantId.parse(MERCHANT_ID),
      actorId: "staff-42",
    });
    const res = await get("/whoami", token);
    expect(jsonBody(res)).toEqual({
      role: "merchant",
      merchantId: MERCHANT_ID,
      actorId: "staff-42",
    });
  });

  it("answers 401 with a bare Bearer challenge when no credentials are sent", async () => {
    const res = await get("/whoami");
    expect(res.status).toBe(401);
    expect(res.get("WWW-Authenticate")).toBe('Bearer realm="zenith-api"');
  });

  it("rejects a non-Bearer authorization header", async () => {
    const res = await request(authApp()).get("/whoami").set("Authorization", "Basic dXNlcjpwdw==");
    expect(res.status).toBe(401);
    expect(res.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  const invalidTokens: [string, () => Promise<string>][] = [
    [
      "a tampered signature",
      // Flip the FIRST signature character: all its 6 bits are significant. (The last character of an
      // HS256 signature carries only 4 data bits, so changing it can decode to the same bytes.)
      async () => {
        const token = await sign(subscriberClaims);
        const dot = token.lastIndexOf(".");
        const flipped = token[dot + 1] === "A" ? "B" : "A";
        return `${token.slice(0, dot + 1)}${flipped}${token.slice(dot + 2)}`;
      },
    ],
    ["HS512 instead of the pinned HS256", () => sign(subscriberClaims, { alg: "HS512" })],
    [
      "an unsigned token (alg none)",
      () => Promise.resolve(new UnsecuredJWT(subscriberClaims).encode()),
    ],
    [
      "an expired token",
      () => sign(subscriberClaims, { expiresAt: Math.floor(Date.now() / 1000) - 60 }),
    ],
    [
      "a token issued over an hour ago",
      () => sign(subscriberClaims, { issuedAt: Math.floor(Date.now() / 1000) - 7200 }),
    ],
    ["another issuer", () => sign(subscriberClaims, { issuer: "someone-else" })],
    ["another audience", () => sign(subscriberClaims, { audience: "another-api" })],
    ["no merchant_id", () => sign({ role: "subscriber" })],
    ["a merchant_id that is not a UUID", () => sign({ role: "subscriber", merchant_id: "acme" })],
    ["an unknown role", () => sign({ role: "admin", merchant_id: MERCHANT_ID })],
  ];

  it.each(invalidTokens)("rejects %s with 401 invalid_token", async (_name, makeToken) => {
    const res = await get("/whoami", await makeToken());
    expect(res.status).toBe(401);
    expect(res.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(jsonBody(res)).toMatchObject({ code: "unauthenticated" });
  });
});

describe("guards", () => {
  it("answers 403 when the principal has the wrong role", async () => {
    const subscriber = await sign(subscriberClaims);
    expect((await get("/merchant-only", subscriber)).status).toBe(403);

    const { token: merchant } = await mintToken(config.auth, {
      role: "merchant",
      merchantId: MerchantId.parse(MERCHANT_ID),
      actorId: "staff-42",
    });
    expect((await get("/subscriber-only", merchant)).status).toBe(403);
    expect((await get("/merchant-only", merchant)).status).toBe(200);
  });
});
