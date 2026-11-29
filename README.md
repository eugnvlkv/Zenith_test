# Multi-tenant commerce — orders fix and cancellation-save flow

A slice of a multi-tenant commerce platform where every merchant is a tenant on shared tables:
a fixed, tenant-scoped orders endpoint and a subscription cancellation-save flow (live
expand/contract migration, tenant-scoped idempotent API, accessible React flow).

> Work in progress: this README grows with every commit.

## Requirements

- Node.js 26 (see `.nvmrc`)
- Yarn — any installed version works: the repository pins Yarn 4.19 in `.yarn/releases`
- Docker, for the local Postgres 17

## Quick start

```bash
yarn install
yarn setup          # .env from the template, Postgres 17 in Docker, dev DB migrated + seeded, test DB migrated
yarn dev            # API on http://localhost:3000
```

Try it:

```bash
curl -s localhost:3000/readyz                       # {"status":"ready"}
curl -s localhost:3000/dev/personas                 # mock login: seeded demo subscribers

# Part 1: the Acme merchant's paid orders, newest first
MERCHANT=$(yarn token --role merchant --merchant a0000000-0000-4000-8000-000000000001)
curl -s -H "Authorization: Bearer $MERCHANT" "localhost:3000/v1/orders?status=paid&limit=3"
curl -s "localhost:3000/v1/orders"                  # 401: no token
```

## Part 1 — the orders endpoint

`GET /v1/orders?status=&limit=&cursor=` lists the authenticated merchant's orders, newest first, with
keyset pagination. The brief's module is kept verbatim in the commit before the fix, so the diff shows
exactly what changed. All ten issues (the brief's three and seven more), with their impact, fix and
regression test: [docs/part1-bugfixes.md](docs/part1-bugfixes.md).

## Tenant isolation

Every merchant shares the same tables, so isolation is enforced by Postgres, not by each query:

- The API connects with `APP_DATABASE_URL` as `zenith_app`: not the table owner, no superuser, no
  `BYPASSRLS`. The owner connection (`DATABASE_URL`) is used only by the database tooling
  (`yarn db:*`).
- Row-level security on every tenant table shows only the rows of the merchant (or subscriber) set for
  the current transaction. With nothing set, queries see no rows and writes fail.
- `db.withTenant(principal, fn)` is the API's only way to query data: one transaction, tenant from the
  verified token, set for that transaction only. (The readiness check runs a fixed `SELECT 1`.)
- ESLint rejects a `query()` call with SQL built inline from strings, and any `pg` import in
  `apps/api/src` outside `src/db`.

Details: [docs/part1-bugfixes.md](docs/part1-bugfixes.md#from-discipline-to-structure). The order list
indexes (technical question Q3), measured on 1,000,000 orders: [db/perf/](db/perf/README.md).

## Tests

```bash
yarn typecheck && yarn lint && yarn test             # static checks and unit tests, no database
yarn db:test:prepare && yarn test:integration        # migrate the test database, then integration tests
```

Integration tests never migrate their database themselves: migrating is a separate step, as in a
deploy, and a schema smoke test fails with the fix in its message when that step was skipped.

## Part 2 — the cancellation-save flow

In progress. The schema change ships as a live expand/contract migration: the expand migrations
(0006–0010), the backfill of legacy cancellations and the ordered steps are in
[docs/part2-migrations.md](docs/part2-migrations.md).

## Verification and technical questions

- [VERIFICATION.md](VERIFICATION.md): the part built most with an AI agent (the database and data-access
  layer), what the agent produced, what I rejected or rewrote, and how it was proven before each commit.
- [docs/technical-questions.md](docs/technical-questions.md): answers to Q3 and Q5 (Q6 follows with the
  cancellation API).

## Scripts

| Script                      | What it does                                                                 |
| --------------------------- | ---------------------------------------------------------------------------- |
| `yarn setup`                | First local run: `.env`, Postgres, dev database migrated and seeded, test DB |
| `yarn dev`                  | API in watch mode                                                            |
| `yarn build`                | Builds every workspace (the API into one ESM bundle)                         |
| `yarn typecheck`            | `tsc` in every workspace — the first CI gate                                 |
| `yarn lint` / `yarn format` | ESLint (type-aware) and Prettier: check / fix                                |
| `yarn test`                 | Unit tests (Vitest), no database needed                                      |
| `yarn test:integration`     | Integration tests on Postgres; API queries run as `zenith_app`               |
| `yarn db:up` / `db:down`    | Starts / stops the local Postgres container                                  |
| `yarn db:migrate`           | Applies pending migrations to `DATABASE_URL` (`--to NNNN` stops early)       |
| `yarn db:app-role`          | Lets `zenith_app` log in with the password from `APP_DATABASE_URL`           |
| `yarn db:backfill`          | Copies v1 cancellations into `cancellation_attempts` (resumable)             |
| `yarn db:parity`            | Checks that every v1 cancellation is recorded exactly once                   |
| `yarn db:seed`              | Replaces all tenant data with the deterministic seed                         |
| `yarn db:reset`             | Local only: drop, recreate, migrate, `db:app-role`, seed, backfill           |
| `yarn db:test:prepare`      | Creates (if needed) and migrates the test database, runs `db:app-role`       |
| `yarn token`                | Prints a dev token: `--persona alice` or `--role merchant --merchant <uuid>` |

## Repository layout

```text
apps/api/          Express 5 API
packages/db/       migration runner, seed and database admin commands
packages/shared/   DTO schemas on zod/mini, shared by the API and the web app
db/migrations/     forward-only SQL migrations
db/seed/           deterministic demo data
db/perf/           index measurement on 1,000,000 orders (Q3)
docker/            local Postgres init scripts
```

## Assumptions

- **Pre-feature schema.** The brief describes only the `orders` table. Migration `0001_baseline` models
  a representative "v1 in production" schema (merchants, plans, subscribers, subscriptions, orders);
  the cancellation feature changes it live on top of that. This assumption was confirmed with the
  reviewers.
- **Database.** Local Docker Postgres 17 for development and CI, with Supabase-compatible SQL; no hosted
  Supabase project is required (also confirmed).

## Honest mocks

What is stubbed to save time, why, and what would ship next.

- **Login.** There is no identity provider: tokens are minted locally, by `POST /dev/session` for the
  seeded demo subscribers in `apps/api/src/dev/mock-personas.ts` and by the `yarn token` CLI. Token
  verification is real (HS256 pinned, issuer, audience, expiry), and `/dev` is never mounted in
  production (the config refuses to start). _Why:_ an identity provider is out of scope.
  _Next:_ Supabase Auth / OIDC issues the tokens; the API verifies them against the provider's JWKS.
- **Rate limiting** is not implemented yet. _Why:_ not required by the brief. _Next:_ per-IP and
  per-principal limits backed by a shared store (Redis).
- **No hosted deployment or database.** _Why:_ confirmed as optional by the reviewers. _Next:_ a staging
  deploy with a hosted Supabase project.
