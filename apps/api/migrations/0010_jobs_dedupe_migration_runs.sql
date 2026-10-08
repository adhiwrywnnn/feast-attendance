-- =====================================================================
-- 0010_jobs_dedupe_migration_runs.sql
-- Area: job state / dedupe / migration runs
-- Source: docs/cloudflare-migration/02-data-model.md §10
--
-- Concurrency control here is D1 unique constraints + transactions.
-- An in-memory Worker lock is NOT sufficient and must not be relied on:
-- a Worker isolate can be evicted at any point, and two isolates can run
-- the same cron tick concurrently.
-- =====================================================================

-- ---------------------------------------------------------------------
-- job_runs
-- Start/finish/failure record for each cron tick or background task.
-- ---------------------------------------------------------------------
CREATE TABLE job_runs (
  id                TEXT PRIMARY KEY,
  -- reminder_15m | auto_fill_daily | retention_daily | push_cleanup
  -- | roster_prune | migration_import | reconciliation
  job_name          TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'running' CHECK (status IN (
                      'running', 'succeeded', 'failed', 'skipped'
                    )),
  started_at        TEXT NOT NULL,
  finished_at       TEXT,
  duration_ms       INTEGER,
  -- Non-authoritative progress/result counters.
  processed_count   INTEGER NOT NULL DEFAULT 0 CHECK (processed_count >= 0),
  skipped_count     INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  failed_count      INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  -- Error class + message only. Never a payload, never PII.
  error_class       TEXT,
  error_message     TEXT,
  trigger_source    TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX ix_job_runs_name_started
  ON job_runs (job_name, started_at DESC);

CREATE INDEX ix_job_runs_status
  ON job_runs (status, started_at DESC);

-- ---------------------------------------------------------------------
-- job_locks
-- Single-row-per-scope claim. The claim is the INSERT itself: a duplicate
-- INSERT fails on the primary key, which is the concurrency control.
-- A stale claim (finished_at older than the cutoff) may be broken by
-- deleting the row inside a transaction.
-- ---------------------------------------------------------------------
CREATE TABLE job_locks (
  lock_key          TEXT PRIMARY KEY,
  job_name          TEXT NOT NULL,
  acquired_at       TEXT NOT NULL,
  heartbeat_at      TEXT NOT NULL,
  -- Business scope, e.g. '2026-10' for a monthly job or a date for
  -- daily auto-fill. Combined with job_name via the primary key seed.
  scope_key         TEXT,
  expires_at        TEXT,
  released_at       TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (job_name, scope_key)
);

CREATE INDEX ix_job_locks_expires
  ON job_locks (expires_at);

-- ---------------------------------------------------------------------
-- job_dedupe
-- Business-level dedupe tokens, e.g. a daily auto-fill token per
-- (employee, work_date) or a reminder token per (employee, date, kind).
-- This is the replacement for the legacy PropertiesService markers
-- ('push_rem_done', 'roster_al_<YYYY-MM>', 'roster_prune_last') which are
-- not atomic and not shared across environments.
-- ---------------------------------------------------------------------
CREATE TABLE job_dedupe (
  dedupe_key        TEXT PRIMARY KEY,
  job_name          TEXT NOT NULL,
  scope_key         TEXT,
  occurred_at       TEXT NOT NULL,
  result_ref        TEXT,
  job_run_id        TEXT REFERENCES job_runs (id) ON DELETE SET NULL,
  created_at        TEXT NOT NULL,
  expires_at        TEXT
);

CREATE INDEX ix_job_dedupe_job_occurred
  ON job_dedupe (job_name, occurred_at DESC);

CREATE INDEX ix_job_dedupe_expires
  ON job_dedupe (expires_at);

-- ---------------------------------------------------------------------
-- migration_runs
-- Trace for every export/import/reconciliation pass during the
-- migration and hypercare windows.
-- ---------------------------------------------------------------------
CREATE TABLE migration_runs (
  id                    TEXT PRIMARY KEY,
  -- extract | import | manifest | reconcile | delta_import | rehearsal
  kind                  TEXT NOT NULL CHECK (kind IN (
                          'extract', 'import', 'manifest', 'reconcile',
                          'delta_import', 'rehearsal'
                        )),
  -- Stable digest of the input export so the same snapshot can be
  -- identified and skipped if it is re-offered.
  source_digest         TEXT,
  source_exported_at    TEXT,
  source_row_count      INTEGER,
  environment           TEXT NOT NULL DEFAULT 'local',
  status                TEXT NOT NULL DEFAULT 'running' CHECK (status IN (
                          'running', 'succeeded', 'failed', 'rolled_back'
                        )),
  started_at            TEXT NOT NULL,
  finished_at           TEXT,
  -- Counters per entity, for review without re-running reconciliation.
  counts_json           TEXT,
  totals_json           TEXT,
  exception_count       INTEGER NOT NULL DEFAULT 0 CHECK (exception_count >= 0),
  report_json_ref       TEXT,
  notes                 TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE INDEX ix_migration_runs_kind_started
  ON migration_runs (kind, started_at DESC);

CREATE INDEX ix_migration_runs_source_digest
  ON migration_runs (source_digest);

-- A given source snapshot may only be imported once per environment.
-- This is what makes "import the same fixture twice" a no-op even across
-- separate processes.
CREATE UNIQUE INDEX ux_migration_runs_source_digest_kind
  ON migration_runs (source_digest, kind, environment)
  WHERE source_digest IS NOT NULL;
