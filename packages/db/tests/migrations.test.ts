import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadMigrations, parseMigration } from "../src/migrations";

describe("parseMigration", () => {
  it("reads the version and the name from the file name", () => {
    const m = parseMigration("0007_cancellation_tables.sql", "CREATE TABLE t ();");
    expect(m).toMatchObject({ version: "0007", name: "cancellation_tables", transactional: true });
    expect(m.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(["7_x.sql", "0001-baseline.sql", "0001_Baseline.sql", "0001_baseline.txt"])(
    "rejects the file name %s",
    (file) => {
      expect(() => parseMigration(file, "")).toThrow(/Invalid migration file name/);
    },
  );

  it("runs outside a transaction only when the header is the first line", () => {
    const sql = "CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON t (c);";
    expect(parseMigration("0002_i.sql", `-- migrate:no-transaction\n${sql}`).transactional).toBe(
      false,
    );
    expect(
      parseMigration("0002_i.sql", `-- comment\n-- migrate:no-transaction\n${sql}`).transactional,
    ).toBe(true);
  });

  it("changes the checksum when the file changes", () => {
    expect(parseMigration("0001_a.sql", "SELECT 1;").checksum).not.toBe(
      parseMigration("0001_a.sql", "SELECT 2;").checksum,
    );
  });
});

describe("loadMigrations", () => {
  it("sorts by version and rejects duplicate versions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "migrations-"));
    await writeFile(join(dir, "0002_b.sql"), "SELECT 2;");
    await writeFile(join(dir, "0001_a.sql"), "SELECT 1;");
    await writeFile(join(dir, "README.md"), "ignored");
    expect((await loadMigrations(dir)).map((m) => m.file)).toEqual(["0001_a.sql", "0002_b.sql"]);

    await writeFile(join(dir, "0002_again.sql"), "SELECT 3;");
    await expect(loadMigrations(dir)).rejects.toThrow(/Duplicate migration version 0002/);
  });
});
