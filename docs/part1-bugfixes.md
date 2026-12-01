# Part 1 — the orders endpoint: bugs and fixes

The module from the brief is kept verbatim in history, in the commit right before the fix. The
commands below show, in order: the commits that touched the route (newest first: the withTenant move,
the fix, the original), the original module, what the fix changed in the route, and every file the fix
touched.

```bash
git log --oneline -- apps/api/src/routes/orders.ts
git show 6b96535:apps/api/src/routes/orders.ts
git diff 6b96535 f48d2fd -- apps/api/src/routes/orders.ts
git show --stat f48d2fd
```

## The original

<!-- prettier-ignore -->
```ts
// GET /v1/orders?status=paid — list the CURRENT merchant's orders
router.get("/orders", async (req, res) => {
  const status = req.query.status as string;
  const rows = pool.query(
    "SELECT id, total_cents, status FROM orders WHERE status = '" + status + "'"
  );
  res.json({ orders: rows });
});
// Context: auth middleware sets req.auth = { merchantId: string }.
```

## Summary

Issues 1–3 are the three the brief announces; 4–10 were found on top. "Latent" means hidden behind
issue 1: it appears as soon as someone adds only the missing `await`. On the original module, against a
throwaway database, the impacts of issues 1–5 and the missing-status case of 6 were reproduced (the
repeated-status SQL is derived from the code). Issues 7–9 show in responses only once the missing
`await` is added, and 10 is hardening: for those, the tests pin the fixed behaviour.

| #   | Issue                                 | Class                                          | What it caused                                                                                                                                      | Fix                                                               | Test |
| --- | ------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---- |
| 1   | query not awaited, raw driver result  | broken endpoint (brief)                        | every call answered `{"orders":{}}` — a pending Promise serialised as JSON                                                                          | `await`, map rows to a DTO                                        | #1   |
| 2   | no `merchant_id` predicate            | tenant isolation (brief) · CWE-639 · OWASP A01 | the same SQL returned the paid orders of both seeded merchants (101 + 40)                                                                           | `WHERE merchant_id = $1`, merchant only from the verified token   | #2   |
| 3   | SQL built by string concatenation     | SQL injection (brief) · CWE-89 · OWASP A05     | `' OR '1'='1` → all 300 orders of all merchants; `x'; DROP TABLE orders; --` dropped the table; a stacked `UPDATE` changed another merchant's order | strict input validation + `$n` parameters                         | #3   |
| 4   | rejected promise never handled        | availability · CWE-248 · OWASP A10             | `?status='` → SQL syntax error → unhandled rejection → the process exited: the API went down for every merchant                                     | awaited; Express 5 forwards the error to the problem+json handler | #4   |
| 5   | no role check                         | authorization · CWE-285 · OWASP A01            | a subscriber's token listed the merchant's orders (200)                                                                                             | `requireMerchant`: 403 for other roles, 401 without a token       | #5   |
| 6   | `as string`, no validation            | input validation · CWE-20                      | no status → `WHERE status = 'undefined'` (always empty); a repeated status → `'paid,pending'`                                                       | strict query schema → 400; no status means every status           | #6   |
| 7   | no `ORDER BY`, no `LIMIT`             | correctness, resource use · CWE-770            | undefined order; a merchant's whole history serialised on the shared event loop                                                                     | newest first, `limit` 1–100 (default 50), keyset cursor           | #7   |
| 8   | bigint money as a string (latent)     | correctness · CWE-681                          | `"total_cents": "1999"`, so a client's `a + b` concatenates                                                                                         | int8 parsed to a safe integer, per pool                           | #8   |
| 9   | raw driver result serialised (latent) | information exposure · CWE-200                 | `command`, `rowCount` and `fields` (with table OIDs) in the response                                                                                | return exactly `{ orders, next_cursor }`                          | #9   |
| 10  | tenant data cacheable                 | hardening · CWE-525                            | no `Cache-Control` on tenant data                                                                                                                   | `no-store` on every `/v1` response (platform default)             | #10  |

## The fixes

**1, 9 — await and a DTO.** `pool.query()` returns a Promise; without `await` the handler serialised the
Promise (`{}`). Even awaited, the driver's result object carries metadata (`fields`, `rowCount`,
`command`), so the route maps rows to `{ id, total_cents, status }` and returns `{ orders, next_cursor }`.

**2 — tenant scope from the token only.** The merchant comes from the verified JWT (`req.auth`), never
from the URL or the body; the query string rejects unknown keys, so even `?merchant_id=` is a 400. Since
the tenant-isolation commit this is also structural: row-level security in Postgres, so a query that
forgets the predicate still returns only the current merchant's rows, and nothing when no tenant is set
(last section).

**3 — parameterised SQL.** One static statement; every value travels as a `$n` parameter and can never
become SQL. Why the injection could even drop a table: without parameters node-postgres uses the
_simple_ query protocol, in which Postgres runs several `;`-separated statements. With parameters it uses
the _extended_ protocol: one statement, values sent separately. Validation (issue 6) is a second line of
defence, not the fix.

**4 — errors are handled, the process survives.** The un-awaited query rejected after the response was
sent, nobody handled it, and Node terminates on an unhandled rejection: one request took the API down for
every tenant. Awaited, the error reaches the problem+json handler: a 500 with a request id and no
internals (the details are in the log).

**5 — only merchants list orders.** `requireMerchant(req)` returns the merchant principal or answers 401
(no token) / 403 (another role).

**6 — strict input.** `status` must be one of `pending | paid | failed | refunded` (a repeated or empty
value is a 400), `limit` is an integer 1–100, the cursor must be well-formed (it is opaque, not signed:
a forged one can only move within the caller's own orders), and unknown keys are rejected. Without
`status` the endpoint lists every status.

**7 — ordered, bounded, paginated.** `ORDER BY created_at DESC, id DESC` (the id breaks ties) and keyset
pagination: the next page is "rows after the last one I saw", which costs the same on page 1 and page
1000 and does not skip or repeat rows when new orders arrive. The cursor keeps the timestamp with
microseconds as formatted by Postgres; a JS `Date` would cut it to milliseconds and skip rows created in
the same millisecond (covered by test #7).

**8 — money as a number.** Postgres `bigint` arrives from node-postgres as a string, because a JS number
cannot hold every int8 value. The pool parses int8 to a number and throws `RangeError` beyond
`Number.MAX_SAFE_INTEGER` instead of silently rounding.

**10 — no caching.** Every `/v1` response carries `Cache-Control: no-store`.

## How the fixes are proven

- **Reproduced on the original** (throwaway database): the outcomes of issues 1–5 and the missing-status
  case of 6 in the table above, including the dropped table.
- **One regression test per issue**: `apps/api/tests/orders.int.test.ts`, against a real Postgres. Run
  against the original module, **20 of 21 tests fail**; the one that passes is #10, because `no-store` is a
  platform default set outside the module. Several fail for one shared reason, the `{"orders":{}}` of
  issue 1, which is why the mutation check below matters.
- **Mutation check** (on the fix commit, before row-level security existed): putting a single bug back
  into the fixed code makes its own test fail — removing the `merchant_id` predicate (#2) or the role
  check (#5), sorting by `total_cents` instead of date (#7), or removing the int8 parser (#8).

## From discipline to structure

The fixes above scope every query in this module, but on their own nothing stops the next query in the
codebase from forgetting `merchant_id` (issue 2) or building SQL from strings (issue 3). The
tenant-isolation commit makes both structural:

1. **Postgres enforces the tenant.** The API connects as `zenith_app`: not the table owner, no
   superuser, no `BYPASSRLS`. Row-level security is enabled and forced on every tenant table and shows
   only the rows of the merchant set for the current transaction. With no tenant set, a query sees no
   rows, an insert fails and an update changes nothing. See `db/migrations/0002_tenant_isolation.sql` and
   `apps/api/tests/tenancy.int.test.ts`.
2. **One way to reach the database.** `db.withTenant(principal, fn)` opens a transaction and sets the
   tenant from the verified token with `set_config(..., true)`. The value lasts for that transaction
   only, so a pooled connection never carries one merchant's tenant into the next request. It then runs
   `fn` and commits or rolls back. The pool is not exported. See `apps/api/src/db/index.ts`,
   `apps/api/tests/with-tenant.int.test.ts` and `apps/api/tests/unit/db-public-api.test.ts`.
3. **Lint.** ESLint rejects a `query()` call whose SQL is a template literal with values or a string
   concatenation, and any import of `pg` in the API outside `src/db`. It only sees SQL built inside the
   call, so it is a tripwire for the Part 1 pattern, not a proof.

The explicit `merchant_id = $1` stays in the query: it keeps the plan on the tenant index, while RLS
still protects a query that forgets it.

**Indexes (technical question Q3).** Keyset pagination (issue 7) is only as cheap as the index behind
it. Migrations 0003–0005 add `(merchant_id, status, created_at DESC, id DESC)` and
`(merchant_id, created_at DESC, id DESC)` with `CREATE INDEX CONCURRENTLY`, then drop the redundant
`(merchant_id)` index. The measurement used 1,000,000 orders, 500,000 of them for one merchant. Before,
every page took a full table scan and a sort: 42–87 ms and about 12,400 buffers. After, the first page
and a page one year deep both take an index scan that stops after 51 rows: 0.1–0.2 ms and 54–55
buffers. The plans and how to reproduce them are in [db/perf/](../db/perf/README.md).
