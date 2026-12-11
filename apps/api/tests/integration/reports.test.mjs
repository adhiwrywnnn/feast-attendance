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

function seedEmployee(db, { id, legacyId, number, name, department }) {
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, department_legacy_name,
       is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, legacyId, number, name, department, NOW, NOW);
}

function seedUser(db, { id, role, employeeId = null }) {
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
  `).run(id, id, id, `Synthetic ${role}`, role, employeeId, NOW, NOW);
}

async function sessionCookie(db, env, { id, role, employeeId = null, employeeLegacyId = '' }) {
  seedUser(db, { id, role, employeeId });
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

function seedAttendance(db, {
  id, employeeId, date, status, checkIn, checkInGps, checkOut = null,
  checkOutGps = null, late = null, early = null, note = 'private synthetic note',
}) {
  db.prepare(`
    INSERT INTO attendance_records
      (id, employee_id, work_date, shift_code, checkin_at, checkin_lat,
       checkin_lng, checkin_gps_status, checkin_note, checkout_at,
       checkout_gps_status, checkout_note, status, late_minutes, early_minutes,
       record_origin, created_at, updated_at)
    VALUES (?, ?, ?, 'SYN_AM', ?, -8.83, 115.08, ?, ?, ?, ?, ?, ?, ?, ?, 'migration', ?, ?)
  `).run(
    id, employeeId, date, checkIn, checkInGps, note, checkOut, checkOutGps,
    'private checkout note', status, late, early, NOW, NOW,
  );
}

function seedReportData(db) {
  seedEmployee(db, {
    id: 'report-emp-a', legacyId: 'EMP-REPORT-A', number: 'SYN-REPORT-001',
    name: 'Synthetic Report A', department: 'Synthetic Kitchen',
  });
  seedEmployee(db, {
    id: 'report-emp-b', legacyId: 'EMP-REPORT-B', number: 'SYN-REPORT-002',
    name: 'Synthetic Report B', department: 'Synthetic Bar',
  });
  seedAttendance(db, {
    id: 'report-in-range-late', employeeId: 'report-emp-a', date: '2026-09-26',
    status: 'Late', checkIn: '2026-09-26T00:30:00.000Z', checkInGps: 'Valid', late: 25,
  });
  seedAttendance(db, {
    id: 'report-in-range-early', employeeId: 'report-emp-b', date: '2026-10-25',
    status: 'Early Leave', checkIn: '2026-10-25T00:00:00.000Z', checkInGps: 'Valid',
    checkOut: '2026-10-25T07:00:00.000Z', checkOutGps: 'Rejected', late: 0, early: 60,
  });
  seedAttendance(db, {
    id: 'report-out-of-range', employeeId: 'report-emp-a', date: '2026-10-26',
    status: 'On Time', checkIn: '2026-10-26T00:00:00.000Z', checkInGps: 'Valid', late: 0, early: 0,
  });
}

test('reportData attendance returns the 26–25 period summary and excludes sensitive fields', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedReportData(db);
  const cookie = await sessionCookie(db, env, { id: 'report-manager', role: 'Manager' });

  const response = await rpc(env, 'reportData', [null, 'attendance', '2026-10'], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result.summary, {
    total: 2, present: 2, late: 1, early: 1, incomplete: 0, gpsRejected: 1,
  });
  assert.deepEqual(payload.result.rows.map((row) => row.date).sort(), ['2026-09-26', '2026-10-25']);
  assert.equal(payload.result.rows.find((row) => row.date === '2026-10-25').gps, 'Rejected');
  const serialized = JSON.stringify(payload.result);
  assert.equal(serialized.includes('private synthetic note'), false);
  assert.equal(serialized.includes('checkin_lat'), false);
  assert.equal(serialized.includes('-8.83'), false);
  db.close();
});

test('reportData late-report returns descending late minutes and 26–25 summary', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedReportData(db);
  const cookie = await sessionCookie(db, env, { id: 'report-payroll', role: 'Payroll' });

  const response = await rpc(env, 'reportData', [null, 'late-report', '2026-10'], cookie);
  const result = (await response.json()).result;

  assert.deepEqual(result.summary, { total: 1, totalMin: 25, avgMin: 25 });
  assert.equal(result.rows[0].employeeName, 'Synthetic Report A');
  assert.equal(result.rows[0].department, 'Synthetic Kitchen');
  assert.equal(result.rows[0].date, '2026-09-26');
  assert.equal(result.rows[0].lateMin, 25);
  db.close();
});

test('reportData is limited to roles with the legacy reports permission', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedReportData(db);
  const cookie = await sessionCookie(db, env, {
    id: 'report-employee', role: 'Employee', employeeId: 'report-emp-a', employeeLegacyId: 'EMP-REPORT-A',
  });

  const response = await rpc(env, 'reportData', [null, 'attendance', '2026-10'], cookie);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, 'Anda tidak memiliki izin untuk aksi ini.');
  db.close();
});

test('reportData validates period and legacy token arguments', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const cookie = await sessionCookie(db, env, { id: 'report-admin', role: 'Administrator' });

  const invalidPeriod = await rpc(env, 'reportData', [null, 'attendance', '2026-13'], cookie);
  assert.equal(invalidPeriod.status, 400);
  assert.equal((await invalidPeriod.json()).error, 'Periode tidak valid. Gunakan format YYYY-MM.');

  const legacyToken = await rpc(env, 'reportData', ['legacy-token', 'attendance', '2026-10'], cookie);
  assert.equal(legacyToken.status, 400);
  assert.equal((await legacyToken.json()).error, 'Permintaan tidak valid.');
  db.close();
});

test('reportData leave and overtime preserve the 26–25 request rules and overnight durations', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedReportData(db);
  db.prepare(`
    INSERT INTO requests
      (id, employee_id, request_type, submitted_at, date_start, date_end,
       time_start, time_end, reason, status, created_at, updated_at)
    VALUES ('report-leave', 'report-emp-a', 'Leave', ?, '2026-10-02', '2026-10-03',
            NULL, NULL, 'synthetic annual leave', 'Approved', ?, ?),
           ('report-overtime-a', 'report-emp-a', 'Overtime', ?, '2026-10-04', '2026-10-05',
            '22:00', '02:00', 'synthetic evening shift', 'Approved', ?, ?),
           ('report-overtime-b', 'report-emp-b', 'Overtime', ?, '2026-10-25', '2026-10-25',
            '08:00', '10:00', 'synthetic extra shift', 'Pending', ?, ?),
           ('report-overtime-outside', 'report-emp-b', 'Overtime', ?, '2026-10-26', '2026-10-26',
            '08:00', '12:00', 'synthetic outside period', 'Approved', ?, ?)
  `).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW);
  const cookie = await sessionCookie(db, env, { id: 'report-request-reader', role: 'Manager' });

  const leave = await rpc(env, 'reportData', [null, 'leave', '2026-10'], cookie);
  const leaveResult = (await leave.json()).result;
  assert.equal(leaveResult.rows.length, 1);
  assert.deepEqual(leaveResult.summary, {
    total: 1, approved: 1, pending: 0, rejected: 0, totalMin: 0, approvedMin: 0,
  });
  assert.equal(leaveResult.rows[0].days, 2);
  assert.equal(leaveResult.rows[0].reason, 'synthetic annual leave');

  const overtime = await rpc(env, 'reportData', [null, 'overtime', '2026-10'], cookie);
  const overtimeResult = (await overtime.json()).result;
  assert.deepEqual(overtimeResult.summary, {
    total: 2, approved: 1, pending: 1, rejected: 0, totalMin: 600, approvedMin: 480,
  });
  assert.equal(overtimeResult.rows[0].durationMin, 480);
  assert.deepEqual(overtimeResult.perEmployee.map((row) => row.requests), [1, 1]);
  assert.equal(overtimeResult.perEmployee[0].durationMin, 480);
  db.close();
});

test('reportData payroll and employee-summary retain legacy aggregate shapes', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedReportData(db);
  db.prepare(`
    UPDATE employees SET is_active = 0, department_legacy_name = '' WHERE id = 'report-emp-b'
  `).run();
  db.prepare(`
    INSERT INTO payroll_runs
      (id, period_key, status, imported_at, imported_by_label, employee_count,
       legacy_total_amount_cents, revision, legacy_id, created_at, updated_at)
    VALUES ('report-run', '2026-10', 'Published', ?, 'Synthetic Payroll', 2,
            123456789, 1, 'LEGACY-REPORT-RUN', ?, ?)
  `).run(NOW, NOW, NOW);
  const cookie = await sessionCookie(db, env, { id: 'report-payroll-reader', role: 'Payroll' });

  const payroll = await rpc(env, 'reportData', [null, 'payroll', '2026-10'], cookie);
  const payrollResult = (await payroll.json()).result;
  assert.deepEqual(payrollResult.summary, { count: 1, totalAmount: 1234567.89, employeeCount: 2 });
  assert.equal(payrollResult.rows[0].importedBy, 'Synthetic Payroll');

  const summary = await rpc(env, 'reportData', [null, 'employee-summary', '2026-10'], cookie);
  const summaryResult = (await summary.json()).result;
  assert.deepEqual(summaryResult.summary, { totalEmployees: 2, totalDepartments: 2, active: 1, resigned: 1 });
  assert.ok(summaryResult.rows.some((row) => row.department === 'Tanpa Departemen' && row.resigned === 1));
  db.close();
});
