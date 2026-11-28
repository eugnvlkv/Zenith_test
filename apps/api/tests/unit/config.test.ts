import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config";

const minimal = {
  APP_DATABASE_URL: "postgres://user:pw@localhost:5432/zenith",
  JWT_SECRET: "a-local-secret-that-is-long-enough-1234",
};

function configError(env: Record<string, string>): string {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.message;
    throw err;
  }
  throw new Error("expected a ConfigError");
}

describe("loadConfig", () => {
  it("accepts a minimal environment and applies the defaults", () => {
    expect(loadConfig(minimal)).toMatchObject({
      nodeEnv: "development",
      port: 3000,
      devRoutes: false,
      db: { poolMax: 10, statementTimeoutMs: 5000, lockTimeoutMs: 2000 },
      auth: { issuer: "zenith-local", audience: "zenith-api" },
    });
  });

  it("names every invalid variable without echoing its value", () => {
    const message = configError({ ...minimal, PORT: "abc", JWT_SECRET: "short-secret" });
    expect(message).toContain("PORT");
    expect(message).toContain("JWT_SECRET");
    expect(message).not.toContain("short-secret");
  });

  it("requires a postgres APP_DATABASE_URL", () => {
    expect(configError({ ...minimal, APP_DATABASE_URL: "mysql://localhost/db" })).toContain(
      "APP_DATABASE_URL",
    );
  });

  it("keeps the lock timeout below the statement timeout", () => {
    expect(
      configError({ ...minimal, DB_LOCK_TIMEOUT_MS: "5000", DB_STATEMENT_TIMEOUT_MS: "5000" }),
    ).toContain("DB_LOCK_TIMEOUT_MS");
  });

  it("never allows dev routes in production", () => {
    expect(
      configError({ ...minimal, NODE_ENV: "production", ENABLE_DEV_ROUTES: "true" }),
    ).toContain("ENABLE_DEV_ROUTES");
  });
});
