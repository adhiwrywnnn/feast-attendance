-- =====================================================================
-- 0005_attendance.sql
-- Area: attendance
-- Source: docs/cloudflare-migration/02-data-model.md §6
-- Legacy sheet: Attendance (AttendanceID, EmployeeID, Date, ShiftCode,
--   CheckInTime, CheckInLat, CheckInLng, CheckInGps, CheckInPhoto,
--   CheckInNote, CheckOutTime, CheckOutLat, CheckOutLng, CheckOutGps,
--   CheckOutPhoto, CheckOutNote, Status, LateMin, EarlyMin)
--
-- work_date is the business date derived from the legacy Date column.
-- For overnight shifts it is the SHIFT date, which is what makes the
-- (employee_id, work_date) uniqueness below safe. OPEN DECISION (Phase 0):
-- whether an overnight shift may occupy two business dates.
-- =====================================================================

CREATE TABLE attendance_records (
  id                    TEXT PRIMARY KEY,
  employee_id           TEXT NOT NULL REFERENCES employees (id) ON DELETE CASCADE,
  work_date             TEXT NOT NULL
                          CHECK (work_date GLOB '[0-9][0-9][0-9][0-9]-[0-2][0-9]-[0-3][0-9]'),
  shift_code            TEXT,
  shift_id              TEXT REFERENCES shifts (id) ON DELETE SET NULL,

  -- Check-in. Times are stored as UTC instants; the business-local
  -- projection is derived at read time using Asia/Makassar.
  checkin_at            TEXT,
  -- Precise GPS. Restricted access, never logged, never in audit metadata.
  -- OPEN DECISION (Phase 0): full / rounded / purged-after-period.
  checkin_lat           REAL CHECK (checkin_lat IS NULL OR (checkin_lat BETWEEN -90 AND 90)),
  checkin_lng           REAL CHECK (checkin_lng IS NULL OR (checkin_lng BETWEEN -180 AND 180)),
  checkin_accuracy_m    REAL CHECK (checkin_accuracy_m IS NULL OR checkin_accuracy_m >= 0),
  -- Legacy CheckInGps free-text verdict, kept verbatim for audit.
  checkin_gps_status    TEXT,
  checkin_file_id       TEXT REFERENCES file_objects (id) ON DELETE SET NULL,
  checkin_note          TEXT,

  checkout_at           TEXT,
  checkout_lat          REAL CHECK (checkout_lat IS NULL OR (checkout_lat BETWEEN -90 AND 90)),
  checkout_lng          REAL CHECK (checkout_lng IS NULL OR (checkout_lng BETWEEN -180 AND 180)),
  checkout_accuracy_m   REAL CHECK (checkout_accuracy_m IS NULL OR checkout_accuracy_m >= 0),
  checkout_gps_status   TEXT,
  checkout_file_id      TEXT REFERENCES file_objects (id) ON DELETE SET NULL,
  checkout_note         TEXT,

  -- Legacy status vocabulary: On Time | Late | Early Leave | Incomplete
  -- | Libur | On Call. Kept as free text with a CHECK so an unexpected
  -- legacy value surfaces as an import exception instead of being lost.
  status                TEXT CHECK (status IS NULL OR status IN (
                            'On Time', 'Late', 'Early Leave', 'Incomplete',
                            'Libur', 'On Call'
                          )),
  -- Historical facts from the sheet. Deliberately NOT recomputed at import:
  -- the shift times in ShiftMaster may have changed since the check-in.
  late_minutes          INTEGER CHECK (late_minutes IS NULL OR late_minutes >= 0),
  early_minutes         INTEGER CHECK (early_minutes IS NULL OR early_minutes >= 0),

  -- employee | auto_fill | correction | migration
  record_origin         TEXT NOT NULL DEFAULT 'migration'
                          CHECK (record_origin IN ('employee', 'auto_fill', 'correction', 'migration')),
  legacy_id             TEXT,
  legacy_row_ref        TEXT,
  version               INTEGER NOT NULL DEFAULT 1,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,

  -- THE constraint the migration must not violate.
  UNIQUE (employee_id, work_date)
);

CREATE UNIQUE INDEX ux_attendance_records_legacy_id
  ON attendance_records (legacy_id)
  WHERE legacy_id IS NOT NULL;

-- Manager dashboard by date + status (docs 02 §11).
CREATE INDEX ix_attendance_records_date_status
  ON attendance_records (work_date, status);

-- Employee history (docs 02 §11).
CREATE INDEX ix_attendance_records_employee_date
  ON attendance_records (employee_id, work_date DESC);

CREATE INDEX ix_attendance_records_record_origin
  ON attendance_records (record_origin, work_date);

-- ---------------------------------------------------------------------
-- attendance_events
-- Append-only timeline so a record updated many times stays auditable.
-- ---------------------------------------------------------------------
CREATE TABLE attendance_events (
  id                    TEXT PRIMARY KEY,
  attendance_record_id  TEXT NOT NULL REFERENCES attendance_records (id) ON DELETE CASCADE,
  -- checkin | checkout | photo_replaced | correction_applied
  -- | status_recomputed | auto_fill
  event_type            TEXT NOT NULL CHECK (event_type IN (
                          'checkin', 'checkout', 'photo_replaced',
                          'correction_applied', 'status_recomputed', 'auto_fill'
                        )),
  occurred_at           TEXT NOT NULL,
  actor_user_id         TEXT REFERENCES users (id) ON DELETE SET NULL,
  request_id            TEXT,
  -- Minimal audit context. Never precise GPS, never image bytes.
  detail_json           TEXT,
  created_at            TEXT NOT NULL
);

CREATE INDEX ix_attendance_events_record
  ON attendance_events (attendance_record_id, occurred_at);

CREATE INDEX ix_attendance_events_type_date
  ON attendance_events (event_type, occurred_at);

-- Import idempotency for backfilled event rows.
CREATE UNIQUE INDEX ux_attendance_events_dedupe
  ON attendance_events (attendance_record_id, event_type, occurred_at);
