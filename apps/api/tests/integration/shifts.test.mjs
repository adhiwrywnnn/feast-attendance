import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { ROLES, hasPermission } from '../../src/policies/rbac.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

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
                return statement.run(...params);
              },
            };
          },
        };
      },
    },
  };
}

function seedShift(db, {
  id,
  code,
  name,
  start,
  end,
  active,
  row,
}) {
  const now = '2026-10-09T00:00:00.000Z';
  db.prepare(
    'INSERT INTO shifts '
      + '(id, code, name, legacy_row_ref, start_time, end_time, is_active, created_at, updated_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, code, name, row, start, end, active, now, now);
}

async function seedUser(db, role, suffix) {
  const id = 'syn_user_' + suffix;
  const username = 'test_shift_' + suffix;
  const now = '2026-10-09T00:00:00.000Z';
  db.prepare(
    'INSERT INTO users '
      + '(id, username_normalized, username_display, full_name, role, is_active, '
      + 'password_version, legacy_id, created_at, updated_at) '
      + 'VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)',
  ).run(
    id,
    username,
    username,
    'Synthetic ' + role,
    role,
    'synthetic:phase4:user:' + suffix,
    now,
    now,
  );
  return { id, username, role, password_version: 1 };
}

async function cookieFor(env, user) {
  const request = new Request('https://api.example.test/api/auth/login', {
    headers: { 'cf-connecting-ip': '198.51.100.15' },
  });
  const issued = await createSession(env, request, user);
  return [
    issued.cookie.split(';', 1)[0],
    issued.csrfCookie.split(';', 1)[0],
  ].join('; ');
}

async function listShifts(env, { cookie = '', args = [''] } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  return worker.fetch(
    new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers,
      body: JSON.stringify({ fn: 'listShifts', args }),
    }),
    env,
  );
}

test('listShifts preserves the legacy RPC envelope, row shape, row order, and inactive entries', async () => {
  const db = freshDatabase();
  seedShift(db, {
    id: 'syn_shift_first',
    code: 'SYN_AM',
    name: 'Synthetic Morning',
    start: '08:00',
    end: '16:00',
    active: 1,
    row: 'row:2',
  });
  seedShift(db, {
    id: 'syn_shift_second',
    code: 'SYN_PM',
    name: 'Synthetic Evening',
    start: '16:00',
    end: '00:00',
    active: 0,
    row: 'row:3',
  });
  const env = fakeEnv(db);
  const user = await seedUser(db, 'Administrator', 'admin');
  const cookie = await cookieFor(env, user);

  const response = await listShifts(env, { cookie, args: [''] });
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.result, [
    {
      Code: 'SYN_AM',
      Name: 'Synthetic Morning',
      StartTime: '08:00',
      EndTime: '16:00',
      Active: true,
    },
    {
      Code: 'SYN_PM',
      Name: 'Synthetic Evening',
      StartTime: '16:00',
      EndTime: '00:00',
      Active: false,
    },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shifts').get().n, 2);
  db.close();
});

test('listShifts returns the legacy empty-array result when no shift rows exist', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const user = await seedUser(db, 'Administrator', 'empty');
  const cookie = await cookieFor(env, user);

  const response = await listShifts(env, { cookie, args: [] });
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload, { ok: true, result: [] });
  db.close();
});

test('listShifts keeps the existing roster permission for every valid legacy role', async () => {
  const db = freshDatabase();
  seedShift(db, {
    id: 'syn_shift_role',
    code: 'SYN_ROLE',
    name: 'Synthetic Role Shift',
    start: '09:00',
    end: '17:00',
    active: 1,
    row: 'row:2',
  });
  const env = fakeEnv(db);

  for (const [index, role] of ROLES.entries()) {
    assert.equal(hasPermission(role, 'roster'), true);
    const user = await seedUser(db, role, 'role_' + index);
    const cookie = await cookieFor(env, user);
    const response = await listShifts(env, { cookie });
    const payload = await response.json();
    assert.equal(response.status, 200, role);
    assert.equal(payload.ok, true, role);
    assert.equal(payload.result.length, 1, role);
  }
  db.close();
});

test('listShifts denies an unauthenticated request and never accepts a raw legacy token', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const unauthenticated = await listShifts(env);
  const unauthenticatedBody = await unauthenticated.json();

  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticatedBody.ok, false);

  const user = await seedUser(db, 'Employee', 'token');
  const cookie = await cookieFor(env, user);
  const rawTokenArgument = await listShifts(env, {
    cookie,
    args: ['legacy-token-is-not-a-session'],
  });
  assert.equal(rawTokenArgument.status, 400);
  assert.equal((await rawTokenArgument.json()).ok, false);
  db.close();
});
