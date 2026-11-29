-- =====================================================================
-- 0013_policy_controls.sql
-- Area: retention, legal holds, GPS lifecycle, payroll corrections
-- Business decisions: docs/cloudflare-migration/08-policy-decisions.md
-- =====================================================================

-- Precise GPS is retained with the same roster-period expiry as attendance
-- selfies. `gps_purged_at` is operational evidence and never contains the
-- purged coordinates.
ALTER TABLE attendance_records ADD COLUMN gps_expires_at TEXT;
ALTER TABLE attendance_records ADD COLUMN gps_purged_at TEXT;

CREATE INDEX ix_attendance_records_gps_expiry
  ON attendance_records (gps_expires_at, gps_purged_at);

-- An audit row remains append-only. This table records that an external or
-- separate archive copy exists without mutating the source event.
CREATE TABLE audit_event_archives (
  audit_event_id    TEXT PRIMARY KEY REFERENCES audit_events (id) ON DELETE RESTRICT,
  archived_at       TEXT NOT NULL,
  archive_ref       TEXT NOT NULL,
  content_checksum  TEXT,
  created_at        TEXT NOT NULL
);

CREATE INDEX ix_audit_event_archives_archived_at
  ON audit_event_archives (archived_at);

-- Generic target references allow one hold to protect a file, record, or
-- related business object. Domain code validates the target exists before
-- writing the row; the table intentionally avoids polymorphic foreign keys.
CREATE TABLE legal_holds (
  id                  TEXT PRIMARY KEY,
  target_type         TEXT NOT NULL CHECK (target_type IN (
                          'all', 'file_object', 'attendance_record',
                          'attendance_gps', 'request', 'audit_event',
                          'payroll_run', 'payslip', 'roster_entry', 'employee'
                        )),
  target_id           TEXT NOT NULL,
  reason              TEXT NOT NULL,
  placed_by_user_id   TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  placed_at           TEXT NOT NULL,
  released_by_user_id TEXT REFERENCES users (id) ON DELETE RESTRICT,
  released_at         TEXT,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'released')),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  CHECK (
    (status = 'active' AND released_by_user_id IS NULL AND released_at IS NULL)
    OR
    (status = 'released' AND released_by_user_id IS NOT NULL AND released_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_legal_holds_active_target
  ON legal_holds (target_type, target_id)
  WHERE status = 'active';

CREATE INDEX ix_legal_holds_target
  ON legal_holds (target_type, target_id, status);

-- A correction always produces a new payroll revision. The approval record is
-- separate so a pending/rejected request cannot be mistaken for a published
-- run. Only Administrator/Payroll handlers may create or review these rows.
CREATE TABLE payroll_correction_approvals (
  id                    TEXT PRIMARY KEY,
  payroll_run_id        TEXT NOT NULL REFERENCES payroll_runs (id) ON DELETE RESTRICT,
  base_revision         INTEGER NOT NULL CHECK (base_revision >= 1),
  proposed_revision     INTEGER NOT NULL CHECK (proposed_revision > base_revision),
  reason                TEXT NOT NULL,
  requested_by_user_id  TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  requested_at          TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'Pending'
                        CHECK (status IN ('Pending', 'Approved', 'Rejected', 'Cancelled')),
  reviewed_by_user_id   TEXT REFERENCES users (id) ON DELETE RESTRICT,
  reviewed_at           TEXT,
  review_note           TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  UNIQUE (payroll_run_id, proposed_revision)
);

CREATE INDEX ix_payroll_correction_approvals_status
  ON payroll_correction_approvals (status, requested_at);

ALTER TABLE payroll_runs ADD COLUMN correction_parent_run_id TEXT REFERENCES payroll_runs (id) ON DELETE RESTRICT;
ALTER TABLE payroll_runs ADD COLUMN correction_approval_id TEXT REFERENCES payroll_correction_approvals (id) ON DELETE RESTRICT;

CREATE INDEX ix_payroll_runs_correction_parent
  ON payroll_runs (correction_parent_run_id, revision);
