import { fileURLToPath } from "node:url";

// Resolved from this file, not from the working directory: yarn runs workspace scripts from packages/db.
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../../db/migrations/", import.meta.url));
export const SEED_DIR = fileURLToPath(new URL("../../../db/seed/", import.meta.url));
