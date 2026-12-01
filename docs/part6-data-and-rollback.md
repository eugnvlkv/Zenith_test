# Part 6 — backups, restore and a rollback with a NOT NULL column

The brief's database is a hosted Supabase Postgres; this repository has none
([README, Honest mocks](../README.md#honest-mocks)), so the backups are a plan. The numbers come from
throwaway databases on the local Postgres 17.12.

## Backups

| Copy                                                   | How often                                                  | Kept    | Covers                                                             |
| ------------------------------------------------------ | ---------------------------------------------------------- | ------- | ------------------------------------------------------------------ |
| Point-in-time recovery (PITR)                          | continuous                                                 | 14 days | a bad release, migration or `DELETE`: back to the second before it |
| `pg_dump -Fc`, encrypted, outside the platform account | nightly, and before an irreversible migration such as 0011 | 30 days | losing the project or the account                                  |

- **Why these numbers.** PITR outlasts a 7-day bake before a contract; for a bake of one billing cycle
  ([part2](part2-migrations.md#contract)), only the dumps reach back about a month. Kept no longer: deleted data lives on in the copies until they expire. Targets until a
  drill measures them: minutes of data lost with PITR, a day with a dump, an hour to restore.
- **Who dumps.** A superuser or a role with `BYPASSRLS` ([part2's pre-flight query](part2-migrations.md#commands)
  checks it): the tenant tables force row-level security and pg_dump sets `row_security = off`, so any
  other role stops with an error instead of writing a partial copy (the table owner gets
  `query would be affected by row-level security policy`).
- **Drills.** Monthly, restore the latest dump into a scratch database and run step 4 below; quarterly,
  time a PITR restore. A local rehearsal at 0011 took 0.2 s each way, matched all ten row counts and
  printed `no pending migrations`; `zenith_app` then read no orders without a tenant.

## Restore

1. **Stop the damage and pick T**, the last good moment: a deploy, a migration's `applied_at` in
   `schema_migrations`, the first bad request in the logs ([ON-CALL.md](../ON-CALL.md)).
2. **Restore into a new instance**, never over the live one, which keeps the writes made after T and the
   evidence: PITR to T, or the latest dump if the platform or the account is gone.
3. **Roles.** PITR brings them back. A dump has none, though its grants and policies name `zenith_app`
   and its objects belong to `postgres`: create `zenith_app` with the `CREATE ROLE` of
   [0002](../db/migrations/0002_tenant_isolation.sql), add `--no-owner` if the server has no `postgres`
   role, and run `pg_restore --exit-on-error`. After any restore, `yarn db:app-role` with the new
   instance's URLs gives `zenith_app` LOGIN and the password in `APP_DATABASE_URL`
   ([app-role.ts](../packages/db/src/app-role.ts)).
4. **Check before any traffic**, as a role that bypasses row-level security (any other role counts 0
   rows in the tenant tables):
   - `max(version)` in `schema_migrations` is what the serving release expects, and
     `yarn db:migrate --to <that version>` applies nothing and checks every applied file's checksum
     (without `--to`, a newer build would apply what the copy predates);
   - row counts match the source or the last known numbers, `archive.subscriptions_cancel_reason`
     included while it exists;
   - row-level security is enabled and forced on every table in `public` but `schema_migrations` (and
     `backfill_progress`, between 0010 and 0011); `zenith_app` sees no rows without a tenant, and only
     that merchant's with one.
5. **Switch, then recover.** Once an API instance on the copy answers `/readyz` with 200 and
   `GET /v1/orders?limit=1` with a merchant's token returns an order (an empty list means the policies did
   not come back), point `DATABASE_URL` and
   `APP_DATABASE_URL` in the secret store at the copy and restart the API. Recover what came after T from
   the old instance, tenant by tenant. If one merchant alone was damaged, do not switch: copy its rows
   back as the role of step 4, parents first, skipping rows that still exist.

The local rehearsal, run as it is from the repository root: the dev database is dumped, restored into a
scratch database, compared table by table, checked by the migration runner, parity and the runtime role
(it reads no orders without a tenant: `0`), and the last line removes the copy.

```bash
docker compose exec -T postgres pg_dump -U postgres -d zenith -Fc > /tmp/zenith.dump
docker compose exec -T postgres createdb -U postgres zenith_restore
docker compose exec -T postgres pg_restore -U postgres -d zenith_restore --exit-on-error < /tmp/zenith.dump
COUNTS="SELECT table_name, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I', table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"
docker compose exec -T postgres psql -U postgres -d zenith -Atc "$COUNTS" > /tmp/counts-zenith.txt
docker compose exec -T postgres psql -U postgres -d zenith_restore -Atc "$COUNTS" > /tmp/counts-restore.txt
diff /tmp/counts-zenith.txt /tmp/counts-restore.txt && echo identical
DATABASE_URL=postgres://postgres:postgres_local_only@localhost:5432/zenith_restore yarn db:migrate --to 0011
DATABASE_URL=postgres://postgres:postgres_local_only@localhost:5432/zenith_restore yarn db:parity
docker compose exec -T postgres psql -U zenith_app -d zenith_restore -Atc "SELECT count(*) FROM orders"
docker compose exec -T postgres dropdb -U postgres zenith_restore
```

## Rollback with a NOT NULL column

**What breaks.** Take `orders` and suppose the API inserts into it (today it only reads it; the steps are
the same for any table). Release N
adds `orders.channel`, fills it, and leaves it NOT NULL without a default. After a rollback, every order
N-1 creates fails: its `INSERT` does not name the column, so Postgres raises
`23502 null value in column "channel" of relation "orders" violates not-null constraint` and the API
answers 500. Reads and updates still work: an `UPDATE` that does not set the column keeps its value.

**The plan, so N-1 keeps working**, measured on `orders` with the 1,000,000 rows of
[db/perf/seed-orders.sql](../db/perf/seed-orders.sql):

- **With a constant default**, release N runs `ADD COLUMN channel text NOT NULL DEFAULT 'web'`: ACCESS
  EXCLUSIVE for 6.5 ms, catalog only, and N-1's inserts get the default. If the default must go,
  `ALTER COLUMN channel DROP DEFAULT` (under 2 ms) waits for a release when no N-1 runs.
- **Without a default**, N adds the column nullable and writes it, and the old rows are filled in
  batches. Once no N-1 runs and every row is filled, a later release adds
  `CONSTRAINT orders_channel_not_null CHECK (channel IS NOT NULL) NOT VALID` (ACCESS EXCLUSIVE, 1 ms:
  rows are not read), validates it in its own transaction (SHARE UPDATE EXCLUSIVE, 32 ms: reads and writes
  continue), then runs `SET NOT NULL` and drops the CHECK (under 1 ms each). The valid CHECK spares
  `SET NOT NULL` its scan; without it, the scan holds ACCESS EXCLUSIVE (50 ms here).

**If N left the column NOT NULL without a default and N-1 must come back:**

1. **Make the column safe for N-1 first:** `ALTER TABLE orders ALTER COLUMN channel SET DEFAULT 'unknown'`
   if a placeholder value is acceptable, else `ALTER TABLE orders ALTER COLUMN channel DROP NOT NULL`.
   Each took 0.3 ms under ACCESS EXCLUSIVE and can run twice, so when minutes count it runs in psql first
   (after `SET lock_timeout = '1s'`) and then ships unchanged as the next migration: the runner is
   forward-only ([migrate.ts](../packages/db/src/migrate.ts)).
2. **Then roll the app back, without its migration step:** the runner refuses a database with a migration
   its build does not know. The previous build's step (`d55740f`, migrations 0001–0010), run against a
   database at 0011, stopped with `Migration 0011 is applied but its file is missing` and changed nothing.
3. **Never `DROP COLUMN` as the rollback:** N's values would be gone, and N instances still serving would
   fail with `42703 column "channel" of relation "orders" does not exist`. Removing a column is a contract
   step of its own, after an archive ([part2-migrations.md](part2-migrations.md#contract)).
4. **Roll forward** with N's fix and backfill the rows N-1 wrote meanwhile (NULL or `'unknown'`). After
   `DROP NOT NULL`, tighten again as above; after `SET DEFAULT` the column is still NOT NULL, so drop the
   placeholder default once no N-1 runs.
