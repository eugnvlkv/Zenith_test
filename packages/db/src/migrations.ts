import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Migration {
  /** Four digits, e.g. "0001". Migrations run in version order. */
  version: string;
  /** The file name without the version and the extension, e.g. "baseline". */
  name: string;
  file: string;
  sql: string;
  /** sha256 of the file. An applied migration must never change. */
  checksum: string;
  /** false when the first line is `-- migrate:no-transaction` (CREATE INDEX CONCURRENTLY needs that). */
  transactional: boolean;
}

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
export const NO_TRANSACTION_HEADER = "-- migrate:no-transaction";

export function parseMigration(file: string, sql: string): Migration {
  const match = FILE_NAME.exec(file);
  const version = match?.[1];
  const name = match?.[2];
  if (version === undefined || name === undefined) {
    throw new Error(`Invalid migration file name "${file}": expected NNNN_snake_case.sql`);
  }
  const firstLine = sql.split("\n", 1)[0]?.trim();
  return {
    version,
    name,
    file,
    sql,
    checksum: createHash("sha256").update(sql).digest("hex"),
    transactional: firstLine !== NO_TRANSACTION_HEADER,
  };
}

export async function loadMigrations(dir: string): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();
  const migrations = await Promise.all(
    files.map(async (file) => parseMigration(file, await readFile(join(dir, file), "utf8"))),
  );
  const seen = new Set<string>();
  for (const migration of migrations) {
    if (seen.has(migration.version)) {
      throw new Error(`Duplicate migration version ${migration.version} (${migration.file})`);
    }
    seen.add(migration.version);
  }
  return migrations;
}
