import request from "supertest";
import { describe, expect, it } from "vitest";
import { fakeDatabase, jsonBody, testApp } from "../helpers/app";

describe("health probes", () => {
  it("/healthz answers 200 without touching the database", async () => {
    const app = testApp({
      db: fakeDatabase(() => Promise.reject(new Error("must not be called"))),
    });
    const res = await request(app).get("/healthz");
    expect(res.status).toBe(200);
    expect(jsonBody(res)).toEqual({ status: "ok" });
  });

  it("/readyz answers 200 when the database responds", async () => {
    const res = await request(testApp()).get("/readyz");
    expect(res.status).toBe(200);
    expect(jsonBody(res)).toEqual({ status: "ready" });
  });

  it("/readyz answers 503 when the database is down", async () => {
    const app = testApp({ db: fakeDatabase(() => Promise.reject(new Error("ECONNREFUSED"))) });
    const res = await request(app).get("/readyz");
    expect(res.status).toBe(503);
    expect(res.get("Retry-After")).toBe("1");
    expect(jsonBody(res)).toMatchObject({ code: "service-unavailable" });
    expect(res.text).not.toContain("ECONNREFUSED");
  });

  it("/readyz answers 503 while the server is draining", async () => {
    const res = await request(testApp({ lifecycle: { draining: true } })).get("/readyz");
    expect(res.status).toBe(503);
  });
});
