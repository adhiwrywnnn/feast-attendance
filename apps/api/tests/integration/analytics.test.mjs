import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = '2026-10-23T04:00:00.000Z';

function fakeEnv(db) {
  return {
    ENVIRONMENT: 'test', LOG_LEVEL: 'error',
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          bind(...params) {
            return {
              async first() { return statement.get(...params) || null; },
              async all() { return { results: statement.all(...params) }; },
              async run() {
                const result = statement.run(...params);
                return { success: true, meta: { changes: Number(result.changes) } };
              },
            };
          },
        };
      },
    },
  };
}

function seedEmployee(db, id, legacyId, number, name, department) {
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, department_legacy_name,
       is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, legacyId, number, name, department, NOW, NOW);
}

function seedAttendance(db, {
  id, employeeId, date, shiftCode = 'SYN_AM', status,
  checkinAt = null, checkinGps = null, checkoutAt = null, checkoutGps = null,
  late = null, early = null,
}) {
  db.prepare(`
    INSERT INTO attendance_records
      (id, employee_id, work_date, shift_code, checkin_at, checkin_gps_status,
       checkout_at, checkout_gps_status, status, late_minutes, early_minutes,
       record_origin, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'migration', ?, ?)
  `).run(id, employeeId, date, shiftCode, checkinAt, checkinGps,
    checkoutAt, checkoutGps, status, late, early, NOW, NOW);
}

function seedRoster(db, id, employeeId, date, code) {
  db.prepare(`
    INSERT INTO roster_entries
      (id, employee_id, work_date, shift_code, is_off_day, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'import', ?, ?)
  `).run(id, employeeId, date, code, code === 'OFF' ? 1 : 0, NOW, NOW);
}

async function sessionCookie(db, env, { id, role, employeeId = null, employeeLegacyId = '' }) {
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
  `).run(id, id, id, `Synthetic ${role}`, role, employeeId, NOW, NOW);
  const issued = await createSession(env, new Request('https://api.example.test/api/auth/login'), {
    id, username: id, usernameNormalized: id, fullName: `Synthetic ${role}`, role,
    employeeId: employeeLegacyId, password_version: 1,
  }, { now: new Date() });
  return issued.cookie.split(';', 1)[0];
}

async function rpc(env, fn, args = [], cookie = '') {
  const headers = { 'content-type': 'application/json', origin: 'https://api.example.test' };
  if (cookie) headers.cookie = cookie;
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST', headers, body: JSON.stringify({ fn, args }),
  }), env);
}

function seedAnalytics(db) {
  seedEmployee(db, 'analytics-a', 'EMP-ANALYTICS-A', 'SYN-ANA-001', 'Synthetic Analytics A', 'Synthetic Kitchen');
  seedEmployee(db, 'analytics-b', 'EMP-ANALYTICS-B', 'SYN-ANA-002', 'Synthetic Analytics B', 'Synthetic Bar');
  db.prepare(`
    INSERT INTO app_settings
      (setting_key, value_json, value_text, revision, created_at, updated_at)
    VALUES ('auto_fill_codes', NULL, 'OFF,EXOFF,DC,PH,AL,UPL,ON', 1, ?, ?)
  `).run(NOW, NOW);
  seedAttendance(db, {
    id: 'analytics-late', employeeId: 'analytics-a', date: '2026-10-01', status: 'Late',
    checkinAt: '2026-10-01T00:30:00.000Z', checkinGps: 'Valid',
    checkoutAt: '2026-10-01T08:30:00.000Z', checkoutGps: 'Valid', late: 25, early: 0,
  });
  seedAttendance(db, {
    id: 'analytics-incomplete', employeeId: 'analytics-a', date: '2026-10-08', status: 'Incomplete',
  });
  seedAttendance(db, {
    id: 'analytics-ontime', employeeId: 'analytics-b', date: '2026-10-15', status: 'On Time',
    checkinAt: '2026-10-15T01:00:00.000Z', checkinGps: 'Valid',
    checkoutAt: '2026-10-15T08:30:00.000Z', checkoutGps: 'Rejected', late: 0, early: 0,
  });
  seedAttendance(db, {
    id: 'analytics-off', employeeId: 'analytics-b', date: '2026-10-21', shiftCode: 'OFF', status: 'Libur',
  });
  seedRoster(db, 'analytics-roster-a-1', 'analytics-a', '2026-10-01', 'SYN_AM');
  seedRoster(db, 'analytics-roster-a-2', 'analytics-a', '2026-10-08', 'SYN_AM');
  seedRoster(db, 'analytics-roster-a-off', 'analytics-a', '2026-10-21', 'OFF');
  seedRoster(db, 'analytics-roster-b-1', 'analytics-b', '2026-10-15', 'SYN_AM');
}

test('attendanceAnalytics preserves calendar-month, roster target, and weekly aggregates', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedAnalytics(db);
  const cookie = await sessionCookie(db, env, { id: 'analytics-manager', role: 'Manager' });

  const response = await rpc(env, 'attendanceAnalytics', [null, '2026-10'], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result.summary, {
    employees: 2, records: 3, late: 1, onTime: 1, incomplete: 1,
    gpsRejected: 1, totalHoursHr: 15.5, lateRate: 33,
  });
  assert.equal(payload.result.byEmployee[0].employeeName, 'Synthetic Analytics A');
  assert.deepEqual(payload.result.byEmployee[0], {
    employeeId: 'EMP-ANALYTICS-A', employeeName: 'Synthetic Analytics A', department: 'Synthetic Kitchen',
    records: 2, onTime: 0, late: 1, incomplete: 1, gpsRejected: 0, lateMinTotal: 25,
    avgCheckIn: '08:30', avgDurationHr: 8, totalHoursHr: 8, targetHoursHr: 16,
  });
  assert.deepEqual(payload.result.weekly.map((row) => ({
    week: row.week, records: row.records, hours: row.hours,
  })), [
    { week: 1, records: 1, hours: 8 },
    { week: 2, records: 1, hours: 0 },
    { week: 3, records: 1, hours: 7.5 },
  ]);
  assert.ok(payload.result.byDepartment.every((row) => row.department !== 'Tanpa Departemen'));
  db.close();
});

test('attendanceAnalytics requires an Administrator or Manager and a valid calendar month', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedAnalytics(db);
  const payrollCookie = await sessionCookie(db, env, { id: 'analytics-payroll', role: 'Payroll' });
  const denied = await rpc(env, 'attendanceAnalytics', [null, '2026-10'], payrollCookie);
  assert.equal(denied.status, 403);

  const adminCookie = await sessionCookie(db, env, { id: 'analytics-admin', role: 'Administrator' });
  const invalid = await rpc(env, 'attendanceAnalytics', [null, '2026-13'], adminCookie);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'Periode tidak valid. Gunakan format YYYY-MM.');
  db.close();
});
