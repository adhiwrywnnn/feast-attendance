-- =====================================================================
-- 0006_requests_effects_leave.sql
-- Area: requests / effects / leave ledger
-- Source: docs/cloudflare-migration/02-data-model.md §7
-- Legacy sheets: Requests (20 cols), LeaveBalance
--                 (EmployeeID, Year, Quota, Used, Adjusted)
--
-- Legacy request types: Leave, Overtime, Correction, PH, ChangeShift,
--   SickLeave, ShiftSwap, EarlyLeave. PH and Overtime have no approval
--   effect handler in RequestService.gs; they are still valid records.
-- =====================================================================

CREATE TABLE requests (
  id                    TEXT PRIMARY KEY,
  employee_id           TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  request_type          TEXT NOT NULL CHECK (request_type IN (
                          'Leave', 'Overtime', 'Correction', 'PH',
                          'ChangeShift', 'SickLeave', 'ShiftSwap', 'EarlyLeave'
                        )),
  submitted_at          TEXT NOT NULL,
  date_start            TEXT,
  date_end              TEXT,
  -- 'HH:MM' business-local strings for overtime/correction windows.
  time_start            TEXT,
  time_end              TEXT,
  requested_shift_code  TEXT,
  target_shift_code      TEXT,
  counterpart_employee_id TEXT REFERENCES employees (id) ON DELETE SET NULL,
  counterpart_legacy_name TEXT,
  reason                TEXT,
  -- Points at file_objects, never at a Drive ID directly.
  attachment_file_id    TEXT REFERENCES file_objects (id) ON DELETE SET NULL,
  -- Legacy Attachment held a Drive ID, or for old rows a raw data: URI.
  attachment_legacy_ref TEXT,
  -- Pending | Approved | Rejected | Cancelled
  status                TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN (
                          'Pending', 'Approved', 'Rejected', 'Cancelled'
                        )),
  reviewed_by_user_id   TEXT REFERENCES users (id) ON DELETE SET NULL,
  reviewed_at           TEXT,
  review_note           TEXT,
  legacy_id             TEXT,
  legacy_row_ref        TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  version               INTEGER NOT NULL DEFAULT 1
);

CREATE UNIQUE INDEX ux_requests_legacy_id
  ON requests (legacy_id)
  WHERE legacy_id IS NOT NULL;

CREATE INDEX ix_requests_employee_submitted
  ON requests (employee_id, submitted_at DESC);

CREATE INDEX ix_requests_status_submitted
  ON requests (status, submitted_at);

CREATE INDEX ix_requests_date_range
  ON requests (date_start, date_end);

CREATE INDEX ix_requests_type_status
  ON requests (request_type, status);

-- ---------------------------------------------------------------------
-- request_effects
-- One row per applied effect. idempotency_key is what makes approval
-- retry-safe: a repeated approval hits the UNIQUE constraint instead of
-- applying a second leave debit or a second roster write.
-- ---------------------------------------------------------------------
CREATE TABLE request_effects (
  id                TEXT PRIMARY KEY,
  request_id        TEXT NOT NULL REFERENCES requests (id) ON DELETE CASCADE,
  -- leave_debit | roster_change | attendance_correction | shift_swap
  -- | early_leave | sick_leave_placeholders
  effect_type       TEXT NOT NULL,
  -- pending | applied | failed | reversed
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                      'pending', 'applied', 'failed', 'reversed'
                    )),
  applied_at        TEXT,
  applied_by_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  before_snapshot_json TEXT,
  after_snapshot_json  TEXT,
  idempotency_key   TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (idempotency_key)
);

CREATE INDEX ix_request_effects_request
  ON request_effects (request_id, status);

CREATE INDEX ix_request_effects_status_type
  ON request_effects (status, effect_type, applied_at);

-- ---------------------------------------------------------------------
-- leave_balances
-- Legacy has no Available column; it is derived as
--   available = quota + adjusted - used
-- Legacy rows are keyed (EmployeeID, Year) with no uniqueness, and
-- setLeaveQuota matched on EmployeeID only — so duplicate legacy rows are
-- an expected exception, not a surprise.
-- ---------------------------------------------------------------------
CREATE TABLE leave_balances (
  id                TEXT PRIMARY KEY,
  employee_id       TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  -- Business year in Asia/Makassar.
  balance_year      INTEGER NOT NULL CHECK (balance_year BETWEEN 2000 AND 2999),
  quota_days        INTEGER NOT NULL DEFAULT 0 CHECK (quota_days >= 0),
  used_days         INTEGER NOT NULL DEFAULT 0 CHECK (used_days >= 0),
  adjusted_days     INTEGER NOT NULL DEFAULT 0,
  legacy_row_ref    TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (employee_id, balance_year)
);

CREATE INDEX ix_leave_balances_year
  ON leave_balances (balance_year, employee_id);

-- ---------------------------------------------------------------------
-- leave_ledger
-- Append-only explanation of every balance change. migration_opening
-- rows are what let reconciliation prove that a legacy Used value was
-- reproduced rather than invented.
-- ---------------------------------------------------------------------
CREATE TABLE leave_ledger (
  id                TEXT PRIMARY KEY,
  employee_id       TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  balance_year      INTEGER NOT NULL CHECK (balance_year BETWEEN 2000 AND 2999),
  -- allocation | approved_leave_debit | adjustment | reversal
  -- | migration_opening
  entry_type        TEXT NOT NULL CHECK (entry_type IN (
                      'allocation', 'approved_leave_debit', 'adjustment',
                      'reversal', 'migration_opening'
                    )),
  -- Signed day delta. Applied to Used for debit-type entries.
  days_delta        INTEGER NOT NULL,
  quota_after       INTEGER,
  used_after        INTEGER,
  request_id        TEXT REFERENCES requests (id) ON DELETE SET NULL,
  request_effect_id TEXT REFERENCES request_effects (id) ON DELETE SET NULL,
  reason            TEXT,
  -- Unique per business change so a replayed approval cannot double-post.
  idempotency_key   TEXT,
  actor_user_id     TEXT REFERENCES users (id) ON DELETE SET NULL,
  occurred_at       TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  UNIQUE (idempotency_key)
);

CREATE INDEX ix_leave_ledger_employee_year
  ON leave_ledger (employee_id, balance_year, occurred_at);

CREATE INDEX ix_leave_ledger_request
  ON leave_ledger (request_id);

CREATE INDEX ix_leave_ledger_entry_type
  ON leave_ledger (entry_type, occurred_at);
