import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import {
  handleCheckIn,
  handleCheckOut,
} from '../../src/modules/attendance/handler.mjs';
import { businessDate } from '../../src/platform/clock.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const OFFICE = { lat: -8.81, lng: 115.12, radius: 100 };
const CHECKIN_NOW = new Date('2026-10-11T01:10:00.000Z'); // 09:10 in Makassar
const CHECKOUT_NOW = new Date('2026-10-11T07:00:00.000Z'); // 15:00 in Makassar
const WORK_DATE = '2026-10-11';
const YESTERDAY = '2026-10-10';
const SELFIE_DATA_URI = 'data:image/jpeg;base64,U1lOVEhFVElD';

function fakeEnv(db, extra = {}) {
  return {
    ENVIRONMENT: 'test',
    ALLOW_PRECISE_GPS: 'false',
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
    ...extra,
  };
}

async function withDatabase(run) {
  const db = freshDatabase();
  try {
    await run(db);
  } finally {
    db.close();
  }
}

function seedEmployee(db, { id = 'syn_emp_att_a', legacyId = 'EMP-SYN-ATT-A' } = {}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, nickname,
       department_legacy_name, position_legacy_name, hire_date, phone, email,
       is_active, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, 'Synthetic Attendance Employee',
            'Synthetic', 'Synthetic Kitchen', 'Synthetic Cook', '2024-01-02',
            '', '', 1, 'synthetic:attendance:employee', ?, ?)
  `).run(id, legacyId, `SYNTH-${id}`, now, now);
}

function seedUser(db, { id = 'syn_user_att_employee', employeeId = 'syn_emp_att_a', role = 'Employee' } = {}) {
  const now = new Date().toISOString();
  const username = `synthetic_${id}`;
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, legacy_id, created_at, updated_at)
    VALUES (?, ?, ?, 'Synthetic Attendance User', ?, ?, 1, 1, ?, ?, ?)
  `).run(id, username, username, role, employeeId, `synthetic:attendance:${id}`, now, now);
  return { id, usernameNormalized: username, password_version: 1 };
}

function seedShift(db, { id = 'syn_shift_att_m1', code = 'M1', start = '08:00', end = '16:00' } = {}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO shifts
      (id, code, name, start_time, end_time, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, code, `Synthetic ${code}`, start, end, now, now);
}

function seedSetting(db, key, value) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO app_settings
      (setting_key, value_json, value_text, revision, created_at, updated_at)
    VALUES (?, NULL, ?, 1, ?, ?)
  `).run(key, String(value), now, now);
}

function seedAttendance(db, {
  id,
  employeeId = 'syn_emp_att_a',
  date,
  shiftCode = 'M1',
  shiftId = 'syn_shift_att_m1',
  checkinAt = null,
  checkoutAt = null,
  status = 'Incomplete',
  origin = 'migration',
  legacyId = `ATT-${id}`,
}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO attendance_records
      (id, employee_id, work_date, shift_code, shift_id, checkin_at, checkout_at,
       checkin_gps_status, checkout_gps_status, status, late_minutes, early_minutes,
       record_origin, legacy_id, legacy_row_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?)
  `).run(
    id, employeeId, date, shiftCode, shiftId, checkinAt, checkoutAt, status,
    origin, legacyId, `synthetic:attendance:${id}`, now, now,
  );
}

function seedRoster(db, { date = WORK_DATE, code = 'M1', shiftId = 'syn_shift_att_m1' } = {}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO roster_entries
      (id, employee_id, work_date, shift_id, shift_code, is_off_day,
       source, created_at, updated_at)
    VALUES (?, 'syn_emp_att_a', ?, ?, ?, 0, 'import', ?, ?)
  `).run(`syn_roster_${date}`, date, shiftId, code, now, now);
}

function seedSettings(db) {
  seedSetting(db, 'restaurant_lat', OFFICE.lat);
  seedSetting(db, 'restaurant_lng', OFFICE.lng);
  seedSetting(db, 'gps_radius_m', OFFICE.radius);
  seedSetting(db, 'late_tolerance_min', 5);
}

async function testAuth(env, user, requestOrigin = 'https://api.example.test') {
  const request = new Request(`${requestOrigin}/api/auth/login`, {
    headers: { 'cf-connecting-ip': '198.51.100.25' },
  });
  const issued = await createSession(env, request, user);
  const sessionCookie = issued.cookie.split(';', 1)[0];
  const csrfCookie = issued.csrfCookie.split(';', 1)[0];
  const csrf = csrfCookie.slice(csrfCookie.indexOf('=') + 1);
  return { cookie: `${sessionCookie}; ${csrfCookie}`, csrf };
}

function makeRequest({ auth = null, csrf = true, origin = 'https://api.example.test', cf = null } = {}) {
  const headers = { 'content-type': 'application/json', origin };
  if (auth) headers.cookie = auth.cookie;
  if (auth && csrf) headers['x-csrf-token'] = auth.csrf;
  const request = new Request('https://api.example.test/api/rpc', {
    method: 'POST',
    headers,
    body: '{}',
  });
  if (cf) Object.defineProperty(request, 'cf', { value: cf });
  return request;
}

function fixedContext(now = CHECKIN_NOW) {
  return {
    requestId: 'attendance-mutation-test-request',
    now: () => new Date(now.getTime()),
  };
}

async function invoke(handler, env, auth, args, { now = CHECKIN_NOW, csrf = true, origin, cf } = {}) {
  const response = await handler(
    makeRequest({ auth, csrf, origin, cf }),
    env,
    fixedContext(now),
    args,
  );
  return { response, payload: await response.json() };
}

async function rpc(env, auth, fn, args, { csrf = true } = {}) {
  const request = makeRequest({ auth, csrf });
  const routed = new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify({ fn, args }),
  });
  return worker.fetch(routed, env);
}

function counts(db) {
  const count = (table) => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  return {
    attendance: count('attendance_records'),
    events: count('attendance_events'),
    audit: count('audit_events'),
  };
}

test('getLocationConfig reads synthetic test settings only and requires session/same-origin', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedSettings(db);
    const env = fakeEnv(db);
    const auth = await testAuth(env, seedUser(db));

    const response = await rpc(env, auth, 'getLocationConfig', [null]);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(payload.result, {
      officeLat: OFFICE.lat,
      officeLng: OFFICE.lng,
      radiusM: OFFICE.radius,
    });

    const staging = fakeEnv(db, { ENVIRONMENT: 'staging' });
    const notTest = await rpc(staging, auth, 'getLocationConfig', [null]);
    assert.equal(notTest.status, 503);

    const noSession = await rpc(env, null, 'getLocationConfig', [null]);
    assert.equal(noSession.status, 401);

    const crossOrigin = new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://attacker.example',
        cookie: auth.cookie,
      },
      body: JSON.stringify({ fn: 'getLocationConfig', args: [null] }),
    });
    assert.equal((await worker.fetch(crossOrigin, env)).status, 403);
  });
});

test('check-in requires a cookie session, CSRF, and cannot accept a caller-selected employee', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedEmployee(db, { id: 'syn_emp_att_b', legacyId: 'EMP-SYN-ATT-B' });
    seedShift(db);
    seedSettings(db);
    seedRoster(db);
    const env = fakeEnv(db);
    const employee = await testAuth(env, seedUser(db));

    const routedNoSession = new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://api.example.test' },
      body: JSON.stringify({ fn: 'checkIn', args: [null, OFFICE.lat, OFFICE.lng, '', ''] }),
    });
    assert.equal((await worker.fetch(routedNoSession, env)).status, 401);
    const routedNoSessionCheckOut = new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://api.example.test' },
      body: JSON.stringify({ fn: 'checkOut', args: [null, OFFICE.lat, OFFICE.lng, '', ''] }),
    });
    assert.equal((await worker.fetch(routedNoSessionCheckOut, env)).status, 401);

    const missingCsrf = await invoke(handleCheckIn, env, employee,
      [null, OFFICE.lat, OFFICE.lng, '', 'note'], { csrf: false });
    assert.equal(missingCsrf.response.status, 403);

    const wrongOrigin = await invoke(handleCheckIn, env, employee,
      [null, OFFICE.lat, OFFICE.lng, '', 'note'], { origin: 'https://attacker.example' });
    assert.equal(wrongOrigin.response.status, 403);

    const injectedTarget = await invoke(handleCheckIn, env, employee,
      [null, OFFICE.lat, OFFICE.lng, '', 'note', 'EMP-SYN-ATT-B']);
    assert.equal(injectedTarget.response.status, 400);

    const unlinked = await testAuth(env, seedUser(db, {
      id: 'syn_user_att_admin', employeeId: null, role: 'Administrator',
    }));
    const unlinkedResult = await invoke(handleCheckIn, env, unlinked,
      [null, OFFICE.lat, OFFICE.lng, '', '']);
    assert.equal(unlinkedResult.response.status, 400);
    assert.match(unlinkedResult.payload.error, /tidak terhubung/);

    db.exec('PRAGMA ignore_check_constraints = ON');
    const unknownRole = await testAuth(env, seedUser(db, {
      id: 'syn_user_att_unknown_role', employeeId: 'syn_emp_att_a', role: 'Guest',
    }));
    db.exec('PRAGMA ignore_check_constraints = OFF');
    const deniedRole = await invoke(handleCheckIn, env, unknownRole,
      [null, OFFICE.lat, OFFICE.lng, '', '']);
    assert.equal(deniedRole.response.status, 403, 'unknown roles fail closed under Worker RBAC');
    assert.deepEqual(counts(db), { attendance: 0, events: 0, audit: 0 });
  });
});

test('valid check-in stores UTC, calculates late, records minimal audit, and retry cannot duplicate', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedRoster(db);
    const env = fakeEnv(db);
    const auth = await testAuth(env, seedUser(db));

    const first = await invoke(handleCheckIn, env, auth,
      [null, String(OFFICE.lat), String(OFFICE.lng), '', '  datang tepat di area  '], {
        cf: { latitude: -8.8, longitude: 115.1 },
      });
    assert.equal(first.response.status, 200);
    assert.equal(first.payload.ok, true);
    assert.deepEqual(first.payload.result, {
      ok: true,
      time: '09:10',
      status: 'Late',
      lateMin: 65,
      earlyMin: 0,
      attendanceId: first.payload.result.attendanceId,
      photoQueued: false,
      photoSkipped: true,
      photoError: 'Selfie belum didukung pada API Worker; kehadiran tetap tercatat.',
    });
    assert.match(first.payload.result.attendanceId, /^ATT-[A-F0-9]{16}$/);

    const row = db.prepare('SELECT * FROM attendance_records WHERE employee_id = ? AND work_date = ?')
      .get('syn_emp_att_a', WORK_DATE);
    assert.equal(row.checkin_at, CHECKIN_NOW.toISOString());
    assert.equal(row.work_date, WORK_DATE);
    assert.equal(row.checkin_lat, null, 'test config disallows persisting precise GPS');
    assert.equal(row.checkin_lng, null);
    assert.equal(row.checkin_gps_status, 'Valid');
    assert.equal(row.checkin_note, 'datang tepat di area');
    assert.equal(row.status, 'Late');
    assert.equal(row.late_minutes, 65);
    assert.equal(row.early_minutes, 0);
    assert.equal(row.checkin_file_id, null);
    assert.equal(row.record_origin, 'employee');

    const audit = db.prepare("SELECT action, target_type, target_id, summary, metadata_json FROM audit_events WHERE action = 'CHECK_IN'").get();
    const event = db.prepare("SELECT event_type, detail_json FROM attendance_events WHERE event_type = 'checkin'").get();
    assert.equal(audit.action, 'CHECK_IN');
    assert.equal(audit.target_type, 'attendance_record');
    assert.equal(audit.target_id, row.id);
    assert.deepEqual(JSON.parse(audit.metadata_json), {
      work_date: WORK_DATE,
      gps_status: 'Valid',
      status: 'Late',
      late_minutes: 65,
      early_minutes: 0,
    });
    assert.equal(event.event_type, 'checkin');
    assert.doesNotMatch(`${audit.summary}${audit.metadata_json}${event.detail_json}`, /datang tepat|115\.12|-8\.81|data:image/i);

    const retry = await invoke(handleCheckIn, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', 'retry']);
    assert.equal(retry.response.status, 409);
    assert.match(retry.payload.error, /sudah check-in/);
    assert.deepEqual(counts(db), { attendance: 1, events: 1, audit: 1 });
  });
});

test('GPS input, radius, and available IP geolocation are validated; missing IP geolocation is allowed', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedRoster(db);
    const env = fakeEnv(db);
    const auth = await testAuth(env, seedUser(db));

    const badLatitude = await invoke(handleCheckIn, env, auth,
      ['not-a-number', OFFICE.lng, '', '']);
    assert.equal(badLatitude.response.status, 400);
    assert.match(badLatitude.payload.error, /latitude.*tidak valid/);

    const badLongitude = await invoke(handleCheckIn, env, auth,
      [OFFICE.lat, 181, '', '']);
    assert.equal(badLongitude.response.status, 400);
    assert.match(badLongitude.payload.error, /longitude.*tidak valid/);

    const outside = await invoke(handleCheckIn, env, auth,
      [-8.80, OFFICE.lng, '', '']);
    assert.equal(outside.response.status, 400);
    assert.match(outside.payload.error, /Di luar radius lokasi/);

    const implausibleIp = await invoke(handleCheckIn, env, auth,
      [OFFICE.lat, OFFICE.lng, '', ''], {
        cf: { latitude: -34.6037, longitude: -58.3816 },
      });
    assert.equal(implausibleIp.response.status, 400);
    assert.match(implausibleIp.payload.error, /Lokasi tidak konsisten/);
    assert.doesNotMatch(implausibleIp.payload.error, /-8\.81|115\.12/);
    assert.deepEqual(counts(db), { attendance: 0, events: 0, audit: 0 });

    const noCf = await invoke(handleCheckIn, env, auth,
      [OFFICE.lat, OFFICE.lng, '', 'no-ip-geo']);
    assert.equal(noCf.response.status, 200, 'missing Cloudflare IP geolocation is skipped');
  });
});

test('check-in upgrades an auto-fill placeholder in place without a duplicate row', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedRoster(db);
    seedAttendance(db, {
      id: 'syn_att_placeholder',
      date: WORK_DATE,
      shiftCode: 'OFF',
      shiftId: null,
      status: 'Libur',
      origin: 'auto_fill',
      legacyId: 'ATT-SYNTH-PLACEHOLDER',
    });
    const env = fakeEnv(db);
    const auth = await testAuth(env, seedUser(db));

    const result = await invoke(handleCheckIn, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', ''], { cf: null });
    assert.equal(result.response.status, 200);
    assert.equal(result.payload.result.attendanceId, 'ATT-SYNTH-PLACEHOLDER');
    const rows = db.prepare('SELECT id, shift_code, record_origin, checkin_at FROM attendance_records').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'syn_att_placeholder');
    assert.equal(rows[0].shift_code, 'M1');
    assert.equal(rows[0].record_origin, 'employee');
    assert.equal(rows[0].checkin_at, CHECKIN_NOW.toISOString());
    assert.deepEqual(counts(db), { attendance: 1, events: 1, audit: 1 });
  });
});

test('check-in rejects while yesterday has an open legacy overnight shift', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db, { id: 'syn_shift_att_e', code: 'E', start: '21:00', end: '05:00' });
    seedShift(db);
    seedSettings(db);
    seedRoster(db);
    seedAttendance(db, {
      id: 'syn_att_open_overnight',
      date: YESTERDAY,
      shiftCode: 'E',
      shiftId: 'syn_shift_att_e',
      checkinAt: '2026-10-10T14:00:00.000Z',
      status: 'On Time',
      legacyId: 'ATT-SYNTH-OVERNIGHT',
    });
    const env = fakeEnv(db);
    const auth = await testAuth(env, seedUser(db));

    const result = await invoke(handleCheckIn, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', '']);
    assert.equal(result.response.status, 409);
    assert.match(result.payload.error, /shift overnight/);
    assert.deepEqual(counts(db), { attendance: 1, events: 0, audit: 0 });
  });
});

test('check-out records UTC time, status/early minutes, notes, and an explicit selfie boundary', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedAttendance(db, {
      id: 'syn_att_checkout',
      date: WORK_DATE,
      checkinAt: CHECKIN_NOW.toISOString(),
      status: 'Late',
      legacyId: 'ATT-SYNTH-CHECKOUT',
    });
    const env = fakeEnv(db);
    const auth = await testAuth(env, seedUser(db));

    const result = await invoke(handleCheckOut, env, auth,
      [null, OFFICE.lat, OFFICE.lng, SELFIE_DATA_URI, '  pulang lebih awal  '], {
        now: CHECKOUT_NOW,
      });
    assert.equal(result.response.status, 200);
    assert.equal(result.payload.ok, true);
    assert.deepEqual(result.payload.result, {
      ok: true,
      time: '15:00',
      status: 'Late',
      earlyMin: 60,
      attendanceId: 'ATT-SYNTH-CHECKOUT',
      photoId: '',
      photoSkipped: true,
      photoError: 'Selfie belum didukung pada API Worker; kehadiran tetap tercatat.',
    });
    assert.doesNotMatch(JSON.stringify(result.payload), /data:image|pulang lebih awal|-8\.81|115\.12/);

    const row = db.prepare('SELECT * FROM attendance_records WHERE id = ?').get('syn_att_checkout');
    assert.equal(row.checkout_at, CHECKOUT_NOW.toISOString());
    assert.equal(row.checkout_lat, null);
    assert.equal(row.checkout_lng, null);
    assert.equal(row.checkout_gps_status, 'Valid');
    assert.equal(row.checkout_note, 'pulang lebih awal');
    assert.equal(row.status, 'Late', 'Late status takes precedence over Early Leave');
    assert.equal(row.late_minutes, 65);
    assert.equal(row.early_minutes, 60);
    assert.equal(row.checkout_file_id, null);
    assert.deepEqual(counts(db), { attendance: 1, events: 1, audit: 1 });

    const retry = await invoke(handleCheckOut, env, auth,
      [null, OFFICE.lat, OFFICE.lng, SELFIE_DATA_URI, 'retry'], { now: CHECKOUT_NOW });
    assert.equal(retry.response.status, 409);
    assert.match(retry.payload.error, /sudah check-out/);
    assert.deepEqual(counts(db), { attendance: 1, events: 1, audit: 1 });
  });
});

test('check-out rejects missing check-in and prioritizes an open overnight record from yesterday', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db, { id: 'syn_shift_att_e', code: 'E', start: '21:00', end: '05:00' });
    seedShift(db);
    seedSettings(db);
    const env = fakeEnv(db);
    const auth = await testAuth(env, seedUser(db));

    const absent = await invoke(handleCheckOut, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', '']);
    assert.equal(absent.response.status, 400);
    assert.match(absent.payload.error, /belum check-in hari ini/);

    seedAttendance(db, {
      id: 'syn_att_no_clockin', date: WORK_DATE, checkinAt: null,
      status: 'Incomplete', legacyId: 'ATT-SYNTH-NO-CLOCKIN',
    });
    const placeholder = await invoke(handleCheckOut, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', '']);
    assert.equal(placeholder.response.status, 400);
    assert.match(placeholder.payload.error, /belum clock-in/);

    db.prepare('DELETE FROM attendance_records WHERE id = ?').run('syn_att_no_clockin');
    seedAttendance(db, {
      id: 'syn_att_yesterday_overnight',
      date: YESTERDAY,
      shiftCode: 'E',
      shiftId: 'syn_shift_att_e',
      checkinAt: '2026-10-10T14:00:00.000Z',
      status: 'On Time',
      legacyId: 'ATT-SYNTH-OVERNIGHT-OUT',
    });
    seedAttendance(db, {
      id: 'syn_att_today_too',
      date: WORK_DATE,
      shiftCode: 'M1',
      checkinAt: '2026-10-11T00:00:00.000Z',
      status: 'On Time',
      legacyId: 'ATT-SYNTH-TODAY-TOO',
    });

    const priority = await invoke(handleCheckOut, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', ''], { now: CHECKIN_NOW });
    assert.equal(priority.response.status, 200);
    assert.equal(priority.payload.result.attendanceId, 'ATT-SYNTH-OVERNIGHT-OUT');
    assert.equal(priority.payload.result.earlyMin, 0, 'a checkout after the overnight shift end is not early');
    const overnight = db.prepare('SELECT checkout_at FROM attendance_records WHERE id = ?')
      .get('syn_att_yesterday_overnight');
    const today = db.prepare('SELECT checkout_at FROM attendance_records WHERE id = ?')
      .get('syn_att_today_too');
    assert.equal(overnight.checkout_at, CHECKIN_NOW.toISOString());
    assert.equal(today.checkout_at, null);
  });
});

test('D1 batch failure rolls back attendance, attendance event, and audit together', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedRoster(db);
    const env = fakeEnv(db);
    const auth = await testAuth(env, seedUser(db));
    const before = counts(db);
    db.exec(`
      CREATE TRIGGER reject_checkin_audit
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'CHECK_IN'
      BEGIN
        SELECT RAISE(ABORT, 'synthetic audit failure');
      END;
    `);

    const result = await invoke(handleCheckIn, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', ''], { cf: null });
    assert.equal(result.response.status, 503);
    assert.deepEqual(counts(db), before);

    db.exec('DROP TRIGGER reject_checkin_audit');
    seedAttendance(db, {
      id: 'syn_att_checkout_rollback',
      date: WORK_DATE,
      checkinAt: CHECKIN_NOW.toISOString(),
      status: 'Late',
      legacyId: 'ATT-SYNTH-CHECKOUT-ROLLBACK',
    });
    const beforeCheckout = counts(db);
    db.exec(`
      CREATE TRIGGER reject_checkout_audit
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'CHECK_OUT'
      BEGIN
        SELECT RAISE(ABORT, 'synthetic audit failure');
      END;
    `);
    const checkout = await invoke(handleCheckOut, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', ''], { now: CHECKOUT_NOW });
    assert.equal(checkout.response.status, 503);
    assert.deepEqual(counts(db), beforeCheckout);
    assert.equal(db.prepare('SELECT checkout_at FROM attendance_records WHERE id = ?')
      .get('syn_att_checkout_rollback').checkout_at, null);
  });
});

test('file RPCs remain unimplemented and Worker logs/response omit location, token, note, and selfie data', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    const workDate = businessDate(new Date());
    seedRoster(db, { date: workDate });
    const env = fakeEnv(db, { LOG_LEVEL: 'info' });
    const user = seedUser(db);
    const auth = await testAuth(env, user);
    const rawToken = auth.cookie.split(';')[0].split('=')[1];
    const logs = [];
    const originalLog = console.log;
    console.log = (...values) => logs.push(values.join(' '));
    let response;
    try {
      response = await rpc(env, auth, 'checkIn', [
        null,
        OFFICE.lat,
        OFFICE.lng,
        SELFIE_DATA_URI,
        'synthetic private note',
      ]);
    } finally {
      console.log = originalLog;
    }
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.result.photoSkipped, true);
    assert.equal(payload.result.photoQueued, false);
    const observable = JSON.stringify({ logs, payload });
    assert.doesNotMatch(observable, /data:image|synthetic private note|-8\.81|115\.12/);
    assert.doesNotMatch(observable, new RegExp(rawToken));
    assert.ok(logs.length > 0);

    for (const fn of ['uploadCheckInSelfie', 'getAttendancePhoto', 'updateAttendancePhoto']) {
      const unsupported = await rpc(env, auth, fn, [null]);
      const body = await unsupported.json();
      assert.equal(unsupported.status, 501, fn);
      assert.equal(body.ok, false, fn);
    }
  });
});

test('precise GPS persistence requires an explicit true flag and is limited to synthetic local/test data', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedRoster(db);
    const env = fakeEnv(db, { ALLOW_PRECISE_GPS: 'true' });
    const auth = await testAuth(env, seedUser(db));

    const result = await invoke(handleCheckIn, env, auth,
      [null, OFFICE.lat, OFFICE.lng, '', 'synthetic'], { cf: null });
    assert.equal(result.response.status, 200);
    const stored = db.prepare('SELECT checkin_lat, checkin_lng FROM attendance_records').get();
    assert.equal(stored.checkin_lat, OFFICE.lat);
    assert.equal(stored.checkin_lng, OFFICE.lng);

    const invalidPolicy = fakeEnv(db, { ALLOW_PRECISE_GPS: 'REPLACE_ME' });
    const anotherUser = await testAuth(invalidPolicy, seedUser(db, {
      id: 'syn_user_att_policy', employeeId: 'syn_emp_att_a',
    }));
    const invalid = await invoke(handleCheckOut, invalidPolicy, anotherUser,
      [null, OFFICE.lat, OFFICE.lng, '', ''], { now: CHECKOUT_NOW });
    assert.equal(invalid.response.status, 503);
  });
});
