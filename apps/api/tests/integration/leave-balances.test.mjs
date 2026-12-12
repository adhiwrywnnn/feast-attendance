import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { businessDate } from '../../src/platform/clock.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = '2026-10-23T04:00:00.000Z';
const BALANCE_YEAR = Number(businessDate(new Date()).slice(0, 4));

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

function seedEmployee(db, id, legacyId, row, active = 1) {
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, department_legacy_name,
       is_active, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'Synthetic Kitchen', ?, ?, ?, ?)
  `).run(id, legacyId, `SYN-${row}`, `Synthetic Employee ${row}`, active, `row:${row}`, NOW, NOW);
}

async function sessionCookie(db, env, { id, role, employeeId = null, employeeLegacyId = '' }) {
  const name = `Synthetic ${role}`;
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
  `).run(id, id, id, name, role, employeeId, NOW, NOW);
  const issued = await createSession(env, new Request('https://api.example.test/api/auth/login'), {
    id, username: id, usernameNormalized: id, fullName: name, role,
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

function seedBalances(db) {
  seedEmployee(db, 'emp-a', 'EMP-A', 2);
  seedEmployee(db, 'emp-b', 'EMP-B', 3, 0);
  db.prepare(`
    INSERT INTO app_settings (setting_key, value_text, created_at, updated_at)
    VALUES ('leave_default_quota', '8', ?, ?)
  `).run(NOW, NOW);
  db.prepare(`
    INSERT INTO leave_balances
      (id, employee_id, balance_year, quota_days, used_days, adjusted_days,
       legacy_row_ref, created_at, updated_at)
    VALUES ('balance-a', 'emp-a', ?, 12, 4, 1, 'row:2', ?, ?)
  `).run(BALANCE_YEAR, NOW, NOW);
}

test('getLeaveBalances returns all employees, including inactive, and uses the configured default without writes', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedBalances(db);
  const cookie = await sessionCookie(db, env, { id: 'manager-user', role: 'Manager' });

  const response = await rpc(env, 'getLeaveBalances', [], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result, [
    { employeeId: 'EMP-A', employeeName: 'Synthetic Employee 2', department: 'Synthetic Kitchen', year: BALANCE_YEAR, quota: 12, used: 4, adjusted: 1, remaining: 9 },
    { employeeId: 'EMP-B', employeeName: 'Synthetic Employee 3', department: 'Synthetic Kitchen', year: BALANCE_YEAR, quota: 8, used: 0, adjusted: 0, remaining: 8 },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM leave_balances').get().count, 1, 'the read does not lazily mutate D1');
  db.close();
});

test('getLeaveBalances scopes Employee to their linked row and never creates a missing balance', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedBalances(db);
  const cookie = await sessionCookie(db, env, {
    id: 'employee-user', role: 'Employee', employeeId: 'emp-b', employeeLegacyId: 'EMP-B',
  });

  const response = await rpc(env, 'getLeaveBalances', [null], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result, [
    { employeeId: 'EMP-B', employeeName: 'Synthetic Employee 3', department: 'Synthetic Kitchen', year: BALANCE_YEAR, quota: 8, used: 0, adjusted: 0, remaining: 8 },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM leave_balances').get().count, 1);
  db.close();
});

test('getLeaveBalances returns empty for unlinked Employee and denies unauthenticated callers', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedBalances(db);
  const cookie = await sessionCookie(db, env, { id: 'unlinked-user', role: 'Employee' });

  const linkedResult = await rpc(env, 'getLeaveBalances', [], cookie);
  assert.deepEqual((await linkedResult.json()).result, []);
  const anonymousResult = await rpc(env, 'getLeaveBalances', []);
  assert.equal(anonymousResult.status, 401);
  db.close();
});

test('getLeaveBalances uses the documented legacy default only when no setting row exists', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedEmployee(db, 'emp-a', 'EMP-A', 2);
  const cookie = await sessionCookie(db, env, { id: 'manager-default-user', role: 'Manager' });

  const response = await rpc(env, 'getLeaveBalances', [], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.result[0].quota, 12);
  assert.equal(payload.result[0].remaining, 12);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM leave_balances').get().count, 0);
  db.close();
});
