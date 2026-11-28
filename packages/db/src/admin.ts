import pg from "pg";

const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function databaseName(databaseUrl: string): string {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  if (!DATABASE_NAME.test(name)) throw new Error(`Unexpected database name "${name}"`);
  return name;
}

/** Destructive commands (seed, reset) only ever run against a database on this machine. */
export function assertLocalDatabase(databaseUrl: string): void {
  const host = new URL(databaseUrl).hostname;
  if (!LOCAL_HOSTS.has(host))
    throw new Error(`Refusing to run a destructive command on host "${host}"`);
}

/** Creates the database from the URL if it does not exist yet. Returns true when it was created. */
export async function createDatabaseIfMissing(databaseUrl: string): Promise<boolean> {
  const name = databaseName(databaseUrl);
  return withMaintenanceClient(databaseUrl, async (client) => {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount !== 0) return false;
    await client.query(await quoteDdl(client, "CREATE DATABASE %I", name));
    return true;
  });
}

export async function dropDatabase(databaseUrl: string): Promise<void> {
  const name = databaseName(databaseUrl);
  await withMaintenanceClient(databaseUrl, async (client) => {
    await client.query(await quoteDdl(client, "DROP DATABASE IF EXISTS %I WITH (FORCE)", name));
  });
}

/**
 * Identifiers cannot be bind parameters, so the statement is built on the server with format('%I'),
 * which quotes the name safely. No SQL is ever concatenated on the client.
 */
async function quoteDdl(client: pg.Client, template: string, identifier: string): Promise<string> {
  const { rows } = await client.query<{ sql: string }>("SELECT format($1, $2::text) AS sql", [
    template,
    identifier,
  ]);
  const sql = rows[0]?.sql;
  if (sql === undefined) throw new Error("format() returned no row");
  return sql;
}

/** CREATE/DROP DATABASE must run from another database: the server's maintenance database "postgres". */
async function withMaintenanceClient<T>(
  databaseUrl: string,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const url = new URL(databaseUrl);
  url.pathname = "/postgres";
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
