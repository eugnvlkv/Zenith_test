# Security

Part 5: how this repository guards new code against the Part 1 class of bugs, keeps tenants apart,
authenticates and authorizes requests, and handles secrets. Most controls name their code and, where one
exists, the test or command that checks it. Gaps are listed [at the end](#not-done).

## The Part 1 bug class across the app

Fixing one route ([docs/part1-bugfixes.md](docs/part1-bugfixes.md)) does not fix the next one. Shared
layers cover several of the ten issues for every request or query: the tenant through `withTenant()` and
RLS (issue 2, [below](#tenant-scoping-is-a-layer-not-a-convention)), `Tx.query` returning rows only and
the pool's `bigint` parser (issues 8 and 9, and the raw result of issue 1), the problem+json handler,
which Express 5 also hands a rejected promise (issue 4), and `no-store` on `/v1` (issue 10). Awaiting
each query (issues 1 and 4), input schemas, role guards, list limits and DTO mapping are still each
route's job.

- **Parameters only (issue 3).** Every statement in [repositories/](apps/api/src/repositories/) is
  constant SQL with values as `$n` parameters. Where Postgres takes no bind parameters (a database name,
  a role's password), the tooling has Postgres quote the value with `format('%I')` or `format('%L')`
  ([admin.ts](packages/db/src/admin.ts), [app-role.ts](packages/db/src/app-role.ts)).
- **Strict input (issue 6).** zod checks the environment, token claims, the orders query string
  (`?merchant_id=` is a `400`), cursors, bodies, `Idempotency-Key` and the offer snapshot read back from
  `jsonb`; path ids must be UUIDs.
- **Lint** ([eslint.config.js](eslint.config.js)) rejects SQL built with `${}` or `+` inside a
  `.query(…)` call, and an import of `pg` or the owner tooling into `apps/api/src` outside `src/db`. It
  misses SQL built in a variable first and a dynamic `import("pg")`. `no-floating-promises` catches a
  bare un-awaited query, but not the Part 1 shape, one assigned to a variable. Lint is a tripwire, not a
  proof ([VERIFICATION.md](VERIFICATION.md#what-is-not-proven)).

[orders.int.test.ts](apps/api/tests/orders.int.test.ts) has a regression test per issue. At the fix
commit, before RLS existed, 20 of its 21 tests failed against the original module, and four bugs put
back one at a time each failed their own test ([VERIFICATION.md](VERIFICATION.md#part-1-fix)).

## Tenant scoping is a layer, not a convention

A handler cannot forget the tenant, because it never supplies it:

1. **Scope only from the verified token.** Only [authenticate.ts](apps/api/src/auth/authenticate.ts)
   sets `req.auth`. Its ids are branded types, so a string from a URL or a body cannot be passed as a
   tenant ([principal.ts](apps/api/src/auth/principal.ts)); a path id is a lookup inside that scope.
2. **One data path.** `db.withTenant(principal, fn)` ([db/index.ts](apps/api/src/db/index.ts)) runs `fn`
   in a transaction that first sets `app.merchant_id` and `app.subscriber_id` with
   `set_config(…, true)`, so the setting ends with the transaction. The pool is not exported
   ([db-public-api.test.ts](apps/api/tests/unit/db-public-api.test.ts)); only the readiness check's
   fixed `SELECT 1` runs outside `withTenant`.
3. **RLS enabled and forced** on all nine tenant tables ([0002](db/migrations/0002_tenant_isolation.sql),
   [0007](db/migrations/0007_cancellation_tables.sql)), with 14 policies for `zenith_app`. With no
   tenant set, a query sees no rows, an insert fails (`42501`) and an update changes no row. Staff see
   their merchant; a subscriber sees the catalog and only their own rows, no orders.
4. **The runtime role `zenith_app`**: not a superuser, no `BYPASSRLS`, owns no table, cannot create in
   `public`; `INSERT` and `UPDATE` only where the API writes, `DELETE` nowhere. Migration 0002 and
   `yarn db:app-role` refuse a role that bypasses RLS.
5. **Composite foreign keys** on `(merchant_id, …)`: no row can point at another merchant's row
   ([0001](db/migrations/0001_baseline.sql), [0007](db/migrations/0007_cancellation_tables.sql)).
6. **One `404` outside the scope.** Another merchant's, another subscriber's, an unknown or a malformed
   id gets the same `404` on every cancellation route, and nothing changes
   ([cancellation.int.test.ts](apps/api/tests/cancellation.int.test.ts)).
7. **An explicit `merchant_id = $1` anyway**, for the tenant indexes and as a second check
   ([repositories/](apps/api/src/repositories/)).

[tenancy.int.test.ts](apps/api/tests/tenancy.int.test.ts) checks RLS, the end of the setting at
`COMMIT`, the role and a composite key in Postgres, and fails if a table with a `merchant_id` lacks
forced RLS. [with-tenant.int.test.ts](apps/api/tests/with-tenant.int.test.ts) interleaves tenants on
one connection. **Limits** ([VERIFICATION.md](VERIFICATION.md#what-is-not-proven)): injected SQL could
call `set_config` and switch tenants, and no test exercises `FORCE`, because the table owner is a
superuser locally and in CI.

## Authentication and authorization

Every `/v1` request needs a bearer JWT, checked before the body is parsed
([app.ts](apps/api/src/app.ts)), and acts as one principal: a merchant's staff member or one of its
subscribers.

**Tokens** ([authenticate.ts](apps/api/src/auth/authenticate.ts)). jose pins `HS256`, checks issuer,
audience and expiry, refuses a token issued over an hour ago and requires the claims; zod then checks
them. Every bad token gets the same `401`, and jose's reason goes to the debug log only
([auth.test.ts](apps/api/tests/unit/auth.test.ts) rejects ten, among them `HS512` and `alg: none`). The
token travels in a header and the API sets no cookies, so there is no CSRF.

**Roles.** `requireMerchant` and `requireSubscriber` ([guards.ts](apps/api/src/auth/guards.ts)) answer
`401` without a principal and `403` for the other kind:

| Route                                                                     | Principal  | Scope                                   |
| ------------------------------------------------------------------------- | ---------- | --------------------------------------- |
| `GET /healthz`, `GET /readyz`                                             | none       | no data                                 |
| `GET /v1/orders`                                                          | merchant   | its own orders                          |
| `GET /v1/subscriptions/current`                                           | subscriber | their own subscription                  |
| `POST /v1/subscriptions/:id/cancellations`                                | subscriber | `:id` is theirs, otherwise `404`        |
| `GET /v1/cancellations/:id`, `GET …/:id/offers`                           | subscriber | `:id` is their attempt, otherwise `404` |
| `POST /v1/cancellations/:id/accept`, `POST …/:id/confirm`                 | subscriber | the same, plus an `Idempotency-Key`     |
| `GET /dev/personas`, `POST /dev/session`, `POST /dev/fixtures/subscriber` | none       | dev and test only                       |

**Dev tokens.** `POST /dev/session` signs a one-hour token for a seeded persona (a tenant id in the
body is a `400`). Production refuses `/dev` in the config, in `app.ts` and in the dev router
([dev-routes.test.ts](apps/api/tests/unit/dev-routes.test.ts)). After
`yarn workspace @zenith/web build`, `grep -rl /dev/session apps/web/dist` prints nothing.

## Secrets

- **Nothing secret is in Git.** `.env` is ignored and was never committed
  (`git log --all --oneline -- .env` prints nothing). The tracked credentials are deliberate
  non-secrets: local-only values (`.env.example`, [docker-compose.yml](docker-compose.yml)), test-only
  keys and throwaway passwords for CI's one-job Postgres (the header of
  [ci.yml](.github/workflows/ci.yml) says why). The e2e job makes its `JWT_SECRET` with
  `openssl rand -hex 32`.
- **Secret scanning and push protection** are repository settings, which GitHub shows to admins only.
  On 2026-11-30, `gh api 'repos/{owner}/{repo}' --jq .security_and_analysis` showed both enabled.
- **Validated config** ([config.ts](apps/api/src/config.ts)): zod parses the environment once, at
  startup, and an invalid value stops the process with the variable's name, never its value
  ([config.test.ts](apps/api/tests/unit/config.test.ts)). `JWT_SECRET` needs 32 characters or more.
- **Separate credentials.** The owner's `DATABASE_URL` is for the `yarn db:*` tooling; the API's config
  never reads it, only `APP_DATABASE_URL`. `yarn db:app-role` sets the runtime role's password from that
  URL, never a migration ([app-role.ts](packages/db/src/app-role.ts)). Logs redact tokens and cookies
  (A09 below).

## Money-path integrity

Accept and confirm change what a subscriber pays. Accept takes only an offer id from the snapshot stored
when the attempt starts, re-checked on fresh data under row locks. Both need an `Idempotency-Key`, stored
with the response in the effect's transaction, and a subscriber's commands run one at a time. Retries,
duplicates and their tests: [Q6](docs/technical-questions.md#q6--idempotency).

## OWASP Top 10 (2025)

| Category                                   | Controls here                                                                                                                                       | Evidence                                                                                                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 Broken Access Control                  | Scope from the token, `withTenant`, forced RLS, role guards, composite keys, one `404`                                                              | [tenancy.int.test.ts](apps/api/tests/tenancy.int.test.ts), [cancellation.int.test.ts](apps/api/tests/cancellation.int.test.ts)                                                                                |
| A02 Security Misconfiguration              | Startup config check, no `/dev` in production, least privilege, helmet, `no-store`, no CORS headers                                                 | [config.test.ts](apps/api/tests/unit/config.test.ts), [dev-routes.test.ts](apps/api/tests/unit/dev-routes.test.ts)                                                                                            |
| A03 Software Supply Chain Failures         | Exact versions, `--immutable` installs, actions pinned to SHAs; Yarn's defaults run no dependency install scripts and skip versions under a day old | [ci.yml](.github/workflows/ci.yml); `yarn config get enableScripts` prints `false`                                                                                                                            |
| A04 Cryptographic Failures                 | `HS256` pinned; a secret of 32 characters or more, random per e2e run in CI; none in Git                                                            | [auth.test.ts](apps/api/tests/unit/auth.test.ts), [config.ts](apps/api/src/config.ts)                                                                                                                         |
| A05 Injection                              | `$n` parameters, strict input, the lint tripwire, DDL values quoted by Postgres, React escaping                                                     | [orders.int.test.ts](apps/api/tests/orders.int.test.ts) #3                                                                                                                                                    |
| A06 Insecure Design                        | Tenancy in the database; a server-side offer snapshot; idempotency and locks                                                                        | [cancellation.int.test.ts](apps/api/tests/cancellation.int.test.ts)                                                                                                                                           |
| A07 Authentication Failures                | Pinned algorithm, issuer, audience, expiry, one-hour maximum age, required claims                                                                   | [auth.test.ts](apps/api/tests/unit/auth.test.ts)                                                                                                                                                              |
| A08 Software or Data Integrity Failures    | A key replays only its own request; checksummed forward-only migrations; the contract's gate                                                        | [cancellation.int.test.ts](apps/api/tests/cancellation.int.test.ts), [migrate.int.test.ts](packages/db/tests/migrate.int.test.ts), [live-migration.int.test.ts](packages/db/tests/live-migration.int.test.ts) |
| A09 Security Logging and Alerting Failures | A line per request except the health probes, with merchant and role once authenticated; tokens and cookies redacted                                 | [logger.ts](apps/api/src/logger.ts)                                                                                                                                                                           |
| A10 Mishandling of Exceptional Conditions  | RFC 9457 problems (a generic `500`), retryable `409`/`503`, timeouts, rollback on any error, RLS fails closed, crash-only                           | [errors.test.ts](apps/api/tests/unit/errors.test.ts), [with-tenant.int.test.ts](apps/api/tests/with-tenant.int.test.ts)                                                                                       |

## Not done

- **Rate limiting** (A06, A07): none ([README](README.md#honest-mocks)). Next: per-IP limits before
  authentication and per-principal limits on accept and confirm.
- **Dependency audit** (A03): no `yarn npm audit` in CI, no Dependabot updates, no SBOM.
- **An identity provider** (A04, A07): the `HS256` secret can sign as well as verify, nothing revokes a
  token before its hour is up, and page scripts can read it in `sessionStorage`. Next: provider tokens
  checked against its JWKS and an HttpOnly cookie ([Q5](docs/technical-questions.md#q5--auth--tenancy)).
- **A startup check of the runtime role** (A01): pointed at a superuser, the API would skip RLS.
- **Hosting** (A02, A04): nothing is deployed, so there is no CSP for the web app's HTML, no TLS to the
  database and no secret manager or rotation.
- **Alerting** (A09): nothing alerts on the logs yet. Next: alerts on the `5xx` rate, on spikes of `401`
  (a rejected token names no tenant) and of `404` per tenant, and on `42501` errors.
