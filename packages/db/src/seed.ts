import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const SEED_FILE = /^\d{3}_[a-z0-9_]+\.sql$/;

/**
 * Replaces all tenant data with the deterministic seed, in one transaction, so it can be re-run at
 * any time. TRUNCATE ... CASCADE reaches every table that references merchants.
 */
export async function seed(
  databaseUrl: string,
  dir: string,
  log: (message: string) => void,
): Promise<void> {
  const files = (await readdir(dir)).filter((file) => SEED_FILE.test(file)).sort();
  const client = new pg.Client({ connectionString: databaseUrl, application_name: "zenith-seed" });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("TRUNCATE merchants CASCADE");
    for (const file of files) {
      await client.query(await readFile(join(dir, file), "utf8"));
      log(`seeded ${file}`);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}
