import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import {
  handleCheckIn,
  handleCheckOut,
} from '../../src/modules/attendance/handler.mjs';
import { MAX_CHECKIN_SELFIE_BYTES } from '../../src/modules/attendance/domain.mjs';
import { filesBucketName, hasFilesBucket } from '../../src/platform/r2.mjs';
import { businessDate } from '../../src/platform/clock.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const OFFICE = { lat: -8.81, lng: 115.12, radius: 100 };
const CHECKIN_NOW = new Date('2026-10-11T01:10:00.000Z'); // 09:10 in Makassar
const CHECKOUT_NOW = new Date('2026-10-11T07:00:00.000Z'); // 15:00 in Makassar
const WORK_DATE = '2026-10-11';
const YESTERDAY = '2026-10-10';
const SYNTHETIC_IMAGE_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0x53, 0x59, 0x4e, 0x54, 0x48, 0x45, 0x54, 0x49, 0x43]);

function selfieDataUri(contentType = 'image/jpeg', bytes = SYNTHETIC_IMAGE_BYTES) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${contentType};base64,${btoa(binary)}`;
}

const SELFIE_DATA_URI = selfieDataUri();

function fakeFiles({ failPut = false } = {}) {
  const objects = new Map();
  let putCount = 0;
  return {
    objects,
    get putCount() { return putCount; },
    async put(key, value, options = {}) {
      putCount += 1;
      if (failPut) throw new Error('synthetic R2 failure');
      const bytes = new Uint8Array(value);
      objects.set(key, {
        bytes,
        contentType: options.httpMetadata?.contentType || '',
      });
      return { size: bytes.byteLength };
    },
    async get(key) {
      const stored = objects.get(key);
      if (!stored) return null;
      return {
        httpMetadata: { contentType: stored.contentType },
        async arrayBuffer() {
          return stored.bytes.slice().buffer;
        },
      };
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

function fakeEnv(db, extra = {}) {
  return {
    ENVIRONMENT: 'test',
    FILES_BUCKET_NAME: 'feast-files-test',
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

async function rpc(env, auth, fn, args, {
  csrf = true,
  origin = 'https://api.example.test',
} = {}) {
  const request = makeRequest({ auth, csrf, origin });
  const routed = new Request(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify({ fn, args }),
  });
  return worker.fetch(routed, env);
}

function seedCheckedInAttendance(db, {
  id = 'syn_att_selfie',
  employeeId = 'syn_emp_att_a',
  date = businessDate(new Date()),
  legacyId = 'ATT-SYNTH-SELFIE',
} = {}) {
  seedAttendance(db, {
    id,
    employeeId,
    date,
    shiftId: null,
    checkinAt: CHECKIN_NOW.toISOString(),
    status: 'On Time',
    legacyId,
  });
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

test('check-out without a photo records UTC time, status/early minutes, and notes', async () => {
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
      [null, OFFICE.lat, OFFICE.lng, '', '  pulang lebih awal  '], {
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
      [null, OFFICE.lat, OFFICE.lng, '', 'retry'], { now: CHECKOUT_NOW });
    assert.equal(retry.response.status, 409);
    assert.match(retry.payload.error, /sudah check-out/);
    assert.deepEqual(counts(db), { attendance: 1, events: 1, audit: 1 });
  });
});

async function assertInvalidCheckoutPhotoIsSkipped(photoDataUri) {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedCheckedInAttendance(db);
    const files = fakeFiles();
    const env = fakeEnv(db, { FILES: files });
    const auth = await testAuth(env, seedUser(db));
    const logs = [];
    const originalLog = console.log;
    let response;
    console.log = (...values) => logs.push(values.join(' '));
    try {
      response = await rpc(env, auth, 'checkOut', [
        null, OFFICE.lat, OFFICE.lng, photoDataUri, '',
      ]);
    } finally {
      console.log = originalLog;
    }
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.result.photoSkipped, true);
    assert.equal(payload.result.photoId, '');
    assert.equal(payload.result.photoError, 'Foto check-out tidak valid dan dilewati.');
    assert.doesNotMatch(
      JSON.stringify({ logs, payload }),
      /data:image|;base64,|-8\.81|115\.12/i,
    );
    assert.equal(files.putCount, 0);
    assert.equal(files.objects.size, 0);
    assert.ok(db.prepare('SELECT checkout_at FROM attendance_records').get().checkout_at);
    assert.equal(db.prepare('SELECT checkout_file_id FROM attendance_records').get().checkout_file_id, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file_objects').get().n, 0);
    assert.deepEqual(counts(db), { attendance: 1, events: 1, audit: 1 });
  });
}

test('check-out with unsupported MIME or mismatched signature still records checkout and skips the photo', async () => {
  await assertInvalidCheckoutPhotoIsSkipped(selfieDataUri('image/svg+xml'));
  await assertInvalidCheckoutPhotoIsSkipped(selfieDataUri('image/png'));
  await assertInvalidCheckoutPhotoIsSkipped('malformed synthetic checkout photo');
});

test('oversized check-out selfie still records checkout and skips the photo', async () => {
  const encodedTooLarge = 'A'.repeat(Math.ceil((MAX_CHECKIN_SELFIE_BYTES + 1) / 3) * 4);
  const oversizedUri = ['data:', 'image/jpeg;base64,', encodedTooLarge].join('');
  await assertInvalidCheckoutPhotoIsSkipped(oversizedUri);
});

test('check-out selfie stores private metadata and retries without duplication', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    const workDate = businessDate(new Date());
    seedCheckedInAttendance(db, { date: workDate });
    const files = fakeFiles();
    const env = fakeEnv(db, { FILES: files, LOG_LEVEL: 'info' });
    const auth = await testAuth(env, seedUser(db));
    const logs = [];
    const originalLog = console.log;
    let response;
    console.log = (...values) => logs.push(values.join(' '));
    try {
      response = await rpc(env, auth, 'checkOut', [
        null,
        OFFICE.lat,
        OFFICE.lng,
        SELFIE_DATA_URI,
        'synthetic private checkout note',
      ]);
    } finally {
      console.log = originalLog;
    }
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.result.photoId, '');
    assert.equal(payload.result.photoSkipped, false);
    assert.equal(payload.result.photoError, '');
    assert.doesNotMatch(
      JSON.stringify({ logs, payload }),
      /data:|synthetic private checkout note|-8\.81|115\.12/i,
    );

    const attendance = db.prepare(
      'SELECT id, employee_id, work_date, checkout_file_id, checkout_at, checkout_lat, checkout_lng FROM attendance_records',
    ).get();
    const expectedKey = `attendance/${workDate.slice(0, 4)}/${workDate.slice(5, 7)}`
      + `/${attendance.employee_id}/${attendance.id}/checkout.jpg`;
    assert.deepEqual([...files.objects.keys()], [expectedKey]);
    assert.equal(files.objects.get(expectedKey).contentType, 'image/jpeg');
    assert.equal(files.objects.get(expectedKey).bytes.byteLength, SYNTHETIC_IMAGE_BYTES.byteLength);
    assert.ok(attendance.checkout_at);
    assert.equal(attendance.checkout_lat, null);
    assert.equal(attendance.checkout_lng, null);

    const file = db.prepare('SELECT * FROM file_objects').get();
    assert.equal(file.id, 'attendance_checkout_syn_att_selfie');
    assert.equal(file.purpose, 'attendance_checkout');
    assert.equal(file.bucket_name, 'feast-files-test');
    assert.equal(file.object_key, expectedKey);
    assert.equal(file.content_type, 'image/jpeg');
    assert.equal(file.byte_size, SYNTHETIC_IMAGE_BYTES.byteLength);
    assert.equal(file.state, 'active');
    assert.equal(attendance.checkout_file_id, file.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 2);

    const retry = await rpc(env, auth, 'checkOut', [
      null, OFFICE.lat, OFFICE.lng, SELFIE_DATA_URI, 'synthetic private checkout note',
    ]);
    assert.equal(retry.status, 409);
    assert.equal(files.putCount, 1);
    assert.equal(files.objects.size, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file_objects').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 2);
  });
});

test('check-out selfie put failure records a failed object and returns a safe error', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedCheckedInAttendance(db);
    const files = fakeFiles({ failPut: true });
    const env = fakeEnv(db, { FILES: files });
    const auth = await testAuth(env, seedUser(db));

    const response = await rpc(env, auth, 'checkOut', [
      null, OFFICE.lat, OFFICE.lng, SELFIE_DATA_URI, 'synthetic private checkout note',
    ]);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.result.photoSkipped, true);
    assert.equal(payload.result.photoError, 'Foto check-out gagal disimpan.');
    assert.doesNotMatch(
      JSON.stringify(payload),
      /data:|synthetic R2 failure|synthetic private checkout note|-8\.81|115\.12/i,
    );
    assert.equal(files.putCount, 1);
    assert.equal(files.objects.size, 0);

    const file = db.prepare('SELECT * FROM file_objects').get();
    assert.equal(file.purpose, 'attendance_checkout');
    assert.equal(file.state, 'failed');
    assert.equal(file.byte_size, SYNTHETIC_IMAGE_BYTES.byteLength);
    assert.equal(db.prepare('SELECT checkout_file_id FROM attendance_records').get().checkout_file_id, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 1);
  });
});

test('check-out removes the R2 object when D1 cannot link it', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    seedCheckedInAttendance(db, { date: businessDate(CHECKOUT_NOW) });

    const existingFileId = 'syn_existing_checkout_photo';
    db.prepare(
      `INSERT INTO file_objects
         (id, purpose, bucket_name, object_key, content_type, byte_size, state, created_at, updated_at)
       VALUES (?, 'attendance_checkout', 'feast-files-test', 'attendance/synthetic/existing.jpg',
               'image/jpeg', 0, 'active', ?, ?)`,
    ).run(existingFileId, CHECKOUT_NOW.toISOString(), CHECKOUT_NOW.toISOString());

    const files = fakeFiles();
    const put = files.put.bind(files);
    files.put = async (...args) => {
      const stored = await put(...args);
      db.prepare('UPDATE attendance_records SET checkout_file_id = ?')
        .run(existingFileId);
      return stored;
    };
    const env = fakeEnv(db, { FILES: files });
    const auth = await testAuth(env, seedUser(db));

    const result = await invoke(handleCheckOut, env, auth, [
      null, OFFICE.lat, OFFICE.lng, SELFIE_DATA_URI, '',
    ], { now: CHECKOUT_NOW });

    assert.equal(result.response.status, 200);
    assert.equal(result.payload.result.photoSkipped, true);
    assert.equal(result.payload.result.photoId, '');
    assert.equal(result.payload.result.photoError, 'Foto check-out tidak dapat ditautkan ke absensi.');
    assert.equal(files.putCount, 1);
    assert.equal(files.objects.size, 0);
    assert.ok(db.prepare('SELECT checkout_at FROM attendance_records').get().checkout_at);
    assert.equal(
      db.prepare('SELECT checkout_file_id FROM attendance_records').get().checkout_file_id,
      existingFileId,
    );
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM file_objects WHERE id = ?')
        .get('attendance_checkout_syn_att_selfie').n,
      0,
    );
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

test('check-in photo RPC responses and logs omit location, token, note, and upload data', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedShift(db);
    seedSettings(db);
    const workDate = businessDate(new Date());
    seedRoster(db, { date: workDate });
    const files = fakeFiles();
    const env = fakeEnv(db, { LOG_LEVEL: 'info', FILES: files });
    const user = seedUser(db);
    const auth = await testAuth(env, user);
    const rawToken = auth.cookie.split(';')[0].split('=')[1];
    const logs = [];
    const originalLog = console.log;
    console.log = (...values) => logs.push(values.join(' '));
    let checkInResponse;
    let uploadResponse;
    let checkInPayload;
    try {
      checkInResponse = await rpc(env, auth, 'checkIn', [
        null,
        OFFICE.lat,
        OFFICE.lng,
        SELFIE_DATA_URI,
        'synthetic private note',
      ]);
      checkInPayload = await checkInResponse.json();
      uploadResponse = await rpc(env, auth, 'uploadCheckInSelfie', [
        null,
        checkInPayload.result.attendanceId,
        SELFIE_DATA_URI,
      ]);
    } finally {
      console.log = originalLog;
    }
    const uploadPayload = await uploadResponse.json();
    assert.equal(checkInResponse.status, 200);
    assert.equal(checkInPayload.result.photoSkipped, true);
    assert.equal(checkInPayload.result.photoQueued, false);
    assert.equal(uploadResponse.status, 200);
    assert.equal(uploadPayload.ok, true);
    const observable = JSON.stringify({ logs, checkInPayload, uploadPayload });
    assert.doesNotMatch(observable, /data:|synthetic private note/i);
    assert.equal(observable.includes(SELFIE_DATA_URI.split(',')[1]), false);
    assert.equal(observable.includes(String(OFFICE.lat)), false);
    assert.equal(observable.includes(String(OFFICE.lng)), false);
    assert.doesNotMatch(observable, new RegExp(rawToken));
    assert.ok(logs.length > 0);

    const getPhoto = await rpc(env, auth, 'getAttendancePhoto', [
      null,
      checkInPayload.result.attendanceId,
    ]);
    assert.equal(getPhoto.status, 200);
    assert.equal((await getPhoto.json()).result.checkIn, SELFIE_DATA_URI);

    const unsupported = await rpc(env, auth, 'updateAttendancePhoto', [null]);
    assert.equal(unsupported.status, 501);
    assert.equal((await unsupported.json()).ok, false);
  });
});

test('check-in selfie upload requires a session, CSRF, and same-origin', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedCheckedInAttendance(db);
    const files = fakeFiles();
    const env = fakeEnv(db, { FILES: files });
    const auth = await testAuth(env, seedUser(db));
    const args = [null, 'ATT-SYNTH-SELFIE', selfieDataUri()];

    const noSession = await rpc(env, null, 'uploadCheckInSelfie', args);
    assert.equal(noSession.status, 401);
    const noCsrf = await rpc(env, auth, 'uploadCheckInSelfie', args, { csrf: false });
    assert.equal(noCsrf.status, 403);
    const crossOrigin = await rpc(env, auth, 'uploadCheckInSelfie', args, {
      origin: 'https://attacker.example',
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(files.putCount, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file_objects').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 0);
  });
});

test('unsupported MIME, mismatched signatures, and oversized selfies are rejected before storage writes', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedCheckedInAttendance(db);
    const files = fakeFiles();
    const env = fakeEnv(db, { FILES: files });
    const auth = await testAuth(env, seedUser(db));

    const unsupported = await rpc(env, auth, 'uploadCheckInSelfie', [
      null,
      'ATT-SYNTH-SELFIE',
      selfieDataUri('image/svg+xml'),
    ]);
    assert.equal(unsupported.status, 415);

    const mismatchedSignature = await rpc(env, auth, 'uploadCheckInSelfie', [
      null,
      'ATT-SYNTH-SELFIE',
      selfieDataUri('image/png'),
    ]);
    assert.equal(mismatchedSignature.status, 400);

    const encodedTooLarge = 'A'.repeat(Math.ceil((MAX_CHECKIN_SELFIE_BYTES + 1) / 3) * 4);
    const oversizedUri = ['data:', 'image/jpeg;base64,', encodedTooLarge].join('');
    const oversized = await rpc(env, auth, 'uploadCheckInSelfie', [
      null,
      'ATT-SYNTH-SELFIE',
      oversizedUri,
    ]);
    assert.equal(oversized.status, 413);
    assert.equal(files.putCount, 0);
    assert.equal(files.objects.size, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file_objects').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 0);
  });
});

test('check-in selfie upload stores a private object, activates/links metadata, and retries idempotently', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    const workDate = businessDate(new Date());
    seedCheckedInAttendance(db, { date: workDate });
    const files = fakeFiles();
    const env = fakeEnv(db, { FILES: files });
    const auth = await testAuth(env, seedUser(db));
    const dataUri = selfieDataUri();

    const uploaded = await rpc(env, auth, 'uploadCheckInSelfie', [
      null,
      'ATT-SYNTH-SELFIE',
      dataUri,
    ]);
    const body = await uploaded.json();
    assert.equal(uploaded.status, 200);
    assert.equal(body.ok, true);

    const attendance = db.prepare(
      'SELECT id, employee_id, work_date, checkin_file_id FROM attendance_records',
    ).get();
    const expectedKey = `attendance/${workDate.slice(0, 4)}/${workDate.slice(5, 7)}`
      + `/${attendance.employee_id}/${attendance.id}/checkin.jpg`;
    assert.deepEqual([...files.objects.keys()], [expectedKey]);
    assert.equal(files.objects.get(expectedKey).contentType, 'image/jpeg');

    const file = db.prepare('SELECT * FROM file_objects').get();
    assert.equal(file.id, body.result.photoId);
    assert.equal(file.purpose, 'attendance_checkin');
    assert.equal(file.bucket_name, 'feast-files-test');
    assert.equal(file.object_key, expectedKey);
    assert.equal(file.content_type, 'image/jpeg');
    assert.equal(file.byte_size, SYNTHETIC_IMAGE_BYTES.byteLength);
    assert.match(file.checksum_sha256, /^[a-f0-9]{64}$/);
    assert.equal(file.state, 'active');
    assert.equal(attendance.checkin_file_id, file.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 1);

    const retry = await rpc(env, auth, 'uploadCheckInSelfie', [
      null,
      'ATT-SYNTH-SELFIE',
      dataUri,
    ]);
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).result.photoId, file.id);
    assert.equal(files.putCount, 1);
    assert.equal(files.objects.size, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file_objects').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 1);
  });
});

test('check-in selfie upload accepts the real R2 binding shape', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedCheckedInAttendance(db);
    const files = fakeFiles();
    const env = fakeEnv(db, { FILES: files });
    const auth = await testAuth(env, seedUser(db));

    assert.equal(hasFilesBucket(env), true);
    assert.equal(filesBucketName(env), 'feast-files-test');
    assert.equal(filesBucketName({ FILES_BUCKET_NAME: '' }), null);
    assert.equal(filesBucketName({ FILES_BUCKET_NAME: 123 }), null);

    let response;
    await assert.doesNotReject(async () => {
      response = await rpc(env, auth, 'uploadCheckInSelfie', [
        null,
        'ATT-SYNTH-SELFIE',
        selfieDataUri(),
      ]);
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.result.photoId, 'attendance_checkin_syn_att_selfie');
  });
});

test('R2 put failure records a failed file object and returns a safe error', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedCheckedInAttendance(db);
    const files = fakeFiles({ failPut: true });
    const env = fakeEnv(db, { FILES: files });
    const auth = await testAuth(env, seedUser(db));

    const response = await rpc(env, auth, 'uploadCheckInSelfie', [
      null,
      'ATT-SYNTH-SELFIE',
      selfieDataUri(),
    ]);
    const payload = await response.json();
    assert.equal(response.status, 503);
    assert.equal(payload.error, 'Foto check-in gagal disimpan.');
    assert.equal(JSON.stringify(payload).includes('synthetic R2 failure'), false);
    assert.equal(files.putCount, 1);
    assert.equal(files.objects.size, 0);
    const file = db.prepare('SELECT * FROM file_objects').get();
    assert.equal(file.state, 'failed');
    assert.equal(file.byte_size, SYNTHETIC_IMAGE_BYTES.byteLength);
    assert.equal(db.prepare('SELECT checkin_file_id FROM attendance_records').get().checkin_file_id, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 0);
  });
});

test('getAttendancePhoto returns the owner bytes and denies other employees', async () => {
  await withDatabase(async (db) => {
    seedEmployee(db);
    seedEmployee(db, { id: 'syn_emp_att_b', legacyId: 'EMP-SYN-ATT-B' });
    seedCheckedInAttendance(db);
    const files = fakeFiles();
    const env = fakeEnv(db, { FILES: files });
    const owner = await testAuth(env, seedUser(db));
    const uploaded = await rpc(env, owner, 'uploadCheckInSelfie', [
      null,
      'ATT-SYNTH-SELFIE',
      selfieDataUri(),
    ]);
    assert.equal(uploaded.status, 200);

    const read = await rpc(env, owner, 'getAttendancePhoto', [null, 'ATT-SYNTH-SELFIE']);
    assert.equal(read.status, 200);
    const photoResult = (await read.json()).result;
    const photoDataUri = photoResult.checkIn;
    assert.deepEqual(photoResult, {
      checkIn: selfieDataUri(),
      checkOut: '',
      checkInNote: '',
      checkOutNote: '',
    });
    const [, encoded] = photoDataUri.split(',');
    const decoded = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    assert.deepEqual(decoded, SYNTHETIC_IMAGE_BYTES);

    const otherEmployee = await testAuth(env, seedUser(db, {
      id: 'syn_user_att_photo_b',
      employeeId: 'syn_emp_att_b',
    }));
    const denied = await rpc(env, otherEmployee, 'getAttendancePhoto', [
      null,
      'ATT-SYNTH-SELFIE',
    ]);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).ok, false);

    const manager = await testAuth(env, seedUser(db, {
      id: 'syn_user_att_photo_manager',
      employeeId: null,
      role: 'Manager',
    }));
    const managerRead = await rpc(env, manager, 'getAttendancePhoto', [
      null,
      'ATT-SYNTH-SELFIE',
    ]);
    assert.equal(managerRead.status, 200);
    assert.equal((await managerRead.json()).result.checkIn, photoDataUri);

    const administrator = await testAuth(env, seedUser(db, {
      id: 'syn_user_att_photo_admin',
      employeeId: null,
      role: 'Administrator',
    }));
    const adminRead = await rpc(env, administrator, 'getAttendancePhoto', [
      null,
      'ATT-SYNTH-SELFIE',
    ]);
    assert.equal(adminRead.status, 200);
    assert.equal((await adminRead.json()).result.checkIn, photoDataUri);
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
