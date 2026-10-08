-- =====================================================================
-- 0007_payroll.sql
-- Area: payroll / payslips / components
-- Source: docs/cloudflare-migration/02-data-model.md §8
-- Legacy sheets: PayrollHistory, Payslips
--
-- MONEY REPRESENTATION (deliberate deviation, see migrations/README.md):
-- every amount is an INTEGER number of hundredths ('cents'). Legacy
-- Sheets cells are locale-formatted floats and the sheet itself rounds
-- UangMakan per-day rates to 2 decimals
-- (Math.round(x * 100) / 100, PayrollService.gs:478), so integer cents
-- is the only representation in which period totals are exactly
-- reconcilable rather than approximately equal.
-- =====================================================================

-- ---------------------------------------------------------------------
-- payroll_runs
-- ---------------------------------------------------------------------
CREATE TABLE payroll_runs (
  id                    TEXT PRIMARY KEY,
  period_key            TEXT NOT NULL
                          CHECK (period_key GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  -- Draft | Published | Archived
  status                TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN (
                          'Draft', 'Published', 'Archived'
                        )),
  imported_by_user_id   TEXT REFERENCES users (id) ON DELETE SET NULL,
  imported_at           TEXT NOT NULL,
  employee_count        INTEGER NOT NULL DEFAULT 0 CHECK (employee_count >= 0),

  -- Totals derived from payslip_cents at import, recomputable at any time.
  gross_total_cents        INTEGER NOT NULL DEFAULT 0,
  deductions_total_cents   INTEGER NOT NULL DEFAULT 0,
  net_total_cents          INTEGER NOT NULL DEFAULT 0,

  -- Legacy PayrollHistory.TotalAmount. Stored verbatim (scaled to cents) so
  -- reconciliation can prove the target reproduces the legacy number
  -- instead of silently replacing it.
  legacy_total_amount_cents INTEGER,

  source_file_name      TEXT,
  source_file_hash      TEXT,
  published_at          TEXT,
  published_by_user_id  TEXT REFERENCES users (id) ON DELETE SET NULL,
  -- OPEN DECISION (Phase 0): whether a published run is fully locked and
  -- corrections must go through a new revision.
  revision              INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  legacy_id             TEXT,
  legacy_row_ref        TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  UNIQUE (period_key, revision)
);

CREATE UNIQUE INDEX ux_payroll_runs_legacy_id
  ON payroll_runs (legacy_id)
  WHERE legacy_id IS NOT NULL;

CREATE INDEX ix_payroll_runs_period_status
  ON payroll_runs (period_key, status);

-- ---------------------------------------------------------------------
-- payslips
-- ---------------------------------------------------------------------
CREATE TABLE payslips (
  id                    TEXT PRIMARY KEY,
  payroll_run_id        TEXT NOT NULL REFERENCES payroll_runs (id) ON DELETE CASCADE,
  employee_id           TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  -- Denormalized on purpose so the employee payslip query is one index scan.
  period_key            TEXT NOT NULL
                          CHECK (period_key GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  gross_amount_cents       INTEGER NOT NULL DEFAULT 0,
  deductions_amount_cents  INTEGER NOT NULL DEFAULT 0,
  net_amount_cents         INTEGER NOT NULL DEFAULT 0,
  work_days            INTEGER CHECK (work_days IS NULL OR work_days >= 0),
  -- Legacy free text 'bank - account'. Retained because the xlsx export
  -- splits on ' - '; it is sensitive financial data.
  bank_transfer        TEXT,
  status               TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Published')),
  -- Filled only if the Phase 0 decision is "immutable PDF in R2".
  pdf_file_id          TEXT REFERENCES file_objects (id) ON DELETE SET NULL,
  legacy_id            TEXT,
  legacy_row_ref       TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  version              INTEGER NOT NULL DEFAULT 1,

  -- One payslip per employee per payroll run.
  UNIQUE (payroll_run_id, employee_id)
);

CREATE UNIQUE INDEX ux_payslips_legacy_id
  ON payslips (legacy_id)
  WHERE legacy_id IS NOT NULL;

-- Employee payslip history (docs 02 §11).
CREATE INDEX ix_payslips_employee_period
  ON payslips (employee_id, period_key DESC);

CREATE INDEX ix_payslips_run_status
  ON payslips (payroll_run_id, status);

-- ---------------------------------------------------------------------
-- payslip_components
-- Component registry is runtime-configurable in the legacy system via
-- Settings['payroll_components'], so the schema must not assume a fixed
-- column set. component_label is frozen at import so historical payslips
-- keep the label they were published with.
-- ---------------------------------------------------------------------
CREATE TABLE payslip_components (
  id                TEXT PRIMARY KEY,
  payslip_id        TEXT NOT NULL REFERENCES payslips (id) ON DELETE CASCADE,
  -- e.g. gaji, uang_makan, service_charge, overtime, tunjangan_jkn, pph21
  component_key     TEXT NOT NULL,
  component_label   TEXT NOT NULL,
  -- income | deduction
  component_type    TEXT NOT NULL CHECK (component_type IN ('income', 'deduction')),
  amount_cents      INTEGER NOT NULL DEFAULT 0,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  -- Legacy sheet column name this component was read from.
  legacy_column     TEXT,
  created_at        TEXT NOT NULL,
  UNIQUE (payslip_id, component_key)
);

CREATE INDEX ix_payslip_components_key
  ON payslip_components (component_key, component_type);

-- ---------------------------------------------------------------------
-- payroll_component_registry
-- Optional persisted copy of Settings['payroll_components'] so the import
-- is reproducible without re-reading the legacy sheet. Nullable rows mean
-- "no legacy registry was exported".
-- ---------------------------------------------------------------------
CREATE TABLE payroll_component_registry (
  id                TEXT PRIMARY KEY,
  component_key     TEXT NOT NULL UNIQUE,
  component_label   TEXT NOT NULL,
  component_type    TEXT NOT NULL CHECK (component_type IN ('income', 'deduction')),
  export_key        TEXT,
  aliases_json      TEXT,
  legacy_row_ref    TEXT,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
