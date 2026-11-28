// @ts-check
import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

const SQL_BUILT_FROM_STRINGS =
  "Do not build SQL from strings (the Part 1 injection bug): keep the SQL text constant and pass values as $1, $2, … parameters.";

export default defineConfig(
  globalIgnores([
    "**/node_modules/",
    ".yarn/",
    ".pnp.*",
    "**/dist/",
    "**/coverage/",
    "playwright-report/",
    "test-results/",
    "blob-report/",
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
          ],
        },
      ],
    },
  },
);
