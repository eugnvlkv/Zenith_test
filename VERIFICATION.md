# Verification

The brief asks me to pick the part of this task I built most with an AI agent, and to state what the
agent produced, what I rejected or rewrote, and how I proved it correct before committing.

An AI coding agent (Claude Code) wrote almost all of the code and docs in this repository. I picked the
**database and data-access layer**: the migration runner, the Part 1 orders fix, tenant isolation and,
later, the live migration of the cancellation feature. A mistake here leaks one merchant's data to
another or loses it; it is where the agent wrote the most code; and its correctness can be checked
mechanically: tests that fail on the original code, bugs put back on purpose, and Postgres queried
directly.

## How I worked with the agent

- One commit at a time, straight to `main`. The agent drafted a plan of 28 commits; I cut it to 10 (a docs
  commit and a fix later made it 12) and had it explain each step as we went, instead of reading a 4,000-line plan up front.
- The agent wrote the code in the working tree, ran the checks and the proofs below, and reported the
  results. It kept a local, uncommitted log of commands, outputs and rejected attempts; this file is
  written from that log and from our conversation, and the Reproduce section shows how to rerun the
  proofs.
- I read the changes and the results, asked the agent to explain them (the runner, the schema, the
  cursor, each fix, the mutation check) and challenged claims I doubted. I made every commit and push
  myself; the agent never ran a git command that writes history.
- CI reruns the checks on every push; every run up to `4ca4ae3` passed (ten pushes; one carried two
  commits).
- I dropped tooling I could not justify (an npm install-script policy, actionlint in CI) and replaced npm
  with Yarn 4.

## What the agent produced

- **Migration runner** (`95204a9`): forward-only, checksums, an advisory lock, `lock_timeout` with retry,
  single-statement no-transaction files, an INVALID-index guard.
  [packages/db/src/migrate.ts](packages/db/src/migrate.ts), tests in
  [packages/db/tests/](packages/db/tests/).
- **Pre-feature schema and seed** (`95204a9`):
  [db/migrations/0001_baseline.sql](db/migrations/0001_baseline.sql), [db/seed/](db/seed/).
- **Part 1** (`6b96535` the original kept verbatim, `f48d2fd` the fix): the route and repository, 21
  regression tests and the bug log. [apps/api/src/routes/orders.ts](apps/api/src/routes/orders.ts),
  [apps/api/src/repositories/orders.ts](apps/api/src/repositories/orders.ts),
  [apps/api/tests/orders.int.test.ts](apps/api/tests/orders.int.test.ts),
  [docs/part1-bugfixes.md](docs/part1-bugfixes.md).
- **Tenant isolation** (`0526d81`): the runtime role and RLS on the five tables of the time (0007 later put its four tables under
  the same rules), `yarn db:app-role`,
  `db.withTenant`, the ESLint guards and 15 tests.
  [db/migrations/0002_tenant_isolation.sql](db/migrations/0002_tenant_isolation.sql),
  [apps/api/src/db/index.ts](apps/api/src/db/index.ts), [eslint.config.js](eslint.config.js),
  [apps/api/tests/tenancy.int.test.ts](apps/api/tests/tenancy.int.test.ts),
  [apps/api/tests/with-tenant.int.test.ts](apps/api/tests/with-tenant.int.test.ts).
- **Order list indexes** (`0526d81`): migrations 0003–0005 and their measurement in
  [db/perf/](db/perf/README.md).
- **The live migration of the cancellation feature** (`3182d5c` expand and backfill, `4ca4ae3` contract):
  migrations 0006–0011 split by the locks they take, a capture trigger for the writes of the running v1,
  a resumable backfill with a parity check, the contract with a parity gate inside its transaction, and a
  test that runs the whole migration on a copy of "production v1" while v1 keeps writing.
  [docs/part2-migrations.md](docs/part2-migrations.md),
  [packages/db/src/backfill.ts](packages/db/src/backfill.ts),
  [db/migrations/0011_cancellation_contract.sql](db/migrations/0011_cancellation_contract.sql),
  [packages/db/tests/live-migration.int.test.ts](packages/db/tests/live-migration.int.test.ts).

## What I rejected or rewrote

Most catches came from tools, tests and reviewer agents rather than from my own reading; the table says
who caught each one. Before `95204a9` (the runner and the API skeleton), an independent reviewer
agent read it, and eight verifier agents, one per finding, tried to refute the findings.

| Agent output                                                                                                                                                                                                                     | Caught by                                                                                                   | What changed                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No-transaction migrations sent as one simple-protocol query. A file with several statements would be grouped into one implicit transaction: `CONCURRENTLY` fails there, and other statements would hold every lock until the end | reviewer agent                                                                                              | Sent through the extended protocol, so Postgres refuses a second statement; test added                                                                                                |
| The reviewer's fix also proposed a `lock_timeout` around `CREATE INDEX CONCURRENTLY`                                                                                                                                             | verifier agent: a timeout can cancel the build midway and leave an INVALID index                            | **Rejected**; the reason is a comment in `migrate.ts`                                                                                                                                 |
| The runner recorded a no-transaction migration even when a failed concurrent build had left an INVALID index (the agent had cut this guard)                                                                                      | reviewer agent                                                                                              | The runner refuses to record it and names the index; test added                                                                                                                       |
| `--to 2` compared as a string, so it would apply every migration                                                                                                                                                                 | reviewer agent                                                                                              | `--to` must name an existing version; test added                                                                                                                                      |
| `db:seed` truncated all tenant data without the local-only guard that `db:reset` has                                                                                                                                             | reviewer agent                                                                                              | Guarded                                                                                                                                                                               |
| Four smaller findings: a wrong comment on readiness, database outages answered with 500, a fixture path that breaks on spaces, a flaky signature test                                                                            | reviewer agent                                                                                              | Outages answer 503; comment, path and test fixed                                                                                                                                      |
| Two new runner tests had wrong expectations: one read a table the failed run never created, one expected a "duplicate key" message                                                                                               | running the tests                                                                                           | Set to Postgres's real behaviour                                                                                                                                                      |
| "Ready-made migration tools don't cover this" as the reason for a custom runner                                                                                                                                                  | my challenge: are there really no ready-made tools?                                                         | The agent re-checked: Flyway, Atlas and pgroll exist. We kept the small runner on purpose, because it keeps every live-migration step visible; in a team I would take Flyway or Atlas |
| A hand-written int8 parser with a type cast                                                                                                                                                                                      | ESLint (`no-unsafe-return`, `no-unsafe-enum-comparison`)                                                    | pg's per-pool `TypeOverrides`                                                                                                                                                         |
| Regression test payload `x'; DROP TABLE orders; --`                                                                                                                                                                              | the first run against the original: it dropped the shared table, so later tests failed for the wrong reason | A harmless `x'; SELECT 1; --`; a separate test proves a stacked `UPDATE` never runs                                                                                                   |
| "Only one statement is allowed, so `; DROP TABLE` is impossible" as the reason the injection is fixed                                                                                                                            | my question                                                                                                 | The reason is that values travel separately from the SQL text. The extended protocol's one-statement limit is only a side effect, and validation is a second layer                    |
| A unit-test fake database without `withTenant`                                                                                                                                                                                   | typecheck (TS2741)                                                                                          | A stub that always rejects, so a unit test can never reach data                                                                                                                       |
| The first draft of the 1M-order perf seed: an int4 overflow, and dates in insertion order that would leave the "one year deep" page empty                                                                                        | the agent's own re-check, before running it                                                                 | bigint arithmetic; dates spread over two years                                                                                                                                        |

The live migration was reviewed the same way: two reviewer agents for the expand step, and nine agents
(four reviewers, a skeptic for each, a completeness critic) for the contract step.

| Agent output                                                                                                                                               | Caught by                                          | What changed                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------- |
| The capture trigger recorded a cancellation that v1 submitted twice (a moved `canceled_at`) as a second row                                                | reviewer agent, expand step                        | The trigger moves the recorded attempt; test added                                |
| The backfill and parity, run by a role that does not bypass row-level security, saw no rows and reported "done, 0/0/0"                                     | reviewer agent, expand step                        | They set `row_security = off`, so such a role gets an error; test added           |
| The migrations waited 5 s for a lock, longer than the API's 2 s, so requests queued behind a waiting DDL would fail first                                  | reviewer agent, expand step                        | 1 s, with retries                                                                 |
| The contract's gate ran with row-level security on: a table owner without `BYPASSRLS` would count 0/0/0 and drop the column                                | reviewer agent and two skeptics, who reproduced it | `row_security = off` in the migration; test added                                 |
| Parity and the gate compared reasons on legacy rows only, so a reason v1 wrote onto a v2 cancellation while the trigger was down would be dropped silently | reviewer agent, reproduced on a throwaway database | App attempts are compared too, up to the trigger's 2000-character cap; test added |
| The live-migration test's expand step migrated to the latest version, which would have applied the contract                                                | the agent's own check                              | `--to 0010`                                                                       |

## How it was proven before committing

### Part 1 fix

- **The bugs are real.** Before the original module was committed, the agent ran it against a throwaway
  database:
  - The endpoint answered `{"orders":{}}`.
  - The SQL it builds returned both merchants' paid orders (101 + 40). Built from `' OR '1'='1`, it
    returned all 300 orders.
  - `x'; DROP TABLE orders; --` sent to the endpoint dropped the table.
  - A subscriber token got 200.
  - `?status='` crashed the process.
- **The tests catch them.** The 21 regression tests, run against the original module inside the fixed
  app: 20 failed. Several share one root cause: the un-awaited query answers `{"orders":{}}`, so on the
  original even the tenant-leak test (#2) fails for bug 1's reason. The mutation check below shows that
  the tests for #2, #5, #7 and #8 also catch their own bug. The one test that passes is #10, because
  `no-store` is set by middleware outside the module.
- **Mutation check, at the fix commit (before RLS).** Four bugs were put back one at a time:

  | Edit to the fix                                              | Tests that failed                |
  | ------------------------------------------------------------ | -------------------------------- |
  | `WHERE merchant_id = $1` → `WHERE $1::uuid IS NOT NULL`      | 4 of 21 (#1, #2, #6, #7)         |
  | role check `requireMerchant` removed                         | 1 (#5)                           |
  | `ORDER BY created_at DESC, id DESC` → `ORDER BY total_cents` | 3 (#1, #2, #7)                   |
  | int8 parser removed                                          | 7 (#1, #2, #6, #7 twice, #8, #9) |

  After the code was restored, 21 of 21 pass.

### Tenant isolation

- **Postgres enforces it.** The agent checked it by hand as the runtime role. With no tenant set,
  orders, subscriptions and merchants all count 0. With one merchant set,
  `SELECT count(*), count(DISTINCT merchant_id) FROM orders` without any `WHERE` returns `200|1`.
- **[tenancy.int.test.ts](apps/api/tests/tenancy.int.test.ts)** has 8 tests with no API code involved:
  five query as `zenith_app`, and three check the role, the catalog or a constraint as the owner.
  - The role is not a superuser, has no `BYPASSRLS` and owns no table.
  - Every plain table in `public` with a `merchant_id` has RLS enabled and forced, so a future one
    without it fails the test.
  - With no tenant set, queries return no rows and inserts fail (42501).
  - A query without `WHERE` sees only its own merchant.
  - Another tenant's rows cannot be updated (0 rows) or inserted (42501).
  - A subscriber sees only their own subscription and no orders.
  - The setting is gone after `COMMIT` on the same connection.
  - A composite foreign key rejects a reference to another merchant's plan (23503).
- **[with-tenant.int.test.ts](apps/api/tests/with-tenant.int.test.ts)** has 6 tests on a pool of one
  connection:
  - A unit of work sees only its merchant's orders.
  - Four units of work for tenants A, B, A and B start together, and each sees only its own rows.
  - An error rolls everything back.
  - A read-only unit refuses writes (25006).
  - A `Tx` used after its callback throws.
  - Bigint money comes back as a number, and a value JS cannot hold exactly throws.
- **No exported way around `withTenant`.** A unit test pins the database module's exports to
  `createDatabase` and `parseInt8`, so there is no pool to import. Only the readiness check uses the pool
  directly, with a fixed `SELECT 1`.
- **The lint guard fires.** The agent checked it on temporary files with three cases: `import pg` in a
  route, SQL built inline with a template literal or `+`, and the original Part 1 module pasted back.

### Migration runner

[migrate.int.test.ts](packages/db/tests/migrate.int.test.ts) has 7 integration tests, each in its own
throwaway database:

- `--to` stops early, and the next run resumes.
- An edited, already-applied file is refused (checksum).
- A failing file rolls back and records nothing.
- An unknown `--to` is refused before connecting.
- A no-transaction file with two statements is refused.
- A failed unique concurrent build leaves an INVALID index, and the re-run is refused until the index is
  dropped.
- All repository migrations apply to an empty database.

There are also 8 unit tests for file names, the no-transaction header, checksums and load order.

### Live migration

- **[live-migration.int.test.ts](packages/db/tests/live-migration.int.test.ts)** (13 tests) builds a copy
  of production v1 in a throwaway database and runs every step while v1 keeps writing: the expand, the
  trigger, a backfill interrupted and resumed, parity, the switch, v3 first, the contract's gate refusing
  four problems one at a time with the runbook's repairs, the contract, then v1 and v2 failing on the
  dropped column.
- **[contract-release.int.test.ts](apps/api/tests/contract-release.int.test.ts)** runs the release order
  with the real API: v3 on a database at 0010, then 0011 applied under it.
- **Mutations:** 7 at the expand step and 15 at the contract step, each caught by its test.
- The contract applied through its gate to the test database, which held about 700 attempts from earlier
  runs, and to the dev database; CI applies 0001–0011 to an empty database on every push.

### Indexes (technical question Q3)

`EXPLAIN (ANALYZE, BUFFERS)` of the API's own statement, run as `zenith_app` with the tenant set, on
1,000,000 orders (one merchant owns 500,000):

| Request                           | Before (full scan + sort) | After (index scan)  |
| --------------------------------- | ------------------------- | ------------------- |
| first page, `status=paid`         | 65 ms, 12,436 buffers     | 0.19 ms, 55 buffers |
| first page, all statuses          | 87 ms, 12,436             | 0.12 ms, 54         |
| page one year deep, `status=paid` | 42 ms, 12,378             | 0.15 ms, 54         |

Plans and steps: [db/perf/](db/perf/README.md).

### Checks and CI

The process for every commit: typecheck, ESLint (type-aware) and Prettier, unit tests, build, then
integration tests on Postgres 17, and from the web commit on the Playwright test. At the last commit:
unit 143 + 8 + 4 + 75, integration 72 + 20, e2e 1. CI ran the checks after each push up to `4ca4ae3`, ten
in all, and all passed.

## What is not proven

- RLS trusts the session setting. Injected SQL running as `zenith_app` could call `set_config` and switch
  tenants. The defence is constant, parameterised SQL and strict input. The lint rule only sees SQL built
  inside the `query()` call, not SQL prepared in a variable first, so it is a tripwire, not a proof.
- If `APP_DATABASE_URL` pointed at a superuser, RLS would be bypassed silently. The role is checked by
  the migration and by `yarn db:app-role`, not by the API at startup.
- `FORCE ROW LEVEL SECURITY` is not exercised: locally and in CI the table owner is a superuser, which
  bypasses RLS anyway. The contract's gate is tested against a role subject to RLS (`zenith_app`), not
  against a table owner without `BYPASSRLS`.
- Bugs were put back on purpose for the Part 1 fix (four) and the live migration (7 + 15), always
  chosen by hand. The tenant-isolation layer is covered by the direct tests above, not by mutations.
- The runner's concurrent runs and its `lock_timeout` retry have no tests in the repo.
- The Supabase-specific parts (the `anon`/`authenticated` revoke, a transaction-mode pooler) are checked
  against documentation only.
- The timings come from one laptop with a warm cache and synthetic data, for the largest tenant only.
  The buffer counts are the more robust signal.
- The Part 1 fix and the tenant-isolation commit had no independent agent review; they rely on tests,
  lint, the agent's own runs, my questions and CI. The runner, the live migration, the cancellation API
  and the web flow had one.

## Reproduce

```bash
yarn install && yarn setup
yarn typecheck && yarn lint && yarn test
yarn test:integration
```

`yarn setup` starts Postgres 17 in Docker, then migrates and seeds it. At the last commit there are
143 + 8 + 4 + 75 unit tests and 72 + 20 integration tests.

RLS by hand, after `yarn setup`. The first command prints `0|0|0`; the second prints the tenant id,
then `200|1`:

```bash
docker compose exec -T postgres psql -U zenith_app -d zenith -Atc \
  "SELECT (SELECT count(*) FROM orders), (SELECT count(*) FROM subscriptions), (SELECT count(*) FROM merchants)"
docker compose exec -T postgres psql -U zenith_app -d zenith -qAt -c "BEGIN" \
  -c "SELECT set_config('app.merchant_id', 'a0000000-0000-4000-8000-000000000001', true)" \
  -c "SELECT count(*), count(DISTINCT merchant_id) FROM orders" -c "COMMIT"
```

The index measurement: [db/perf/README.md](db/perf/README.md).

The regression tests against the original module. The recorded run swapped the original file into the
fix's working tree before the fix was committed. To repeat it, run the block below from the repository
root. It makes a separate clone next to it, checked out at the fix commit (later commits removed the
pool the original imports), and leaves your checkout alone. The clone reuses the same Postgres container
and volume, so the tests get a throwaway database, which the last line drops:

```bash
(
  set -e
  git clone . ../zenith-part1-proof
  cd ../zenith-part1-proof
  git checkout f48d2fd
  yarn install
  cp .env.example .env
  yarn db:up
  export TEST_DATABASE_URL=postgres://postgres:postgres_local_only@localhost:5432/part1_proof
  yarn db:test:prepare
  git show 6b96535:apps/api/src/routes/orders.ts > apps/api/src/routes/orders.ts
  yarn workspace @zenith/api test:integration tests/orders.int.test.ts
)
docker compose exec -T postgres dropdb -U postgres part1_proof
```

Against the original module, that integration run ends with 20 failed and 1 passed. The parentheses and
`set -e` keep the clone's steps together: if one fails (for example, `../zenith-part1-proof` already
exists), the rest does not run in your checkout. Delete `../zenith-part1-proof` afterwards.
