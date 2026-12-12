import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = '2026-10-23T04:00:00.000Z';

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

function seedEmployee(db, { id, legacyId, number, name, row, active }) {
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, nickname,
       department_legacy_name, position_legacy_name, hire_date, phone, email,
       is_active, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, legacyId, number, name, name.split(' ')[0], 'Synthetic Kitchen', 'Synthetic Cook',
    '2024-02-01', '081200000001', `${name.toLowerCase().replaceAll(' ', '.')}@example.test`,
    active ? 1 : 0, `row:${row}`, NOW, NOW,
  );
}

async function sessionCookie(env, role = 'Manager') {
  const user = {
    id: `user-${role.toLowerCase()}`,
    username: `synthetic_${role.toLowerCase()}`,
    usernameNormalized: `synthetic_${role.toLowerCase()}`,
    fullName: `Synthetic ${role}`,
    role,
    employeeId: '',
    password_version: 1,
  };
  env.DB.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role,
       is_active, password_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)
  `).bind(user.id, user.username, user.username, user.fullName, role, NOW, NOW).run();
  const request = new Request('https://api.example.test/api/auth/login');
  const issued = await createSession(env, request, user, { now: new Date() });
  return [issued.cookie.split(';', 1)[0], issued.csrfCookie.split(';', 1)[0]].join('; ');
}

async function rpc(env, fn, args, cookie = '') {
  const headers = { 'content-type': 'application/json', origin: 'https://api.example.test' };
  if (cookie) {
    headers.cookie = cookie;
    headers['x-csrf-token'] = /(?:^|;\s*)feast_csrf=([^;]+)/.exec(cookie)?.[1] || '';
  }
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST', headers, body: JSON.stringify({ fn, args }),
  }), env);
}

test('listEmployees preserves the legacy row shape, includes inactive rows, and keeps sheet order', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedEmployee(db, { id: 'emp-second', legacyId: 'EMP-SYN-B', number: 'SYN-002', name: 'Synthetic B', row: 3, active: true });
  seedEmployee(db, { id: 'emp-first', legacyId: 'EMP-SYN-A', number: 'SYN-001', name: 'Synthetic A', row: 2, active: true });
  seedEmployee(db, { id: 'emp-inactive', legacyId: 'EMP-SYN-X', number: 'SYN-003', name: 'Synthetic Inactive', row: 4, active: false });
  const cookie = await sessionCookie(env);

  const response = await rpc(env, 'listEmployees', [null], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result.map((row) => row.EmployeeID), ['EMP-SYN-A', 'EMP-SYN-B', 'EMP-SYN-X']);
  assert.deepEqual(payload.result[0], {
    EmployeeID: 'EMP-SYN-A', EmployeeNumber: 'SYN-001', FullName: 'Synthetic A',
    Nickname: 'Synthetic', Department: 'Synthetic Kitchen', Position: 'Synthetic Cook',
    HireDate: '2024-02-01', Phone: '081200000001', Email: 'synthetic.a@example.test', Active: true,
  });
  assert.equal(payload.result[2].Active, false);
});

test('listEmployees requires an authenticated session', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const response = await rpc(env, 'listEmployees', []);

  assert.equal(response.status, 401);
  assert.match((await response.json()).error, /Sesi tidak valid/);
});
