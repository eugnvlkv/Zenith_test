// First local run: `yarn setup`. Creates .env from the template if it is missing, starts Postgres,
// migrates and seeds the dev database and migrates the test database. Safe to run again.
import { execSync } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";

if (!existsSync(".env")) {
  copyFileSync(".env.example", ".env");
  console.log("created .env from .env.example");
}

for (const command of ["yarn db:up", "yarn db:reset", "yarn db:test:prepare"]) {
  console.log(`\n> ${command}`);
  execSync(command, { stdio: "inherit" });
}

console.log("\nReady. Start the API with: yarn dev");
