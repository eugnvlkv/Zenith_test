import { pino } from "pino";
import type { Response } from "supertest";
import { buildApp, type AppDeps } from "../../src/app";
import { loadConfig, type AppConfig } from "../../src/config";
import type { Database } from "../../src/db";

/** Long enough for HS512 as well, so a rejected HS512 token proves the algorithm pin, not a bad key. */
export const TEST_JWT_SECRET = "test-only-jwt-secret-0123456789abcdef-0123456789abcdef-0123456789";

/** Tests build their config explicitly and never read the process environment. */
export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: "test",
    APP_DATABASE_URL: "postgres://unused:unused@localhost:5432/unused",
    JWT_SECRET: TEST_JWT_SECRET,
    ENABLE_DEV_ROUTES: "true",
    ...overrides,
  });
}

export const silentLogger = pino({ level: "silent" });

/** Unit tests have no database: any data access fails loudly. */
export function fakeDatabase(ping: () => Promise<void> = () => Promise.resolve()): Database {
  return {
    ping,
    close: () => Promise.resolve(),
    withTenant: () => Promise.reject(new Error("no database in unit tests")),
  };
}

export function testApp(deps: Partial<AppDeps> = {}) {
  return buildApp({
    config: testConfig(),
    logger: silentLogger,
    db: fakeDatabase(),
    lifecycle: { draining: false },
    ...deps,
  });
}

/** supertest types the body as `any`; tests read it as a plain record. */
export function jsonBody(res: Response): Record<string, unknown> {
  return res.body as Record<string, unknown>;
}
