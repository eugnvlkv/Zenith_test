import pg from "pg";

const APP_ROLE = "zenith_app";

/**
 * Gives the runtime role zenith_app LOGIN and the password from APP_DATABASE_URL. Idempotent, runs as
 * the owner after migrations, in every environment (local, CI, staging), and again after a restore,
 * because roles are not part of a database dump. Passwords never live in migrations or in git.
 */
export async function provisionAppRole(ownerUrl: string, appUrl: string): Promise<void> {
  const app = new URL(appUrl);
  const role = decodeURIComponent(app.username);
  const password = decodeURIComponent(app.password);
  if (role !== APP_ROLE) throw new Error(`APP_DATABASE_URL must use the role ${APP_ROLE}`);
  if (password === "") throw new Error("APP_DATABASE_URL has no password");

  const client = new pg.Client({ connectionString: ownerUrl, application_name: "zenith-app-role" });
  await client.connect();
  try {
    const { rows } = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1",
      [APP_ROLE],
    );
    const attributes = rows[0];
    if (attributes === undefined) {
      throw new Error(`role ${APP_ROLE} does not exist: run \`yarn db:migrate\` first`);
    }
    if (attributes.rolsuper || attributes.rolbypassrls) {
      throw new Error(`${APP_ROLE} must be NOSUPERUSER and NOBYPASSRLS`);
    }
    // ALTER ROLE takes no bind parameters: format('%L') quotes the password on the server.
    const statement = await client.query<{ sql: string }>(
      "SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS sql",
      [APP_ROLE, password],
    );
    const sql = statement.rows[0]?.sql;
    if (sql === undefined) throw new Error("format() returned no row");
    await client.query(sql);
  } finally {
    await client.end();
  }
}
