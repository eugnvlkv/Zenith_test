# Part 3 — the failed pipeline: two root causes and the corrected workflow

The brief's failed pull request run, quoted (this repository runs the same steps with Yarn):

```text
Run npm run db:migrate
error: password authentication failed for user "ci"
```

```text
Run npm run test:integration
FAIL tests/cancellation.int.test.ts
error: relation "cancellation_offers" does not exist
```

```text
Run npm run typecheck
src/routes/cancellation.ts(42,18): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'string'.
```

## The answer

| Error block                                               | What it is                                                                                                                                      | Fix                                                                                 |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `db:migrate`: `password authentication failed` (`28P01`)  | **Root cause 1, the CI configuration.** A Postgres server answered and refused the credential.                                                  | Throwaway credentials next to the service container; one `env` block for all steps. |
| `test:integration`: `relation … does not exist` (`42P01`) | **A consequence of root cause 1.** The table comes from a migration ([0007](../db/migrations/0007_cancellation_tables.sql) here), and none ran. | None in the tests: it goes away with root cause 1.                                  |
| `typecheck`: `TS2345`                                     | **Root cause 2, the pull request's code.** `tsc` reads only source files.                                                                       | Parse the header where the request comes in; `400` when it is missing. Not `!`.     |

Two things in the workflow made two failures look like three. The run went on after the failed migrate
step, so the test step ran at all. And that step used other connection settings, so it failed with
`42P01`, not with a second `28P01`.

## Why the test failure is a consequence

`42P01` is a query error, so the test step logged in. It did not send the refused credential: it had
settings of its own (another URL, a fallback value). It is a consequence if those settings reached the
database the migrate step was meant to migrate: that database lacks the table because the step failed.
Had they reached another database, fixing the credential would leave `42P01` in place as a third
failure; the single `env` block fixes that too.

The run went on because something masked the failure. On GitHub Actions a step runs only after every
step before it succeeded, unless the workflow says otherwise (`continue-on-error: true`, `if: always()`).
A pipe can also lose the exit code: `yarn db:migrate | tee migrate.log` exits 0 under `bash -e` without
`pipefail`.

## Root cause 1 — the rejected credential

Postgres gives a wrong password and a missing role the same message on purpose; only the server log tells
them apart (`DETAIL:  Role "ci" does not exist.`). With node-postgres, an empty password fails in the
client on a SCRAM server such as `postgres:17-alpine` (`SASL: … client password must be a string`). So
the log rules out an empty password, but not a missing secret. A workflow that replaces a missing secret
with a default (`${{ secrets.DB_PASSWORD || 'postgres' }}`) sends the default and gets this same error.

**The fix** needs no secret. The CI database lives for one job on that job's runner and holds only test
data, so its credentials protect nothing. Written in the workflow next to the service container, they
reach every pull request, forks included. One job-level `env` block gives every step the same database,
and the tests read their URLs from it with no fallback
([tests/helpers/db.ts](../apps/api/tests/helpers/db.ts)). On failure the job prints the service's log: a
rejected login with no `FATAL` line there reached another server. `pull_request_target` is not a fix:
running the pull request's code there, with the base repository's secrets, is the "pwn request" pattern.

## Root cause 2 — TS2345 in the route

A value typed `string | undefined` goes where a `string` is required, most likely the `Idempotency-Key`
header: Express types `req.get()` as `string | undefined`, since a header can be missing. The fix parses
it where the request comes in, as [routes/cancellation.ts](../apps/api/src/routes/cancellation.ts) does:

```ts
function idempotencyKey(raw: string | undefined): IdempotencyKey {
  const parsed = parseIdempotencyKey(raw);
  if (parsed.ok) return parsed.key;
  throw parsed.reason === "missing"
    ? cancellationProblems.idempotencyKeyRequired()
    : cancellationProblems.idempotencyKeyInvalid();
}
```

`parseIdempotencyKey` ([idempotency.ts](../apps/api/src/domain/cancellation/idempotency.ts)) returns a
branded `IdempotencyKey` (a UUID) or the reason there is none; the route answers
`400 idempotency-key-required` or `400 idempotency-key-invalid` and stores nothing. The service takes only
an `IdempotencyKey`, so neither the raw header nor `req.get("Idempotency-Key")!` compiles there.

Where `!` does compile (a plain `string` parameter, as in the pull request), it only silences the check.
Here a request without the header would send `NULL` into the `NOT NULL` column `idempotency_keys.key`
([0007](../db/migrations/0007_cancellation_tables.sql)), fail with `23502` and get `500`
([middleware/error.ts](../apps/api/src/middleware/error.ts)) instead of the `400` the API contract
([README](../README.md#api)) promises.

## Which depends on which, and the order of fixes

- `42P01` depends on `28P01`. `TS2345` depends on neither.
- **Fixing the consequence first fails.** Making the test step pass on its own (a test setup that creates
  the table, or the migration's SQL copied into the tests) builds a schema the migrations did not build.
  While the failed migration is masked, the test step turns green with no migration applied. Once the
  credential is fixed, both create the table, and the second fails with `42P07` (it already exists). On
  a fresh service database the migrate step runs first, so the test setup fails; on one that keeps its
  tables between runs, the migration fails. `IF NOT EXISTS` in 0007 would only move the failure to a
  later statement (here `column "active" does not exist`), or let the schema drift if the hand-made table
  is close enough to pass.
- **The right order:** fix the credential and re-run without touching the tests. `42P01` disappearing on
  its own proves it was a consequence.
- **`TS2345` can be fixed at any time.** In the corrected workflow it comes first anyway: the type check
  gates the database jobs, so a run with only the credential fixed stops at the type check and never
  reaches the migrate step or the tests.

## The corrected workflow

[.github/workflows/ci.yml](../.github/workflows/ci.yml), verbatim up to the end of the integration job;
the e2e job has the same `needs: static` and throwaway credentials.

<!-- ci-excerpt:start -->

```yaml
# CI: a cheap deterministic gate first; jobs that need a database depend on it.
# Why it is shaped like this: docs/part3-ci-debug.md.
#
# The Postgres credentials below are NOT secrets, on purpose: the service database lives for one job
# on that job's runner and holds only test data. GitHub passes no secrets to workflows triggered from
# forks (or by Dependabot), so a secret here would break exactly those pull requests.
name: CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

defaults:
  run:
    shell: bash # an explicit bash runs with -eo pipefail; the implicit default is only -e

jobs:
  static:
    name: typecheck · lint · unit · build
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      # Actions are pinned to full commit SHAs: a tag can be moved to other code, a SHA cannot.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version-file: .nvmrc
          cache: yarn
      # The runner's global yarn hands over to the release pinned in .yarn/releases (yarnPath).
      - run: node --version && yarn --version
      - run: yarn install --immutable
      # First gate: deterministic and needs no infrastructure. tsx, Vite and Vitest strip types
      # without checking them, so this is the only step that catches an error like TS2345.
      - run: yarn typecheck
      - run: yarn lint
      - run: yarn test
      - run: yarn build

  integration:
    name: migrate · integration tests
    needs: static # never spin up a database for code that does not even type-check
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    services:
      postgres:
        image: postgres:17-alpine
        env:
          POSTGRES_USER: ci
          POSTGRES_PASSWORD: ci_throwaway_pw # not a secret, see the header
          POSTGRES_DB: app_ci
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U ci -d app_ci"
          --health-interval 5s
          --health-timeout 5s
          --health-retries 12
    # One database for every step: the migration step and the tests can never point at different ones.
    env:
      DATABASE_URL: postgres://ci:ci_throwaway_pw@localhost:5432/app_ci
      TEST_DATABASE_URL: postgres://ci:ci_throwaway_pw@localhost:5432/app_ci
      # The runtime role the API uses (not the owner, subject to row-level security). Throwaway too.
      APP_DATABASE_URL: postgres://zenith_app:app_throwaway_pw@localhost:5432/app_ci
      TEST_APP_DATABASE_URL: postgres://zenith_app:app_throwaway_pw@localhost:5432/app_ci
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version-file: .nvmrc
          cache: yarn
      - run: yarn install --immutable
      # A separate, visible step, exactly as in a deploy. If it fails, the job stops here.
      - name: Apply migrations
        run: yarn db:migrate
      # Migrations create zenith_app without a password; a deploy gives it one from its secret store.
      - name: Let the runtime role log in
        run: yarn db:app-role
      - name: Integration tests
        run: yarn test:integration
      - name: Postgres server log (on failure)
        if: ${{ failure() }}
        run: docker logs --tail 200 "${{ job.services.postgres.id }}"
```

<!-- ci-excerpt:end -->

| Before (shown or implied by the log)         | After                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| The credential was refused                   | Throwaway credentials next to the service container, no secrets                                 |
| The steps used different connection settings | One job-level `env` block: the migrate step and the tests get the same URL                      |
| The run went on after a failed step          | No `continue-on-error` or `always()`; `shell: bash` adds `-o pipefail` to the default `bash -e` |
| The type check came last                     | It is the first check, and both database jobs have `needs: static`                              |

## How this was verified

Reproduced on throwaway databases on the compose Postgres (the same `postgres:17-alpine` image as CI):
`28P01` for both credential failures, with the missing role named in the server log, and `42P07` at 0007
after a hand-made `cancellation_offers`. The CI run on `4ca4ae3` shows `-e -o pipefail` on the
integration job's `run` steps. Every run up to `4ca4ae3` passed (ten pushes, no pull request), so the
stop after a failed step rests on GitHub's default, not on an observed failure.
