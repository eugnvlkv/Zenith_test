import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { loadMigrations, type Migration } from "./migrations";

export interface MigrateOptions {
  databaseUrl: string;
  dir: string;
  /** Stop after this version (inclusive), e.g. "0005". Tests use it to rebuild an older schema. */
  to?: string | undefined;
  /**
   * lock_timeout for transactional migrations. While a DDL waits for its lock, the requests behind it
   * wait too, so it must give up before they would: below the API's own lock_timeout (2 s).
   */
  lockTimeout?: string;
  /** Attempts per migration when it hits the lock timeout or a deadlock. */
  maxAttempts?: number;
  log?: (message: string) => void;
}

/** One advisory lock shared by every migration run, so two deploys never migrate at the same time. */
const MIGRATION_LOCK_ID = 7_270_001;

/** Applies pending migrations in order and returns the versions applied by this run. */
export async function migrate(options: MigrateOptions): Promise<string[]> {
  const { databaseUrl, dir, to, lockTimeout = "1s", maxAttempts = 5 } = options;
  const log = options.log ?? ((message: string) => console.log(message));
  const migrations = await loadMigrations(dir);
  // A typo such as `--to 2` would otherwise compare as a string and apply everything.
  if (to !== undefined && !migrations.some((m) => m.version === to)) {
    throw new Error(`Unknown migration version "${to}" for --to (expected e.g. "0001")`);
  }

  const client = new pg.Client({
    connectionString: databaseUrl,
    application_name: "zenith-migrate",
  });
  await client.connect();
  try {
    await acquireLock(client);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ version: string; checksum: string }>(
      "SELECT version, checksum FROM schema_migrations ORDER BY version",
    );
    const applied = new Map(rows.map((row) => [row.version, row.checksum]));
    assertNoDrift(migrations, applied);

    const pending = migrations.filter(
      (m) => !applied.has(m.version) && (to === undefined || m.version <= to),
    );
    const done: string[] = [];
    for (const migration of pending) {
      await applyWithRetry(client, migration, lockTimeout, maxAttempts, log);
      log(`applied ${migration.file}`);
      done.push(migration.version);
    }
    if (done.length === 0) log("no pending migrations");
    return done;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch(() => undefined);
    await client.end();
  }
}

/**
 * Polls instead of blocking in pg_advisory_lock(): a session blocked inside a statement keeps a
 * snapshot open, and a CREATE INDEX CONCURRENTLY run by the lock holder would wait for it forever.
 */
async function acquireLock(client: pg.Client): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt++) {
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [MIGRATION_LOCK_ID],
    );
    if (rows[0]?.locked === true) return;
    await sleep(1_000);
  }
  throw new Error("Timed out after 10 minutes waiting for another migration run to finish");
}

function assertNoDrift(migrations: Migration[], applied: Map<string, string>): void {
  const onDisk = new Map(migrations.map((m) => [m.version, m]));
  for (const [version, checksum] of applied) {
    const file = onDisk.get(version);
    if (file === undefined)
      throw new Error(`Migration ${version} is applied but its file is missing`);
    if (file.checksum !== checksum) {
      throw new Error(
        `Checksum mismatch for ${file.file}: an applied migration must never change, add a new one instead`,
      );
    }
  }
  const latest = [...applied.keys()].sort().at(-1);
  const outOfOrder = migrations.find(
    (m) => latest !== undefined && !applied.has(m.version) && m.version < latest,
  );
  if (outOfOrder !== undefined) {
    throw new Error(`${outOfOrder.file} is older than the latest applied migration ${latest}`);
  }
}

async function applyWithRetry(
  client: pg.Client,
  migration: Migration,
  lockTimeout: string,
  maxAttempts: number,
  log: (message: string) => void,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await apply(client, migration, lockTimeout);
      return;
    } catch (err) {
      // 55P03 lock_not_available: the DDL gave up waiting for its lock, which is what we want on a
      // busy table. 40P01: Postgres chose it as a deadlock victim. Either way the whole migration rolled
      // back, so back off and retry instead of failing the deploy on the first busy moment.
      const code = pgErrorCode(err);
      const retryable = migration.transactional && (code === "55P03" || code === "40P01");
      if (!retryable || attempt >= maxAttempts) throw err;
      const delayMs = 500 * 2 ** (attempt - 1);
      log(
        `lock conflict (${code}) on ${migration.file}, retry ${attempt}/${maxAttempts - 1} in ${delayMs} ms`,
      );
      await sleep(delayMs);
    }
  }
}

async function apply(client: pg.Client, migration: Migration, lockTimeout: string): Promise<void> {
  if (!migration.transactional) {
    await applyOutsideTransaction(client, migration);
    await record(client, migration);
    return;
  }
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('lock_timeout', $1, true)", [lockTimeout]);
    await client.query(migration.sql);
    await record(client, migration);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

/**
 * For CREATE INDEX CONCURRENTLY, which cannot run inside a transaction block.
 *
 * - Exactly one statement: several statements in one simple query would silently run as one implicit
 *   transaction (holding every lock until the end). The extended protocol accepts a single statement
 *   only, so the server itself rejects a file that has more.
 * - No lock_timeout on purpose: a cancelled concurrent build leaves an INVALID index behind.
 * - A failed concurrent build leaves an INVALID index, and a re-run with IF NOT EXISTS would skip it
 *   silently, so the migration is not recorded while any invalid index exists.
 */
async function applyOutsideTransaction(client: pg.Client, migration: Migration): Promise<void> {
  // pg 8.23 supports queryMode at runtime (lib/query.js), but @types/pg does not declare it yet.
  const extended: pg.QueryConfig & { queryMode: "extended" } = {
    text: migration.sql,
    queryMode: "extended",
  };
  try {
    await client.query(extended);
  } catch (err) {
    if (err instanceof Error && err.message.includes("cannot insert multiple commands")) {
      throw new Error(`${migration.file}: a no-transaction migration must contain one statement`, {
        cause: err,
      });
    }
    throw err;
  }
  const { rows } = await client.query<{ name: string }>(`
    SELECT format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT i.indisvalid
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'`);
  if (rows.length > 0) {
    const names = rows.map((row) => row.name).join(", ");
    throw new Error(
      `${migration.file}: invalid index left by a failed concurrent build: ${names}. ` +
        "Fix the cause, DROP INDEX CONCURRENTLY it, then migrate again.",
    );
  }
}

async function record(client: pg.Client, migration: Migration): Promise<void> {
  await client.query(
    "INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
    [migration.version, migration.name, migration.checksum],
  );
}

function pgErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}
