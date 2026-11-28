import { randomBytes } from "node:crypto";
import { cp, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabaseIfMissing, dropDatabase } from "../src/admin";
import { migrate } from "../src/migrate";
import { MIGRATIONS_DIR } from "../src/paths";

const FIXTURES = fileURLToPath(new URL("./fixtures/migrations/", import.meta.url));
const silent = (): void => undefined;

/** Each test gets its own throwaway database on the TEST_DATABASE_URL server. */
let databaseUrl: string;

beforeEach(async () => {
  const base = process.env.TEST_DATABASE_URL;
  if (base === undefined || base === "") throw new Error("TEST_DATABASE_URL is not set");
  const url = new URL(base);
  url.pathname = `/mig_${randomBytes(6).toString("hex")}`;
  databaseUrl = url.toString();
  await createDatabaseIfMissing(databaseUrl);
});

afterEach(async () => {
  await dropDatabase(databaseUrl);
});

async function appliedVersions(): Promise<string[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ version: string }>(
      "SELECT version FROM schema_migrations ORDER BY version",
    );
    return rows.map((row) => row.version);
  } finally {
    await client.end();
  }
}

describe("migrate", () => {
  it("applies pending migrations in order, stops at --to, and is a no-op when up to date", async () => {
    expect(await migrate({ databaseUrl, dir: FIXTURES, to: "0002", log: silent })).toEqual([
      "0001",
      "0002",
    ]);
    expect(await migrate({ databaseUrl, dir: FIXTURES, log: silent })).toEqual(["0003"]);
    expect(await migrate({ databaseUrl, dir: FIXTURES, log: silent })).toEqual([]);
    expect(await appliedVersions()).toEqual(["0001", "0002", "0003"]);
  });

  it("refuses to run when an applied migration was edited", async () => {
    const dir = await mkdtemp(join(tmpdir(), "drift-"));
    await cp(FIXTURES, dir, { recursive: true });
    await migrate({ databaseUrl, dir, log: silent });

    await writeFile(join(dir, "0001_create_items.sql"), "CREATE TABLE items (id int);");
    await expect(migrate({ databaseUrl, dir, log: silent })).rejects.toThrow(
      /Checksum mismatch for 0001_create_items\.sql/,
    );
  });

  it("rolls back a failing migration completely", async () => {
    const dir = await mkdtemp(join(tmpdir(), "broken-"));
    await writeFile(join(dir, "0001_ok.sql"), "CREATE TABLE ok (id int);");
    await writeFile(
      join(dir, "0002_broken.sql"),
      "CREATE TABLE half (id int);\nSELECT * FROM nope;",
    );
    await expect(migrate({ databaseUrl, dir, log: silent })).rejects.toThrow(
      /"nope" does not exist/,
    );

    expect(await appliedVersions()).toEqual(["0001"]);
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    const { rows } = await client.query("SELECT to_regclass('half') AS half");
    await client.end();
    expect(rows).toEqual([{ half: null }]);
  });

  it("rejects an unknown --to version instead of applying everything", async () => {
    await expect(migrate({ databaseUrl, dir: FIXTURES, to: "2", log: silent })).rejects.toThrow(
      /Unknown migration version "2"/,
    );
    // Rejected before touching the database: not even the bookkeeping table exists.
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    const { rows } = await client.query("SELECT to_regclass('schema_migrations') AS t");
    await client.end();
    expect(rows).toEqual([{ t: null }]);
  });

  it("refuses a no-transaction file with more than one statement", async () => {
    const dir = await mkdtemp(join(tmpdir(), "multi-"));
    await writeFile(join(dir, "0001_t.sql"), "CREATE TABLE t (v int);");
    await writeFile(
      join(dir, "0002_two_statements.sql"),
      "-- migrate:no-transaction\n" +
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS t_a ON t (v);\n" +
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS t_b ON t (v);",
    );
    await expect(migrate({ databaseUrl, dir, log: silent })).rejects.toThrow(
      /must contain one statement/,
    );
    expect(await appliedVersions()).toEqual(["0001"]);
  });

  it("does not record a concurrent index build that left an INVALID index", async () => {
    const dir = await mkdtemp(join(tmpdir(), "invalid-"));
    await writeFile(
      join(dir, "0001_t.sql"),
      "CREATE TABLE t (v int);\nINSERT INTO t VALUES (1), (1);",
    );
    await writeFile(
      join(dir, "0002_unique.sql"),
      "-- migrate:no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS t_v_key ON t (v);",
    );
    // The duplicates make the build fail and leave an INVALID index named t_v_key behind.
    await expect(migrate({ databaseUrl, dir, log: silent })).rejects.toThrow(
      /could not create unique index "t_v_key"/,
    );
    // A re-run skips the existing name (IF NOT EXISTS), but the runner refuses to record it.
    await expect(migrate({ databaseUrl, dir, log: silent })).rejects.toThrow(
      /invalid index .*t_v_key/,
    );
    expect(await appliedVersions()).toEqual(["0001"]);

    // After fixing the data and dropping the broken index, the migration applies.
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query("DELETE FROM t WHERE ctid NOT IN (SELECT min(ctid) FROM t GROUP BY v)");
    await client.query("DROP INDEX CONCURRENTLY t_v_key");
    await client.end();
    expect(await migrate({ databaseUrl, dir, log: silent })).toEqual(["0002"]);
  });

  it("applies the repository migrations to an empty database", async () => {
    const applied = await migrate({ databaseUrl, dir: MIGRATIONS_DIR, log: silent });
    expect(applied.length).toBeGreaterThan(0);
    expect(await appliedVersions()).toEqual(applied);
  });
});
