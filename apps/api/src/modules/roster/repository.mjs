/** D1 queries for the legacy roster RPCs. */

import { all, first, hasDatabase, transaction } from '../../platform/db.mjs';
import { businessDate } from '../../platform/clock.mjs';

const EMPLOYEE_ORDER =
  "CASE WHEN e.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END, "
  + "CASE WHEN e.legacy_row_ref GLOB 'row:[0-9]*' "
  + 'THEN CAST(substr(e.legacy_row_ref, 5) AS INTEGER) END, '
  + 'e.full_name COLLATE NOCASE, e.legacy_id';

function requireDatabase(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
}

/** Minimal lookup columns for resolving legacy EmployeeID/EmployeeNumber values. */
export async function rosterEmployeeLookups(env) {
  requireDatabase(env);
  return all(
    env,
    'SELECT id, legacy_id, employee_number FROM employees',
  );
}

/** Master shift codes (including inactive legacy entries); off/day codes are separate. */
export async function rosterShiftLookups(env) {
  requireDatabase(env);
  return all(
    env,
    'SELECT id, code FROM shifts',
  );
}

/**
 * Persist roster upserts and their audit event in one D1 batch transaction.
 * A published period remains editable by business policy. The unique
 * employee/date key updates the existing entry in place, while the audit row
 * preserves who changed it and when.
 */
export async function persistRosterMutation(env, entries, audit) {
  requireDatabase(env);
  const statements = entries.map((entry) => ({
    sql: `INSERT INTO roster_entries
            (id, employee_id, work_date, shift_id, shift_code, is_off_day,
             source, changed_by_user_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(employee_id, work_date) DO UPDATE SET
            shift_id = excluded.shift_id,
            shift_code = excluded.shift_code,
            is_off_day = excluded.is_off_day,
            source = excluded.source,
            changed_by_user_id = excluded.changed_by_user_id,
            updated_at = excluded.updated_at`,
    params: [
      entry.id,
      entry.employeeId,
      entry.workDate,
      entry.shiftId,
      entry.shiftCode,
      entry.isOffDay,
      entry.source,
      entry.changedByUserId,
      entry.createdAt,
      entry.updatedAt,
    ],
  }));

  statements.push({
    sql: `INSERT INTO audit_events
            (id, occurred_at, actor_user_id, actor_label, actor_role, action,
             target_type, target_id, request_id, summary, metadata_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING`,
    params: [
      audit.id,
      audit.occurredAt,
      audit.actorUserId,
      audit.actorLabel,
      audit.actorRole,
      audit.action,
      audit.targetType,
      audit.targetId,
      audit.requestId,
      audit.summary,
      JSON.stringify(audit.metadata),
      audit.createdAt,
    ],
  });

  const results = await transaction(env, statements);
  return results;
}

function rosterShiftCode(row) {
  // Keep the code stored on the roster entry (the legacy grid value). The
  // shift-master join is only a fallback for linked rows with a blank code;
  // off/day codes have no shift_id and are retained as-is.
  if (row.shift_code !== null && row.shift_code !== undefined && String(row.shift_code) !== '') {
    return String(row.shift_code);
  }
  return String(row.master_shift_code || '');
}

function legacyEmployee(row) {
  return {
    EmployeeID: String(row.legacy_id || ''),
    EmployeeNumber: String(row.employee_number || ''),
    FullName: String(row.full_name || ''),
    Nickname: String(row.nickname || ''),
    Department: String(row.department_legacy_name || row.department_name || ''),
    Position: String(row.position_legacy_name || row.position_name || ''),
    HireDate: String(row.hire_date || ''),
    Phone: String(row.phone || ''),
    Email: String(row.email || ''),
    Active: Number(row.is_active) === 1,
  };
}

/** Return active employees in legacy sheet order; Employee sessions see self only. */
export async function rosterEmployees(env, employeeLegacyId = null) {
  requireDatabase(env);
  const selfFilter = employeeLegacyId === null ? '' : ' AND e.legacy_id = ?';
  const sql = `
    SELECT e.legacy_id, e.employee_number, e.full_name, e.nickname,
           e.department_legacy_name, d.name AS department_name,
           e.position_legacy_name, p.name AS position_name,
           e.hire_date, e.phone, e.email, e.is_active
      FROM employees e
      LEFT JOIN departments d ON d.id = e.department_id
      LEFT JOIN positions p ON p.id = e.position_id
     WHERE e.is_active = 1${selfFilter}
     ORDER BY ${EMPLOYEE_ORDER}`;
  const rows = employeeLegacyId === null
    ? await all(env, sql)
    : await all(env, sql, [employeeLegacyId]);
  return rows.map(legacyEmployee);
}

/** Read current roster codes for active employees in one labeled period. */
export async function rosterEntries(env, period, employeeLegacyId = null) {
  requireDatabase(env);
  const selfFilter = employeeLegacyId === null ? '' : ' AND e.legacy_id = ?';
  const sql = `
    SELECT e.legacy_id AS employee_legacy_id, r.work_date, r.shift_code,
           s.code AS master_shift_code
      FROM roster_entries r
      JOIN employees e ON e.id = r.employee_id
      LEFT JOIN shifts s ON s.id = r.shift_id
     WHERE e.is_active = 1
       AND r.work_date >= ? AND r.work_date <= ?${selfFilter}
     ORDER BY r.work_date, e.legacy_id`;
  const params = [period.periodStart, period.periodEnd];
  if (employeeLegacyId !== null) params.push(employeeLegacyId);
  const rows = await all(env, sql, params);
  return rows.map((row) => ({
    employeeId: String(row.employee_legacy_id || ''),
    workDate: String(row.work_date || ''),
    shiftCode: rosterShiftCode(row),
  }));
}

/** Today's shift map, keyed by legacy EmployeeID, using Asia/Makassar date. */
export async function todayRosterMap(env, { now = new Date() } = {}) {
  requireDatabase(env);
  const date = businessDate(now);
  const rows = await all(
    env,
    `SELECT e.legacy_id AS employee_legacy_id, r.shift_code,
            s.code AS master_shift_code
       FROM roster_entries r
       JOIN employees e ON e.id = r.employee_id
       LEFT JOIN shifts s ON s.id = r.shift_id
      WHERE r.work_date = ?
        AND e.legacy_id IS NOT NULL
        AND trim(e.legacy_id) <> ''
      ORDER BY e.legacy_id`,
    [date],
  );
  const map = {};
  for (const row of rows) {
    const employeeId = String(row.employee_legacy_id || '').trim();
    const shiftCode = rosterShiftCode(row);
    if (employeeId && shiftCode) map[employeeId] = shiftCode;
  }
  return map;
}
