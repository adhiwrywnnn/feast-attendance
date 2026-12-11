# D1 migrations — Feast API Worker

Target schema source of truth: `docs/cloudflare-migration/02-data-model.md`.

These migrations are **append-only**. Once a migration has been applied to
staging or production, it is never edited or deleted; a change is a new,
higher-numbered file.

## Ordering, and why it differs from the phase list

Migrations are numbered so that every foreign key resolves at the point the
referencing row is written:

| # | File | Area | Referenced by later files |
|---|---|---|---|
| 0001 | `file_objects.sql` | file objects | users, attendance_records, requests, payslips |
| 0002 | `organization_master_data.sql` | departments, positions, shifts, employees | users, and every employee-scoped table |
| 0003 | `identity_auth_sessions.sql` | users, auth_credentials, sessions | roster_entries, requests, audit_events, payroll_runs |
| 0004 | `roster_publications.sql` | roster_publications, roster_entries | — |
| 0005 | `attendance.sql` | attendance_records, attendance_events | — |
| 0006 | `requests_effects_leave.sql` | requests, request_effects, leave_balances, leave_ledger | payslips (indirect) |
| 0007 | `payroll.sql` | payroll_runs, payslips, payslip_components, payroll_component_registry | — |
| 0008 | `push_outbox_delivery.sql` | push_subscriptions, notification_outbox, notification_deliveries | — |
| 0009 | `announcements_settings_audit.sql` | announcements, announcement_reads, app_settings, audit_events | — |
| 0010 | `jobs_dedupe_migration_runs.sql` | job_runs, job_locks, job_dedupe, migration_runs | — |
| 0011 | `auth_login_limits.sql` | auth_login_limits | — |
| 0012 | `payroll_importer_label.sql` | payroll_runs legacy display label | — |
| 0013 | `policy_controls.sql` | legal holds, audit archive state, payroll correction approvals | — |

`0001` and `0002` come first because `file_objects` and the master-data
tables are the parents of nearly everything else. `file_objects` also has
nullable ownership references to `users` and `employees`, while `users` has a
nullable profile-file reference back to `file_objects`; that cycle requires a
forward table reference in `0001`. SQLite/D1 accepts the declaration and the
full empty-database migration test exercises the resulting constraints after
all parent tables exist. No import may run against a partially applied list.

## Time and date representation

- Business zone is `Asia/Makassar` (UTC+8, no DST since 1943). Business
  dates are `YYYY-MM-DD` strings; period keys are `YYYY-MM`.
- Operational timestamps are UTC instants stored as ISO 8601 text.
- Shift times are `HH:MM` strings, never timestamps.

## Deliberate deviation: money is stored in integer cents

`02-data-model.md` §8 allows "integer smallest currency unit or a consistent
decimal". This schema uses **integer hundredths (cents)** for every amount
column, named with a `_cents` suffix.

Reason: the legacy sheet stores locale-formatted floats, and the payroll
export rounds the meal allowance per-day rate to two decimals
(`Math.round(x * 100) / 100`, `PayrollService.gs:478`). Period totals are a
sum of many such values, so floating point plus per-row rounding makes
"period total is identical" only approximately true — which cannot satisfy
the cutover acceptance threshold of 100% equality down to payslip level.

Consequences:

- `cents = Math.round(value * 100)` at import.
- Rounding is per row, so `sum(rounded) !== round(sum)`. Reconciliation
  therefore compares the target's `net_total_cents` against the legacy
  `TotalAmount` with a tolerance of one cent per payslip, and reports any
  drift beyond that as an exception rather than hiding it.
- `payroll_runs.legacy_total_amount_cents` keeps the legacy figure so the
  target can be *proven* to reproduce it.

## Deliberate deviation: `roster_publications.revision`

The legacy `RosterMeta` sheet has no revision; `publishRoster` upserts a
single row per period, so re-publishing silently overwrites what employees
already saw. `revision` is retained as publication metadata and
reconciliation history. Immutable per-entry snapshots are not required by
the approved policy: published entries remain editable in place, their stable
entry ids are audited, and the latest publication revision is recorded on the
entry.

## Constraints that carry the correctness guarantees

| Guarantee | Mechanism |
|---|---|
| One attendance record per employee per work date | `UNIQUE (employee_id, work_date)` on `attendance_records` |
| One roster entry per employee per work date | `UNIQUE (employee_id, work_date)` on `roster_entries` |
| One payslip per employee per run | `UNIQUE (payroll_run_id, employee_id)` on `payslips` |
| One leave balance per employee per year | `UNIQUE (employee_id, balance_year)` on `leave_balances` |
| One read receipt per announcement per employee | `UNIQUE (announcement_id, employee_id)` |
| One push subscription per endpoint | `UNIQUE (endpoint_hash)` on `push_subscriptions` |
| One R2 object per key, one object per Drive file | `UNIQUE (bucket_name, object_key)` + partial unique `legacy_drive_id` |
| Approval retry cannot double-apply | `UNIQUE (idempotency_key)` on `request_effects` and `leave_ledger` |
| Queue retry cannot double-notify | `UNIQUE (dedupe_key)` on `notification_deliveries`, `UNIQUE (event_key)` on `notification_outbox` |
| Re-importing one snapshot is a no-op | `ux_migration_runs_source_digest_kind` on `migration_runs` |
| Cron cannot run twice concurrently | primary-key INSERT claim on `job_locks`, plus `job_dedupe` |
| Legacy IDs are never ambiguous | partial `UNIQUE` indexes on `legacy_id` for every imported table |

`legacy_id` columns are unique only where non-null and are **never** used
for authorization.

## Policy decisions encoded in the schema

- `file_objects.expires_at` is calculated by the domain policy: attendance
  selfies and precise GPS expire 30 days after the roster period end; medical
  files expire one year after the approved SickLeave request.
- `legal_holds` is the authoritative active-hold table. A retention job must
  skip every held target and its related file objects.
- `audit_events` remains append-only for five years and then receives an
  explicitly recorded row in `audit_event_archives`; the source event is never
  mutated by the archive operation.
- `payslips.pdf_file_id` remains nullable because PDFs are generated on demand.
- `payroll_runs.revision` is used for approved correction revisions; a
  published revision is never overwritten.

## Applying migrations

Local/development (no Cloudflare resource is created or touched):

```sh
cd apps/api
npx wrangler d1 migrations apply feast_api_dev --local
```

Staging and production commands are **not** run by this repository's
automation and require explicit approval — see the approval gate in the
Phase 0–2 handoff. The exact commands are listed there.
