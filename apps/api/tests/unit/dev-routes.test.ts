import request from "supertest";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { ConfigError } from "../../src/config";
import { devRouter } from "../../src/routes/dev";
import { fakeDatabase, jsonBody, testApp, testConfig } from "../helpers/app";

describe("dev routes", () => {
  it("lists the demo personas", async () => {
    const res = await request(testApp()).get("/dev/personas");
    expect(res.status).toBe(200);
    expect(res.get("Cache-Control")).toBe("no-store");
    const personas = z.array(z.object({ key: z.string(), label: z.string() })).parse(res.body);
    expect(personas.map((p) => p.key)).toEqual(["alice", "bob", "frank", "xavier"]);
  });

  it("mints a token that the real /v1 authentication accepts", async () => {
    const app = testApp();
    const session = await request(app).post("/dev/session").send({ persona: "alice" });
    expect(session.status).toBe(200);
    const { token } = z
      .object({ token: z.string(), expires_at: z.iso.datetime() })
      .parse(session.body);

    // Authenticated but no /v1 routes exist yet: 404, not 401.
    const authed = await request(app).get("/v1/anything").set("Authorization", `Bearer ${token}`);
    expect(authed.status).toBe(404);
    expect((await request(app).get("/v1/anything")).status).toBe(401);
  });

  it.each([
    ["an unknown persona", { persona: "mallory" }],
    [
      "tenant ids from the client",
      { persona: "alice", merchant_id: "b0000000-0000-4000-8000-000000000001" },
    ],
    ["an empty body", {}],
  ])("rejects %s with 400", async (_name, body) => {
    const res = await request(testApp()).post("/dev/session").send(body);
    expect(res.status).toBe(400);
    expect(jsonBody(res)).toMatchObject({ code: "validation-error" });
  });

  it("is not mounted when ENABLE_DEV_ROUTES is off", async () => {
    const app = testApp({ config: testConfig({ ENABLE_DEV_ROUTES: "false" }) });
    expect((await request(app).get("/dev/personas")).status).toBe(404);
  });

  it("can never run in production", () => {
    expect(() => testConfig({ NODE_ENV: "production" })).toThrow(ConfigError);
    const production = {
      ...testConfig({ ENABLE_DEV_ROUTES: "false" }),
      nodeEnv: "production" as const,
    };
    expect(() => devRouter({ config: production, db: fakeDatabase() })).toThrow(
      /never be built in production/,
    );
  });
});
