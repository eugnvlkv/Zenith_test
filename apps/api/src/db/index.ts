// The only way from the API to Postgres. The pool is private to this module: everything else gets a
// Tx from withTenant(), whose transaction is already scoped to one tenant and checked by row-level
// security (db/migrations/0002_tenant_isolation.sql).
import pg from "pg";
import type { Principal } from "../auth/principal";
import type { DbConfig } from "../config";
import type { Logger } from "../logger";

/** One unit of work for one principal, inside one transaction. */
export interface Tx<P extends Principal = Principal> {
  /** Whose data this transaction may touch: the verified principal, enforced by RLS in Postgres. */
  readonly principal: P;
  /** A parameterized query. `sql` is a constant; values go in `params` as $1, $2, … */
  query<R extends pg.QueryResultRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<R[]>;
}

export interface WithTenantOptions {
  /**
   * BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY: any write fails (25006), and every statement reads
   * the same snapshot, so a response built from several queries is consistent. A read-only transaction
   * never gets a serialization failure.
   */
  readOnly?: boolean;
}

export interface Database {
  /** Runs `fn` in one transaction whose tenant is `principal`. Commits on success, rolls back on error. */
  withTenant<P extends Principal, T>(
    principal: P,
    fn: (tx: Tx<P>) => Promise<T>,
    options?: WithTenantOptions,
  ): Promise<T>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/**
 * node-postgres returns int8 (bigint) as a string, because a JS number cannot hold every int8 value.
 * Money in cents fits easily in a safe integer: parse it to a number and refuse anything bigger rather
 * than silently rounding it.
 */
export function parseInt8(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError(`int8 value ${value} is not a safe integer`);
  return n;
}

// Per pool (pg's TypeOverrides), not by mutating the global pg.types registry.
const types = new pg.TypeOverrides();
types.setTypeParser(pg.types.builtins.INT8, parseInt8);

// is_local = true: the values live until the end of THIS transaction only, so a pooled connection
// (or a transaction-mode pooler such as PgBouncer / Supabase Supavisor) never carries a tenant over.
const SET_TENANT =
  "SELECT set_config('app.merchant_id', $1, true), set_config('app.subscriber_id', $2, true)";

export function createDatabase(cfg: DbConfig, logger: Logger): Database {
  const pool = new pg.Pool({
    types,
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

  async function withTenant<P extends Principal, T>(
    principal: P,
    fn: (tx: Tx<P>) => Promise<T>,
    options: WithTenantOptions = {},
  ): Promise<T> {
    const client = await pool.connect();
    // pg-pool stops listening for errors on a client while it is checked out: without our own listener a
    // connection dropped mid-transaction would be an unhandled 'error' event and crash the process.
    let connectionError: Error | undefined;
    const onError = (err: Error): void => {
      connectionError = err;
      logger.warn({ err }, "database connection failed during a transaction");
    };
    client.on("error", onError);

    let open = true;
    let rollbackError: Error | undefined;
    const tx: Tx<P> = {
      principal,
      async query<R extends pg.QueryResultRow>(sql: string, params: readonly unknown[] = []) {
        // After its unit of work the connection may already serve another tenant's request.
        if (!open)
          throw new Error("This Tx is closed: use it only inside its withTenant() callback");
        const result = await client.query<R>(sql, [...params]);
        return result.rows;
      },
    };

    const scope: Principal = principal;
    try {
      await client.query(
        options.readOnly === true ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN",
      );
      await client.query(SET_TENANT, [
        scope.merchantId,
        scope.role === "subscriber" ? scope.subscriberId : "",
      ]);
      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch((cause: unknown) => {
        rollbackError = cause instanceof Error ? cause : new Error(String(cause));
      });
      throw err;
    } finally {
      open = false;
      client.removeListener("error", onError);
      // A connection in an unknown state is destroyed instead of going back to the pool.
      client.release(rollbackError ?? connectionError);
    }
  }

  return {
    withTenant,
    async ping() {
      await pool.query("SELECT 1");
    },
    async close() {
      await pool.end();
    },
  };
}
