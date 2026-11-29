/** Read-only D1 projections for the attendance reportData RPC slice. */

import { all, hasDatabase } from '../../platform/db.mjs';
import { normalizeAttendanceTime } from '../attendance/domain.mjs';

const ATTENDANCE_REPORT_SQL = `
  SELECT e.legacy_id AS employee_id,
         COALESCE(NULLIF(e.full_name, ''), e.legacy_id, '') AS employee_name,
         COALESCE(NULLIF(e.department_legacy_name, ''), d.name, '') AS department,
         a.work_date, a.shift_code, a.checkin_at, a.checkin_gps_status,
         a.checkout_at, a.checkout_gps_status, a.status,
         a.late_minutes, a.early_minutes
    FROM attendance_records a
    JOIN employees e ON e.id = a.employee_id
    LEFT JOIN departments d ON d.id = e.department_id
   WHERE a.work_date >= ? AND a.work_date <= ?
   ORDER BY a.work_date, e.full_name COLLATE NOCASE, a.id`;

const REQUEST_REPORT_SQL = `
  SELECT e.legacy_id AS employee_id,
         COALESCE(NULLIF(e.full_name, ''), e.legacy_id, '') AS employee_name,
         COALESCE(NULLIF(e.department_legacy_name, ''), d.name, '') AS department,
         r.date_start, r.date_end, r.time_start, r.time_end,
         r.reason, r.status
    FROM requests r
    JOIN employees e ON e.id = r.employee_id
    LEFT JOIN departments d ON d.id = e.department_id
   WHERE r.request_type = ? AND r.date_start >= ? AND r.date_start <= ?
   ORDER BY r.date_start, e.full_name COLLATE NOCASE, r.id`;

function requireDatabase(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
}

function numberOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function attendanceGps(row) {
  if (!row.checkin_at) return '';
  const valid = row.checkin_gps_status === 'Valid'
    && (!row.checkout_at || row.checkout_gps_status === 'Valid');
  return valid ? 'Valid' : 'Rejected';
}

function attendanceView(row) {
  return {
    employeeId: String(row.employee_id || ''),
    employeeName: String(row.employee_name || row.employee_id || ''),
    department: String(row.department || ''),
    date: String(row.work_date || ''),
    shift: String(row.shift_code || ''),
    checkIn: normalizeAttendanceTime(row.checkin_at),
    checkOut: normalizeAttendanceTime(row.checkout_at),
    status: String(row.status || ''),
    gps: attendanceGps(row),
    lateMin: numberOrZero(row.late_minutes),
    earlyMin: numberOrZero(row.early_minutes),
  };
}

/** Return [from, to] for the legacy payroll period (26th through 25th). */
export function attendanceReportPeriodRange(period) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 1 || month < 1 || month > 12) return null;

  const previousYear = month === 1 ? year - 1 : year;
  const previousMonth = month === 1 ? 12 : month - 1;
  const from = `${String(previousYear).padStart(4, '0')}-${String(previousMonth).padStart(2, '0')}-26`;
  const to = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-25`;
  return { from, to };
}

async function attendanceRows(env, range) {
  requireDatabase(env);
  const rows = await all(env, ATTENDANCE_REPORT_SQL, [range.from, range.to]);
  return rows.map(attendanceView);
}

/** Legacy `reportData(token, 'attendance', period)` shape. */
export async function attendanceReport(env, range) {
  const rows = await attendanceRows(env, range);
  return {
    summary: {
      total: rows.length,
      present: rows.filter((row) => !['Incomplete', 'Libur', 'On Call'].includes(row.status)).length,
      late: rows.filter((row) => row.status === 'Late').length,
      early: rows.filter((row) => row.earlyMin > 0).length,
      incomplete: rows.filter((row) => row.status === 'Incomplete').length,
      gpsRejected: rows.filter((row) => row.gps === 'Rejected').length,
    },
    rows,
  };
}

/** Legacy `reportData(token, 'late-report', period)` shape. */
export async function lateAttendanceReport(env, range) {
  const rows = (await attendanceRows(env, range))
    .filter((row) => row.status === 'Late')
    .map(({ employeeId, employeeName, department, date, shift, checkIn, lateMin }) => ({
      employeeId, employeeName, department, date, shift, checkIn, lateMin,
    }))
    .sort((left, right) => right.lateMin - left.lateMin);
  const totalMin = rows.reduce((sum, row) => sum + row.lateMin, 0);
  return {
    summary: {
      total: rows.length,
      totalMin,
      avgMin: rows.length ? Math.round(totalMin / rows.length) : 0,
    },
    rows,
  };
}

function reportDays(start, end) {
  if (!start || !end) return 1;
  const startMs = Date.parse(`${start}T00:00:00.000Z`);
  const endMs = Date.parse(`${end}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 1;
  return Math.floor((endMs - startMs) / 86_400_000) + 1;
}

function overtimeDuration(start, end, days) {
  if (!start || !end) return null;
  const startClock = normalizeAttendanceTime(start);
  const endClock = normalizeAttendanceTime(end);
  const startMatch = /^(\d{2}):(\d{2})$/.exec(startClock);
  const endMatch = /^(\d{2}):(\d{2})$/.exec(endClock);
  if (!startMatch || !endMatch) return null;
  const from = Number(startMatch[1]) * 60 + Number(startMatch[2]);
  const to = Number(endMatch[1]) * 60 + Number(endMatch[2]);
  const duration = to >= from ? to - from : to + 1_440 - from;
  return duration * (days > 0 ? days : 1);
}

function reportRequestView(row, type) {
  const dateStart = String(row.date_start || '');
  const dateEnd = String(row.date_end || dateStart);
  const days = reportDays(dateStart, dateEnd);
  const timeStart = normalizeAttendanceTime(row.time_start);
  const timeEnd = normalizeAttendanceTime(row.time_end);
  return {
    employeeId: String(row.employee_id || ''),
    employeeName: String(row.employee_name || row.employee_id || ''),
    department: String(row.department || ''),
    dateStart,
    dateEnd,
    days,
    reason: String(row.reason || ''),
    status: String(row.status || ''),
    timeStart,
    timeEnd,
    durationMin: overtimeDuration(timeStart, timeEnd, days),
  };
}

/** Legacy Leave/Overtime report projection. SickLeave content is not selected. */
export async function requestReport(env, range, type) {
  requireDatabase(env);
  const rawRows = await all(env, REQUEST_REPORT_SQL, [type, range.from, range.to]);
  const rows = rawRows.map((row) => reportRequestView(row, type));
  const approvedRows = rows.filter((row) => row.status === 'Approved');
  const totalMin = rows.reduce((sum, row) => sum + (row.durationMin || 0), 0);
  const approvedMin = approvedRows.reduce((sum, row) => sum + (row.durationMin || 0), 0);
  let perEmployee = [];

  if (type === 'Overtime') {
    const totals = new Map();
    rows.forEach((row) => {
      const current = totals.get(row.employeeId) || {
        employeeId: row.employeeId,
        employeeName: row.employeeName,
        department: row.department,
        requests: 0,
        durationMin: 0,
      };
      current.requests += 1;
      current.durationMin += row.durationMin || 0;
      totals.set(row.employeeId, current);
    });
    perEmployee = [...totals.values()].sort((left, right) => right.durationMin - left.durationMin);
  }

  return {
    summary: {
      total: rows.length,
      approved: approvedRows.length,
      pending: rows.filter((row) => row.status === 'Pending').length,
      rejected: rows.filter((row) => row.status === 'Rejected').length,
      totalMin: type === 'Overtime' ? totalMin : 0,
      approvedMin: type === 'Overtime' ? approvedMin : 0,
    },
    rows,
    perEmployee,
  };
}

/** Legacy payroll report projection for non-Employee roles with `reports`. */
export async function payrollReport(env, period) {
  requireDatabase(env);
  const rawRows = await all(env, `
    SELECT period_key, imported_by_label, imported_at, employee_count,
           legacy_total_amount_cents, status, legacy_row_ref
      FROM payroll_runs
     WHERE period_key = ?
     ORDER BY imported_at DESC,
              CASE WHEN legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
              CASE WHEN legacy_row_ref GLOB 'row:[0-9]*'
                   THEN CAST(substr(legacy_row_ref, 5) AS INTEGER) END,
              id`, [period]);
  const rows = rawRows.map((row) => ({
    period: String(row.period_key || ''),
    importedBy: String(row.imported_by_label || ''),
    importedAt: String(row.imported_at || ''),
    employeeCount: Number(row.employee_count || 0),
    totalAmount: row.legacy_total_amount_cents === null || row.legacy_total_amount_cents === undefined
      ? null : Number(row.legacy_total_amount_cents) / 100,
    status: String(row.status || ''),
  }));
  return {
    summary: {
      count: rows.length,
      totalAmount: rows.reduce((sum, row) => sum + (Number(row.totalAmount) || 0), 0),
      employeeCount: rows.reduce((sum, row) => sum + (Number(row.employeeCount) || 0), 0),
    },
    rows,
  };
}

/** Legacy Employee Summary includes active and inactive employee records. */
export async function employeeSummaryReport(env) {
  requireDatabase(env);
  const rawRows = await all(env, `
    SELECT COALESCE(NULLIF(e.department_legacy_name, ''), NULLIF(d.name, ''), 'Tanpa Departemen') AS department,
           e.is_active
      FROM employees e
      LEFT JOIN departments d ON d.id = e.department_id
     ORDER BY department COLLATE NOCASE, e.full_name COLLATE NOCASE, e.id`);
  const totals = new Map();
  rawRows.forEach((row) => {
    const department = String(row.department || 'Tanpa Departemen');
    const current = totals.get(department) || { department, total: 0, active: 0, resigned: 0 };
    current.total += 1;
    if (Number(row.is_active) === 1) current.active += 1;
    else current.resigned += 1;
    totals.set(department, current);
  });
  const rows = [...totals.values()];
  const active = rawRows.filter((row) => Number(row.is_active) === 1).length;
  return {
    summary: {
      totalEmployees: rawRows.length,
      totalDepartments: rows.length,
      active,
      resigned: rawRows.length - active,
    },
    rows,
  };
}
