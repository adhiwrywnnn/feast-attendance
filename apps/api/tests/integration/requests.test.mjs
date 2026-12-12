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

function seedEmployee(db, id, legacyId, row) {
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, nickname,
       department_legacy_name, position_legacy_name, hire_date, phone, email,
       is_active, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'Synthetic Service', 'Synthetic Staff', '2024-01-01', '', '', 1, ?, ?, ?)
  `).run(id, legacyId, `SYN-${row}`, `Synthetic Employee ${row}`, `Employee ${row}`, `row:${row}`, NOW, NOW);
}

function seedRequest(db, {
  id, employeeId, type, submittedAt, status, attachment = '', reason,
  reviewerId = null,
}) {
  db.prepare(`
    INSERT INTO requests
      (id, employee_id, request_type, submitted_at, date_start, date_end,
       time_start, time_end, requested_shift_code, target_shift_code,
       attachment_legacy_ref, status, reviewed_by_user_id, reviewed_at, reason,
       legacy_id, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, '2026-10-21', '2026-10-22', '09:00', '17:00',
            'AM', 'PM', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, employeeId, type, submittedAt, attachment, status, reviewerId,
    status === 'Pending' ? null : NOW, reason, `REQ-${id}`, `row:${id}`, NOW, NOW,
  );
}

async function addUser(db, env, { id, role, employeeId = null }) {
  const username = `synthetic_${id}`;
  const fullName = `Synthetic ${role}`;
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, legacy_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
  `).run(id, username, username, fullName, role, employeeId, `legacy-${id}`, NOW, NOW);
  const user = {
    id, username, usernameNormalized: username, fullName, role,
    employeeId: employeeId === 'emp-a' ? 'EMP-A' : employeeId === 'emp-b' ? 'EMP-B' : '',
    password_version: 1,
  };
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

function seedRequests(db) {
  seedEmployee(db, 'emp-a', 'EMP-A', 2);
  seedEmployee(db, 'emp-b', 'EMP-B', 3);
  seedRequest(db, {
    id: 'recent', employeeId: 'emp-b', type: 'Overtime',
    submittedAt: '2026-10-23T03:00:00.000Z', status: 'Pending', reason: 'Synthetic overtime reason',
  });
  seedRequest(db, {
    id: 'older', employeeId: 'emp-a', type: 'SickLeave',
    submittedAt: '2026-10-22T03:00:00.000Z', status: 'Approved',
    attachment: 'private-drive-file-id', reason: 'Synthetic private medical note',
  });
}

test('listRequests preserves legacy rows, sorts newest first, and redacts attachment references', async () => {
  const db = freshDatabase();
  seedRequests(db);
  const env = fakeEnv(db);
  const cookie = await addUser(db, env, { id: 'req-manager', role: 'Manager' });

  const response = await rpc(env, 'listRequests', [null], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result.map((row) => row.RequestID), ['REQ-recent', 'REQ-older']);
  assert.equal(payload.result[0].EmployeeID, 'EMP-B');
  assert.equal(payload.result[0].DateStart, '2026-10-21');
  assert.equal(payload.result[0].TimeStart, '09:00');
  assert.equal(payload.result[0].Status, 'Pending');
  assert.equal(payload.result[1].Attachment, true);
  assert.equal(JSON.stringify(payload).includes('private-drive-file-id'), false);
  assert.equal(JSON.stringify(payload).includes('Synthetic private medical note'), true);
  db.close();
});

test('listRequests scopes Employee sessions to their own employee records', async () => {
  const db = freshDatabase();
  seedRequests(db);
  const env = fakeEnv(db);
  const cookie = await addUser(db, env, { id: 'req-employee', role: 'Employee', employeeId: 'emp-a' });

  const response = await rpc(env, 'listRequests', [], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result.map((row) => row.RequestID), ['REQ-older']);
  db.close();
});

test('pendingApprovals is Admin/Manager-only, returns only pending rows, and rejects raw tokens', async () => {
  const db = freshDatabase();
  seedRequests(db);
  const env = fakeEnv(db);
  const managerCookie = await addUser(db, env, { id: 'req-approval-manager', role: 'Manager' });
  const employeeCookie = await addUser(db, env, { id: 'req-approval-employee', role: 'Employee', employeeId: 'emp-a' });

  const pending = await rpc(env, 'pendingApprovals', [null], managerCookie);
  assert.equal(pending.status, 200);
  assert.deepEqual((await pending.json()).result.map((row) => row.RequestID), ['REQ-recent']);

  const denied = await rpc(env, 'pendingApprovals', [null], employeeCookie);
  assert.equal(denied.status, 403);
  const rawToken = await rpc(env, 'pendingApprovals', ['legacy-secret'], managerCookie);
  assert.equal(rawToken.status, 400);
  const unauthenticated = await rpc(env, 'pendingApprovals', []);
  assert.equal(unauthenticated.status, 401);
  db.close();
});
