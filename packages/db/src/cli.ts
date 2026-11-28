import { parseArgs } from "node:util";
import { assertLocalDatabase, createDatabaseIfMissing, dropDatabase } from "./admin";
import { provisionAppRole } from "./app-role";
import { migrate } from "./migrate";
import { MIGRATIONS_DIR, SEED_DIR } from "./paths";
import { seed } from "./seed";

const USAGE = "usage: db <migrate [--to NNNN] | app-role | seed | reset | test-prepare>";
const log = (message: string): void => console.log(message);

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set (see .env.example)`);
  return value;
}

async function main(args: string[]): Promise<void> {
  const [command = "", ...rest] = args;
  switch (command) {
    case "migrate": {
      const { values } = parseArgs({ args: rest, options: { to: { type: "string" } } });
      await migrate({
        databaseUrl: requireEnv("DATABASE_URL"),
        dir: MIGRATIONS_DIR,
        to: values.to,
        log,
      });
      return;
    }
    case "app-role": {
      // The runtime role gets LOGIN and its password from APP_DATABASE_URL (after migrate).
      await provisionAppRole(requireEnv("DATABASE_URL"), requireEnv("APP_DATABASE_URL"));
      log("zenith_app can log in");
      return;
    }
    case "seed": {
      // Destructive (it truncates all tenant data): local databases only, like reset.
      const url = requireEnv("DATABASE_URL");
      assertLocalDatabase(url);
      await seed(url, SEED_DIR, log);
      return;
    }
    case "reset": {
      // Local dev only: drop and recreate the database, then migrate, provision the role and seed.
      const url = requireEnv("DATABASE_URL");
      assertLocalDatabase(url);
      await dropDatabase(url);
      await createDatabaseIfMissing(url);
      await migrate({ databaseUrl: url, dir: MIGRATIONS_DIR, log });
      await provisionAppRole(url, requireEnv("APP_DATABASE_URL"));
      await seed(url, SEED_DIR, log);
      return;
    }
    case "test-prepare": {
      // Integration tests expect a migrated TEST_DATABASE_URL; they never migrate it themselves.
      const url = requireEnv("TEST_DATABASE_URL");
      if (await createDatabaseIfMissing(url)) log("created the test database");
      await migrate({ databaseUrl: url, dir: MIGRATIONS_DIR, log });
      await provisionAppRole(url, requireEnv("TEST_APP_DATABASE_URL"));
      return;
    }
    default:
      throw new Error(USAGE);
  }
}

try {
  await main(process.argv.slice(2));
} catch (err) {
  // A failing command must exit non-zero: CI relies on it to stop at a broken migration.
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
