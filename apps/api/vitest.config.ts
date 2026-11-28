import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Local runs read the repository .env. Variables that are already set (shell, CI) win.
try {
  process.loadEnvFile(fileURLToPath(new URL("../../.env", import.meta.url)));
} catch {
  // No .env file: rely on the environment, as CI does.
}

export default defineConfig({
  test: {
    projects: [
      // Unit tests build their config explicitly and never touch a database.
      { test: { name: "unit", include: ["tests/unit/**/*.test.ts"] } },
      {
        test: {
          name: "integration",
          include: ["tests/**/*.int.test.ts"],
          pool: "forks",
          testTimeout: 15_000,
        },
      },
    ],
  },
});
