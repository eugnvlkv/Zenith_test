// The release order of the contract with the real API: v3 (no dual-write, no app.writer marker) first, on a
// database still in the transition (0010, the capture trigger in place), then 0011 under it. The
// live-migration test in packages/db simulates v3's statements; this one runs the code itself, so the order
// the trigger's guard depends on (the attempt first, with resolved_at = canceled_at) is the service's own.
import { randomBytes, randomUUID } from "node:crypto";
import { StartCancellationResponse } from "@zenith/shared";
import {
  createDatabaseIfMissing,
  dropDatabase,
  migrate,
  MIGRATIONS_DIR,
  parityReport,
} from "@zenith/db";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSaveFlow, type SaveFlow } from "./helpers/cancellation";
import { appWithDatabase, testAppDatabaseUrl, testDatabaseUrl } from "./helpers/db";

const silent = (): void => undefined;
const database = `contract_${randomBytes(6).toString("hex")}`;

/** The same server and role as `url`, the throwaway database. */
function onThrowaway(url: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

const ownerUrl = (): string => onThrowaway(testDatabaseUrl());
const ATTEMPTS_OF = `
  SELECT id, source, status, reason_code, reason_text FROM cancellation_attempts
  WHERE subscription_id = $1 ORDER BY created_at`;

let created = false;
let ownerPool: pg.Pool | undefined;
let ctx: ReturnType<typeof appWithDatabase> | undefined;

function owner(): pg.Pool {
  if (ownerPool === undefined) throw new Error("the throwaway database is not ready");
  return ownerPool;
}

function api(): ReturnType<typeof appWithDatabase> {
  if (ctx === undefined) throw new Error("the app is not ready");
  return ctx;
}

beforeAll(async () => {
  await createDatabaseIfMissing(ownerUrl());
  created = true;
  await migrate({ databaseUrl: ownerUrl(), dir: MIGRATIONS_DIR, to: "0010", log: silent });
  ownerPool = new pg.Pool({ connectionString: ownerUrl(), max: 2 });
  ctx = appWithDatabase({ APP_DATABASE_URL: onThrowaway(testAppDatabaseUrl()) });
}, 60_000);

afterAll(async () => {
  await ctx?.db.close();
  await ownerPool?.end();
  if (created) await dropDatabase(ownerUrl());
});

/** Start and confirm through the HTTP API, as the subscriber; returns the attempt's id. */
async function cancelThroughTheApi(f: SaveFlow): Promise<string> {
  const auth = { Authorization: `Bearer ${f.token}` };
  const started = await request(api().app)
    .post(`/v1/subscriptions/${f.subscriptionId}/cancellations`)
    .set(auth);
  expect(started.status).toBe(201);
  const attemptId = StartCancellationResponse.parse(started.body).attempt.id;
  const confirmed = await request(api().app)
    .post(`/v1/cancellations/${attemptId}/confirm`)
    .set(auth)
    .set("Idempotency-Key", randomUUID())
    .send({ reason_code: "too_expensive", reason_text: "pricey" });
  expect(confirmed.status).toBe(200);
  return attemptId;
}

describe("the contract's release order, with the real API", () => {
  it("R3a: v3 cancels on the transition schema with one attempt, and parity stays clean", async () => {
    const f = await createSaveFlow(owner(), api().config);
    const attemptId = await cancelThroughTheApi(f);

    // The trigger ran for v3's write; its guard found the attempt, so there is no legacy copy.
    expect((await owner().query(ATTEMPTS_OF, [f.subscriptionId])).rows).toEqual([
      {
        id: attemptId,
        source: "app",
        status: "canceled",
        reason_code: "too_expensive",
        reason_text: "pricey",
      },
    ]);
    // v3 no longer writes the legacy column.
    const legacy = await owner().query("SELECT cancel_reason FROM subscriptions WHERE id = $1", [
      f.subscriptionId,
    ]);
    expect(legacy.rows).toEqual([{ cancel_reason: null }]);

    const client = await owner().connect();
    try {
      expect(await parityReport(client)).toEqual({ missing: 0, duplicates: 0, reasonMismatch: 0 });
    } finally {
      client.release();
    }
  });

  it("R3b: 0011 applies under the running API, which keeps working", async () => {
    expect(await migrate({ databaseUrl: ownerUrl(), dir: MIGRATIONS_DIR, log: silent })).toEqual([
      "0011",
    ]);

    const f = await createSaveFlow(owner(), api().config);
    const attemptId = await cancelThroughTheApi(f);
    expect((await owner().query(ATTEMPTS_OF, [f.subscriptionId])).rows).toEqual([
      {
        id: attemptId,
        source: "app",
        status: "canceled",
        reason_code: "too_expensive",
        reason_text: "pricey",
      },
    ]);
  });
});
