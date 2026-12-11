/** Read-only D1 repository for legacy attendance history RPCs. */

import { all, first, hasDatabase, transaction } from '../../platform/db.mjs';
import { randomId } from '../../platform/http.mjs';
import { OVERNIGHT_SHIFT_CODES } from '../../shared/legacy-constants.mjs';
import { attendanceRetentionExpiry } from '../../../../../packages/policy/retention.mjs';
import {
  DEFAULT_LATE_TOLERANCE_MINUTES,
  toLegacyAttendanceHistoryRow,
} from './domain.mjs';

const TEAM_HISTORY_LIMIT = 1_000;

function requireDatabase(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
}

async function lateTolerance(env) {
  const setting = await first(
    env,
    `SELECT value_text, value_json FROM app_settings
      WHERE setting_key = 'late_tolerance_min' LIMIT 1`,
  );
  if (!setting) return DEFAULT_LATE_TOLERANCE_MINUTES;
  const value = setting?.value_text ?? setting?.value_json;
  return Number(value);
}

async function historyRows(env, { employeeLegacyId = null, limit = null } = {}) {
  requireDatabase(env);
  const scoped = employeeLegacyId !== null;
  const where = scoped ? 'WHERE e.legacy_id = ?' : '';
  const limitSql = limit === null ? '' : 'LIMIT ?';
  const params = [];
  if (scoped) params.push(employeeLegacyId);
  if (limit !== null) params.push(limit);

  const rows = await all(
    env,
    `SELECT a.id AS attendance_id, a.legacy_id AS attendance_legacy_id,
            e.legacy_id AS employee_legacy_id, a.work_date, a.shift_code,
            a.checkin_at, a.checkin_gps_status, a.checkin_file_id,
            a.checkout_at, a.checkout_gps_status, a.checkout_file_id,
            a.status, a.late_minutes, a.early_minutes,
            s.start_time AS shift_start_time, s.end_time AS shift_end_time
       FROM attendance_records a
       JOIN employees e ON e.id = a.employee_id
       LEFT JOIN shifts s ON s.code = a.shift_code
       ${where}
      ORDER BY a.work_date DESC, COALESCE(a.checkin_at, a.checkout_at, '') DESC,
               a.id DESC
      ${limitSql}`,
    params,
  );
  if (!rows.length) return [];
  const tolerance = await lateTolerance(env);
  return rows.map((row) => toLegacyAttendanceHistoryRow(row, tolerance));
}

/** Legacy self history. A valid session without an employee safely receives []. */
export async function myAttendanceHistory(env, employeeLegacyId) {
  if (!employeeLegacyId) return [];
  return historyRows(env, { employeeLegacyId: String(employeeLegacyId) });
}

/** Legacy team history is bounded to the latest 1,000 business-date rows. */
export async function teamAttendanceHistory(env) {
  return historyRows(env, { limit: TEAM_HISTORY_LIMIT });
}

const DEFAULT_GPS_RADIUS_METERS = 100;

export class AttendanceConfigurationError extends Error {
  constructor() {
    super('attendance_configuration_unavailable');
    this.name = 'AttendanceConfigurationError';
  }
}

function numericSetting(row, fallback = null) {
  if (!row) return fallback;
  const raw = row.value_text ?? row.value_json;
  const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  return Number.isFinite(value) ? value : null;
}

async function readSettingNumber(env, key, fallback = null) {
  return numericSetting(await first(
    env,
    'SELECT value_text, value_json FROM app_settings WHERE setting_key = ? LIMIT 1',
    [key],
  ), fallback);
}

/** The Worker deliberately has no compiled-in office coordinates. */
export async function attendanceLocationConfig(env) {
  requireDatabase(env);
  const [officeLat, officeLng, configuredRadius] = await Promise.all([
    readSettingNumber(env, 'restaurant_lat'),
    readSettingNumber(env, 'restaurant_lng'),
    readSettingNumber(env, 'gps_radius_m', DEFAULT_GPS_RADIUS_METERS),
  ]);
  if (officeLat === null || officeLat < -90 || officeLat > 90
      || officeLng === null || officeLng < -180 || officeLng > 180
      || configuredRadius === null || configuredRadius < 0) {
    throw new AttendanceConfigurationError();
  }
  return { officeLat, officeLng, radiusM: configuredRadius };
}

/** Missing tolerance uses the legacy default; a malformed value behaved as zero in GAS. */
export async function attendanceLateTolerance(env) {
  requireDatabase(env);
  const value = await readSettingNumber(env, 'late_tolerance_min', DEFAULT_LATE_TOLERANCE_MINUTES);
  return value === null ? 0 : value;
}

export async function attendanceEmployee(env, employeeLegacyId) {
  requireDatabase(env);
  if (!employeeLegacyId) return null;
  return first(
    env,
    'SELECT id, legacy_id FROM employees WHERE legacy_id = ? LIMIT 1',
    [String(employeeLegacyId)],
  );
}

/** Resolve the check-in photo target by its legacy or internal attendance ID. */
export async function attendancePhotoRecord(env, attendanceId) {
  requireDatabase(env);
  return first(
    env,
    `SELECT a.id, a.legacy_id, a.employee_id, a.work_date, a.checkin_at,
            a.checkin_file_id, a.checkin_note, a.checkout_note,
            e.legacy_id AS employee_legacy_id,
            f.purpose AS photo_purpose, f.bucket_name AS photo_bucket_name,
            f.object_key AS photo_object_key, f.content_type AS photo_content_type,
            f.byte_size AS photo_byte_size, f.checksum_sha256 AS photo_checksum_sha256,
            f.state AS photo_state
       FROM attendance_records a
       JOIN employees e ON e.id = a.employee_id
       LEFT JOIN file_objects f
         ON f.id = a.checkin_file_id AND f.purpose = 'attendance_checkin'
      WHERE a.id = ? OR a.legacy_id = ?
      LIMIT 1`,
    [String(attendanceId), String(attendanceId)],
  );
}

function fileObjectValues({
  fileId,
  bucketName,
  objectKey,
  ownerUserId,
  ownerEmployeeId,
  contentType,
  byteSize,
  checksum,
  now,
  expiresAt,
}) {
  return [
    fileId,
    bucketName,
    objectKey,
    ownerUserId,
    ownerEmployeeId,
    contentType,
    byteSize,
    checksum,
    now,
    now,
    expiresAt,
  ];
}

const ATTENDANCE_PHOTO_DIRECTIONS = Object.freeze({
  checkin: {
    purpose: 'attendance_checkin',
    timestampColumn: 'checkin_at',
    fileColumn: 'checkin_file_id',
    auditId: (attendanceId) => `attendance_photo_audit_${attendanceId}`,
    auditSummary: 'Foto check-in tersimpan.',
  },
  checkout: {
    purpose: 'attendance_checkout',
    timestampColumn: 'checkout_at',
    fileColumn: 'checkout_file_id',
    auditId: (attendanceId) => `attendance_checkout_photo_audit_${attendanceId}`,
    auditSummary: 'Foto check-out tersimpan.',
  },
});

function attendancePhotoDirection(photoDirection) {
  const direction = ATTENDANCE_PHOTO_DIRECTIONS[photoDirection];
  if (!direction) throw new TypeError('invalid attendance photo direction');
  return direction;
}

/** Save metadata, activate the verified R2 object, link it, and audit atomically. */
export async function persistAttendancePhoto(env, {
  attendance,
  fileId,
  bucketName,
  objectKey,
  ownerUserId,
  actorRole,
  contentType,
  byteSize,
  checksum,
  now,
  expiresAt,
  requestId,
  photoDirection,
}) {
  requireDatabase(env);
  const direction = attendancePhotoDirection(photoDirection);
  const values = fileObjectValues({
    fileId,
    bucketName,
    objectKey,
    ownerUserId,
    ownerEmployeeId: attendance.employee_id,
    contentType,
    byteSize,
    checksum,
    now,
    expiresAt,
  });
  const fileValues = [values[0], direction.purpose, ...values.slice(1)];
  const results = await transaction(env, [
    {
      sql: `INSERT INTO file_objects
              (id, purpose, bucket_name, object_key, owner_user_id, owner_employee_id,
               content_type, byte_size, checksum_sha256, state, retention_class,
               created_at, updated_at, expires_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_upload', 'selfie', ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM attendance_records
                 WHERE id = ? AND employee_id = ?
                   AND COALESCE(${direction.timestampColumn}, '') <> ''
                   AND (${direction.fileColumn} IS NULL OR ${direction.fileColumn} = ?)
              )
            ON CONFLICT(id) DO UPDATE SET
              bucket_name = excluded.bucket_name,
              object_key = excluded.object_key,
              owner_user_id = excluded.owner_user_id,
              owner_employee_id = excluded.owner_employee_id,
              content_type = excluded.content_type,
              byte_size = excluded.byte_size,
              checksum_sha256 = excluded.checksum_sha256,
              state = 'pending_upload',
              retention_class = excluded.retention_class,
              updated_at = excluded.updated_at,
              expires_at = excluded.expires_at,
              deleted_at = NULL`,
      params: [...fileValues, attendance.id, attendance.employee_id, fileId],
    },
    {
      sql: `UPDATE file_objects
               SET state = 'active', updated_at = ?
             WHERE id = ? AND bucket_name = ? AND object_key = ?
               AND state = 'pending_upload'`,
      params: [now, fileId, bucketName, objectKey],
    },
    {
      sql: `UPDATE attendance_records
               SET ${direction.fileColumn} = ?, updated_at = ?, version = version + 1
             WHERE id = ? AND employee_id = ?
               AND COALESCE(${direction.timestampColumn}, '') <> ''
               AND (${direction.fileColumn} IS NULL OR ${direction.fileColumn} = ?)`,
      params: [fileId, now, attendance.id, attendance.employee_id, fileId],
    },
    {
      sql: `INSERT INTO audit_events
              (id, occurred_at, actor_user_id, actor_role, action, target_type,
               target_id, request_id, summary, created_at)
            SELECT ?, ?, ?, ?, 'ATTENDANCE_PHOTO_UPLOADED', 'attendance_record',
                   ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM attendance_records a
               JOIN file_objects f ON f.id = a.${direction.fileColumn} AND f.state = 'active'
                WHERE a.id = ? AND a.${direction.fileColumn} = ? AND f.purpose = ?
             )
            ON CONFLICT(id) DO NOTHING`,
      params: [
        direction.auditId(attendance.id),
        now,
        ownerUserId,
        actorRole,
        attendance.id,
        requestId,
        direction.auditSummary,
        now,
        attendance.id,
        fileId,
        direction.purpose,
      ],
    },
  ]);
  return Number(results?.[2]?.meta?.changes ?? results?.[2]?.changes ?? 0) === 1;
}

/** Record a failed R2 upload without ever storing the submitted bytes. */
export async function failAttendancePhoto(env, {
  attendance,
  fileId,
  bucketName,
  objectKey,
  ownerUserId,
  contentType,
  byteSize,
  checksum,
  now,
  expiresAt,
  photoDirection,
}) {
  requireDatabase(env);
  const direction = attendancePhotoDirection(photoDirection);
  const values = fileObjectValues({
    fileId,
    bucketName,
    objectKey,
    ownerUserId,
    ownerEmployeeId: attendance.employee_id,
    contentType,
    byteSize,
    checksum,
    now,
    expiresAt,
  });
  await env.DB.prepare(
    `INSERT INTO file_objects
       (id, purpose, bucket_name, object_key, owner_user_id, owner_employee_id,
        content_type, byte_size, checksum_sha256, state, retention_class,
        created_at, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', 'selfie', ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       bucket_name = excluded.bucket_name,
       object_key = excluded.object_key,
       owner_user_id = excluded.owner_user_id,
       owner_employee_id = excluded.owner_employee_id,
       content_type = excluded.content_type,
       byte_size = excluded.byte_size,
       checksum_sha256 = excluded.checksum_sha256,
       state = 'failed',
       updated_at = excluded.updated_at,
       expires_at = excluded.expires_at`,
  ).bind(
    values[0],
    direction.purpose,
    ...values.slice(1),
  ).run();
}

/** Resolve today's roster code the same way AttendanceService.gs resolves ShiftMaster. */
export async function attendanceShiftForDate(env, employeeId, workDate) {
  requireDatabase(env);
  const row = await first(
    env,
    `SELECT master.id AS shift_id, master.code AS shift_code,
            master.start_time, master.end_time
       FROM roster_entries roster
       LEFT JOIN shifts linked ON linked.id = roster.shift_id
       LEFT JOIN shifts master
         ON master.code = COALESCE(NULLIF(trim(roster.shift_code), ''), linked.code)
      WHERE roster.employee_id = ? AND roster.work_date = ?
      LIMIT 1`,
    [employeeId, workDate],
  );
  if (!row?.shift_code) return null;
  return {
    id: String(row.shift_id),
    code: String(row.shift_code),
    start_time: row.start_time,
    end_time: row.end_time,
  };
}

export async function attendanceShiftByCode(env, code) {
  requireDatabase(env);
  if (!code) return null;
  const row = await first(
    env,
    `SELECT id, code, start_time, end_time
       FROM shifts
      WHERE code = ?
      LIMIT 1`,
    [String(code)],
  );
  if (!row) return null;
  return {
    id: String(row.id),
    code: String(row.code),
    start_time: row.start_time,
    end_time: row.end_time,
  };
}

export async function attendanceForDate(env, employeeId, workDate) {
  requireDatabase(env);
  return first(
    env,
    `SELECT id, legacy_id, employee_id, work_date, shift_code, shift_id,
            checkin_at, checkout_at, status, late_minutes, early_minutes,
            created_at, updated_at
       FROM attendance_records
      WHERE employee_id = ? AND work_date = ?
      LIMIT 1`,
    [employeeId, workDate],
  );
}

export async function openOvernightAttendance(env, employeeId, workDate) {
  requireDatabase(env);
  const marks = OVERNIGHT_SHIFT_CODES.map(() => '?').join(', ');
  return first(
    env,
    `SELECT id, legacy_id, employee_id, work_date, shift_code, shift_id,
            checkin_at, checkout_at, status, late_minutes, early_minutes,
            created_at, updated_at
       FROM attendance_records
      WHERE employee_id = ? AND work_date = ?
        AND shift_code IN (${marks})
        AND COALESCE(checkout_at, '') = ''
      LIMIT 1`,
    [employeeId, workDate, ...OVERNIGHT_SHIFT_CODES],
  );
}

function mutationChanges(result) {
  return Number(result?.meta?.changes ?? result?.changes ?? 0);
}

function auditMetadata({ workDate, status, lateMinutes, earlyMinutes }) {
  return JSON.stringify({
    work_date: workDate,
    gps_status: 'Valid',
    status,
    late_minutes: lateMinutes,
    early_minutes: earlyMinutes,
  });
}

function attendanceEventStatement({
  eventId,
  attendanceId,
  eventType,
  now,
  actorUserId,
  requestId,
  workDate,
  status,
  lateMinutes,
  earlyMinutes,
}) {
  const detail = JSON.stringify({
    work_date: workDate,
    gps_status: 'Valid',
    status,
    late_minutes: lateMinutes,
    early_minutes: earlyMinutes,
  });
  return {
    sql: `INSERT INTO attendance_events
            (id, attendance_record_id, event_type, occurred_at, actor_user_id,
             request_id, detail_json, created_at)
          SELECT ?, record.id, ?, ?, ?, ?, ?, ?
            FROM attendance_records record
           WHERE record.id = ? AND changes() = 1
          ON CONFLICT(attendance_record_id, event_type, occurred_at) DO NOTHING`,
    params: [eventId, eventType, now, actorUserId, requestId, detail, now, attendanceId],
  };
}

function auditStatement({
  auditId,
  now,
  actorUserId,
  actorLabel,
  actorRole,
  action,
  attendanceId,
  requestId,
  summary,
  metadata,
}) {
  return {
    sql: `INSERT INTO audit_events
            (id, occurred_at, actor_user_id, actor_label, actor_role, action,
             target_type, target_id, request_id, summary, metadata_json, created_at)
          SELECT ?, ?, ?, ?, ?, ?, 'attendance_record', ?, ?, ?, ?, ?
           WHERE changes() = 1`,
    params: [
      auditId, now, actorUserId, actorLabel, actorRole, action, attendanceId,
      requestId, summary, metadata, now,
    ],
  };
}

/**
 * Upsert a new check-in or upgrade an empty auto-fill/import placeholder.
 * The unique employee/date key and conditional UPSERT are the concurrency guard:
 * a second check-in can never overwrite a completed first one.
 */
export async function persistCheckIn(env, {
  employeeId,
  workDate,
  shift,
  now,
  latitude,
  longitude,
  storePreciseGps,
  note,
  metrics,
  actorUserId,
  actorLabel,
  actorRole,
  requestId,
  existing,
}) {
  requireDatabase(env);
  const attendanceId = String(existing?.id || randomId(16));
  const legacyAttendanceId = String(existing?.legacy_id || `ATT-${randomId(8).toUpperCase()}`);
  const gpsExpiresAt = attendanceRetentionExpiry(workDate);
  const metadata = auditMetadata({
    workDate,
    status: metrics.status,
    lateMinutes: metrics.lateMin,
    earlyMinutes: metrics.earlyMin,
  });
  const statements = [
    {
      sql: `INSERT INTO attendance_records
              (id, employee_id, work_date, shift_code, shift_id,
               checkin_at, checkin_lat, checkin_lng, checkin_gps_status,
               checkin_note, status, late_minutes, early_minutes,
               record_origin, legacy_id, gps_expires_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Valid', ?, ?, ?, ?, 'employee', ?, ?, ?, ?)
            ON CONFLICT(employee_id, work_date) DO UPDATE SET
              shift_code = excluded.shift_code,
              shift_id = excluded.shift_id,
              checkin_at = excluded.checkin_at,
              checkin_lat = excluded.checkin_lat,
              checkin_lng = excluded.checkin_lng,
              checkin_gps_status = 'Valid',
              checkin_note = excluded.checkin_note,
              status = excluded.status,
              late_minutes = excluded.late_minutes,
              early_minutes = excluded.early_minutes,
              record_origin = 'employee',
              legacy_id = COALESCE(attendance_records.legacy_id, excluded.legacy_id),
              gps_expires_at = COALESCE(attendance_records.gps_expires_at, excluded.gps_expires_at),
              updated_at = excluded.updated_at,
              version = attendance_records.version + 1
            WHERE COALESCE(attendance_records.checkin_at, '') = ''`,
      params: [
        attendanceId,
        employeeId,
        workDate,
        shift?.code || '',
        shift?.id || null,
        now,
        storePreciseGps ? latitude : null,
        storePreciseGps ? longitude : null,
        note,
        metrics.status,
        metrics.lateMin,
        metrics.earlyMin,
        legacyAttendanceId,
        gpsExpiresAt,
        now,
        now,
      ],
    },
    attendanceEventStatement({
      eventId: `att_event_${randomId(16)}`,
      attendanceId,
      eventType: 'checkin',
      now,
      actorUserId,
      requestId,
      workDate,
      status: metrics.status,
      lateMinutes: metrics.lateMin,
      earlyMinutes: metrics.earlyMin,
    }),
    auditStatement({
      auditId: `att_audit_${randomId(16)}`,
      now,
      actorUserId,
      actorLabel,
      actorRole,
      action: 'CHECK_IN',
      attendanceId,
      requestId,
      summary: 'Check-in absensi tercatat.',
      metadata,
    }),
  ];
  const results = await transaction(env, statements);
  const changes = mutationChanges(results[0]);
  return {
    changed: changes === 1,
    attendanceId,
    legacyAttendanceId,
  };
}

/** Close the selected today/overnight record once and append event + audit atomically. */
export async function persistCheckOut(env, {
  attendance,
  now,
  latitude,
  longitude,
  storePreciseGps,
  note,
  metrics,
  actorUserId,
  actorLabel,
  actorRole,
  requestId,
}) {
  requireDatabase(env);
  const metadata = auditMetadata({
    workDate: String(attendance.work_date),
    status: metrics.status,
    lateMinutes: metrics.lateMin,
    earlyMinutes: metrics.earlyMin,
  });
  const gpsExpiresAt = attendanceRetentionExpiry(String(attendance.work_date));
  const results = await transaction(env, [
    {
      sql: `UPDATE attendance_records
               SET checkout_at = ?, checkout_lat = ?, checkout_lng = ?,
                   checkout_gps_status = 'Valid', checkout_note = ?,
                   status = ?, late_minutes = ?, early_minutes = ?,
                   gps_expires_at = COALESCE(gps_expires_at, ?),
                   record_origin = 'employee', updated_at = ?, version = version + 1
             WHERE id = ? AND COALESCE(checkout_at, '') = ''
               AND COALESCE(checkin_at, '') <> ''`,
      params: [
        now,
        storePreciseGps ? latitude : null,
        storePreciseGps ? longitude : null,
        note,
        metrics.status,
        metrics.lateMin,
        metrics.earlyMin,
        gpsExpiresAt,
        now,
        attendance.id,
      ],
    },
    attendanceEventStatement({
      eventId: `att_event_${randomId(16)}`,
      attendanceId: attendance.id,
      eventType: 'checkout',
      now,
      actorUserId,
      requestId,
      workDate: String(attendance.work_date),
      status: metrics.status,
      lateMinutes: metrics.lateMin,
      earlyMinutes: metrics.earlyMin,
    }),
    auditStatement({
      auditId: `att_audit_${randomId(16)}`,
      now,
      actorUserId,
      actorLabel,
      actorRole,
      action: 'CHECK_OUT',
      attendanceId: attendance.id,
      requestId,
      summary: 'Check-out absensi tercatat.',
      metadata,
    }),
  ]);
  return mutationChanges(results[0]) === 1;
}
