# On-call

Not built yet (**next**): a hosted deployment ([README, Honest mocks](README.md#honest-mocks)), alerts on
the 5xx rate, dashboards, and a switch that turns the cancellation flow off.

## The first 15 minutes

1. **Acknowledge** in the team channel, note the start time in UTC, open an incident log. One person
   decides and posts an update at least every 30 minutes.
2. **Is it up?** `/readyz` answers `503` when the database does not answer or the instance is draining
   after SIGTERM; `/healthz` only says the process runs ([health.ts](apps/api/src/routes/health.ts)).
3. **Who is affected?** The last log line of each authenticated request carries `res.statusCode`,
   `merchant_id` and `role`: one tenant or all? SEV1: data shown to another tenant, wrong money, or the API
   down for all; SEV2: one tenant or one feature down; SEV3: degraded. Data shown to another tenant also
   means telling the merchant it belongs to and starting a data-breach assessment.
4. **Follow one failing request** by its `request_id` (problem body, `X-Request-Id`, `req.id` in the
   logs): its `warn` or `error` line holds `err.code`, the SQLSTATE for a database error, and the stack.
5. **What changed?** The last deploy, the last migrations
   (`SELECT version, name, applied_at FROM schema_migrations ORDER BY version DESC LIMIT 3`), and what
   still runs or waits (below).
6. **Decide by minute 15**, and write down why. Roll back when a deploy started it and the previous build
   runs on the current schema ([part2-migrations.md](docs/part2-migrations.md#the-ordered-steps)); fix
   forward after a contract such as 0011, or when the fix is small and certain.

The logs are JSON lines on stdout; locally `yarn dev | tee api.log` keeps them (production: **next**).
One request, the 5xx answers per merchant, and the error codes (`fromjson?` skips other lines):

```bash
jq -cR 'fromjson? | select(.req.id == "<request_id>")' api.log
jq -rR 'fromjson? | select(.res.statusCode >= 500) | .merchant_id' api.log | sort | uniq -c
jq -rR 'fromjson? | select(.level >= 40) | .err.code' api.log | sort | uniq -c
```

In the database, as a superuser or a role with `pg_read_all_stats` (any other role sees other roles'
sessions as `<insufficient privilege>`): what runs, for how long, and what blocks it. A migration queued behind an
API transaction shows as `zenith-migrate`, with that transaction's pid in `blocked_by`.

```sql
SELECT pid, application_name, state, now() - xact_start AS xact_age, pg_blocking_pids(pid) AS blocked_by,
       left(query, 50) AS query
FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() ORDER BY xact_start;
```

## What the errors mean

[error.ts](apps/api/src/middleware/error.ts) maps them, and
[errors.test.ts](apps/api/tests/unit/errors.test.ts) pins the main cases.

- **`409 request-in-progress`, `Retry-After: 1`:** a lock timeout (`55P03`, 2 s by default; also a
  subscriber's second command waiting for the first) or a deadlock (`40P01`). The same request can be
  retried; a burst means a long transaction or a migration holds a lock (the query above).
- **`503 service-unavailable`, `Retry-After: 1`:** a statement timeout (`57014`, 5 s by default), or the
  database unreachable, restarting or out of connections (class `08` except `08P01`, `57P01`–`57P03`,
  `53300`, the pool's 2 s connect timeout). Look at `/readyz` and the database.
- **`500 internal`:** a bug, logged at `error` with the stack. After a rollback, `23502` is a NOT NULL
  column the old build does not write; `42703`, a column the build needs and the schema lacks.

## Rollback

1. **The app.** Redeploy the previous build (**next**: there is no deploy pipeline) without its migration
   step: the runner refuses a database with a migration its build does not know
   (`Migration 0011 is applied but its file is missing`) and changes nothing.
2. **A NOT NULL column the old build does not write.** First `SET DEFAULT` or `DROP NOT NULL`, then roll
   back; never `DROP COLUMN` ([Part 6](docs/part6-data-and-rollback.md#rollback-with-a-not-null-column)).
3. **A migration.** The runner is forward-only: an undo is a new migration, and
   [part2-migrations.md](docs/part2-migrations.md#the-ordered-steps) gives each step's rollback. After the
   contract 0011, roll back only to v3.
4. **A stuck migration.** Cancel only its own backend, drop any INVALID index it left with
   `DROP INDEX CONCURRENTLY`, then migrate again
   ([part2-migrations.md](docs/part2-migrations.md#commands)):

   ```sql
   SELECT pg_cancel_backend(pid) FROM pg_stat_activity
   WHERE application_name = 'zenith-migrate' AND datname = current_database();
   ```

5. **Damaged data.** Restore into a new instance ([Part 6](docs/part6-data-and-rollback.md#restore)).
6. **Check.** `/readyz` on every instance, the 5xx and 409 counts back to normal, one request on each
   affected route.

## Postmortem template

Blameless: it asks what in the system let the mistake through, not who made it. Written within five
working days; every action item has an owner and a date.

```markdown
# Postmortem: <title> (<date>, SEV<n>)

## Summary: what happened, to whom, for how long

## Impact: tenants, requests, money, data lost or exposed

## Timeline (UTC): start, detection, decisions, mitigation, resolution

## Root cause, and why the safeguards did not stop it

## What went well, what went badly, where we got lucky

## Action items

| Action | Prevents, detects or mitigates | Owner | Due |
| ------ | ------------------------------ | ----- | --- |
```
