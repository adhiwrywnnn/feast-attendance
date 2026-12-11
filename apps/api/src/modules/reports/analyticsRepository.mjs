/** D1 aggregation for the legacy monthly attendanceAnalytics RPC. */

import { all, first, hasDatabase } from '../../platform/db.mjs';
import { normalizeAttendanceTime } from '../attendance/domain.mjs';
import { AUTO_FILL_DEFAULT_CODES, OFF_SHIFT_CODES } from '../../shared/legacy-constants.mjs';

const ANALYTICS_ATTENDANCE_SQL = `
  SELECT e.legacy_id AS employee_id,
         COALESCE(NULLIF(e.full_name, ''), e.legacy_id, '-') AS employee_name,
         COALESCE(NULLIF(e.department_legacy_name, ''), d.name, '') AS department,
         a.work_date, a.shift_code, a.checkin_at, a.checkin_gps_status,
         a.checkout_at, a.checkout_gps_status, a.status, a.late_minutes
    FROM attendance_records a
    JOIN employees e ON e.id = a.employee_id
    LEFT JOIN departments d ON d.id = e.department_id
   WHERE a.work_date >= ? AND a.work_date < ?
   ORDER BY a.work_date, e.full_name COLLATE NOCASE, a.id`;

const ROSTER_TARGET_SQL = `
  SELECT e.legacy_id AS employee_id, r.work_date, r.shift_code
    FROM roster_entries r
    JOIN employees e ON e.id = r.employee_id
   WHERE r.work_date >= ? AND r.work_date < ?`;

function requireDatabase(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
}

export function attendanceAnalyticsPeriodRange(period) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 1 || month < 1 || month > 12) return null;
  const from = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const to = `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-01`;
  return { from, to };
}

function minutesOf(value) {
  const clock = normalizeAttendanceTime(value);
  const match = /^(\d{2}):(\d{2})$/.exec(clock);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function formatMinutes(value) {
  const hours = Math.floor(value / 60);
  const minutes = Math.round(value % 60);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function gpsRejected(row) {
  return Boolean(row.checkin_at)
    && !(row.checkin_gps_status === 'Valid'
      && (!row.checkout_at || row.checkout_gps_status === 'Valid'));
}

function addDuration(aggregate, checkIn, checkOut) {
  if (checkIn === null || checkOut === null) return null;
  const duration = checkOut >= checkIn ? checkOut - checkIn : checkOut + 1_440 - checkIn;
  aggregate.durationSum += duration;
  aggregate.durationCount += 1;
  return duration;
}

function newEmployeeAggregate(row) {
  return {
    employeeId: String(row.employee_id || ''),
    employeeName: String(row.employee_name || row.employee_id || '-'),
    department: String(row.department || ''),
    records: 0,
    onTime: 0,
    late: 0,
    incomplete: 0,
    gpsRejected: 0,
    lateMinTotal: 0,
    checkInSum: 0,
    checkInCount: 0,
    durationSum: 0,
    durationCount: 0,
  };
}

async function attendanceRows(env, range) {
  requireDatabase(env);
  const [setting, rows] = await Promise.all([
    first(env, 'SELECT value_text, value_json FROM app_settings WHERE setting_key = ? LIMIT 1', ['auto_fill_codes']),
    all(env, ANALYTICS_ATTENDANCE_SQL, [range.from, range.to]),
  ]);
  const configured = String(setting?.value_text ?? setting?.value_json ?? '').trim();
  const excludedCodes = new Set((configured || AUTO_FILL_DEFAULT_CODES)
    .split(/[,\s;]+/).map((code) => code.trim().toUpperCase()).filter(Boolean));
  return rows.filter((row) => !excludedCodes.has(String(row.shift_code || '').trim().toUpperCase()));
}

async function scheduledHoursByEmployee(env, range) {
  const rows = await all(env, ROSTER_TARGET_SQL, [range.from, range.to]);
  const offCodes = new Set(OFF_SHIFT_CODES);
  const days = new Map();
  rows.forEach((row) => {
    const employeeId = String(row.employee_id || '');
    const shiftCode = String(row.shift_code || '').trim().toUpperCase();
    if (!employeeId || !shiftCode || offCodes.has(shiftCode)) return;
    if (!days.has(employeeId)) days.set(employeeId, new Set());
    days.get(employeeId).add(String(row.work_date));
  });
  return new Map([...days.entries()].map(([employeeId, dates]) => [employeeId, dates.size * 8]));
}

/** Return the legacy analytics payload without GPS coordinates, notes, or file IDs. */
export async function attendanceAnalytics(env, range) {
  const [rows, targets] = await Promise.all([
    attendanceRows(env, range),
    scheduledHoursByEmployee(env, range),
  ]);
  const employees = new Map();
  const departments = new Map();
  const weeks = new Map();

  for (const row of rows) {
    const employeeId = String(row.employee_id || '');
    if (!employees.has(employeeId)) employees.set(employeeId, newEmployeeAggregate(row));
    const aggregate = employees.get(employeeId);
    const status = String(row.status || '');
    aggregate.records += 1;
    if (status === 'Late') aggregate.late += 1;
    else if (status === 'Incomplete' || status === '') aggregate.incomplete += 1;
    else aggregate.onTime += 1;
    if (status === 'Late') aggregate.lateMinTotal += Number(row.late_minutes) || 0;
    if (gpsRejected(row)) aggregate.gpsRejected += 1;

    const checkIn = minutesOf(row.checkin_at);
    const checkOut = minutesOf(row.checkout_at);
    if (checkIn !== null) {
      aggregate.checkInSum += checkIn;
      aggregate.checkInCount += 1;
    }
    const duration = addDuration(aggregate, checkIn, checkOut);

    const day = Number(String(row.work_date || '').slice(-2));
    const week = Number.isFinite(day) ? Math.min(Math.floor((day - 1) / 7), 4) + 1 : 1;
    if (!weeks.has(week)) weeks.set(week, { week, records: 0, late: 0, onTime: 0, incomplete: 0, hoursSum: 0 });
    const weekly = weeks.get(week);
    weekly.records += 1;
    if (status === 'Late') weekly.late += 1;
    else if (status === 'Incomplete' || status === '') weekly.incomplete += 1;
    else weekly.onTime += 1;
    if (duration !== null) weekly.hoursSum += duration;
  }

  const byEmployee = [...employees.values()].map((aggregate) => ({
    employeeId: aggregate.employeeId,
    employeeName: aggregate.employeeName,
    department: aggregate.department,
    records: aggregate.records,
    onTime: aggregate.onTime,
    late: aggregate.late,
    incomplete: aggregate.incomplete,
    gpsRejected: aggregate.gpsRejected,
    lateMinTotal: aggregate.lateMinTotal,
    avgCheckIn: aggregate.checkInCount ? formatMinutes(aggregate.checkInSum / aggregate.checkInCount) : '',
    avgDurationHr: aggregate.durationCount
      ? Math.round((aggregate.durationSum / aggregate.durationCount / 60) * 10) / 10 : 0,
    totalHoursHr: Math.round((aggregate.durationSum / 60) * 10) / 10,
    targetHoursHr: targets.get(aggregate.employeeId) || 0,
  })).sort((left, right) => right.late - left.late || right.records - left.records);

  for (const aggregate of employees.values()) {
    const department = aggregate.department || 'Tanpa Departemen';
    if (!departments.has(department)) {
      departments.set(department, { department, employees: 0, records: 0, late: 0, onTime: 0, incomplete: 0, gpsRejected: 0, hoursSum: 0 });
    }
    const target = departments.get(department);
    target.employees += 1;
    target.records += aggregate.records;
    target.late += aggregate.late;
    target.onTime += aggregate.onTime;
    target.incomplete += aggregate.incomplete;
    target.gpsRejected += aggregate.gpsRejected;
    target.hoursSum += aggregate.durationSum;
  }

  const byDepartment = [...departments.values()].map((aggregate) => ({
    department: aggregate.department,
    employees: aggregate.employees,
    records: aggregate.records,
    late: aggregate.late,
    onTime: aggregate.onTime,
    incomplete: aggregate.incomplete,
    gpsRejected: aggregate.gpsRejected,
    hours: Math.round((aggregate.hoursSum / 60) * 10) / 10,
  }));
  const summary = {
    employees: byEmployee.length,
    records: rows.length,
    late: byEmployee.reduce((sum, employee) => sum + employee.late, 0),
    onTime: byEmployee.reduce((sum, employee) => sum + employee.onTime, 0),
    incomplete: byEmployee.reduce((sum, employee) => sum + employee.incomplete, 0),
    gpsRejected: byEmployee.reduce((sum, employee) => sum + employee.gpsRejected, 0),
    totalHoursHr: Math.round(byEmployee.reduce((sum, employee) => sum + employee.totalHoursHr, 0) * 10) / 10,
  };
  summary.lateRate = summary.records ? Math.round((summary.late / summary.records) * 100) : 0;

  const weekly = [...weeks.values()].map(({ hoursSum, ...row }) => ({
    ...row,
    hours: Math.round((hoursSum / 60) * 10) / 10,
  })).sort((left, right) => left.week - right.week);

  return { summary, byEmployee, byDepartment, weekly };
}
