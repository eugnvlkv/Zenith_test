# Technical questions

Answers to three of the six optional questions: Q3, Q5 and Q6. Each answer links to the code, tests
or measurements behind it.

## Q3 — Indexing

_The tenant-scoped orders query (`WHERE merchant_id = ? AND status = ?`) slows down as orders grow. What
index do you add, why that column order, and how do you confirm the planner actually uses it?_

**Short answer.** It slows down because the only tenant index was `(merchant_id)`: for a large merchant
Postgres scanned the whole table and sorted it to return one page. Add
`(merchant_id, status, created_at DESC, id DESC)` with `CREATE INDEX CONCURRENTLY`
([0003](../db/migrations/0003_orders_merchant_status_created_idx.sql)). The endpoint also sorts newest
first and pages with a keyset cursor, so the index ends with the sort columns: Postgres jumps to one
merchant's orders in one status, reads them already in page order and stops after one page.
`(merchant_id, created_at DESC, id DESC)` ([0004](../db/migrations/0004_orders_merchant_created_idx.sql))
serves the list without a status filter, and the old `(merchant_id)` index, a prefix of both, is dropped
([0005](../db/migrations/0005_drop_orders_merchant_id_idx.sql)).

**Why this order.**

- Equality columns first, then the `ORDER BY` columns in the same (or fully reversed) direction. Inside
  one `(merchant_id, status)` prefix the entries are already sorted, so there is no Sort node and the
  scan ends at `LIMIT`.
- The cursor condition `(created_at, id) < ($3, $4)` is on those sort columns, so it becomes part of the
  index search: a page a year deep costs the same as the first. `id` makes the order total.
- Either order of the two equality columns serves this query. `merchant_id` first also serves every
  merchant-only lookup (Postgres 17 has no B-tree skip scan), which is why the old index can go.

**How to confirm.** Run `EXPLAIN (ANALYZE, BUFFERS)` on the statement the API sends, as the runtime role
with the tenant set, so the plan includes the RLS policy. Look for
`Index Scan using orders_merchant_status_created_idx`, an `Index Cond` with `merchant_id`, `status` and,
on later pages, the cursor; no Sort node; `rows=51`. On 1,000,000 orders, 500,000 of them for one
merchant ([db/perf](../db/perf/README.md)):

| Request                           | Before (full scan + sort) | After (index scan)  |
| --------------------------------- | ------------------------- | ------------------- |
| first page, `status=paid`         | 65 ms, 12,436 buffers     | 0.19 ms, 55 buffers |
| first page, all statuses          | 87 ms, 12,436             | 0.12 ms, 54         |
| page one year deep, `status=paid` | 42 ms, 12,378             | 0.15 ms, 54         |

In production: `pg_stat_user_indexes.idx_scan` grows for the new index and stays flat for the old one
before it is dropped; `pg_stat_statements` shows time and blocks per call; `auto_explain` logs slow
plans.

**Pitfalls.**

- The 300-row dev seed proves nothing: a full scan is the right plan there.
- `EXPLAIN` as a superuser (here the table owner is one) skips RLS even with `FORCE`; as `zenith_app`
  without a tenant, the scan is never executed.
- node-postgres sends unnamed statements, so each execution is planned with its own values and the
  optional filters fold away. Named or pooler-prepared statements can switch to a generic plan.
- Two indexes (65 MB and 56 MB here) cost every insert, and a status change can no longer be a HOT
  update.

## Q5 — Auth & tenancy

_Session vs JWT for this multi-tenant app, and where tenant scoping must live so it can't be bypassed._

**Short answer.** Either works, as long as the tenant comes from a credential the server verifies, never
from an id the client sends (in the URL, the body or a header of its own). This repo uses short-lived
bearer JWTs, one mechanism for merchant API clients and for the subscriber web app that Part 2 adds: no
session store, and no cookie, so no CSRF. For a single first-party web app, a server-side session in an
HttpOnly cookie is the simpler choice, because it can be revoked at once. Tenant scoping must live below
the handlers: in the only data-access path and in the database.

**Why.**

- JWT: verified on every request without server state, the same for API clients and a browser app. The
  costs: revocation only through a short lifetime or a denylist, and theft through XSS if scripts can
  read the token.
- Session: instant revocation, and scripts cannot read the cookie. The costs: server state and CSRF
  defences.
- Here [jose](../apps/api/src/auth/authenticate.ts) pins HS256 and checks issuer, audience, expiry and a
  1-hour maximum age; a zod schema then checks role, `sub` and `merchant_id` and turns them into a typed
  principal.

**Where scoping lives here.**

1. The merchant comes only from the verified token (`requireMerchant`). Unknown query keys are a 400, so
   even `?merchant_id=` is refused.
2. `db.withTenant(principal, fn)` is the API's only way to query data: one transaction, the tenant set
   with `set_config(…, true)` for that transaction only. The pool is not exported (only the readiness
   check runs a fixed `SELECT 1`), and ESLint forbids importing `pg` elsewhere in `apps/api/src`.
3. Row-level security, enabled and forced on every tenant table. The API runs as `zenith_app`: not the
   owner, no superuser, no `BYPASSRLS`. No tenant set means no rows.
4. Composite foreign keys `(merchant_id, id)` reject a reference to another merchant's row.

Evidence: [auth.test.ts](../apps/api/tests/unit/auth.test.ts),
[tenancy.int.test.ts](../apps/api/tests/tenancy.int.test.ts),
[with-tenant.int.test.ts](../apps/api/tests/with-tenant.int.test.ts),
[orders.int.test.ts](../apps/api/tests/orders.int.test.ts).

**Pitfalls.**

- Scoping in the frontend, in a client-sent tenant header, or by convention ("every handler adds the
  filter"): that is the Part 1 bug.
- RLS keyed on a setting does not stop SQL injection, which could call `set_config`. So SQL stays
  constant and parameterised.
- A plain `SET` survives on a pooled connection into the next tenant's request.
- Limits here: with HS256 the verifying secret can also sign (next: an identity provider's JWKS, with
  the tenant claim set by the server); no revocation besides the 1-hour lifetime; the API does not
  refuse to start as a superuser.

## Q6 — Idempotency

_Make the "charge the discount" path safe under client retries and duplicate webhooks. What key do you
use and where?_

**Short answer.** One key per source of duplicates, each stored in the same database transaction as its
effect, plus a constraint that holds even if every key fails. Client retries: an `Idempotency-Key`
header, one UUID per user action, stored with a fingerprint of the request and the response, scoped to
the merchant and the subscriber. Duplicate webhooks: the provider's event id. Our own retries towards
the provider: a key derived from the attempt, `discount:<attempt_id>`. And `UNIQUE (source_attempt_id)`
on `subscription_discounts`: one discount per cancellation attempt.

**Client retries, as implemented** for accept and confirm, in one transaction:

1. A transaction-level advisory lock for the subscriber: their commands run one at a time. A duplicate
   waits for the first to commit and then replays its response (step 2); one still waiting after 2 s
   (`lock_timeout`) gets `409 request-in-progress` with `Retry-After`.
2. Look up the key. The same fingerprint (method, route, attempt, validated body) returns the stored
   response byte for byte, with `Idempotent-Replayed: true`; another request with the key is a `422`.
3. Otherwise lock the subscription and the attempt, run the state machine, apply the effect and insert
   the key with the 2xx response. An error rolls back the effect and the key together, so a retry runs
   again.

The key lives in Postgres, not in Redis, because it must commit atomically with the effect: with two
stores, a crash between the writes either applies the discount twice or replays a response for an
effect that never happened. A second tab with a new key is a no-op: the attempt accepts once under a
row lock, and the database allows one discount per attempt.

**Webhooks and the provider** (a design: billing is mocked here, there is no provider or webhook
endpoint). The charge never runs inside the database transaction: the effect's transaction writes an
outbox row, and a worker sends it with `discount:<attempt_id>` as the provider's idempotency key. An
incoming webhook is verified, then recorded with `INSERT INTO processed_webhook_events (provider,
event_id) … ON CONFLICT DO NOTHING` in the transaction that applies it; no row inserted means a
duplicate, answered with 200 and nothing else. Handlers set state through allowed transitions instead of
adding to it, so events arriving out of order are safe too.

**Evidence in this repo.**
[services/idempotent.ts](../apps/api/src/services/idempotent.ts) (`runIdempotent`),
[repositories/idempotency.ts](../apps/api/src/repositories/idempotency.ts),
[domain/cancellation/idempotency.ts](../apps/api/src/domain/cancellation/idempotency.ts); tests in
[idempotency.test.ts](../apps/api/tests/unit/cancellation/idempotency.test.ts),
[run-idempotent.test.ts](../apps/api/tests/unit/cancellation/run-idempotent.test.ts) (the protocol
with an in-memory store: a replay runs nothing, a failure stores nothing) and
[cancellation.int.test.ts](../apps/api/tests/cancellation.int.test.ts): a byte-for-byte replay, ten
parallel requests with one key (one effect, nine replays) and with ten keys (still one discount), a
reused key on another request (`422`).

**Pitfalls.**

- A key not scoped to the tenant could replay another customer's response.
- Storing error responses would poison a key after a transient failure; only 2xx responses are stored.
- A new key on every retry defeats the point: the key belongs to the user's action, not to the HTTP
  attempt.
