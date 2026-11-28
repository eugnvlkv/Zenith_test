import pg from "pg";
import type { DbConfig } from "../config";
import type { Logger } from "../logger";

export interface Database {
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(
  cfg: DbConfig,
  logger: Logger,
): Database & { readonly pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: cfg.url,
    max: cfg.poolMax,
    application_name: "zenith-api",
    // Session defaults for every connection: a stuck query or lock wait fails instead of hanging a request.
    statement_timeout: cfg.statementTimeoutMs,
    lock_timeout: cfg.lockTimeoutMs,
    idle_in_transaction_session_timeout: 10_000,
    connectionTimeoutMillis: 2_000,
  });
  // An idle connection can drop (database restart, network). Without this listener the 'error' event is
  // unhandled and takes the whole process down.
  pool.on("error", (err) => {
    logger.error({ err }, "idle database connection failed");
  });

  return {
    pool,
    async ping() {
      await pool.query("SELECT 1");
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * Transitional export for the Part 1 orders module, which does `import { pool } from "../db"`.
 * server.ts binds it at startup; ESM exports are live bindings, so that module sees the bound pool.
 * It goes away when every query runs through the tenant-scoped data layer.
 */
export let pool: pg.Pool;

export function bindPool(p: pg.Pool): void {
  pool = p;
}
