import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { handleGetTodayRosterMap } from '../../src/modules/roster/handler.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { ROLES, hasPermission } from '../../src/policies/rbac.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = new Date().toISOString();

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

function seedEmployee(db, {
  id,
  legacyId,
  number,
  name,
  row,
  active = 1,
}) {
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, nickname,
       department_legacy_name, position_legacy_name, hire_date, phone, email,
       is_active, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, legacyId, number, name, name.split(' ')[0], 'Synthetic Kitchen', 'Synthetic Cook',
    '2024-01-02', '', '', active, `row:${row}`, NOW, NOW,
  );
}

function seedShift(db, { id, code, name, active = 1 }) {
  db.prepare(`
    INSERT INTO shifts
      (id, code, name, start_time, end_time, is_active, created_at, updated_at)
    VALUES (?, ?, ?, '08:00', '16:00', ?, ?, ?)
  `).run(id, code, name, active, NOW, NOW);
}

function seedRosterEntry(db, {
  id,
  employeeId,
  date,
  code,
  shiftId = null,
  offDay = 0,
  source = 'import',
}) {
  db.prepare(`
    INSERT INTO roster_entries
      (id, employee_id, work_date, shift_id, shift_code, is_off_day,
       source, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, employeeId, date, shiftId, code, offDay, source, NOW, NOW);
}

function seedPublishedPeriod(db, { id, period, actorUserId }) {
  db.prepare(`
    INSERT INTO roster_publications
      (id, period_key, revision, status, published_at, published_by_user_id,
       snapshot_hash, entry_count, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, 1, 'Published', ?, ?, NULL, 0, ?, ?, ?)
  `).run(id, period, NOW, actorUserId, `synthetic:roster-publication:${period}`, NOW, NOW);
}

async function seedUser(db, { id, role, employeeId = null }) {
  const username = `test_roster_${id}`;
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, legacy_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
  `).run(id, username, username, `Synthetic ${role}`, role, employeeId, `synthetic:roster:${id}`, NOW, NOW);
  const user = {
    id,
    username,
    usernameNormalized: username,
    fullName: `Synthetic ${role}`,
    role,
    employeeId: employeeId === 'syn_emp_a' ? 'EMP-SYN-A'
      : employeeId === 'syn_emp_b' ? 'EMP-SYN-B' : '',
    password_version: 1,
  };
  return user;
}

async function cookieFor(env, user) {
  const request = new Request('https://api.example.test/api/auth/login', {
    headers: { 'cf-connecting-ip': '198.51.100.25' },
  });
  const issued = await createSession(env, request, user, { now: new Date(NOW) });
  return [issued.cookie.split(';', 1)[0], issued.csrfCookie.split(';', 1)[0]].join('; ');
}

async function rpc(env, fn, args, cookie = '', { includeCsrf = true } = {}) {
  const headers = {
    'content-type': 'application/json',
    origin: 'https://api.example.test',
  };
  if (cookie) {
    headers.cookie = cookie;
    const csrfToken = /(?:^|;\s*)feast_csrf=([^;]+)/.exec(cookie)?.[1];
    if (csrfToken && includeCsrf) headers['x-csrf-token'] = csrfToken;
  }
  return worker.fetch(
    new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers,
      body: JSON.stringify({ fn, args }),
    }),
    env,
  );
}

function seedPeriodData(db) {
  seedEmployee(db, {
    id: 'syn_emp_a', legacyId: 'EMP-SYN-A', number: 'SYNTH-001', name: 'Synthetic A', row: 2,
  });
  seedEmployee(db, {
    id: 'syn_emp_b', legacyId: 'EMP-SYN-B', number: 'SYNTH-002', name: 'Synthetic B', row: 3,
  });
  seedEmployee(db, {
    id: 'syn_emp_inactive', legacyId: 'EMP-SYN-X', number: 'SYNTH-003',
    name: 'Synthetic Inactive', row: 4, active: 0,
  });
  seedShift(db, { id: 'syn_shift_am', code: 'SYN_AM', name: 'Synthetic Morning' });
  seedShift(db, { id: 'syn_shift_pm', code: 'SYN_PM', name: 'Synthetic Evening' });

  seedRosterEntry(db, {
    id: 'syn_roster_a_start', employeeId: 'syn_emp_a', date: '2026-09-26',
    code: 'SYN_AM', shiftId: 'syn_shift_am',
  });
  seedRosterEntry(db, {
    id: 'syn_roster_a_off', employeeId: 'syn_emp_a', date: '2026-09-27',
    code: 'OFF', offDay: 1,
  });
  seedRosterEntry(db, {
    id: 'syn_roster_a_end', employeeId: 'syn_emp_a', date: '2026-10-25',
    code: 'SYN_PM', shiftId: 'syn_shift_pm',
  });
  seedRosterEntry(db, {
    id: 'syn_roster_b_start', employeeId: 'syn_emp_b', date: '2026-09-26',
    code: 'SYN_PM', shiftId: 'syn_shift_pm',
  });
  seedRosterEntry(db, {
    id: 'syn_roster_outside', employeeId: 'syn_emp_a', date: '2026-10-26',
    code: 'SYN_AM', shiftId: 'syn_shift_am',
  });
  seedRosterEntry(db, {
    id: 'syn_roster_inactive', employeeId: 'syn_emp_inactive', date: '2026-09-26',
    code: 'SYN_AM', shiftId: 'syn_shift_am',
  });
}

test('getRoster preserves the legacy envelope, employee fields, period, and day-indexed shift codes', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_admin', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);

  const response = await rpc(env, 'getRoster', [null, 9, 2026], cookie);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(payload).sort(), ['ok', 'result']);
  assert.equal(payload.ok, true);
  assert.deepEqual(Object.keys(payload.result).sort(), ['daysInPeriod', 'periodStart', 'rows']);
  assert.equal(payload.result.daysInPeriod, 30);
  assert.equal(payload.result.periodStart, '2026-09-26');
  assert.equal(payload.result.rows.length, 2, 'active employees only');

  const [a, b] = payload.result.rows;
  assert.equal(a.employee.EmployeeID, 'EMP-SYN-A');
  assert.equal(a.employee.EmployeeNumber, 'SYNTH-001');
  assert.equal(a.employee.FullName, 'Synthetic A');
  assert.equal(a.employee.Nickname, 'Synthetic');
  assert.equal(a.employee.Department, 'Synthetic Kitchen');
  assert.equal(a.employee.Position, 'Synthetic Cook');
  assert.equal(a.employee.HireDate, '2024-01-02');
  assert.equal(a.employee.Active, true);
  assert.deepEqual(Object.keys(a.days), Array.from({ length: 30 }, (_, index) => String(index + 1)));
  assert.equal(a.days['1'], 'SYN_AM', '26th of previous month is day 1');
  assert.equal(a.days['2'], 'OFF', 'off/day code is kept');
  assert.equal(a.days['3'], '', 'a date with no entry remains empty');
  assert.equal(a.days['30'], 'SYN_PM', '25th of labeled month is the final day');
  assert.equal(b.days['1'], 'SYN_PM');
  assert.equal(b.days['2'], '');
  assert.equal(Object.hasOwn(a.employee, 'Email'), true);
  assert.equal(Object.hasOwn(a.employee, 'id'), false, 'D1/internal fields do not leak');

  db.close();
});

test('getRoster interprets month as the zero-based value sent by the legacy UI', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_zero_based', role: 'Administrator' });

  const response = await rpc(env, 'getRoster', [null, 9, 2026], await cookieFor(env, admin));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.result.periodStart, '2026-09-26');
  assert.equal(payload.result.daysInPeriod, 30);
  db.close();
});

test('getRoster returns active rows with blank days when no roster entries exist', async () => {
  const db = freshDatabase();
  seedEmployee(db, {
    id: 'syn_emp_empty', legacyId: 'EMP-SYN-EMPTY', number: 'SYNTH-EMPTY',
    name: 'Synthetic Empty', row: 2,
  });
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_empty', role: 'Administrator' });
  const response = await rpc(env, 'getRoster', [null, 2, 2026], await cookieFor(env, admin));
  const result = (await response.json()).result;
  assert.equal(result.periodStart, '2026-02-26');
  assert.equal(result.daysInPeriod, 28);
  assert.equal(result.rows.length, 1);
  assert.ok(Object.values(result.rows[0].days).every((code) => code === ''));
  db.close();
});

test('all legacy roles can read roster while Employee sessions receive only their own row', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  const env = fakeEnv(db);

  for (const [index, role] of ROLES.entries()) {
    assert.equal(hasPermission(role, 'roster'), true, role);
    const employeeId = role === 'Employee' ? 'syn_emp_a' : null;
    const user = await seedUser(db, {
      id: `syn_user_roster_role_${index}`,
      role,
      employeeId,
    });
    const response = await rpc(env, 'getRoster', [null, 9, 2026], await cookieFor(env, user));
    const payload = await response.json();
    assert.equal(response.status, 200, role);
    assert.equal(payload.ok, true, role);
    assert.equal(payload.result.rows.length, role === 'Employee' ? 1 : 2, role);
    if (role === 'Employee') assert.equal(payload.result.rows[0].employee.EmployeeID, 'EMP-SYN-A');
  }
  db.close();
});

test('getRoster requires a session, rejects raw legacy token args, and validates month/year', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  const env = fakeEnv(db);
  const unauthenticated = await rpc(env, 'getRoster', [null, 9, 2026]);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json()).ok, false);

  const admin = await seedUser(db, { id: 'syn_user_roster_args', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);
  const badTokenSlot = await rpc(env, 'getRoster', ['legacy-session-token', 9, 2026], cookie);
  assert.equal(badTokenSlot.status, 400);

  for (const args of [
    [null, -1, 2026], [null, 12, 2026], [null, 2.5, 2026],
    [null, 3, 1899], [null, 3, 10_000], [null, '3', 2026], [null, 3],
  ]) {
    const response = await rpc(env, 'getRoster', args, cookie);
    assert.equal(response.status, 400, JSON.stringify(args));
    assert.equal((await response.json()).ok, false);
  }
  db.close();
});

test('getTodayRosterMap uses injected Asia/Makassar business date and legacy all-role scope', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  seedRosterEntry(db, {
    id: 'syn_roster_today_a', employeeId: 'syn_emp_a', date: '2026-10-08',
    code: 'SYN_PM', shiftId: 'syn_shift_pm',
  });
  seedRosterEntry(db, {
    id: 'syn_roster_today_b', employeeId: 'syn_emp_b', date: '2026-10-09',
    code: 'OFF', offDay: 1,
  });
  seedRosterEntry(db, {
    id: 'syn_roster_today_inactive', employeeId: 'syn_emp_inactive', date: '2026-10-09',
    code: 'SYN_AM', shiftId: 'syn_shift_am',
  });
  const env = fakeEnv(db);
  const employee = await seedUser(db, {
    id: 'syn_user_roster_today', role: 'Employee', employeeId: 'syn_emp_a',
  });
  const cookie = await cookieFor(env, employee);

  const request = new Request('https://api.example.test/api/rpc', {
    method: 'POST',
    headers: { cookie },
  });
  const beforeMakassarMidnight = await handleGetTodayRosterMap(
    request, env, { requestId: 'roster-clock-1', now: () => new Date('2026-10-08T15:59:59.999Z') }, [null],
  );
  assert.deepEqual(await beforeMakassarMidnight.json(), {
    ok: true,
    result: { 'EMP-SYN-A': 'SYN_PM' },
  });

  const expectedAfterMidnight = {
    ok: true,
    result: { 'EMP-SYN-B': 'OFF', 'EMP-SYN-X': 'SYN_AM' },
  };
  for (const [index, role] of ROLES.entries()) {
    const user = role === 'Employee' ? employee : await seedUser(db, {
      id: `syn_user_roster_today_role_${index}`,
      role,
    });
    const roleRequest = new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers: { cookie: await cookieFor(env, user) },
    });
    const response = await handleGetTodayRosterMap(
      roleRequest,
      env,
      { requestId: `roster-clock-${index + 2}`, now: () => new Date('2026-10-08T16:00:00.000Z') },
      [null],
    );
    assert.deepEqual(await response.json(), expectedAfterMidnight, role);
  }
  db.close();
});

test('getTodayRosterMap requires only a session, returns empty map without entries, and rejects token args', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_today_empty', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);

  const unauthenticated = await rpc(env, 'getTodayRosterMap', []);
  assert.equal(unauthenticated.status, 401);
  const empty = await rpc(env, 'getTodayRosterMap', [null], cookie);
  assert.deepEqual(await empty.json(), { ok: true, result: {} });
  const badTokenSlot = await rpc(env, 'getTodayRosterMap', ['legacy-session-token'], cookie);
  assert.equal(badTokenSlot.status, 400);
  db.close();
});

test('setShift upserts a single manual entry, normalizes allowed codes, and writes minimal audit', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_set', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);
  const first = await rpc(env, 'setShift', [null, 'EMP-SYN-A', '2026-09-28', 'syn_am'], cookie);
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json()).result, { ok: true });

  const repeated = await rpc(env, 'setShift', [null, 'EMP-SYN-A', '2026-09-28', 'SYN_AM'], cookie);
  assert.equal(repeated.status, 200);
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS n FROM roster_entries r
      JOIN employees e ON e.id = r.employee_id
     WHERE e.legacy_id = 'EMP-SYN-A' AND r.work_date = '2026-09-28'
  `).get().n, 1, 'retry upserts the employee/date unique slot');

  const entry = db.prepare(`
    SELECT r.shift_id, r.shift_code, r.is_off_day, r.source,
           r.changed_by_user_id, r.updated_at
      FROM roster_entries r JOIN employees e ON e.id = r.employee_id
     WHERE e.legacy_id = 'EMP-SYN-A' AND r.work_date = '2026-09-28'
  `).get();
  assert.equal(entry.shift_id, 'syn_shift_am');
  assert.equal(entry.shift_code, 'SYN_AM');
  assert.equal(entry.is_off_day, 0);
  assert.equal(entry.source, 'manual');
  assert.equal(entry.changed_by_user_id, 'syn_user_roster_set');
  assert.ok(Number.isFinite(Date.parse(entry.updated_at)));

  const off = await rpc(env, 'setShift', [null, 'EMP-SYN-A', '2026-09-29', 'off'], cookie);
  assert.equal(off.status, 200);
  const offEntry = db.prepare(`
    SELECT shift_id, shift_code, is_off_day FROM roster_entries
     WHERE employee_id = 'syn_emp_a' AND work_date = '2026-09-29'
  `).get();
  assert.deepEqual({ ...offEntry }, { shift_id: null, shift_code: 'OFF', is_off_day: 1 });

  const audit = db.prepare(`
    SELECT actor_user_id, actor_role, action, target_type, target_id, metadata_json
      FROM audit_events
     WHERE action = 'SET_ROSTER_SHIFT' AND target_id = 'EMP-SYN-A@2026-09-28'
     ORDER BY occurred_at DESC LIMIT 1
  `).get();
  assert.equal(audit.actor_user_id, 'syn_user_roster_set');
  assert.equal(audit.actor_role, 'Administrator');
  assert.equal(audit.target_type, 'roster_entry');
  assert.match(audit.target_id, /^EMP-SYN-A@2026-09-28$/);
  assert.deepEqual(JSON.parse(audit.metadata_json), {
    work_date: '2026-09-28', shift_code: 'SYN_AM', source: 'manual',
  });
  assert.doesNotMatch(audit.metadata_json, /password|token|gps|lat|lng/i);
  db.close();
});

test('roster writes require a cookie session, admin/manager role, same origin, and CSRF token', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_auth_admin', role: 'Administrator' });
  const manager = await seedUser(db, { id: 'syn_user_roster_auth_manager', role: 'Manager' });
  const payroll = await seedUser(db, { id: 'syn_user_roster_auth_payroll', role: 'Payroll' });
  const employee = await seedUser(db, {
    id: 'syn_user_roster_auth_employee', role: 'Employee', employeeId: 'syn_emp_a',
  });
  const managerWrite = await rpc(env, 'setShift', [null, 'EMP-SYN-A', '2026-09-28', 'SYN_AM'], await cookieFor(env, manager));
  assert.equal(managerWrite.status, 200, 'Manager is allowed');

  const unauthenticated = await rpc(env, 'setShift', [null, 'EMP-SYN-A', '2026-09-29', 'SYN_AM']);
  assert.equal(unauthenticated.status, 401);
  for (const [index, user] of [payroll, employee].entries()) {
    const denied = await rpc(env, 'setShift', [null, 'EMP-SYN-A', `2026-09-${30 + index}`, 'SYN_AM'], await cookieFor(env, user));
    assert.equal(denied.status, 403, user.role);
  }

  const adminCookie = await cookieFor(env, admin);
  const missingCsrf = await rpc(
    env, 'setShift', [null, 'EMP-SYN-A', '2026-09-30', 'SYN_AM'], adminCookie,
    { includeCsrf: false },
  );
  assert.equal(missingCsrf.status, 403);
  const crossOrigin = await worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://attacker.example',
      cookie: adminCookie,
      'x-csrf-token': /feast_csrf=([^;]+)/.exec(adminCookie)[1],
    },
    body: JSON.stringify({ fn: 'setShift', args: [null, 'EMP-SYN-A', '2026-09-30', 'SYN_AM'] }),
  }), env);
  assert.equal(crossOrigin.status, 403);

  const badLegacyToken = await rpc(env, 'setShift', ['raw-legacy-token', 'EMP-SYN-A', '2026-09-30', 'SYN_AM'], adminCookie);
  assert.equal(badLegacyToken.status, 400);
  db.close();
});

test('setShift strictly validates ISO dates, master/off codes, and employee existence', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  seedShift(db, { id: 'syn_shift_inactive', code: 'SYN_OLD', name: 'Inactive', active: 0 });
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_validation', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);

  for (const [employee, date, code] of [
    ['EMP-SYN-A', '2026-02-30', 'SYN_AM'],
    ['EMP-SYN-A', '2026-09-28T00:00:00Z', 'SYN_AM'],
    ['EMP-SYN-A', '2026-09-28', 'ARBITRARY'],
    ['EMP-SYN-A', '2026-09-28', 'CODE_TOO_LONG'],
    ['EMP-SYN-MISSING', '2026-09-28', 'SYN_AM'],
  ]) {
    const response = await rpc(env, 'setShift', [null, employee, date, code], cookie);
    assert.equal(response.status, 400, `${employee}/${date}/${code}`);
  }

  for (const code of ['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH']) {
    const response = await rpc(env, 'setShift', [null, 'EMP-SYN-A', '2026-09-30', code], cookie);
    assert.equal(response.status, 200, code);
  }
  const inactiveMaster = await rpc(env, 'setShift', [null, 'EMP-SYN-A', '2026-10-01', 'SYN_OLD'], cookie);
  assert.equal(inactiveMaster.status, 200, 'an inactive but known master code is still a master shift');
  db.close();
});

test('importRoster matches EmployeeID before EmployeeNumber, ignores outside dates, skips invalid rows/codes, and replays idempotently', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  seedEmployee(db, {
    id: 'syn_emp_c', legacyId: 'EMP-SYN-C', number: 'EMP-SYN-A',
    name: 'Synthetic Collision', row: 5,
  });
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_import', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);
  const rows = [
    {
      empNum: 'EMP-SYN-A',
      shifts: {
        '2026-09-26': 'syn_am',
        '2026-10-25': 'off',
        '2026-09-25': 'SYN_PM',
        '2026-10-26': 'NOT_A_SHIFT',
        '2026-09-27': 'bad code',
      },
    },
    { empNum: 'SYNTH-002', shifts: { '2026-09-26': 'SYN_PM' } },
    { empNum: 'SYNTH-UNKNOWN', shifts: { '2026-09-26': 'SYN_AM' } },
    { empNum: '', shifts: {} },
  ];

  const first = await rpc(env, 'importRoster', [null, '2026-10', rows], cookie);
  const firstPayload = await first.json();
  assert.equal(first.status, 200);
  assert.deepEqual(firstPayload.result, {
    ok: true,
    cells: 3,
    employees: 2,
    skipped: [
      'EMP-SYN-A@2026-09-27 (kode tidak valid)',
      'SYNTH-UNKNOWN',
      'baris 4 (baris kosong)',
    ],
  });

  const repeated = await rpc(env, 'importRoster', [null, '2026-10', rows], cookie);
  assert.equal(repeated.status, 200);
  assert.deepEqual((await repeated.json()).result, firstPayload.result);
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS n FROM roster_entries
     WHERE work_date IN ('2026-09-26', '2026-10-25')
       AND employee_id IN ('syn_emp_a', 'syn_emp_b')
  `).get().n, 3, 'repeated import retains one record per employee/date');
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS n FROM roster_entries
     WHERE work_date = '2026-09-25'
       AND employee_id IN ('syn_emp_a', 'syn_emp_b')
  `).get().n, 0, 'outside-period dates do not create records');
  assert.equal(db.prepare(`
    SELECT shift_code FROM roster_entries
     WHERE employee_id = 'syn_emp_a' AND work_date = '2026-09-27'
  `).get().shift_code, 'OFF', 'invalid imported code leaves an existing value unchanged');
  const imported = db.prepare(`
    SELECT COUNT(*) AS n FROM roster_entries
     WHERE employee_id IN ('syn_emp_a', 'syn_emp_b')
       AND work_date IN ('2026-09-26', '2026-10-25')
       AND source = 'import' AND changed_by_user_id = 'syn_user_roster_import'
  `).get().n;
  assert.equal(imported, 3);
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS n FROM roster_entries
     WHERE employee_id = 'syn_emp_c'
  `).get().n, 0, 'EmployeeID wins over a conflicting EmployeeNumber');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'IMPORT_ROSTER'").get().n, 2);
  db.close();
});

test('importRoster limits rows and cells before writing', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_limits', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);
  const tooManyRows = await rpc(env, 'importRoster', [null, '2026-10', Array(251).fill({ empNum: '' })], cookie);
  assert.equal(tooManyRows.status, 413);

  const tooManyCells = Object.fromEntries(Array.from({ length: 7_751 }, (_, index) => (
    [`invalid-${index}`, 'OFF']
  )));
  const tooManyDateCells = await rpc(env, 'importRoster', [null, '2026-10', [{ empNum: 'X', shifts: tooManyCells }]], cookie);
  assert.equal(tooManyDateCells.status, 413);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM roster_entries').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 0);
  db.close();
});

test('published roster writes edit the same entry and append audit rows', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_published', role: 'Administrator' });
  seedPublishedPeriod(db, { id: 'syn_pub_2026_10', period: '2026-10', actorUserId: admin.id });
  const cookie = await cookieFor(env, admin);
  const rosterBefore = db.prepare('SELECT COUNT(*) AS n FROM roster_entries').get().n;
  const auditBefore = db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n;

  const set = await rpc(env, 'setShift', [null, 'EMP-SYN-A', '2026-09-26', 'SYN_AM'], cookie);
  assert.equal(set.status, 200);
  const imported = await rpc(env, 'importRoster', [null, '2026-10', [
    { empNum: 'EMP-SYN-A', shifts: { '2026-09-26': 'SYN_AM' } },
  ]], cookie);
  assert.equal(imported.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM roster_entries').get().n, rosterBefore);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, auditBefore + 2);
  const entry = db.prepare(`
    SELECT r.id, r.shift_code, r.source, r.changed_by_user_id
      FROM roster_entries r JOIN employees e ON e.id = r.employee_id
     WHERE e.legacy_id = 'EMP-SYN-A' AND r.work_date = '2026-09-26'
  `).get();
  assert.equal(entry.shift_code, 'SYN_AM');
  assert.equal(entry.source, 'import');
  assert.equal(entry.changed_by_user_id, admin.id);

  const publishStillUnimplemented = await rpc(env, 'publishRoster', [null, 10, 2026], cookie);
  assert.equal(publishStillUnimplemented.status, 501);
  db.close();
});

test('importRoster transaction rolls back entries when its audit statement fails', async () => {
  const db = freshDatabase();
  seedPeriodData(db);
  const env = fakeEnv(db);
  const admin = await seedUser(db, { id: 'syn_user_roster_rollback', role: 'Administrator' });
  const cookie = await cookieFor(env, admin);
  db.exec(`
    CREATE TRIGGER fail_roster_import_audit
    BEFORE INSERT ON audit_events
    WHEN NEW.action = 'IMPORT_ROSTER'
    BEGIN
      SELECT RAISE(ABORT, 'synthetic transaction failure');
    END
  `);
  const rosterBefore = db.prepare('SELECT COUNT(*) AS n FROM roster_entries').get().n;
  const response = await rpc(env, 'importRoster', [null, '2027-05', [
    { empNum: 'EMP-SYN-A', shifts: { '2027-04-26': 'SYN_AM' } },
  ]], cookie);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: 'Layanan roster belum tersedia.' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM roster_entries').get().n, rosterBefore);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'IMPORT_ROSTER'").get().n, 0);
  db.exec('DROP TRIGGER fail_roster_import_audit');
  db.close();
});
