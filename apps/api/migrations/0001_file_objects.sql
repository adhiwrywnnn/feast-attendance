-- =====================================================================
-- 0001_file_objects.sql
-- Area: file objects (R2 metadata only — never blobs, never base64)
-- Source of truth for this table: docs/cloudflare-migration/02-data-model.md §9
-- Legacy origin: Google Drive file IDs stored in
--   Users.ProfilePhoto, Attendance.CheckInPhoto, Attendance.CheckOutPhoto,
--   Requests.Attachment, Settings['payslip_*_file_id']
--
-- Why first: users / attendance / requests / payslips all reference
-- file_objects, so it must exist before any table carrying a FK to it.
-- =====================================================================

-- Object key convention (docs/cloudflare-migration/01 §7):
--   profiles/{employee-or-user-id}/{uuid}.{ext}
--   attendance/{yyyy}/{mm}/{employee-id}/{attendance-id}/{checkin-or-checkout}.{ext}
--   medical/{yyyy}/{request-id}/{uuid}.{ext}
--   payroll-assets/{kind}/{uuid}.{ext}
--   exports/{yyyy}/{mm}/{job-id}/{file-name}
-- Keys must never contain full name, phone, username or other sensitive text.
CREATE TABLE file_objects (
  id                  TEXT PRIMARY KEY,
  purpose             TEXT NOT NULL
                        CHECK (purpose IN (
                          'profile',
                          'attendance_checkin',
                          'attendance_checkout',
                          'medical',
                          'payroll_asset',
                          'payslip_pdf',
                          'export'
                        )),
  bucket_name         TEXT NOT NULL,
  object_key          TEXT NOT NULL,
  -- Forward references are intentional: users.profile_file_id points back
  -- to this table, so the two tables form a nullable ownership cycle.
  owner_user_id       TEXT REFERENCES users (id) ON DELETE SET NULL,
  owner_employee_id   TEXT REFERENCES employees (id) ON DELETE SET NULL,
  content_type        TEXT NOT NULL,
  byte_size           INTEGER NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  checksum_sha256     TEXT,
  original_name_safe  TEXT,
  -- Transition-only reference. Nullable, and never an authorization input.
  legacy_drive_id     TEXT,
  -- Migration/import lifecycle:
  --   pending_upload -> active only after byte size + checksum verification
  --   active -> deleting -> deleted | failed
  state               TEXT NOT NULL DEFAULT 'pending_upload'
                        CHECK (state IN (
                          'pending_upload',
                          'active',
                          'deleting',
                          'deleted',
                          'failed',
                          'quarantined'
                        )),
  retention_class     TEXT,
  -- Provenance of the import that produced/verified this row.
  source_migration_run_id TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  expires_at          TEXT,
  deleted_at          TEXT,
  UNIQUE (bucket_name, object_key)
);

-- A Drive file maps to at most one R2 object; guarantees manifest idempotency.
CREATE UNIQUE INDEX ux_file_objects_legacy_drive_id
  ON file_objects (legacy_drive_id)
  WHERE legacy_drive_id IS NOT NULL;

-- Cleanup/retention cron scans (docs 02 §11).
CREATE INDEX ix_file_objects_state_expires
  ON file_objects (state, expires_at);

CREATE INDEX ix_file_objects_owner_employee
  ON file_objects (owner_employee_id, purpose, state);

CREATE INDEX ix_file_objects_owner_user
  ON file_objects (owner_user_id, purpose, state);

-- Referential-integrity checks in reconciliation.
CREATE INDEX ix_file_objects_purpose
  ON file_objects (purpose, state);

CREATE INDEX ix_file_objects_migration_run
  ON file_objects (source_migration_run_id);
