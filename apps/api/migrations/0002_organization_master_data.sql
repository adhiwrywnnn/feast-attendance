-- =====================================================================
-- 0002_organization_master_data.sql
-- Area: organization / master data
-- Source: docs/cloudflare-migration/02-data-model.md §4
-- Legacy sheets: Departments, Positions, ShiftMaster, Employees
--
-- Comes before 0003 because users.department_id and users.employee_id
-- both point into this migration.
-- =====================================================================

-- ---------------------------------------------------------------------
-- departments
-- ---------------------------------------------------------------------
CREATE TABLE departments (
  id                TEXT PRIMARY KEY,
  -- Business/legacy ID kept for reconciliation, e.g. 'DEP0'.
  legacy_id         TEXT,
  legacy_row_ref    TEXT,
  name              TEXT NOT NULL,
  normalized_name   TEXT NOT NULL,
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (normalized_name)
);

CREATE UNIQUE INDEX ux_departments_legacy_id
  ON departments (legacy_id)
  WHERE legacy_id IS NOT NULL;

-- ---------------------------------------------------------------------
-- positions
-- Legacy PositionID looks like 'POSKitchen0'; Name may repeat across
-- departments, hence the (department_id, normalized_name) unique pair.
-- ---------------------------------------------------------------------
CREATE TABLE positions (
  id                TEXT PRIMARY KEY,
  legacy_id         TEXT,
  legacy_row_ref    TEXT,
  name              TEXT NOT NULL,
  normalized_name   TEXT NOT NULL,
  department_id     TEXT REFERENCES departments (id) ON DELETE SET NULL,
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (department_id, normalized_name)
);

CREATE UNIQUE INDEX ux_positions_legacy_id
  ON positions (legacy_id)
  WHERE legacy_id IS NOT NULL;

CREATE INDEX ix_positions_department
  ON positions (department_id, is_active);

-- ---------------------------------------------------------------------
-- shifts
-- Overnight is derived at calculation time: end_time <= start_time means
-- the shift ends on the next calendar day (legacy OVERNIGHT_SHIFT_CODES
-- is only a classification hint and is NOT persisted here).
-- Times are business-zone 'HH:MM' strings, never timestamps.
-- ---------------------------------------------------------------------
CREATE TABLE shifts (
  id                TEXT PRIMARY KEY,
  code              TEXT NOT NULL,
  name              TEXT NOT NULL,
  legacy_row_ref    TEXT,
  start_time        TEXT CHECK (start_time IS NULL OR start_time GLOB '[0-2][0-9]:[0-5][0-9]'),
  end_time          TEXT CHECK (end_time IS NULL OR end_time GLOB '[0-2][0-9]:[0-5][0-9]'),
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (code)
);

-- ---------------------------------------------------------------------
-- employees
-- employee_number is legacy 'FU-####' (only 9000 values, collisions are
-- possible in the legacy sheet). It is UNIQUE in D1, so the importer must
-- detect collisions up front and route them to the exception register
-- instead of letting a UNIQUE violation abort the run.
-- ---------------------------------------------------------------------
CREATE TABLE employees (
  id                TEXT PRIMARY KEY,
  -- Legacy 'EMP-XXXXXXXX' business ID; the historical join key everywhere.
  legacy_id         TEXT,
  employee_number   TEXT NOT NULL,
  full_name         TEXT NOT NULL,
  nickname          TEXT,
  department_id     TEXT REFERENCES departments (id) ON DELETE SET NULL,
  position_id       TEXT REFERENCES positions (id) ON DELETE SET NULL,
  -- Department/position free text as it appeared in the sheet, kept so
  -- unmatched legacy values stay auditable instead of being dropped.
  department_legacy_name TEXT,
  position_legacy_name   TEXT,
  hire_date         TEXT,
  phone             TEXT,
  email             TEXT,
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  legacy_row_ref    TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  UNIQUE (employee_number)
);

CREATE UNIQUE INDEX ux_employees_legacy_id
  ON employees (legacy_id)
  WHERE legacy_id IS NOT NULL;

-- Directory / report filter (docs 02 §11).
CREATE INDEX ix_employees_department_active
  ON employees (department_id, is_active);

CREATE INDEX ix_employees_active
  ON employees (is_active, full_name);
