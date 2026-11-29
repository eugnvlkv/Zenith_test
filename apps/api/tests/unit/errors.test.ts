import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import * as zm from "zod/mini";
import { problems } from "../../src/http/errors";
import { requestLogger } from "../../src/logger";
import { errorHandler, notFound } from "../../src/middleware/error";
import { jsonBody, silentLogger } from "../helpers/app";

/** A tiny app whose routes fail in a given way, behind the real request logger and error handler. */
function failingApp(fail: () => Error) {
  const app = express();
  app.use(requestLogger(silentLogger));
  app.use(express.json({ limit: "1kb" }));
  app.get("/sync", () => {
    throw fail();
  });
  // Express 5 forwards a rejected promise to the error handler; Express 4 would hang the request.
  app.get("/async", () => Promise.reject(fail()));
  app.post("/body", (_req, res) => {
    res.json({ ok: true });
  });
  app.use(notFound);
  app.use(errorHandler());
  return app;
}

const pgError = (code: string) => Object.assign(new Error(`pg error ${code}`), { code });

function thrownBy(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err;
  }
  throw new Error("expected the function to throw an Error");
}

describe("problem+json responses", () => {
  it("renders an AppError with its status, code and detail", async () => {
    const app = failingApp(() =>
      problems.conflict("invalid-state-transition", "Already canceled."),
    );
    const res = await request(app).get("/sync");
    expect(res.status).toBe(409);
    expect(res.type).toBe("application/problem+json");
    expect(res.get("Cache-Control")).toBe("no-store");
    expect(jsonBody(res)).toMatchObject({
      type: "about:blank",
      title: "Conflict",
      status: 409,
      code: "invalid-state-transition",
      detail: "Already canceled.",
      instance: "/sync",
    });
  });

  it("handles a rejected promise from an async handler the same way", async () => {
    const res = await request(failingApp(() => problems.notFound())).get("/async");
    expect(res.status).toBe(404);
    expect(jsonBody(res)).toMatchObject({ code: "not-found" });
  });

  it("answers a path parameter that cannot be decoded (bad percent-encoding) with 404", async () => {
    const res = await request(failingApp(() => new URIError("Failed to decode param"))).get(
      "/sync",
    );
    expect(res.status).toBe(404);
    expect(jsonBody(res)).toMatchObject({ code: "not-found" });
  });

  it("hides unexpected errors behind a generic 500", async () => {
    const res = await request(failingApp(() => new Error("SELECT secret FROM vault"))).get(
      "/async",
    );
    expect(res.status).toBe(500);
    expect(jsonBody(res)).toMatchObject({ code: "internal" });
    expect(res.text).not.toContain("secret");
    expect(res.text).not.toContain("stack");
  });

  it.each([
    ["classic zod", () => z.object({ email: z.email() }).parse({ email: "nope" })],
    ["zod/mini", () => zm.object({ email: zm.email() }).parse({ email: "nope" })],
  ])("maps a %s validation error to 400 without echoing the input", async (_name, parse) => {
    const res = await request(failingApp(() => thrownBy(parse))).get("/sync");
    expect(res.status).toBe(400);
    expect(jsonBody(res)).toMatchObject({ code: "validation-error", errors: [{ path: "email" }] });
    expect(res.text).not.toContain("nope");
  });

  it.each(["55P03", "40P01"])(
    "maps pg %s (lock timeout, deadlock) to a retryable 409",
    async (code) => {
      const res = await request(failingApp(() => pgError(code))).get("/sync");
      expect(res.status).toBe(409);
      expect(res.get("Retry-After")).toBe("1");
      expect(jsonBody(res)).toMatchObject({ code: "request-in-progress" });
    },
  );

  it("maps a statement timeout (pg 57014) to 503 with Retry-After", async () => {
    const res = await request(failingApp(() => pgError("57014"))).get("/sync");
    expect(res.status).toBe(503);
    expect(res.get("Retry-After")).toBe("1");
    expect(jsonBody(res)).toMatchObject({ code: "service-unavailable" });
  });

  it.each([
    ["the database refusing connections", () => pgError("ECONNREFUSED")],
    ["an administrator shutdown (57P01)", () => pgError("57P01")],
    ["a connection failure (08006)", () => pgError("08006")],
    ["a dropped connection", () => new Error("Connection terminated unexpectedly")],
    ["an exhausted pool", () => new Error("timeout exceeded when trying to connect")],
  ])("maps %s to a retryable 503, not a 500", async (_name, fail) => {
    const res = await request(failingApp(fail)).get("/sync");
    expect(res.status).toBe(503);
    expect(jsonBody(res)).toMatchObject({ code: "service-unavailable" });
  });

  it("keeps a protocol violation (08P01) a 500: it points to a bug, not an outage", async () => {
    const res = await request(failingApp(() => pgError("08P01"))).get("/sync");
    expect(res.status).toBe(500);
  });

  it("rejects malformed JSON with 400 and an oversized body with 413", async () => {
    const app = failingApp(() => new Error("unused"));
    const malformed = await request(app)
      .post("/body")
      .set("Content-Type", "application/json")
      .send("{not json");
    expect(malformed.status).toBe(400);
    expect(jsonBody(malformed)).toMatchObject({ code: "malformed-json" });

    const oversized = await request(app)
      .post("/body")
      .send({ data: "x".repeat(2_000) });
    expect(oversized.status).toBe(413);
    expect(jsonBody(oversized)).toMatchObject({ code: "payload-too-large" });
  });

  it("answers unknown routes with 404 and echoes a valid request id", async () => {
    const res = await request(failingApp(() => new Error("unused")))
      .get("/nope?x=1")
      .set("X-Request-Id", "req-12345678");
    expect(res.status).toBe(404);
    expect(res.get("X-Request-Id")).toBe("req-12345678");
    expect(jsonBody(res)).toMatchObject({
      code: "not-found",
      instance: "/nope",
      request_id: "req-12345678",
    });
  });

  it("replaces an unsafe incoming request id with a generated one", async () => {
    const res = await request(failingApp(() => new Error("unused")))
      .get("/nope")
      .set("X-Request-Id", "has spaces in it");
    expect(res.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(jsonBody(res).request_id).toBe(res.get("X-Request-Id"));
  });
});
