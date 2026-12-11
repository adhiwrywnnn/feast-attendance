import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = new Date();
const NOW_ISO = NOW.toISOString();

function fakeEnv(db) {
  return {
    ENVIRONMENT: 'test',
    LOG_LEVEL: 'error',
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          bind(...params) {
            return {
              async first() {
                return statement.get(...params) || null;
              },
              async all() {
                return { results: statement.all(...params) };
              },
              async run() {
                const result = statement.run(...params);
                return { success: true, meta: { changes: Number(result.changes) } };
              },
            };
          },
        };
      },
      async batch(statements) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          db.exec('COMMIT');
          return results;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
}

function seedEmployee(db, { id, legacyId, number, name, row }) {
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, nickname,
       department_legacy_name, position_legacy_name, hire_date, phone, email,
       is_active, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'Synthetic Kitchen', 'Synthetic Cook', '2024-01-02',
            '', '', 1, ?, ?, ?)
  `).run(id, legacyId, number, name, name.split(' ')[0], `row:${row}`, NOW_ISO, NOW_ISO);
}

function seedShift(db, { id, code, start, end }) {
  db.prepare(`
    INSERT INTO shifts
      (id, code, name, start_time, end_time, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, code, `Synthetic ${code}`, start, end, NOW_ISO, NOW_ISO);
}

function seedAttendance(db, {
  id,
  legacyId,
  employeeId,
  date,
  shiftCode = 'SYN_AM',
  checkinAt = null,
  checkinGps = null,
  checkoutAt = null,
  checkoutGps = null,
  status = 'Incomplete',
  late = null,
  early = null,
}) {
  db.prepare(`
    INSERT INTO attendance_records
      (id, employee_id, work_date, shift_code, checkin_at, checkin_gps_status,
       checkout_at, checkout_gps_status, status, late_minutes, early_minutes,
       record_origin, legacy_id, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'migration', ?, ?, ?, ?)
  `).run(
    id, employeeId, date, shiftCode, checkinAt, checkinGps,
    checkoutAt, checkoutGps, status, late, early,
    legacyId, `synthetic:attendance-history:${legacyId}`, NOW_ISO, NOW_ISO,
  );
}

async function seedUser(db, { id, role, employeeId = null }) {
  const username = `test_attendance_${id}`;
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, legacy_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
  `).run(id, username, username, `Synthetic ${role}`, role, employeeId,
    `synthetic:attendance:${id}`, NOW_ISO, NOW_ISO);
  return {
    id,
    username,
    usernameNormalized: username,
    fullName: `Synthetic ${role}`,
    role,
    employeeId,
    password_version: 1,
  };
}

async function cookieFor(env, user) {
  const request = new Request('https://api.example.test/api/auth/login', {
    headers: { 'cf-connecting-ip': '198.51.100.25' },
  });
  const issued = await createSession(env, request, user, { now: NOW });
  return [issued.cookie.split(';', 1)[0], issued.csrfCookie.split(';', 1)[0]].join('; ');
}

async function rpc(env, fn, args, cookie = '') {
  const headers = { 'content-type': 'application/json', origin: 'https://api.example.test' };
  if (cookie) headers.cookie = cookie;
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST', headers, body: JSON.stringify({ fn, args }),
  }), env);
}

function seedHistoryData(db) {
  seedEmployee(db, {
    id: 'syn_emp_att_a', legacyId: 'EMP-ATT-A', number: 'SYNTH-ATT-001',
    name: 'Synthetic Attendance A', row: 2,
  });
  seedEmployee(db, {
    id: 'syn_emp_att_b', legacyId: 'EMP-ATT-B', number: 'SYNTH-ATT-002',
    name: 'Synthetic Attendance B', row: 3,
  });
  seedShift(db, { id: 'syn_shift_att_am', code: 'SYN_AM', start: '08:00', end: '16:00' });
  seedShift(db, { id: 'syn_shift_att_night', code: 'SYN_NIGHT', start: '16:00', end: '00:00' });
  db.prepare(`
    INSERT INTO app_settings
      (setting_key, value_json, value_text, revision, created_at, updated_at)
    VALUES ('late_tolerance_min', NULL, '5', 1, ?, ?)
  `).run(NOW_ISO, NOW_ISO);

  seedAttendance(db, {
    id: 'syn_att_a_late', legacyId: 'ATT-SYN-A-LATE', employeeId: 'syn_emp_att_a',
    date: '2099-10-26', checkinAt: '2099-10-26T00:30:00.000Z', checkinGps: 'Valid',
    status: 'Late', late: null,
  });
  seedAttendance(db, {
    id: 'syn_att_a_early', legacyId: 'ATT-SYN-A-EARLY', employeeId: 'syn_emp_att_a',
    date: '2099-10-25', checkinAt: '2099-10-24T16:00:00.000Z', checkinGps: 'Valid',
    checkoutAt: '2099-10-25T07:30:00.000Z', checkoutGps: 'Rejected',
    status: 'Early Leave', early: null,
  });
  seedAttendance(db, {
    id: 'syn_att_a_older_late', legacyId: 'ATT-SYN-A-STORED', employeeId: 'syn_emp_att_a',
    date: '2099-10-24', checkinAt: '2099-10-23T16:10:00.000Z', checkinGps: 'Valid',
    status: 'Late', late: 17,
  });
  seedAttendance(db, {
    id: 'syn_att_b_today', legacyId: 'ATT-SYN-B-TODAY', employeeId: 'syn_emp_att_b',
    date: '2099-10-26', checkinAt: '2099-10-26T00:00:00.000Z', checkinGps: 'Valid',
    checkoutAt: '2099-10-26T08:00:00.000Z', checkoutGps: 'Valid', status: 'On Time',
    late: 0, early: 0,
  });
  seedAttendance(db, {
    id: 'syn_att_b_incomplete', legacyId: 'ATT-SYN-B-INCOMPLETE', employeeId: 'syn_emp_att_b',
    date: '2099-10-27', shiftCode: 'SYN_NIGHT', status: 'Incomplete',
  });
}

test('myAttendanceHistory preserves the UI row contract, local dates/times, and employee scope', async () => {
  const db = freshDatabase();
  seedHistoryData(db);
  const env = fakeEnv(db);
  const employee = await seedUser(db, {
    id: 'syn_user_att_employee', role: 'Employee', employeeId: 'syn_emp_att_a',
  });
  const response = await rpc(env, 'myAttendanceHistory', [null], await cookieFor(env, employee));
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(payload).sort(), ['ok', 'result']);
  assert.equal(payload.ok, true);
  assert.equal(payload.result.length, 3);
  assert.deepEqual(payload.result.map((row) => row.AttendanceID), [
    'ATT-SYN-A-LATE', 'ATT-SYN-A-EARLY', 'ATT-SYN-A-STORED',
  ]);
  assert.ok(payload.result.every((row) => row.EmployeeID === 'EMP-ATT-A'));
  assert.equal(payload.result[0].Date, '2099-10-26', 'work_date is not UTC-shifted');
  assert.equal(payload.result[0].CheckInTime, '08:30', 'UTC timestamp becomes business-local time');
  assert.equal(payload.result[0].LateMin, 25, 'empty legacy metric is recalculated with configured tolerance');
  assert.equal(payload.result[1].EarlyMin, 30, 'empty early metric is recalculated from current shift master');
  assert.equal(payload.result[2].LateMin, 17, 'stored legacy metric takes precedence');
  assert.deepEqual(Object.keys(payload.result[0]).sort(), [
    'AttendanceID', 'CheckInGps', 'CheckInPhoto', 'CheckInTime', 'CheckOutGps',
    'CheckOutPhoto', 'CheckOutTime', 'Date', 'EarlyMin', 'EmployeeID',
    'LateMin', 'ShiftCode', 'Status',
  ].sort());
  assert.doesNotMatch(JSON.stringify(payload), /checkin_lat|checkin_lng|checkin_note|115\./i);
  db.close();
});

test('myAttendanceHistory returns [] for an authenticated account without an employee and requires cookie auth', async () => {
  const db = freshDatabase();
  seedHistoryData(db);
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_att_no_employee', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);

  const empty = await rpc(env, 'myAttendanceHistory', [], cookie);
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json()).result, []);

  const unauthenticated = await rpc(env, 'myAttendanceHistory', [null]);
  assert.equal(unauthenticated.status, 401);
  const oldTokenSlot = await rpc(env, 'myAttendanceHistory', ['legacy-gas-token'], cookie);
  assert.equal(oldTokenSlot.status, 400);
  db.close();
});

test('both history RPCs return an empty array when no attendance rows exist', async () => {
  const db = freshDatabase();
  seedEmployee(db, {
    id: 'syn_emp_att_empty', legacyId: 'EMP-ATT-EMPTY', number: 'SYNTH-ATT-EMPTY',
    name: 'Synthetic Attendance Empty', row: 2,
  });
  const env = fakeEnv(db);
  const employee = await seedUser(db, {
    id: 'syn_user_att_empty_employee', role: 'Employee', employeeId: 'syn_emp_att_empty',
  });
  const admin = await seedUser(db, { id: 'syn_user_att_empty_admin', role: 'Administrator' });
  const my = await rpc(env, 'myAttendanceHistory', [null], await cookieFor(env, employee));
  const team = await rpc(env, 'teamAttendanceHistory', [], await cookieFor(env, admin));
  assert.equal(my.status, 200);
  assert.equal(team.status, 200);
  assert.deepEqual((await my.json()).result, []);
  assert.deepEqual((await team.json()).result, []);
  db.close();
});

test('teamAttendanceHistory enforces Administrator/Manager/Payroll RBAC and session requirement', async () => {
  const db = freshDatabase();
  seedHistoryData(db);
  const env = fakeEnv(db);

  for (const [index, role] of ['Administrator', 'Manager', 'Payroll', 'Employee'].entries()) {
    const user = await seedUser(db, {
      id: `syn_user_att_role_${index}`,
      role,
      employeeId: role === 'Employee' ? 'syn_emp_att_a' : null,
    });
    const response = await rpc(env, 'teamAttendanceHistory', [null], await cookieFor(env, user));
    assert.equal(response.status, role === 'Employee' ? 403 : 200, role);
    const payload = await response.json();
    assert.equal(payload.ok, role !== 'Employee', role);
    if (role !== 'Employee') assert.equal(payload.result.length, 5, role);
  }

  const unauthenticated = await rpc(env, 'teamAttendanceHistory', [null]);
  assert.equal(unauthenticated.status, 401);
  db.close();
});

test('teamAttendanceHistory returns the newest 1000 rows ordered by business date', async () => {
  const db = freshDatabase();
  seedEmployee(db, {
    id: 'syn_emp_att_cap', legacyId: 'EMP-ATT-CAP', number: 'SYNTH-ATT-CAP',
    name: 'Synthetic Attendance Cap', row: 2,
  });
  const base = Date.UTC(2024, 0, 1);
  const insert = db.prepare(`
    INSERT INTO attendance_records
      (id, employee_id, work_date, status, record_origin, legacy_id,
       created_at, updated_at)
    VALUES (?, 'syn_emp_att_cap', ?, 'On Time', 'migration', ?, ?, ?)
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let index = 0; index < 1_005; index += 1) {
      const date = new Date(base + index * 86_400_000).toISOString().slice(0, 10);
      insert.run(`syn_att_cap_${index}`, date, `ATT-SYN-CAP-${index}`, NOW_ISO, NOW_ISO);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  const env = fakeEnv(db);
  const payroll = await seedUser(db, { id: 'syn_user_att_cap', role: 'Payroll' });
  const response = await rpc(env, 'teamAttendanceHistory', [], await cookieFor(env, payroll));
  const result = (await response.json()).result;
  assert.equal(response.status, 200);
  assert.equal(result.length, 1_000);
  assert.equal(result[0].Date, new Date(base + 1_004 * 86_400_000).toISOString().slice(0, 10));
  assert.equal(result.at(-1).Date, new Date(base + 5 * 86_400_000).toISOString().slice(0, 10));
  assert.equal(result.some((row) => row.AttendanceID === 'ATT-SYN-CAP-4'), false);
  db.close();
});

test('history stays read-only; check-in photo writes require CSRF and photo update remains unimplemented', async () => {
  const db = freshDatabase();
  seedHistoryData(db);
  const env = fakeEnv(db);
  const before = {
    attendance: db.prepare('SELECT COUNT(*) AS n FROM attendance_records').get().n,
    events: db.prepare('SELECT COUNT(*) AS n FROM attendance_events').get().n,
    roster: db.prepare('SELECT COUNT(*) AS n FROM roster_entries').get().n,
    audit: db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n,
  };
  const admin = await seedUser(db, { id: 'syn_user_att_readonly', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);

  assert.equal((await rpc(env, 'myAttendanceHistory', [null], cookie)).status, 200);
  assert.equal((await rpc(env, 'teamAttendanceHistory', [null], cookie)).status, 200);
  for (const fn of ['checkIn', 'checkOut']) {
    const response = await rpc(env, fn, [null], cookie);
    assert.equal(response.status, 403, fn);
    assert.equal((await response.json()).ok, false, fn);
  }
  const photoRead = await rpc(env, 'getAttendancePhoto', [null], cookie);
  assert.equal(photoRead.status, 400, 'photo read is implemented and validates its ID');
  assert.equal((await photoRead.json()).ok, false);
  const photoUpload = await rpc(env, 'uploadCheckInSelfie', [null], cookie);
  assert.equal(photoUpload.status, 403, 'photo upload requires CSRF');
  assert.equal((await photoUpload.json()).ok, false);
  const photoUpdate = await rpc(env, 'updateAttendancePhoto', [null], cookie);
  assert.equal(photoUpdate.status, 501);
  assert.equal((await photoUpdate.json()).ok, false);
  const config = await rpc(env, 'getLocationConfig', [null], cookie);
  assert.equal(config.status, 503, 'history fixture has no synthetic office GPS settings');
  assert.equal((await config.json()).ok, false);

  assert.deepEqual({
    attendance: db.prepare('SELECT COUNT(*) AS n FROM attendance_records').get().n,
    events: db.prepare('SELECT COUNT(*) AS n FROM attendance_events').get().n,
    roster: db.prepare('SELECT COUNT(*) AS n FROM roster_entries').get().n,
    audit: db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n,
  }, before);
  db.close();
});
