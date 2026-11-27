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
cp .env.example .env
yarn db:up        # Postgres 17 on 127.0.0.1:5432 with the databases zenith and zenith_test
yarn typecheck && yarn lint && yarn test
yarn db:down
```

## Scripts

| Script                   | What it does                                                |
| ------------------------ | ----------------------------------------------------------- |
| `yarn typecheck`         | `tsc` in every workspace — the first CI gate                |
| `yarn lint`              | ESLint (type-aware) and a Prettier check                    |
| `yarn format`            | Prettier write and ESLint autofix                           |
| `yarn test`              | Unit tests (Vitest) in every workspace                      |
| `yarn build`             | Builds every workspace that has a build step                |
| `yarn test:integration`  | Integration tests against Postgres (added by later commits) |
| `yarn db:up` / `db:down` | Starts / stops the local Postgres container                 |

## Repository layout

```text
apps/              API and web app (added by later commits)
packages/shared/   DTO schemas on zod/mini, shared by the API and the web app
docker/            local Postgres init scripts
```
