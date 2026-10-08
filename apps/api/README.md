# Feast API Worker (`apps/api`)

Target architecture: `docs/cloudflare-migration/01-architecture-and-folders.md`.

## Status: Phase 0-2 foundation only

This Worker is **not attached to any route and is not deployed**. Production
traffic continues to be served by the existing Cloudflare Pages project
through `functions/api/rpc.js` → Apps Script, which this migration does not
modify.

What exists here:

| Area | State |
|---|---|
| D1 schema | 10 versioned migrations, applicable from an empty database |
| Environment config | local/dev committed; staging and production templates only, with placeholder ids and the production route commented out |
| Routing + middleware | `/api/health`, `/api/rpc` (compatibility envelope, explicitly unimplemented), `/api/jobs/recent` |
| Platform | env-aware structured logger with a field allowlist, UTC/business-zone clock, D1 helpers |
| Policies | RBAC ported from `Config.gs`; retention registry with every duration deliberately undecided |
| Jobs | durable `job_locks` claim + `job_runs` ledger for cron; `notification_deliveries` dedupe for Queue |
| Business modules | **absent** — Phase 3 to Phase 5 |

## Structure

```text
apps/api/
├── src/
│   ├── index/        worker.mjs, router.mjs
│   ├── modules/      business domains (health only so far)
│   ├── platform/     Cloudflare details: logger, clock, db, http
│   ├── policies/     rbac, retention
│   ├── jobs/         scheduled.mjs, queue.mjs
│   ├── contracts/    legacy /api/rpc request and response shapes
│   └── shared/       legacy constants, business timezone
├── migrations/       versioned, append-only D1 migrations
└── tests/            unit + integration, run with `node --test`
```

Module code must not name a bucket, a queue or a log level directly; those
go through `platform/`. Business rules belong with their domain, not in a
generic repository.

## Commands

Migrations against a local database only (creates no Cloudflare resource):

```sh
cd apps/api
npx wrangler d1 migrations apply feast_api_dev --local
```

Local dev server:

```sh
npx wrangler dev
```

Tests (no network, no Cloudflare access):

```sh
node --test apps/api/tests
```

Staging and production deployment commands are deliberately absent from this
file. They require explicit approval — see the approval gate in the Phase 0-2
handoff.

## Local migrations without wrangler

`ops/data-migration` applies the same `migrations/*.sql` files to a plain
SQLite file via `node:sqlite`, which is how the migration tests verify a
clean apply from an empty database. D1 is SQLite, so the DDL is identical;
what is *not* covered locally is D1's own runtime behaviour (batch
transaction semantics, `d1_migrations` bookkeeping).

## Invariants this scaffold enforces

- Logs are allowlisted. `password`, `token`, `salt`, `hash`, `lat`, `lng`,
  `data_uri`, `base64`, `medical`, `salary`, `bank`, `endpoint` and friends
  are dropped by construction, not by reviewer vigilance.
- No secret is read into `app_settings`, and no secret value appears in any
  config file or log.
- `/api/rpc` never proxies to Apps Script. It validates and refuses.
- Concurrency is enforced by D1 unique constraints and transactions. The
  in-memory state in this Worker is limited to per-request values.
- Retention durations are `null` until Phase 0 decides them; a cleanup run
  with an undecided policy skips rather than guesses.
