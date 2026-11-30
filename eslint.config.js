// @ts-check
import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

// The owner's database tooling (migrations, seed, backfill): the CLI and the tests use it, the API never.
const OWNER_TOOLING = {
  name: "@zenith/db",
  message: "Owner-only database tooling (migrations, seed, backfill) never runs inside the API.",
};

const SQL_BUILT_FROM_STRINGS =
  "Do not build SQL from strings (the Part 1 injection bug): keep the SQL text constant and pass values as $1, $2, … parameters.";

export default defineConfig(
  globalIgnores([
    "**/node_modules/",
    ".yarn/",
    ".pnp.*",
    "**/dist/",
    "**/coverage/",
    "**/playwright-report/",
    "**/test-results/",
    "**/blob-report/",
    ".local/",
  ]),
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: globals.node,
    },
    rules: {
      eqeqeq: ["error", "smart"],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
  // The web app runs in the browser and follows the Rules of Hooks.
  {
    files: ["apps/web/**/*.{ts,tsx}"],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },
  // Plain JS (config files) is linted without type information.
  { files: ["**/*.{js,mjs,cjs}"], extends: [tseslint.configs.disableTypeChecked] },

  // The Part 1 bug class, banned everywhere: SQL text must be a constant, values go in $n parameters.
  {
    files: ["**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.property.name='query'] > TemplateLiteral[expressions.length>0]",
          message: SQL_BUILT_FROM_STRINGS,
        },
        {
          selector: "CallExpression[callee.property.name='query'] > BinaryExpression[operator='+']",
          message: SQL_BUILT_FROM_STRINGS,
        },
      ],
    },
  },

  // Only src/db talks to Postgres: everything else goes through db.withTenant().
  {
    files: ["apps/api/src/**/*.ts"],
    ignores: ["apps/api/src/db/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "pg",
              message:
                "Reach the database only through db.withTenant(): the pool is private to src/db.",
            },
            OWNER_TOOLING,
          ],
        },
      ],
    },
  },
  {
    files: ["apps/api/src/db/**/*.ts"],
    rules: { "no-restricted-imports": ["error", OWNER_TOOLING] },
  },
);
