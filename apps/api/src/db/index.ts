import pg from "pg";
import type { DbConfig } from "../config";
import type { Logger } from "../logger";

export interface Database {
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(cfg: DbConfig, logger: Logger): Database {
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
    async ping() {
      await pool.query("SELECT 1");
    },
    async close() {
      await pool.end();
    },
  };
}
