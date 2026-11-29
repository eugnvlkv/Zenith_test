import { parseArgs } from "node:util";
import { assertLocalDatabase, createDatabaseIfMissing, dropDatabase } from "./admin";
import { provisionAppRole } from "./app-role";
import { backfillCancellationAttempts, readParity } from "./backfill";
import { migrate } from "./migrate";
import { MIGRATIONS_DIR, SEED_DIR } from "./paths";
import { seed } from "./seed";

const USAGE =
  "usage: db <migrate [--to NNNN] | app-role | seed | reset | test-prepare | " +
  "backfill [--batch N] [--pause MS] [--restart] | parity>";
const log = (message: string): void => console.log(message);

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set (see .env.example)`);
  return value;
}

function integerOption(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}`);
  return n;
}

/** Seeded v1 cancellations live on subscription rows: move them, as the live migration does. */
async function backfillSeededData(url: string): Promise<void> {
  await backfillCancellationAttempts({ databaseUrl: url, restart: true, pauseMs: 0, log });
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
      await backfillSeededData(url);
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
      await backfillSeededData(url);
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
    case "backfill": {
      // Live migration step: copy v1 cancellations into cancellation_attempts. Ctrl-C stops after the
      // current batch; running it again resumes from the checkpoint.
      const { values } = parseArgs({
        args: rest,
        options: {
          batch: { type: "string" },
          pause: { type: "string" },
          restart: { type: "boolean" },
        },
      });
      const controller = new AbortController();
      process.once("SIGINT", () => {
        log("stopping after the current batch…");
        controller.abort();
      });
      const result = await backfillCancellationAttempts({
        databaseUrl: requireEnv("DATABASE_URL"),
        batchSize: integerOption(values.batch, "--batch", 1000, 1),
        pauseMs: integerOption(values.pause, "--pause", 50, 0),
        restart: values.restart === true,
        log,
        signal: controller.signal,
      });
      if (!result.done) process.exitCode = 130; // interrupted: not finished yet
      return;
    }
    case "parity": {
      // The verify step: exit 1 unless every v1 cancellation is recorded exactly once.
      const report = await readParity(requireEnv("DATABASE_URL"));
      if (report === undefined) {
        log("the legacy transition is finished: nothing to compare");
        return;
      }
      console.log(JSON.stringify(report));
      if (report.missing > 0 || report.duplicates > 0 || report.reasonMismatch > 0) {
        process.exitCode = 1;
      }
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
