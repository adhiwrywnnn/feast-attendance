import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { businessDate, toBusinessTime } from '../../src/platform/clock.mjs';
import { cleanupTempDirs, freshDatabase } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = new Date();
const NOW_ISO = NOW.toISOString();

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

function seedDashboard(db) {
  const date = businessDate(NOW);
  db.prepare(`
    INSERT INTO departments
      (id, legacy_id, name, normalized_name, is_active, created_at, updated_at)
    VALUES ('dep-dapur', 'DEP0', 'Dapur', 'dapur', 1, ?, ?)
  `).run(NOW_ISO, NOW_ISO);
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, department_id, is_active,
       legacy_row_ref, created_at, updated_at)
    VALUES ('emp-satu', 'EMP-A', 'FU-1001', 'Karyawan Satu', 'dep-dapur', 1, 'row:2', ?, ?),
           ('emp-dua', 'EMP-B', 'FU-1002', 'Karyawan Dua', 'dep-dapur', 1, 'row:3', ?, ?)
  `).run(NOW_ISO, NOW_ISO, NOW_ISO, NOW_ISO);
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role,
       department_id, employee_id, is_active, password_version,
       legacy_id, created_at, updated_at)
    VALUES ('user-satu', 'satu', 'satu', 'Karyawan Satu', 'Employee', 'dep-dapur', 'emp-satu', 1, 1, 'USR-A', ?, ?),
           ('user-manager', 'manager', 'manager', 'Manager Synthetic', 'Manager', 'dep-dapur', NULL, 1, 1, 'USR-M', ?, ?)
  `).run(NOW_ISO, NOW_ISO, NOW_ISO, NOW_ISO);
  db.prepare(`
    INSERT INTO shifts
      (id, code, name, legacy_row_ref, start_time, end_time, is_active, created_at, updated_at)
    VALUES ('shift-m1', 'M1', 'Shift Pagi', 'row:2', '08:00', '16:00', 1, ?, ?)
  `).run(NOW_ISO, NOW_ISO);
  db.prepare(`
    INSERT INTO roster_entries
      (id, employee_id, work_date, shift_id, shift_code, is_off_day, source,
       created_at, updated_at)
    VALUES ('roster-today', 'emp-satu', ?, 'shift-m1', 'M1', 0, 'import', ?, ?)
  `).run(date, NOW_ISO, NOW_ISO);
  db.prepare(`
    INSERT INTO attendance_records
      (id, employee_id, work_date, shift_code, shift_id, checkin_at,
       checkin_gps_status, status, late_minutes, record_origin,
       created_at, updated_at)
    VALUES ('att-today', 'emp-satu', ?, 'M1', 'shift-m1', ?, 'Valid', 'On Time', 0, 'migration', ?, ?)
  `).run(date, '2026-10-23T00:05:00.000Z', NOW_ISO, NOW_ISO);
  db.prepare(`
    INSERT INTO requests
      (id, employee_id, request_type, submitted_at, date_start, date_end,
       status, reason, legacy_id, legacy_row_ref, created_at, updated_at)
    VALUES ('req-pending', 'emp-satu', 'Leave', ?, ?, ?, 'Pending', 'Synthetic leave', 'REQ-PENDING', 'row:2', ?, ?),
           ('req-other', 'emp-dua', 'Overtime', ?, ?, ?, 'Pending', 'Other request', 'REQ-OTHER', 'row:3', ?, ?)
  `).run(NOW_ISO, date, date, NOW_ISO, NOW_ISO, NOW_ISO, date, date, NOW_ISO, NOW_ISO);
  db.prepare(`
    INSERT INTO announcements
      (id, legacy_id, title, body_html, audience_json, status, created_at, published_at, updated_at)
    VALUES ('ann-1', 'ANN-1', 'Pengumuman sintetis', '<p>Isi</p>', '"ALL"', 'Published', ?, ?, ?)
  `).run(NOW_ISO, NOW_ISO, NOW_ISO);
}

async function cookieFor(env, user) {
  const issued = await createSession(env, new Request('https://api.example.test/api/auth/login'), user, { now: new Date() });
  return [issued.cookie.split(';', 1)[0], issued.csrfCookie.split(';', 1)[0]].join('; ');
}

async function rpc(env, fn, args, cookie = '') {
  const headers = { 'content-type': 'application/json', origin: 'https://api.example.test' };
  if (cookie) headers.cookie = cookie;
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST', headers, body: JSON.stringify({ fn, args }),
  }), env);
}

test('getDashboardData returns scoped status, shift, pending items, and safe announcement notifications', async () => {
  const db = freshDatabase();
  seedDashboard(db);
  const env = fakeEnv(db);
  const cookie = await cookieFor(env, {
    id: 'user-satu', username: 'satu', usernameNormalized: 'satu', fullName: 'Karyawan Satu',
    role: 'Employee', department: 'Dapur', employeeId: 'EMP-A', password_version: 1,
  });

  const response = await rpc(env, 'getDashboardData', [null], cookie);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.result.todayRecord.Status, 'On Time');
  assert.equal(payload.result.todayRecord.CheckInTime, toBusinessTime(new Date('2026-10-23T00:05:00.000Z')));
  assert.equal(payload.result.todayShiftCode, 'M1');
  assert.deepEqual(payload.result.pendingItems.map((item) => item.RequestID), ['REQ-PENDING']);
  assert.equal(payload.result.pendingCount, 1);
  assert.equal(payload.result.notifications[0].text, 'Pengumuman sintetis');
  assert.equal(JSON.stringify(payload).includes('checkin_gps_status'), false);
  assert.equal(JSON.stringify(payload).includes('Other request'), false);
  db.close();
});

test('dashboard supports manager pending scope, notification RPC, and rejects raw tokens', async () => {
  const db = freshDatabase();
  seedDashboard(db);
  const env = fakeEnv(db);
  const cookie = await cookieFor(env, {
    id: 'user-manager', username: 'manager', usernameNormalized: 'manager', fullName: 'Manager Synthetic',
    role: 'Manager', department: 'Dapur', employeeId: '', password_version: 1,
  });

  const core = await rpc(env, 'getDashboardCore', [], cookie);
  assert.equal(core.status, 200);
  assert.deepEqual((await core.json()).result.pendingItems.map((item) => item.RequestID), ['REQ-PENDING', 'REQ-OTHER']);
  const notifications = await rpc(env, 'getNotifications', [null], cookie);
  assert.equal(notifications.status, 200);
  assert.equal((await notifications.json()).result[0].text, 'Pengumuman sintetis');
  const rawToken = await rpc(env, 'getDashboardData', ['legacy-token'], cookie);
  assert.equal(rawToken.status, 400);
  db.close();
});

test('dashboard requires an authenticated session', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const response = await rpc(env, 'getDashboardData', []);
  assert.equal(response.status, 401);
  db.close();
});

test('dashboard pendingCount is complete even when the visible list is bounded', async () => {
  const db = freshDatabase();
  seedDashboard(db);
  const statement = db.prepare(`
    INSERT INTO requests
      (id, employee_id, request_type, submitted_at, date_start, date_end,
       status, reason, legacy_id, legacy_row_ref, created_at, updated_at)
    VALUES (?, 'emp-dua', 'PH', ?, ?, ?, 'Pending', 'Synthetic bulk', ?, ?, ?, ?)
  `);
  const date = businessDate(NOW);
  for (let index = 0; index < 51; index += 1) {
    const id = `req-bulk-${index}`;
    statement.run(id, NOW_ISO, date, date, `REQ-BULK-${index}`, `row:${10 + index}`, NOW_ISO, NOW_ISO);
  }
  const env = fakeEnv(db);
  const cookie = await cookieFor(env, {
    id: 'user-manager', username: 'manager', usernameNormalized: 'manager', fullName: 'Manager Synthetic',
    role: 'Manager', department: 'Dapur', employeeId: '', password_version: 1,
  });

  const response = await rpc(env, 'getDashboardCore', [], cookie);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.result.pendingCount, 53);
  assert.equal(payload.result.pendingItems.length, 4);
  db.close();
});
