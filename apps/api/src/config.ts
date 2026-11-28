import * as z from "zod";

const Env = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    // The runtime role (zenith_app): not the owner, subject to row-level security. The API never
    // receives the owner's credentials (DATABASE_URL is for migrations and tooling only).
    APP_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(2_000),
    JWT_SECRET: z.string().min(32),
    JWT_ISSUER: z.string().min(1).default("zenith-local"),
    JWT_AUDIENCE: z.string().min(1).default("zenith-api"),
    ENABLE_DEV_ROUTES: z.stringbool().default(false),
  })
  // A lock wait must end as a lock timeout (409, retryable) before the statement timeout makes it a 503.
  .refine((env) => env.DB_LOCK_TIMEOUT_MS < env.DB_STATEMENT_TIMEOUT_MS, {
    path: ["DB_LOCK_TIMEOUT_MS"],
    message: "must be lower than DB_STATEMENT_TIMEOUT_MS",
  })
  .refine((env) => !(env.NODE_ENV === "production" && env.ENABLE_DEV_ROUTES), {
    path: ["ENABLE_DEV_ROUTES"],
    message: "dev routes can never be enabled in production",
  });

export type LogLevel = z.infer<typeof Env>["LOG_LEVEL"];

export interface DbConfig {
  url: string;
  poolMax: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
}

export interface AuthConfig {
  secret: Uint8Array;
  issuer: string;
  audience: string;
}

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  logLevel: LogLevel;
  db: DbConfig;
  auth: AuthConfig;
  devRoutes: boolean;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Validates the environment once, at startup. Fails fast and never echoes values: some are secrets. */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  const result = Env.safeParse(env);
  if (!result.success) {
    throw new ConfigError(`Invalid environment:\n${z.prettifyError(result.error)}`);
  }
  const e = result.data;
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    db: {
      url: e.APP_DATABASE_URL,
      poolMax: e.DB_POOL_MAX,
      statementTimeoutMs: e.DB_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: e.DB_LOCK_TIMEOUT_MS,
    },
    auth: {
      secret: new TextEncoder().encode(e.JWT_SECRET),
      issuer: e.JWT_ISSUER,
      audience: e.JWT_AUDIENCE,
    },
    devRoutes: e.ENABLE_DEV_ROUTES,
  };
}
