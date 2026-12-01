# Multi-tenant commerce — orders fix and cancellation-save flow

A slice of a multi-tenant commerce platform where every merchant is a tenant on shared tables:
a fixed, tenant-scoped orders endpoint and a subscription cancellation-save flow (live
expand/contract migration, tenant-scoped idempotent API, accessible React flow).

## Requirements

- Node.js 26 (see `.nvmrc`)
- Yarn — any installed version works: the repository pins Yarn 4.19 in `.yarn/releases`
- Docker, for the local Postgres 17

## Quick start

```bash
yarn install
yarn setup
yarn dev
```

`yarn setup` creates `.env` from the template, starts Postgres 17 in Docker, migrates and seeds the dev
database and migrates the test database; running it again resets the dev database. `yarn dev` starts
the API on http://localhost:3000. Then, in a second terminal:

```bash
yarn dev:web
```

The web app runs on http://localhost:5173, signed in as the demo subscriber Alice: see
[Try it in the browser](#try-it-in-the-browser). `yarn db:reset` puts the demo data back, for example
after Alice has accepted an offer. If port 5173 is taken, `yarn dev:web --port 5174` runs the app on
another port.

Try the API. The readiness check answers `{"status":"ready"}`, and `/dev/personas` lists the seeded
demo subscribers of the mock login:

```bash
curl -s localhost:3000/readyz
curl -s localhost:3000/dev/personas
```

Part 1: the Acme merchant's paid orders, newest first, then a request without a token (`401`):

```bash
MERCHANT=$(yarn token --role merchant --merchant a0000000-0000-4000-8000-000000000001)
curl -s -H "Authorization: Bearer $MERCHANT" "localhost:3000/v1/orders?status=paid&limit=3"
curl -s "localhost:3000/v1/orders"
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
  the current transaction. With nothing set, queries see no rows, inserts fail and updates change
  nothing.
- `db.withTenant(principal, fn)` is the API's only way to query data: one transaction, tenant from the
  verified token, set for that transaction only. (The readiness check runs a fixed `SELECT 1`.)
- ESLint rejects a `query()` call with SQL built inline from strings, and any `pg` import in
  `apps/api/src` outside `src/db`.

Details: [docs/part1-bugfixes.md](docs/part1-bugfixes.md#from-discipline-to-structure). The order list
indexes (technical question Q3), measured on 1,000,000 orders: [db/perf/](db/perf/README.md).

## Tests

```bash
yarn typecheck && yarn lint && yarn test
yarn db:test:prepare && yarn test:integration
yarn playwright install chromium
yarn test:e2e
```

1. Static checks and unit tests, no database.
2. Migrates the test database, then runs the integration tests.
3. Once: the browser for the e2e test.
4. The Playwright test. It builds and starts the API and the web app itself; locally it reuses an API
   already running on port 3000.

Integration tests never migrate their database themselves: migrating is a separate step, as in a
deploy, and a schema smoke test fails with the fix in its message when that step was skipped. The e2e
test runs against the seeded dev database and creates its own subscriber on every run (a dev-only
fixture endpoint), so it can be repeated without a reset.

## Part 2 — the cancellation-save flow

A subscriber who starts a cancellation is offered a pause, a smaller plan or a discount before
confirming. The schema change ships as a live expand/contract migration; the ordered steps are in
[docs/part2-migrations.md](docs/part2-migrations.md).

### API

Every route needs a subscriber token. The merchant and the subscriber come only from it; an id in the
path is a lookup inside that scope, and a foreign, unknown or malformed id is the same `404`.

| Route                                      | What it does                                                                                  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `GET /v1/subscriptions/current`            | The subscription: plan, next charge, active discount, pause                                   |
| `POST /v1/subscriptions/:id/cancellations` | Starts a cancellation: `201` with the eligible offers, or `200` with the attempt already open |
| `GET /v1/cancellations/:id`                | The attempt and the subscription                                                              |
| `GET /v1/cancellations/:id/offers`         | The eligible offers while the attempt is open, as computed when it started                    |
| `POST /v1/cancellations/:id/accept`        | Accepts one of those offers: `{ "offer_id": … }`; needs an `Idempotency-Key`                  |
| `POST /v1/cancellations/:id/confirm`       | Confirms the cancellation: `{ "reason_code"?, "reason_text"? }`; needs an `Idempotency-Key`   |

- **The offers are a snapshot.** Eligibility (status, tenure, plan rank, redemption limit, a running
  discount) and the previews (next charge, end of the discount, resume date, target plan) are computed
  on the server when the attempt starts and stored with it. Accept takes only an offer from that
  snapshot, with its terms. Under a row lock, on fresh data, it re-checks the money rules and that the
  preview shown still holds (same plan, price, interval and period end); otherwise it answers
  `409 offer-no-longer-eligible`.
- **Idempotency.** The client sends one `Idempotency-Key` (a UUID) per user action and reuses it on
  every retry. The key, a fingerprint of the request and the 2xx response are stored in the same
  transaction as the effect: a retry gets the same response byte for byte with
  `Idempotent-Replayed: true`, the same key with another request is a `422`. Commands of one
  subscriber run one at a time; a duplicate that cannot get its turn within 2 s gets
  `409 request-in-progress` with `Retry-After`. Whatever the keys, the database allows one discount per
  attempt.
- **Errors** are RFC 9457 problems with a stable `code`: `invalid-state-transition` (409, with
  `current_status`), `attempt-expired` (409), `offer-not-presented` (422), `offer-no-longer-eligible`
  (409, with `reason`), `subscription-not-cancellable` (409), `idempotency-key-required` and
  `idempotency-key-invalid` (400), `idempotency-key-reused` (422), `unsupported-media-type` (415, a body
  that is not JSON).
- An open attempt expires after 24 hours; the next start replaces it. A start also replaces an open
  attempt whose offers no longer hold (the plan, the price or the status changed since it started), so
  an offer refused with `409` is never offered again unchanged.
- A downgrade's preview is the charge the server will take: a discount still running carries over to
  the smaller plan.

The business rules are pure functions with table tests (`apps/api/src/domain/cancellation`), and the
flow runs end to end against Postgres as the runtime role in `apps/api/tests/cancellation.int.test.ts`,
including ten parallel requests with one key and with different keys.

### Web app

React 19 + MUI 9 on Vite (`apps/web`). The subscriber sees their plan, starts a cancellation, gets the
offers, and either accepts one or confirms with an optional reason.

- **One state machine.** The flow is a pure reducer over one union of ten states
  ([machine.ts](apps/web/src/features/cancellation/machine.ts)), not a set of flags. Every request is a
  state of its own, and only the answer to that request (same request id) moves the flow on, so a
  late answer or a double click changes nothing. A unit test runs every event through every state.
- **Optimistic accept, rolled back on failure.** While an offer is being accepted, the summary already
  shows its effect, built only from the server's preview (no money maths in the browser) and marked
  `aria-busy`. The server's last answer is never edited, so on failure the flow returns to the offers
  with exactly that state. "Try again" re-sends the same request with the same `Idempotency-Key`: if
  the first one did commit, the API replays its answer. A cancellation is never shown before the
  server confirms it, and leaving the flow ("Keep my subscription") re-reads the server, so a request
  whose outcome is unknown never leaves a stale picture behind.
- **Errors are values.** The API client never throws and checks every response against the shared
  contract (fields it does not know yet are tolerated). A lost or busy request is retried as is; a
  conflict or an unreadable answer re-reads the server; anything else is final.
- **Accessibility.** The focus moves to each new screen's heading and never drops to the page: when the
  control in use goes away (a request disables it, Keep, Dismiss), it moves to the heading on screen,
  and after a failed accept that can be retried, back to the offer's button. One live region reads
  progress out, errors are alerts, and the stepper marks the current step. Each offer button names its
  action and has its terms as its description. Everything works with the keyboard alone, motion
  follows the OS setting, and axe finds no WCAG 2.2 A/AA violation.
- **Core Web Vital: INP**, measured with `web-vitals` (open the page with `?vitals-debug`: each reading
  goes to the console). The e2e test prints it on every run.
- **Bundle.** The steps of the flow are a separate chunk, prefetched 1 s after the summary loads or when
  the pointer or the focus reaches "Cancel subscription"; `web-vitals` loads only with the debug flag;
  MUI is imported per component; system fonts, no web fonts ([PERF.md](PERF.md)).

#### Try it in the browser

The dev server signs in as Alice. To act as another seeded subscriber, run this in the browser console
of the app's tab, with `bob`, `frank`, `xavier`, or `alice` to come back:

```js
const { token } = await (
  await fetch("/dev/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ persona: "bob" }),
  })
).json();
sessionStorage.setItem("zenith.session", token);
location.reload();
```

For a brand-new subscriber like Alice, so a scenario can be repeated without `yarn db:reset`, run this
instead:

```js
const { token } = await (await fetch("/dev/fixtures/subscriber", { method: "POST" })).json();
sessionStorage.setItem("zenith.session", token);
location.reload();
```

| Subscriber | What a cancellation offers                                                 |
| ---------- | -------------------------------------------------------------------------- |
| Alice      | Pro, a customer for 400 days: 20% off ($16.00), a pause, Basic ($9.00)     |
| Bob        | Basic: 20% off and a pause; there is no smaller plan                       |
| Frank      | Pro, a customer for 10 days: a pause and Basic; no discount before 30 days |
| Xavier     | Another merchant (Globex): its own offers, in euros                        |

- **Accept an offer.** The summary shows its effect at once, marked "Applying...", then "You're all
  set"; after a reload the summary still shows it. With DevTools → Network → 3G the optimistic step is
  easy to see.
- **A failure rolls back.** With the offers on screen, stop the API (`Ctrl+C` in the `yarn dev`
  terminal) and accept one: the summary returns to the server's last answer and an alert offers "Try
  again". Start the API again (`yarn dev`) and retry: the request carries the same `Idempotency-Key`.
- **Two tabs.** Duplicate the tab and press "Cancel subscription" in both (the second start returns the
  same attempt), then accept a different offer in each: the second gets a `409`, rolls back and offers
  "Refresh".
- **Cancel.** "No thanks, continue to cancel", a reason, "Confirm cancellation": nothing shows as
  canceled before the server confirms it.
- **Keyboard and screen reader.** The focus moves to each new screen's heading, and VoiceOver reads
  each offer's terms with its button.

## Key decisions

| Decision                                                                                                                                                                   | Why                                                                                                                                                                                                                  | Trade-off                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tenant isolation in the database.** Row-level security on every tenant table, a runtime role that cannot bypass it, and `db.withTenant()` as the only way to query.      | A forgotten `WHERE merchant_id` (the Part 1 leak) no longer leaks: with no tenant set a query sees no rows, and the pool is private to `src/db`.                                                                     | Every request is a transaction with `set_config`. RLS does not stop SQL injection that calls `set_config`, and a superuser bypasses it, so constant SQL and the runtime role still matter ([SECURITY.md](SECURITY.md)).   |
| **Raw `pg` with constant, parameterised SQL**, no ORM.                                                                                                                     | Full control of what Postgres runs: keyset pagination on the measured indexes, `FOR NO KEY UPDATE` row locks, advisory locks, predicates that work with RLS. ESLint rejects SQL built from strings inside `query()`. | More SQL by hand; row types are declared, not checked at runtime; the lint rule only sees SQL built inside the call.                                                                                                      |
| **A live expand/contract migration** with a capture trigger and a parity gate, on a small forward-only runner.                                                             | `subscriptions` is in use: no downtime, and every v1 cancellation is checked: `yarn db:parity` before the contract, and the gate inside 0011 refuses to drop the column while one is missing.                        | Four releases instead of one, and a trigger and a backfill to operate. A 200-line runner instead of Flyway or Atlas; in a team I would use one of them, or pgroll ([docs/part2-migrations.md](docs/part2-migrations.md)). |
| **Idempotency keys in Postgres**, written in the same transaction as the effect, behind a per-subscriber advisory lock, with `UNIQUE (source_attempt_id)` as the backstop. | A retry can never apply a discount twice or get a different answer, and a failed request leaves no key behind.                                                                                                       | Every accept and confirm writes a key row and serialises the subscriber's commands; keys are not purged yet (no job runner).                                                                                              |
| **Offers are a snapshot**, re-checked under a lock at accept.                                                                                                              | The subscriber gets exactly the terms they saw, and nothing that became wrong in between (plan, price, status) is applied.                                                                                           | A stale offer is refused with `409` and the page re-reads; a new start works the offers out again.                                                                                                                        |
| **One state machine for the web flow**, with the optimistic accept built from the server's preview.                                                                        | Impossible combinations of loading and error flags cannot be represented; rollback means "stop showing the projection", and the browser does no money maths.                                                         | More modelling up front than `useState` flags; confirm is deliberately not optimistic.                                                                                                                                    |
| **CI: a static gate first**, the database jobs after it, throwaway credentials written in the workflow.                                                                    | The cheap deterministic check (typecheck first) runs before anything needs a database, and pull requests from forks get a working database without secrets.                                                          | The database jobs wait for the static job; the CI database must never hold real data ([docs/part3-ci-debug.md](docs/part3-ci-debug.md)).                                                                                  |

## Documents

- [docs/part1-bugfixes.md](docs/part1-bugfixes.md): Part 1, every bug with its impact, fix and regression
  test.
- [docs/part2-migrations.md](docs/part2-migrations.md): Part 2, the live migration's ordered steps, locks,
  rollback and repairs.
- [docs/part3-ci-debug.md](docs/part3-ci-debug.md): Part 3, the failed pipeline's two root causes and the
  corrected workflow.
- [SECURITY.md](SECURITY.md) and [PERF.md](PERF.md): Part 5.
- [docs/part6-data-and-rollback.md](docs/part6-data-and-rollback.md) and [ON-CALL.md](ON-CALL.md): Part 6.
- [VERIFICATION.md](VERIFICATION.md): the part built most with an AI agent (the database and data-access
  layer), what the agent produced, what I rejected or rewrote, and how it was proven before each commit.
- [docs/technical-questions.md](docs/technical-questions.md): answers to Q3, Q5 and Q6.

## Scripts

| Script                      | What it does                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------- |
| `yarn setup`                | First local run: `.env`, Postgres, dev database migrated and seeded, test DB                        |
| `yarn dev`                  | API in watch mode                                                                                   |
| `yarn dev:web`              | Web app on http://localhost:5173, signed in as the demo subscriber Alice                            |
| `yarn build`                | Builds every workspace (the API into one ESM bundle, the web app with Vite)                         |
| `yarn typecheck`            | `tsc` in every workspace — the first CI gate                                                        |
| `yarn lint` / `yarn format` | ESLint (type-aware) and Prettier: check / fix                                                       |
| `yarn test`                 | Unit tests (Vitest), no database needed                                                             |
| `yarn test:integration`     | Integration tests on Postgres; API queries run as `zenith_app`                                      |
| `yarn test:e2e`             | Playwright e2e test: builds and starts the API and the web app                                      |
| `yarn db:up` / `db:down`    | Starts / stops the local Postgres container                                                         |
| `yarn db:migrate`           | Applies pending migrations to `DATABASE_URL` (`--to NNNN` stops early)                              |
| `yarn db:app-role`          | Lets `zenith_app` log in with the password from `APP_DATABASE_URL`                                  |
| `yarn db:backfill`          | Copies v1 cancellations into `cancellation_attempts` (resumable); a no-op after the contract (0011) |
| `yarn db:parity`            | Checks that every v1 cancellation is recorded exactly once; a no-op after the contract              |
| `yarn db:seed`              | Replaces all tenant data with the deterministic seed; needs every migration (refuses before 0011)   |
| `yarn db:reset`             | Local only: drop, recreate, migrate, `db:app-role`, seed                                            |
| `yarn db:test:prepare`      | Creates (if needed) and migrates the test database, runs `db:app-role`                              |
| `yarn token`                | Prints a dev token: `--persona alice` or `--role merchant --merchant <uuid>`                        |

## Repository layout

```text
apps/api/          Express 5 API
apps/web/          React + MUI web app (Vite)
e2e/               Playwright end-to-end test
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
  production (the config refuses to start). The web app's dev server signs in as Alice this way; the
  e2e test gets a new subscriber from `POST /dev/fixtures/subscriber`. _Why:_ an identity provider is
  out of scope. _Next:_ Supabase Auth / OIDC issues the tokens; the API verifies them against the
  provider's JWKS.
- **Rate limiting** is not implemented yet. _Why:_ not required by the brief. _Next:_ per-IP and
  per-principal limits backed by a shared store (Redis).
- **Web vitals in the lab only.** INP is measured in the browser and read with `?vitals-debug`; no
  reading is sent from real users. _Why:_ no analytics backend in scope. _Next:_ send each reading with
  `sendBeacon` to an analytics endpoint and watch the 75th percentile.
- **No hosted deployment or database**, so no backups, alerting or deploy pipeline run. _Why:_ confirmed
  as optional by the reviewers. _Next:_ a staging deploy with a hosted Supabase project, point-in-time
  recovery and nightly dumps ([Part 6](docs/part6-data-and-rollback.md)), alerts on the 5xx rate
  ([ON-CALL.md](ON-CALL.md)).
- **Billing.** Accepting an offer changes only our database: the discount is recorded, the plan or the
  pause changes; nothing is charged and a downgrade is not prorated. _Why:_ no payment provider in
  scope. _Next:_ an outbox row in the same transaction, sent to the provider with its own idempotency
  key; provider webhooks deduplicated by event id; proration from the provider.
- **No background jobs.** A pause does not resume by itself, an open attempt expires only when the next
  start sees it, and stored idempotency keys are not purged. _Why:_ no job runner in scope. _Next:_
  scheduled jobs for resuming pauses and for deleting keys past `expires_at`.
- **v1 is simulated.** The pre-feature app does not exist: its writes are simulated in the
  live-migration test, which runs every step through the contract (0011), and its cancellations are in the seed
  as the backfill would leave them. _Next:_ the same run against a snapshot of the production schema
  with v1 deployed to staging.
