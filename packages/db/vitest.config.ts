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
      {
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/**/*.int.test.ts"],
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/**/*.int.test.ts"],
          pool: "forks",
          fileParallelism: false,
          testTimeout: 30_000,
        },
      },
    ],
  },
});
