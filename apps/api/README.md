# Feast API Worker (`apps/api`)

Target architecture: `docs/cloudflare-migration/01-architecture-and-folders.md`.

## Status: deployed Preview includes roster and attendance-history slices; employee, request, payroll, leave-balance, report, analytics, and audit reads are source-only; check-in/out is local/test-only

The test Worker `feast-api-test` is deployed with `workers_dev = false` and is
reachable only through the Pages Preview Service Binding. Its dedicated D1
database `feast_api_test` has 11 schema migrations plus synthetic auth/master,
roster, and attendance-history fixtures, including isolated synthetic draft-write
fixtures. Passwords are generated
transiently; only hashes and KDF parameters are stored. No Google data or
production PII was imported. The Pages Preview alias is
[`https://test.feast-attendance.pages.dev`](https://test.feast-attendance.pages.dev).

Production remains on the Pages `main` branch through
`functions/api/rpc.js` → Apps Script. The Worker has no production route, and
the production deployment, routing, GAS URL, and Google data were not changed.

What exists here:

| Area | State |
|---|---|
| D1 schema/fixtures | 11 migrations in the deployed test database; local source now has 13 append-only migrations plus isolated synthetic fixtures |
| Environment config | local/dev committed; test runtime config is git-ignored; staging and production remain templates with placeholder ids and production route commented out |
| Worker entrypoint | `src/index/worker.ts` is the test/staging entrypoint; domain modules are still `.mjs` and migrate incrementally |
| Routing + middleware | Liveness `/api/health`; auth readiness `/api/ready?scope=auth`; `/api/rpc` auth, dashboard, safe administration and announcement reads, shift/roster operations, attendance-history reads, source-only employee/request/payroll/leave-balance/report/analytics/audit reads, and local/test check-in/out plus `getLocationConfig`; `publishRoster` remains unimplemented |
| Platform | env-aware structured logger with a field allowlist, UTC/business-zone clock, D1 helpers |
| Policies | RBAC ported from `Config.gs`; approved retention policies; unresolved implementation details and operational activation remain gated |
| Jobs | durable `job_locks` claim + `job_runs` ledger for cron; `notification_deliveries` dedupe for Queue |
| Business modules | Auth, safe administration master-data reads, dashboard/notification reads, announcement reads/receipts, read-only shift master, source-only employee/request/payroll/leave-balance/report/analytics/audit reads, roster reads/draft writes, attendance-history reads, and a local/test-only check-in/out slice; `reportData` covers all six legacy report types, monthly analytics is Admin/Manager-only, and audit reads are Administrator-only; settings/secret reads, user/shift mutations, selfie/file access, roster publication/reopen, and remaining Phase 4–5 modules are not implemented |

Roster draft imports are capped at 250 rows and 7,750 date/code cells per RPC,
in addition to the existing 6 MiB RPC body limit. Only D1 master shift codes
(including inactive legacy master entries) and the approved off/day codes are
accepted. Mutations require an Administrator/Manager session, same-origin
request, CSRF token, and an unpublished roster period.

## Structure

```text
apps/api/
├── src/
│   ├── index/        worker.ts (test), worker.mjs, router.mjs
│   ├── modules/      auth, health, shifts, employees, roster, requests/leave, payroll, attendance, reports, audit
│   ├── platform/     Cloudflare details: logger, clock, db, http
│   ├── policies/     rbac, retention
│   ├── jobs/         scheduled.mjs, queue.mjs
│   ├── contracts/    legacy /api/rpc request and response shapes
│   └── shared/       legacy constants, business timezone
├── migrations/       versioned, append-only D1 migrations
└── tests/            unit + integration, run with `npm test`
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
cd apps/api
npm ci
npm run check
```

The explicit Preview auth validation is the exception: it performs read-only
binding checks, then writes only fixture-owned rows to `feast_api_test`. It
requires both confirmation flags, refuses unrelated existing data, generates
credentials in memory, and never prints them:

```sh
cd apps/api
node scripts/validate-preview-auth.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write
```

The Phase 4 Preview roster validation verifies the Pages `test` branch,
Preview service binding, active Worker versions, and exact D1 target before it
writes. It upserts read-fixture rows, exercises `setShift`/`importRoster` only
for two existing synthetic employees in the isolated 2099-07 draft period,
seeds a synthetic Published guard sentinel in a separate 2099-08 period, and
creates short-lived test sessions. The fixture is repeatable and does not reset
the database:

```sh
cd apps/api
node scripts/validate-preview-roster.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write --preflight-only
node scripts/validate-preview-roster.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write
```

The Phase 4 attendance-history validator first reruns the read-only Worker/
Preview/D1 target preflight above. It refuses any existing attendance rows
outside its owned synthetic fixture, then idempotently seeds only synthetic
history rows and short-lived sessions in `feast_api_test`; it never resets the
database or reads Google data:

```sh
cd apps/api
node scripts/validate-preview-attendance.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write --preflight-only
node scripts/validate-preview-attendance.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write
```

The Phase 4 attendance-mutation validator is separate from the history seeder.
It sends RPC requests directly through the existing Pages Preview, not through
the browser or `dist/`. Its read-only preflight verifies the test Worker/D1/
Pages target, active Worker `ENVIRONMENT=test` and
`ALLOW_PRECISE_GPS=false`, the synthetic employee/account/location, an unused
Makassar business-date slot, no open synthetic overnight shift, and a safe
window before business-date rollover. `--preflight-only` does not create a
session or call mutations. The positive mode requires explicit D1 confirmation
and `--allow-test-d1-write`; it leaves one current-date attendance row, two
attendance events, two audit events, and one short-lived synthetic session. It
never cleans up or resets D1, so it aborts if that employee/date was already
used and is intentionally a once-per-date test.

```sh
cd apps/api
node scripts/validate-preview-attendance-mutations.mjs --confirm-test-d1=feast_api_test --preflight-only
node scripts/validate-preview-attendance-mutations.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write
```

Staging and production deployment commands require explicit approval — see the
approval gate in the Phase 0-2 handoff. The isolated test deployment can be
repeated after approval:

```sh
# Worker (from apps/api)
npx wrangler deploy --config wrangler.test.toml

# Pages Preview (from the repository root)
npx wrangler pages deploy dist --project-name feast-attendance --branch test
```

## Isolated Pages `test` branch

The Cloudflare Pages project currently uses Direct Upload (no Git provider),
so this preview was uploaded from the local `test` working tree; the branch was
not pushed to a Git remote. The local `test` branch's
`functions/_middleware.ts` intercepts every `/api/*` request before the
legacy Pages Functions can run. It forwards requests only to the explicitly
configured staging Worker, and returns `503` when configuration is absent or
invalid. It has no Apps Script URL or production fallback. The Pages Preview
environment must set this runtime variable and a dedicated Service Binding:

| Variable | Preview value |
|---|---|
| `FEAST_API_ENV` | `test` |

| Binding | Preview target |
|---|---|
| `API_STAGING` | The separate test Worker named `feast-api-test` |

Do not set these in the Production environment. `wrangler.toml.example` keeps
the test service binding and `FEAST_API_ENV` in `[env.preview]` and leaves
`AUTH_KV` unbound there. Pages applies this Preview configuration to all Preview
deployments, not just branch `test`; the current project has no Git provider or
other Preview deployment. If Git integration is enabled later, restrict preview
branches to `test` and keep `main` as Production. Configure the test Worker
using `wrangler.test.toml.example` and its dedicated D1 database. That database
currently contains only the synthetic fixtures described above. This
Phase-3 test config intentionally has no R2, Queue, KV, Cron, or secrets; add
those only when later modules need them and after separate approval. Never
reuse production resources. `wrangler.staging.toml.example` remains a separate
template for the fuller staging environment.

The preview middleware validates browser same-origin at the Pages boundary,
then calls the `API_STAGING` service binding. It forwards only content
negotiation, same-origin metadata, cookie, CSRF, and request-id headers; it
does not forward authorization headers. Session cookies are returned through
the Pages origin.
The Worker source implements auth (including administrator-only
`resetPassword`), liveness/readiness, safe administration reads
(`listUsers`, `listDepartments`, `listPositions`), announcement list/unread/
mark-read, read-only `listShifts`, `listEmployees`,
`getRoster`, `getTodayRosterMap`, `myAttendanceHistory`,
`teamAttendanceHistory`, `listRequests`, `pendingApprovals`, `getLeaveBalances`,
`listPayrollHistory`, and `myPayslips`, plus draft-only `setShift` and
`importRoster`. Employee, request, leave-balance, payroll, and announcement
handlers added
after the last test deployment remain source-only. Local migration `0012` preserves the
legacy payroll importer display label; it has not been applied to a Cloudflare
database.
The dashboard read slice now implements `getDashboardData`,
`getDashboardCore`, `getNotifications`, and `getMyTodayShift` against D1.
It returns only the bounded status, shift, pending-request, and sanitized
announcement projections consumed by the React shell; it does not include GPS,
attachments, or the legacy full employee directory. These source changes are
local/test-only and have not been deployed.
`getRoster` retains the legacy zero-based JavaScript month argument (0–11) and
returns the matching 26th–25th period.
Request history returns only a boolean attachment marker; legacy Drive IDs and
data URIs never leave the request repository. Employee request reads are scoped
to their linked employee; pending approvals require Administrator or Manager.
Attendance history uses D1 only:
self history is scoped to the session employee (an account without an employee
link safely receives `[]`), while team history is limited to the latest 1,000
business dates and roles Administrator/Manager/Payroll. It returns only
UI-consumed legacy fields, local `Asia/Makassar` date/time values, and a
normalized GPS verdict; it never returns precise coordinates, notes, or file
IDs. A photo-presence marker may keep the legacy photo button visible, but
`getAttendancePhoto` remains unimplemented and returns 501. The local source
now also implements `checkIn`, `checkOut`, and `getLocationConfig` only when
`ENVIRONMENT` is `local` or `test`: requests require a cookie session, CSRF,
same-origin, a linked employee, and server-side GPS/radius checks. It retains
the legacy overnight and placeholder behavior, uses the D1 employee/date
constraint plus conditional writes, and commits attendance, attendance event,
and minimal audit atomically. `getLocationConfig` reads only D1 test/local
settings and has no compiled-in office coordinates. `ALLOW_PRECISE_GPS` must be
explicitly `true` or `false`; the test config is `false`, so precise synthetic
coordinates are not persisted. These local changes have not been deployed to
the test Worker. Selfie upload/download/update, `getAttendancePhoto`,
corrections, reports, and scheduled attendance work remain unimplemented;
approved file/GPS retention has an explicit non-production scheduler gate, while
audit archiving remains destination-gated. Reads
preserve the Apps Script row/day shape, the 26th-to-25th period, employee
self-scope, Asia/Makassar business date, and the legacy `roster` permission.
Draft writes preserve the legacy RPC result shape, use unique employee/date
upserts and an atomic D1 audit batch. Published roster entries are also
editable in place, preserving the entry id and appending audit rows; full
publication RPC parity remains unimplemented.

The first TypeScript step is intentionally incremental: the test Worker
entrypoint and Pages isolation middleware are TypeScript, while imported
auth/platform modules remain `.mjs`. Production `main` continues using the
existing `.js` Pages bridge and is not affected by these test-branch files.

The Preview auth/shift E2E validator passed after deployment, including
session expiry/revocation, admin password reset, CSRF, RBAC, login throttling,
and active/inactive shift payloads. The roster validator additionally checks
draft and published in-place mutation, import retry/idempotence,
employee/date cutoff, audit, and role denial. `/api/health` is liveness (`200`); `/api/ready?scope=auth`
requires the auth D1 tables and treats absent R2/Queue as `not_configured`.
Health responses contain no resource IDs or query details. Production and
Pages routing were not changed; no Pages upload was needed because the existing
Preview middleware already routed `/api/*` to the test Worker.

The deployed attendance-history Preview validator passed **24/24 checks** on
the prior Worker build. It verified both history RPCs, self/team scope, role
matrix and ordering, Makassar date/time projection, metric fallbacks, the then
unimplemented check-in/out boundary, and no read-side mutation. The local
Phase 11 source now has check-in/out tests and Phase 12 validator tests
(**11/11 Phase 11 focused; 4/4 Phase 12 focused; 264/264 full suite**) but
has not been run against Preview. The frontend CSRF helper change
is in `js-core.html`, not the already-dirty generated `dist/index.html`; the
Pages Preview browser flow therefore still needs a reviewed build and an
explicitly approved `test`-branch Pages upload. No schema migration is needed.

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
- Approved retention is code-owned: selfies and precise GPS expire 30 days
  after the 26th-to-25th roster period, medical attachments expire one year
  after approval, and audit rows are archived after five years without
  mutating the append-only source. Other file classes remain explicitly
  undecided and are skipped rather than guessed.

## Phase 27W documentation clarification

The remote test database had 11 applied migrations at the last read-only
inspection. Local migrations 0012_payroll_importer_label.sql and
0013_policy_controls.sql remain pending remotely. Local validation does not
authorize applying either migration to D1.

The root dist/ deployment command refers to the historical legacy
frontend Preview, not the React build in apps/web/dist/. For the proposed
React Preview procedure, see apps/web/README.md.

Approved retention durations do not authorize job activation. Retention jobs
must remain disabled pending remediation and separate operational approval.
R2 provisioning is deferred for the auth-only validation scope.

All deployment, remote migration, remote backup, and production cutover
operations require separate explicit owner approval.
