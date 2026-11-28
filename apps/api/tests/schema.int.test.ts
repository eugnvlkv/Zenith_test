import { readdir } from "node:fs/promises";
import pg from "pg";
import { describe, expect, it } from "vitest";

const MIGRATIONS_DIR = new URL("../../../db/migrations/", import.meta.url);
const HOW_TO_FIX = "run `yarn db:test:prepare` (CI: `yarn db:migrate`)";

// Integration tests never migrate their database: migrating is a separate, visible step, exactly as in a
// deploy. This test turns "the migration step did not run" into one clear failure instead of a
// `relation ... does not exist` in the middle of some other test (the Part 3 failure mode).
describe("test database schema", () => {
  it("has every migration on disk applied", async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (url === undefined || url === "") throw new Error("TEST_DATABASE_URL is not set");

    const onDisk = (await readdir(MIGRATIONS_DIR))
      .map((file) => /^(\d{4})_[a-z0-9_]+\.sql$/.exec(file)?.[1])
      .filter((version): version is string => version !== undefined)
      .sort();

    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const { rows } = await client
        .query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version")
        .catch((cause: unknown) => {
          throw new Error(`The test database is not migrated: ${HOW_TO_FIX}`, { cause });
        });
      expect(
        rows.map((row) => row.version),
        `Pending migrations: ${HOW_TO_FIX}`,
      ).toEqual(onDisk);
    } finally {
      await client.end();
    }
  });
});
