import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const ci = process.env.CI !== undefined;
const root = path.resolve(import.meta.dirname, "..");

export default defineConfig({
  testDir: import.meta.dirname,
  outputDir: path.join(import.meta.dirname, "test-results"),
  workers: 1,
  forbidOnly: ci,
  retries: ci ? 1 : 0,
  reporter: ci
    ? [
        ["github"],
        [
          "html",
          { open: "never", outputFolder: path.join(import.meta.dirname, "playwright-report") },
        ],
      ]
    : "list",
  use: { baseURL: "http://localhost:4173", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      // The API built as for production, with the dev routes the test needs for its fixture. Locally a
      // running `yarn dev` is reused. Database and JWT settings come from .env or the CI job.
      name: "api",
      command: "yarn workspace @zenith/api build && yarn workspace @zenith/api start",
      cwd: root,
      url: "http://localhost:3000/readyz",
      reuseExistingServer: !ci,
      timeout: 120_000,
      env: { NODE_ENV: "test", ENABLE_DEV_ROUTES: "true", PORT: "3000", LOG_LEVEL: "warn" },
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    },
    {
      // The web app as users get it: a fresh production build, served with the proxy to the API.
      name: "web",
      command: "yarn workspace @zenith/web build && yarn workspace @zenith/web preview",
      cwd: root,
      url: "http://localhost:4173",
      reuseExistingServer: false,
      timeout: 120_000,
      env: { NODE_ENV: "production" },
    },
  ],
});
