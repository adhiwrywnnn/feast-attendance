import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { businessDate } from '../../src/platform/clock.mjs';
import {
  PreviewValidationFailure,
  TEST_DATABASE,
  TEST_EMPLOYEE_ID,
  TEST_USER_ID,
  TEST_WORKER,
  extractSafeFailureCheckName,
  evaluateMutationPreflight,
  runAttendanceMutationFlow,
  runAttendanceMutationValidation,
} from '../../scripts/attendance-mutation-preview-core.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const OFFICE = { lat: -8.81, lng: 115.12, radius: 100 };
const SAFE_NOTE = 'Synthetic attendance validation';

function fakeEnv(db) {
  return {
    ENVIRONMENT: 'test',
    ALLOW_PRECISE_GPS: 'false',
    LOG_LEVEL: 'error',
    SESSION_TTL_SEC: 900,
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

function seedLocalFixture(db, workDate) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, nickname,
       department_legacy_name, position_legacy_name, hire_date, phone, email,
       is_active, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, 'SYN-ATT-A', 'Synthetic Attendance Employee',
            'Synthetic', 'Synthetic Kitchen', 'Synthetic Cook', '2024-01-02',
            '', '', 1, 'synthetic:phase12:employee', ?, ?)
  `).run(TEST_EMPLOYEE_ID, 'synthetic:phase3:employee:a', now, now);
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, legacy_id, created_at, updated_at)
    VALUES (?, 'synthetic_employee_a', 'synthetic_employee_a',
            'Synthetic Attendance User', 'Employee', ?, 1, 1, ?, ?, ?)
  `).run(TEST_USER_ID, TEST_EMPLOYEE_ID, 'synthetic:phase3:user:employee:a', now, now);
  db.prepare(`
    INSERT INTO shifts
      (id, code, name, start_time, end_time, is_active, created_at, updated_at)
    VALUES ('syn_shift_phase12', 'SYN_P12', 'Synthetic Phase 12',
            '00:00', '23:59', 1, ?, ?)
  `).run(now, now);
  db.prepare(`
    INSERT INTO roster_entries
      (id, employee_id, work_date, shift_id, shift_code, is_off_day,
       source, created_at, updated_at)
    VALUES ('syn_roster_phase12', ?, ?, 'syn_shift_phase12', 'SYN_P12',
            0, 'import', ?, ?)
  `).run(TEST_EMPLOYEE_ID, workDate, now, now);
  for (const [key, value] of Object.entries({
    restaurant_lat: OFFICE.lat,
    restaurant_lng: OFFICE.lng,
    gps_radius_m: OFFICE.radius,
    late_tolerance_min: 5,
  })) {
    db.prepare(`
      INSERT INTO app_settings
        (setting_key, value_json, value_text, revision, created_at, updated_at)
      VALUES (?, NULL, ?, 1, ?, ?)
    `).run(key, String(value), now, now);
  }
}

function localAuth(env) {
  const now = new Date();
  const request = new Request('https://api.example.test/api/auth/login', {
    headers: { 'cf-connecting-ip': '198.51.100.25' },
  });
  return createSession(env, request, {
    id: TEST_USER_ID,
    username_display: 'synthetic_employee_a',
    full_name: 'Synthetic Attendance User',
    role: 'Employee',
    employee_id: TEST_EMPLOYEE_ID,
    password_version: 1,
    employee_legacy_id: 'synthetic:phase3:employee:a',
  }, { now });
}

function makeLocalRpc(env, auth) {
  const cookie = auth.cookie.split(';', 1)[0] + '; '
    + auth.csrfCookie.split(';', 1)[0];
  const csrf = auth.csrfCookie.split(';', 1)[0].split('=', 2)[1];
  return async (fn, args, { withCsrf = true } = {}) => {
    const headers = {
      'content-type': 'application/json',
      origin: 'https://api.example.test',
      cookie,
    };
    if (withCsrf) headers['x-csrf-token'] = csrf;
    const request = new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers,
      body: JSON.stringify({ fn, args }),
    });
    const response = await worker.fetch(request, env);
    return { status: response.status, payload: await response.json() };
  };
}

function readLocalSnapshot(db, employeeId, workDate) {
  const rows = db.prepare(`
    SELECT id, employee_id, work_date, legacy_id, checkin_at, checkout_at,
           status, late_minutes, early_minutes, checkin_lat, checkin_lng,
           checkout_lat, checkout_lng, created_at, updated_at, version
      FROM attendance_records WHERE employee_id = ? AND work_date = ?
  `).all(employeeId, workDate);
  const id = rows.length === 1 ? rows[0].id : '';
  const events = id ? db.prepare(`
    SELECT event_type, COUNT(*) AS count FROM attendance_events
     WHERE attendance_record_id = ? GROUP BY event_type
  `).all(id) : [];
  const audits = id ? db.prepare(`
    SELECT action, COUNT(*) AS count FROM audit_events
     WHERE target_type = 'attendance_record' AND target_id = ?
       AND action IN ('CHECK_IN', 'CHECK_OUT') GROUP BY action
  `).all(id) : [];
  return { rows, events, audits };
}

function validObservation(overrides = {}) {
  const now = new Date('2026-10-11T01:00:00.000Z');
  return {
    now,
    workerConfig: {
      name: TEST_WORKER,
      main: 'src/index/worker.ts',
      environment: 'test',
      databaseBinding: 'DB',
      databaseName: TEST_DATABASE,
      databaseId: '3f2a1e4c-311b-4d90-b0ea-89f780532f35',
      allowPreciseGps: 'false',
    },
    target: {
      readOnlyPreflightPassed: true,
      databaseName: TEST_DATABASE,
      databaseId: '3f2a1e4c-311b-4d90-b0ea-89f780532f35',
      workerName: TEST_WORKER,
      activeVersionBindingsMatch: true,
      activeVersionPreciseGpsDisabled: true,
      pagesBranch: 'test',
      pagesEnvironment: 'Preview',
      healthEnvironment: 'test',
      authReady: true,
    },
    fixture: {
      employee: {
        id: TEST_EMPLOYEE_ID,
        legacyId: 'synthetic:phase3:employee:a',
        isActive: 1,
      },
      user: {
        id: TEST_USER_ID,
        legacyId: 'synthetic:phase3:user:employee:a',
        role: 'Employee',
        employeeId: TEST_EMPLOYEE_ID,
        isActive: 1,
        passwordVersion: 1,
      },
      location: {
        officeLat: OFFICE.lat,
        officeLng: OFFICE.lng,
        radiusM: OFFICE.radius,
        synthetic: true,
      },
      workDate: businessDate(now),
      currentAttendanceRows: [],
      openOvernightRows: [],
    },
    ...overrides,
  };
}

test('mutation preflight fails closed before session or RPC writes', async () => {
  for (const [failedCheck, observation] of [
    ['precise_gps_storage_is_disabled_in_test_config', validObservation({
      workerConfig: { ...validObservation().workerConfig, allowPreciseGps: 'true' },
    })],
    ['synthetic_employee_has_no_attendance_for_business_date', validObservation({
      fixture: { ...validObservation().fixture, currentAttendanceRows: [{ id: 'synthetic-row' }] },
    })],
    ['synthetic_employee_has_no_open_overnight_from_yesterday', validObservation({
      fixture: { ...validObservation().fixture, openOvernightRows: [{ id: 'synthetic-row' }] },
    })],
    ['read_only_cloudflare_target_preflight_passed', validObservation({
      target: { ...validObservation().target, databaseId: 'wrong-target' },
    })],
    ['read_only_cloudflare_target_preflight_passed', validObservation({
      target: { ...validObservation().target, activeVersionPreciseGpsDisabled: false },
    })],
    ['business_date_is_current_and_has_safe_test_window', validObservation({
      now: new Date('2026-10-11T15:55:00.000Z'),
    })],
  ]) {
    const counters = { seed: 0, flow: 0, writeGuard: 0 };
    await assert.rejects(runAttendanceMutationValidation({
      preflight: async () => observation,
      options: { confirmTestD1: TEST_DATABASE, allowTestD1Write: true },
      beforeWriteGuard: async () => { counters.writeGuard += 1; return true; },
      seedSession: async () => { counters.seed += 1; },
      runMutationFlow: async () => { counters.flow += 1; return []; },
    }), (error) => error instanceof PreviewValidationFailure
      && error.checkName === failedCheck);
    assert.deepEqual(counters, { seed: 0, flow: 0, writeGuard: 0 });
  }
});

test('read-only mode and failed final guard never create session or call RPC', async () => {
  let seeded = 0;
  let flowed = 0;
  const deps = {
    preflight: async () => validObservation(),
    options: { confirmTestD1: TEST_DATABASE },
    seedSession: async () => { seeded += 1; },
    runMutationFlow: async () => { flowed += 1; return []; },
  };
  const report = await runAttendanceMutationValidation({ ...deps, preflightOnly: true });
  assert.equal(report.mode, 'preflight-only');
  assert.equal(seeded, 0);
  assert.equal(flowed, 0);

  await assert.rejects(runAttendanceMutationValidation({
    ...deps,
    preflightOnly: false,
    options: { confirmTestD1: TEST_DATABASE, allowTestD1Write: true },
    beforeWriteGuard: async () => false,
  }), (error) => error instanceof PreviewValidationFailure
    && error.checkName === 'final_read_only_write_guard_failed');
  assert.equal(seeded, 0);
  assert.equal(flowed, 0);

  await assert.rejects(runAttendanceMutationValidation({
    ...deps,
    preflightOnly: false,
    options: { confirmTestD1: TEST_DATABASE },
  }), (error) => error instanceof PreviewValidationFailure
    && error.checkName === 'explicit_remote_write_confirmation');
  assert.equal(seeded, 0);
  assert.equal(flowed, 0);
});

test('preflight diagnostics keep safe check names and redact raw output', async () => {
  const rawOutput = [
    'FAIL active_test_worker_config_not_safe',
    'gps=<gps-coordinate-marker>',
    'credential=<credential-marker>',
    'cookie=<cookie-marker>',
    'token=<token-marker>',
    'd1=<d1-value-marker>',
    'raw subprocess output',
  ].join('\n');
  const checkName = extractSafeFailureCheckName(rawOutput);
  assert.equal(checkName, 'active_test_worker_config_not_safe');
  assert.equal(extractSafeFailureCheckName('FAIL invalid-check-name!'), null);

  const runPreflight = (error) => runAttendanceMutationValidation({
    preflight: async () => { throw error; },
    preflightOnly: true,
    options: { confirmTestD1: TEST_DATABASE },
    seedSession: async () => assert.fail('preflight must not seed a session'),
    runMutationFlow: async () => assert.fail('preflight must not call mutation RPCs'),
  });
  const safeFailure = Object.assign(new Error(rawOutput), { checkName });
  await assert.rejects(runPreflight(safeFailure), (error) => {
    assert.equal(error.checkName, checkName);
    assert.equal(error.message, checkName);
    assert.doesNotMatch(error.message, /gps-coordinate-marker|credential-marker|cookie-marker|token-marker|d1-value-marker|raw subprocess output/);
    return true;
  });

  const unsafeFailure = Object.assign(new Error(rawOutput), {
    checkName: 'gps=<gps-coordinate-marker>',
  });
  await assert.rejects(runPreflight(unsafeFailure), (error) => {
    assert.equal(error.checkName, 'read_only_preflight_failed');
    assert.equal(error.message, 'read_only_preflight_failed');
    return true;
  });
});

test('local Worker negative/positive RPC flow is retry-safe and redacts session/GPS/note', async () => {
  const db = freshDatabase();
  try {
    const workDate = businessDate(new Date());
    seedLocalFixture(db, workDate);
    const env = fakeEnv(db);
    const auth = await localAuth(env);
    const authText = JSON.stringify(auth);
    const rpc = makeLocalRpc(env, auth);
    const result = await runAttendanceMutationFlow({
      rpc,
      readSnapshot: async (employeeId, date) => readLocalSnapshot(db, employeeId, date),
      workDate,
      expectedLocation: {
        officeLat: OFFICE.lat,
        officeLng: OFFICE.lng,
        radiusM: OFFICE.radius,
      },
    });

    const final = readLocalSnapshot(db, TEST_EMPLOYEE_ID, workDate);
    assert.equal(final.rows.length, 1);
    assert.equal(final.rows[0].checkin_lat, null);
    assert.equal(final.rows[0].checkin_lng, null);
    assert.equal(final.rows[0].checkout_lat, null);
    assert.equal(final.rows[0].checkout_lng, null);
    assert.deepEqual(final.events.map((row) => row.event_type).sort(), ['checkin', 'checkout']);
    assert.deepEqual(final.audits.map((row) => row.action).sort(), ['CHECK_IN', 'CHECK_OUT']);
    assert.ok(result.length >= 18);

    const safeOutput = JSON.stringify(result);
    assert.doesNotMatch(safeOutput, /feast_session|feast_csrf|Synthetic attendance validation/);
    assert.doesNotMatch(safeOutput, /-8\.81|115\.12|198\.51\.100\.25/);
    assert.doesNotMatch(safeOutput, /Synthetic Attendance Employee|synthetic_employee_a/);
    assert.match(authText, /feast_session=/);
  } finally {
    db.close();
  }
});

test('preflight errors do not expose raw configuration, GPS, or D1 values', async () => {
  const observation = validObservation({
    workerConfig: {
      ...validObservation().workerConfig,
      databaseId: 'private-d1-id-from-error-message',
    },
  });
  const report = evaluateMutationPreflight(observation, {
    confirmTestD1: TEST_DATABASE,
    allowTestD1Write: true,
  });
  assert.equal(report.ok, false);
  assert.equal(report.failure, 'test_worker_config_is_isolated');
  assert.doesNotMatch(JSON.stringify(report), /private-d1-id|-8\.81|115\.12/);
});
