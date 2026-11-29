import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { cleanupTempDirs, freshDatabase } from '../helpers.mjs';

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

function seedAdminData(db) {
  db.prepare(`
    INSERT INTO departments
      (id, legacy_id, legacy_row_ref, name, normalized_name, is_active, created_at, updated_at)
    VALUES ('dep-dapur', 'DEP0', 'row:2', 'Dapur', 'dapur', 1, ?, ?),
           ('dep-layanan', 'DEP1', 'row:3', 'Layanan', 'layanan', 0, ?, ?)
  `).run(NOW, NOW, NOW, NOW);
  db.prepare(`
    INSERT INTO positions
      (id, legacy_id, legacy_row_ref, name, normalized_name, department_id, is_active, created_at, updated_at)
    VALUES ('pos-chef', 'POS0', 'row:2', 'Chef', 'chef', 'dep-dapur', 1, ?, ?),
           ('pos-cashier', 'POS1', 'row:3', 'Kasir', 'kasir', 'dep-layanan', 1, ?, ?)
  `).run(NOW, NOW, NOW, NOW);
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, is_active, legacy_row_ref, created_at, updated_at)
    VALUES ('emp-satu', 'EMP-A', 'FU-1001', 'Karyawan Satu', 1, 'row:2', ?, ?)
  `).run(NOW, NOW);
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, department_id,
       employee_id, profile_file_id, is_active, password_version, legacy_id,
       legacy_row_ref, created_at, updated_at)
    VALUES ('admin-user', 'admin', 'admin', 'Administrator Synthetic', 'Administrator',
            'dep-dapur', 'emp-satu', NULL, 1, 1,
            'USR-ADMIN', 'row:2', ?, ?),
           ('manager-user', 'manager', 'manager', 'Manager Synthetic', 'Manager',
            'dep-dapur', NULL, NULL, 1, 1, 'USR-MANAGER', 'row:3', ?, ?)
  `).run(NOW, NOW, NOW, NOW);
}

async function cookieFor(env, user) {
  const issued = await createSession(
    env,
    new Request('https://api.example.test/api/auth/login'),
    { ...user, usernameNormalized: user.username, password_version: 1 },
    { now: new Date() },
  );
  return [issued.cookie.split(';', 1)[0], issued.csrfCookie.split(';', 1)[0]].join('; ');
}

async function rpc(env, fn, args, cookie = '') {
  const headers = { 'content-type': 'application/json', origin: 'https://api.example.test' };
  if (cookie) headers.cookie = cookie;
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({ fn, args }),
  }), env);
}

async function mutatingRpc(env, fn, args, cookie) {
  const csrf = /(?:^|; )feast_csrf=([^;]+)/.exec(cookie)?.[1] || '';
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://api.example.test',
      cookie,
      'x-csrf-token': decodeURIComponent(csrf),
    },
    body: JSON.stringify({ fn, args }),
  }), env);
}

test('administration read RPCs preserve safe legacy rows and never return credential or file material', async () => {
  const db = freshDatabase();
  seedAdminData(db);
  const env = fakeEnv(db);
  const cookie = await cookieFor(env, {
    id: 'admin-user', username: 'admin', fullName: 'Administrator Synthetic', role: 'Administrator',
  });

  const users = await rpc(env, 'listUsers', [null], cookie);
  const departments = await rpc(env, 'listDepartments', [], cookie);
  const positions = await rpc(env, 'listPositions', [null], cookie);

  assert.equal(users.status, 200);
  const userPayload = await users.json();
  assert.deepEqual(userPayload.result, [{
    Username: 'admin', FullName: 'Administrator Synthetic', Role: 'Administrator',
    Department: 'Dapur', EmployeeID: 'EMP-A', Active: true,
  }, {
    Username: 'manager', FullName: 'Manager Synthetic', Role: 'Manager',
    Department: 'Dapur', EmployeeID: '', Active: true,
  }]);
  assert.equal(JSON.stringify(userPayload).includes('private-profile-file'), false);

  assert.deepEqual((await departments.json()).result, [
    { DepartmentID: 'DEP0', Name: 'Dapur', Active: true },
    { DepartmentID: 'DEP1', Name: 'Layanan', Active: false },
  ]);
  assert.deepEqual((await positions.json()).result, [
    { PositionID: 'POS0', Name: 'Chef', Department: 'Dapur', Active: true },
    { PositionID: 'POS1', Name: 'Kasir', Department: 'Layanan', Active: true },
  ]);
  db.close();
});

test('administration reads are Administrator-only and reject raw legacy tokens', async () => {
  const db = freshDatabase();
  seedAdminData(db);
  const env = fakeEnv(db);
  const managerCookie = await cookieFor(env, {
    id: 'manager-user', username: 'manager', fullName: 'Manager Synthetic', role: 'Manager',
  });

  for (const fn of ['listUsers', 'listDepartments', 'listPositions']) {
    const denied = await rpc(env, fn, [null], managerCookie);
    assert.equal(denied.status, 403, fn);
  }
  const adminCookie = await cookieFor(env, {
    id: 'admin-user', username: 'admin', fullName: 'Administrator Synthetic', role: 'Administrator',
  });
  const rawToken = await rpc(env, 'listUsers', ['legacy-token'], adminCookie);
  assert.equal(rawToken.status, 400);
  const unauthenticated = await rpc(env, 'listDepartments', []);
  assert.equal(unauthenticated.status, 401);
  db.close();
});

test('legal holds are Administrator-only, target-bound, idempotent on placement/release, and audited', async () => {
  const db = freshDatabase();
  seedAdminData(db);
  const env = fakeEnv(db);
  const adminCookie = await cookieFor(env, {
    id: 'admin-user', username: 'admin', fullName: 'Administrator Synthetic', role: 'Administrator',
  });
  const managerCookie = await cookieFor(env, {
    id: 'manager-user', username: 'manager', fullName: 'Manager Synthetic', role: 'Manager',
  });

  const placed = await mutatingRpc(env, 'placeLegalHold', [null, 'employee', 'emp-satu', 'audit case'], adminCookie);
  assert.equal(placed.status, 200);
  const hold = (await placed.json()).result;
  assert.equal(hold.status, 'active');

  const repeatedPlace = await mutatingRpc(env, 'placeLegalHold', [null, 'employee', 'emp-satu', 'audit case'], adminCookie);
  assert.equal(repeatedPlace.status, 200);
  const repeatedPayload = await repeatedPlace.json();
  assert.equal(repeatedPayload.result.id, hold.id);
  assert.equal(repeatedPayload.result.idempotent, true);

  const denied = await mutatingRpc(env, 'placeLegalHold', [null, 'employee', 'emp-satu', 'no'], managerCookie);
  assert.equal(denied.status, 403);

  const listed = await rpc(env, 'listLegalHolds', [null], adminCookie);
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).result[0].id, hold.id);

  const released = await mutatingRpc(env, 'releaseLegalHold', [null, hold.id], adminCookie);
  assert.equal(released.status, 200);
  assert.equal((await released.json()).result.status, 'released');
  const repeated = await mutatingRpc(env, 'releaseLegalHold', [null, hold.id], adminCookie);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).result.idempotent, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action IN ('LEGAL_HOLD_PLACED', 'LEGAL_HOLD_RELEASED')").get().n, 2);
  db.close();
});
