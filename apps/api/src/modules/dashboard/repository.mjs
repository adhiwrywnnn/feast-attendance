/** Safe D1 projections for the legacy dashboard RPCs. */

import { all, first, hasDatabase } from '../../platform/db.mjs';
import { businessDate, toBusinessTime } from '../../platform/clock.mjs';
import { todayRosterMap } from '../roster/repository.mjs';
import { listAnnouncementRows } from '../announcements/repository.mjs';

const PENDING_LIMIT = 50;
const NOTIFICATION_LIMIT = 5;

function requireDatabase(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
}

function legacyRowOrder(alias = 'r') {
  return `CASE WHEN ${alias}.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
          CASE WHEN ${alias}.legacy_row_ref GLOB 'row:[0-9]*'
               THEN CAST(substr(${alias}.legacy_row_ref, 5) AS INTEGER) END,
          ${alias}.id`;
}

function pendingSql(employeeScoped) {
  const scope = employeeScoped ? ' AND e.legacy_id = ?' : '';
  return `
    SELECT r.legacy_id, r.id, r.request_type, r.reason, r.submitted_at,
           r.status, e.full_name AS employee_name
      FROM requests r
      JOIN employees e ON e.id = r.employee_id
     WHERE r.status = 'Pending'${scope}
     ORDER BY r.submitted_at DESC, ${legacyRowOrder('r')}
     LIMIT ?`;
}

function pendingCountSql(employeeScoped) {
  const scope = employeeScoped ? ' AND e.legacy_id = ?' : '';
  return `
    SELECT COUNT(*) AS count
      FROM requests r
      JOIN employees e ON e.id = r.employee_id
     WHERE r.status = 'Pending'${scope}`;
}

function legacyPendingRow(row) {
  return {
    RequestID: String(row.legacy_id || row.id || ''),
    Type: String(row.request_type || ''),
    Reason: String(row.reason || ''),
    DateSubmitted: String(row.submitted_at || ''),
    Status: String(row.status || 'Pending'),
    EmployeeName: String(row.employee_name || ''),
  };
}

function stripHtml(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function notificationRows(rows) {
  return rows.slice(0, NOTIFICATION_LIMIT).map((row) => ({
    text: String(row.Title || ''),
    body: stripHtml(row.BodyHtml).slice(0, 120),
    time: String(row.PublishedAt || row.CreatedAt || ''),
    icon: 'announcement',
    route: 'announcement',
    announcementId: String(row.AnnouncementID || ''),
  }));
}

async function todayAttendance(env, employeeLegacyId, workDate) {
  if (!employeeLegacyId) return null;
  const row = await first(
    env,
    `SELECT a.status, a.checkin_at
       FROM attendance_records a
       JOIN employees e ON e.id = a.employee_id
      WHERE e.legacy_id = ? AND a.work_date = ?
      LIMIT 1`,
    [employeeLegacyId, workDate],
  );
  if (!row) return null;
  const checkin = row.checkin_at ? new Date(row.checkin_at) : null;
  return {
    Status: String(row.status || ''),
    CheckInTime: checkin && Number.isFinite(checkin.getTime()) ? toBusinessTime(checkin) : '',
  };
}

async function todayShift(env, employeeLegacyId, now) {
  if (!employeeLegacyId) return { code: null, shift: null };
  const map = await todayRosterMap(env, { now });
  const code = String(map[employeeLegacyId] || '').trim();
  if (!code) return { code: null, shift: null };
  const row = await first(
    env,
    `SELECT code, name, start_time, end_time
       FROM shifts
      WHERE code = ?
      LIMIT 1`,
    [code],
  );
  return {
    code,
    shift: row ? {
      Code: String(row.code || code),
      Name: String(row.name || ''),
      StartTime: row.start_time === null || row.start_time === undefined ? '' : String(row.start_time),
      EndTime: row.end_time === null || row.end_time === undefined ? '' : String(row.end_time),
    } : null,
  };
}

async function pendingItems(env, session) {
  const employeeScoped = session.role === 'Employee';
  const scopeParams = employeeScoped ? [session.employeeId || ''] : [];
  const [rows, countRow] = await Promise.all([
    all(env, pendingSql(employeeScoped), [...scopeParams, PENDING_LIMIT]),
    first(env, pendingCountSql(employeeScoped), scopeParams),
  ]);
  return {
    count: Number(countRow?.count || 0),
    items: rows.slice(0, 4).map(legacyPendingRow),
  };
}

/** Build the bounded, role-scoped dashboard projection used by the SPA. */
export async function dashboardCore(env, session, { now = new Date() } = {}) {
  requireDatabase(env);
  const current = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(current.getTime())) throw new Error('invalid_now');
  const date = businessDate(current);
  const [attendance, shift, pending] = await Promise.all([
    todayAttendance(env, session.employeeId, date),
    todayShift(env, session.employeeId, current),
    pendingItems(env, session),
  ]);

  let activeEmployeeCount = 0;
  if (session.role !== 'Employee') {
    const count = await first(env, 'SELECT COUNT(*) AS count FROM employees WHERE is_active = 1');
    activeEmployeeCount = Number(count?.count || 0);
  }

  return {
    isEmployee: session.role === 'Employee',
    pendingCount: pending.count,
    pendingItems: pending.items,
    todayRecord: attendance,
    todayShiftCode: shift.code,
    todayShift: shift.shift,
    activeEmployeeCount,
  };
}

export async function dashboardNotifications(env, session, { now = new Date() } = {}) {
  requireDatabase(env);
  return notificationRows(await listAnnouncementRows(env, session, { now }));
}

export async function dashboardData(env, session, options = {}) {
  const [core, notifications] = await Promise.all([
    dashboardCore(env, session, options),
    dashboardNotifications(env, session, options),
  ]);
  return { ...core, notifications };
}

export async function myTodayShift(env, session, { now = new Date() } = {}) {
  requireDatabase(env);
  const shift = await todayShift(env, session.employeeId, now);
  return shift.shift;
}
