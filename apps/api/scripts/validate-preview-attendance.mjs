/**
 * Validate attendance-history reads and safe check-in/out boundaries through
 * the isolated Pages Preview. Check-in/out are called without a CSRF header,
 * so this validator proves the mutation guard without writing attendance.
 * It first runs the existing, read-only Preview target check
 * (including active Worker D1 binding verification) before reading or writing.
 * Seed writes are limited to deterministic synthetic attendance rows and
 * short-lived sessions in feast_api_test. Nothing is imported from Google.
 *
 * Usage:
 *   node scripts/validate-preview-attendance.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write --preflight-only
 *   node scripts/validate-preview-attendance.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write
 */

import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET_DB = 'feast_api_test';
const PREVIEW_ORIGIN = 'https://test.feast-attendance.pages.dev';
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER = resolve(API_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const ROSTER_VALIDATOR = resolve(API_DIR, 'scripts', 'validate-preview-roster.mjs');
const FIXTURE_PREFIX = 'synthetic:phase4:attendance-history:';
const PHASE3_PREFIX = 'synthetic:phase3:';
const EXPECTED_EMPLOYEES = [
  { id: 'syn_emp_a', legacyId: PHASE3_PREFIX + 'employee:a' },
  { id: 'syn_emp_b', legacyId: PHASE3_PREFIX + 'employee:b' },
];
const EXPECTED_SHIFTS = [
  { id: 'syn_shift_am', code: 'SYN_AM' },
  { id: 'syn_shift_pm', code: 'SYN_PM' },
];
const ACCOUNTS = [
  { id: 'syn_user_admin', role: 'Administrator', employeeId: null },
  { id: 'syn_user_manager', role: 'Manager', employeeId: null },
  { id: 'syn_user_payroll', role: 'Payroll', employeeId: null },
  { id: 'syn_user_employee_a', role: 'Employee', employeeId: 'syn_emp_a' },
];

const checks = [];

class CheckFailure extends Error {
  constructor(name) {
    super(name);
    this.checkName = name;
  }
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
  if (!passed) throw new CheckFailure(name);
}

function safeWrangler(args) {
  try {
    return execFileSync(process.execPath, [WRANGLER, ...args], {
      cwd: API_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    }).trim();
  } catch {
    const operation = [args[0], args[1]]
      .filter(Boolean)
      .map((part) => String(part).toLowerCase().replace(/[^a-z0-9_-]/g, ''))
      .join('_') || 'unknown';
    throw new CheckFailure(`test_d1_${operation}_failed`);
  }
}

function wranglerJson(args) {
  try {
    return JSON.parse(safeWrangler(args));
  } catch (error) {
    if (error instanceof CheckFailure) throw error;
    throw new CheckFailure('test_d1_metadata_response_invalid');
  }
}

function executeD1(sql) {
  return wranglerJson([
    'd1', 'execute', TARGET_DB, '--remote', '--command', sql, '--json',
  ]);
}

function queryRows(sql) {
  const result = executeD1(sql);
  const rows = Array.isArray(result) ? result[0]?.results : null;
  if (!Array.isArray(rows)) throw new CheckFailure('test_d1_read_failed');
  return rows;
}

function queryOne(sql) {
  const rows = queryRows(sql);
  if (!rows[0]) throw new CheckFailure('test_d1_read_failed');
  return rows[0];
}

function sqlValue(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function verifyPreviewTarget() {
  check('explicit_test_d1_write_confirmation',
    process.argv.includes('--confirm-test-d1=' + TARGET_DB)
      && process.argv.includes('--allow-test-d1-write'));
  try {
    execFileSync(process.execPath, [
      ROSTER_VALIDATOR,
      '--confirm-test-d1=' + TARGET_DB,
      '--allow-test-d1-write',
      '--preflight-only',
    ], {
      cwd: API_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    const diagnostic = `${String(error?.stdout || '')}\n${String(error?.stderr || '')}`;
    const failedCheck = /FAIL ([a-z0-9_]+)/i.exec(diagnostic)?.[1];
    throw new CheckFailure(failedCheck
      ? `target_preflight_${failedCheck.toLowerCase()}`
      : 'pages_preview_test_worker_binding_preflight_failed');
  }
  check('pages_test_branch_worker_and_exact_d1_binding_preflight_passed', true);
}

function expectedFixtures(now) {
  const createdAt = now.toISOString();
  const rows = [
    {
      id: 'syn_att_history_a_late',
      employeeId: 'syn_emp_a',
      date: '2099-10-26',
      shiftCode: 'SYN_AM',
      checkinAt: '2099-10-26T00:30:00.000Z',
      checkinGps: 'Valid',
      checkoutAt: null,
      checkoutGps: null,
      status: 'Late',
      late: null,
      early: null,
      suffix: 'employee-a-late',
    },
    {
      id: 'syn_att_history_a_early',
      employeeId: 'syn_emp_a',
      date: '2099-10-25',
      shiftCode: 'SYN_AM',
      checkinAt: '2099-10-25T00:00:00.000Z',
      checkinGps: 'Valid',
      checkoutAt: '2099-10-25T07:30:00.000Z',
      checkoutGps: 'Rejected',
      status: 'Early Leave',
      late: null,
      early: null,
      suffix: 'employee-a-early',
    },
    {
      id: 'syn_att_history_a_stored',
      employeeId: 'syn_emp_a',
      date: '2099-10-24',
      shiftCode: 'SYN_AM',
      checkinAt: '2099-10-24T00:10:00.000Z',
      checkinGps: 'Valid',
      checkoutAt: null,
      checkoutGps: null,
      status: 'Late',
      late: 17,
      early: 0,
      suffix: 'employee-a-stored',
    },
    {
      id: 'syn_att_history_b_on_time',
      employeeId: 'syn_emp_b',
      date: '2099-10-26',
      shiftCode: 'SYN_AM',
      checkinAt: '2099-10-26T00:00:00.000Z',
      checkinGps: 'Valid',
      checkoutAt: '2099-10-26T08:00:00.000Z',
      checkoutGps: 'Valid',
      status: 'On Time',
      late: 0,
      early: 0,
      suffix: 'employee-b-on-time',
    },
    {
      id: 'syn_att_history_b_incomplete',
      employeeId: 'syn_emp_b',
      date: '2099-10-27',
      shiftCode: 'SYN_PM',
      checkinAt: null,
      checkinGps: null,
      checkoutAt: null,
      checkoutGps: null,
      status: 'Incomplete',
      late: null,
      early: null,
      suffix: 'employee-b-incomplete',
    },
  ];
  return rows.map((row) => ({
    ...row,
    legacyId: FIXTURE_PREFIX + row.suffix,
    legacyRowRef: FIXTURE_PREFIX + row.suffix,
    createdAt,
    updatedAt: createdAt,
  }));
}

function verifySyntheticSourceRows(fixtures) {
  const employees = queryRows('SELECT id, legacy_id, is_active FROM employees ORDER BY id');
  check('only_expected_synthetic_employees_are_available',
    employees.length === EXPECTED_EMPLOYEES.length
      && EXPECTED_EMPLOYEES.every((expected) => employees.some((row) => (
        row.id === expected.id && row.legacy_id === expected.legacyId && Number(row.is_active) === 1
      ))));

  const shifts = queryRows('SELECT id, code FROM shifts ORDER BY id');
  check('only_expected_synthetic_shifts_are_available',
    shifts.length === EXPECTED_SHIFTS.length
      && EXPECTED_SHIFTS.every((expected) => shifts.some((row) => (
        row.id === expected.id && row.code === expected.code
      ))));

  const users = queryRows('SELECT id, role, employee_id, is_active FROM users ORDER BY id');
  check('expected_synthetic_test_roles_are_available', ACCOUNTS.every((expected) => (
    users.some((row) => row.id === expected.id
      && row.role === expected.role
      && row.employee_id === expected.employeeId
      && Number(row.is_active) === 1)
  )));

  const current = queryRows(
    'SELECT id, employee_id, work_date, shift_code, checkin_at, checkin_gps_status, '
      + 'checkout_at, checkout_gps_status, status, late_minutes, early_minutes, '
      + 'legacy_id, legacy_row_ref FROM attendance_records ORDER BY id',
  );
  const expectedById = new Map(fixtures.map((row) => [row.id, row]));
  const owned = current.every((row) => {
    const expected = expectedById.get(row.id);
    return expected
      && row.employee_id === expected.employeeId
      && row.work_date === expected.date
      && row.shift_code === expected.shiftCode
      && row.checkin_at === expected.checkinAt
      && row.checkin_gps_status === expected.checkinGps
      && row.checkout_at === expected.checkoutAt
      && row.checkout_gps_status === expected.checkoutGps
      && row.status === expected.status
      && (row.late_minutes ?? null) === expected.late
      && (row.early_minutes ?? null) === expected.early
      && row.legacy_id === expected.legacyId
      && row.legacy_row_ref === expected.legacyRowRef;
  });
  check('existing_attendance_rows_are_only_matching_owned_fixtures', owned);

  let noSlotConflicts = true;
  for (const expected of fixtures) {
    const slot = current.find((row) => (
      row.employee_id === expected.employeeId && row.work_date === expected.date
    ));
    if (slot && slot.id !== expected.id) noSlotConflicts = false;
  }
  check('synthetic_attendance_fixture_slots_have_no_unowned_conflicts', noSlotConflicts);
  return current;
}

function makeSession(account, now) {
  const rawToken = randomBytes(32).toString('hex');
  const csrfToken = randomBytes(24).toString('hex');
  const sessionId = createHash('sha256').update(rawToken).digest('hex');
  return {
    sessionId,
    cookie: 'feast_session=' + rawToken + '; feast_csrf=' + csrfToken,
    userId: account.id,
    passwordVersion: Number(account.password_version),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
  };
}

function seedStatements(fixtures, sessions) {
  const attendance = fixtures.map((row) => 'INSERT INTO attendance_records '
    + '(id, employee_id, work_date, shift_code, checkin_at, checkin_gps_status, '
    + 'checkout_at, checkout_gps_status, status, late_minutes, early_minutes, '
    + 'record_origin, legacy_id, legacy_row_ref, created_at, updated_at) VALUES ('
    + [
      row.id, row.employeeId, row.date, row.shiftCode, row.checkinAt, row.checkinGps,
      row.checkoutAt, row.checkoutGps, row.status, row.late, row.early, 'migration',
      row.legacyId, row.legacyRowRef, row.createdAt, row.updatedAt,
    ].map(sqlValue).join(', ')
    + ') ON CONFLICT(id) DO UPDATE SET employee_id = excluded.employee_id, '
    + 'work_date = excluded.work_date, shift_code = excluded.shift_code, '
    + 'checkin_at = excluded.checkin_at, checkin_gps_status = excluded.checkin_gps_status, '
    + 'checkout_at = excluded.checkout_at, checkout_gps_status = excluded.checkout_gps_status, '
    + 'status = excluded.status, late_minutes = excluded.late_minutes, '
    + 'early_minutes = excluded.early_minutes, record_origin = excluded.record_origin, '
    + 'legacy_id = excluded.legacy_id, legacy_row_ref = excluded.legacy_row_ref, '
    + 'updated_at = excluded.updated_at');
  const sessionsSql = sessions.map((session) => 'INSERT INTO sessions '
    + '(id, user_id, password_version_at_issue, issued_at, expires_at, last_seen_at, client_bucket) '
    + 'VALUES (' + [
      session.sessionId, session.userId, session.passwordVersion,
      session.issuedAt, session.expiresAt, session.issuedAt,
      'synthetic:phase4:attendance-preview',
    ].map(sqlValue).join(', ') + ') ON CONFLICT(id) DO UPDATE SET '
    + 'user_id = excluded.user_id, password_version_at_issue = excluded.password_version_at_issue, '
    + 'issued_at = excluded.issued_at, expires_at = excluded.expires_at, '
    + 'last_seen_at = excluded.last_seen_at, client_bucket = excluded.client_bucket');
  return [...attendance, ...sessionsSql].join('; ');
}

async function preview(path, { cookie = '', body = undefined } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    headers.origin = PREVIEW_ORIGIN;
  }
  if (cookie) headers.cookie = cookie;
  try {
    const response = await fetch(PREVIEW_ORIGIN + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return { response, payload: await response.json() };
  } catch {
    throw new CheckFailure('pages_preview_attendance_request_failed');
  }
}

async function rpc(fn, args, cookie = '') {
  return preview('/api/rpc', { cookie, body: { fn, args } });
}

function expectedTolerance() {
  const row = queryRows(
    "SELECT value_text, value_json FROM app_settings WHERE setting_key = 'late_tolerance_min' LIMIT 1",
  )[0];
  if (!row) return 5;
  const raw = row?.value_text ?? row?.value_json;
  return Number(raw);
}

function snapshotReadTables() {
  const attendance = queryRows(
    'SELECT id, employee_id, work_date, status, late_minutes, early_minutes, updated_at '
      + 'FROM attendance_records ORDER BY id',
  );
  const events = queryOne('SELECT COUNT(*) AS total FROM attendance_events').total;
  const audit = queryOne('SELECT COUNT(*) AS total FROM audit_events').total;
  const roster = queryOne('SELECT COUNT(*) AS total FROM roster_entries').total;
  return JSON.stringify({ attendance, events, audit, roster });
}

async function runPreviewChecks(fixtures, sessions) {
  const byUser = Object.fromEntries(sessions.map((session) => [session.userId, session]));
  const [employeeRows, teamRows, adminMyRows, noSession, rawToken, employeeTeam] = await Promise.all([
    rpc('myAttendanceHistory', [null], byUser.syn_user_employee_a.cookie),
    rpc('teamAttendanceHistory', [null], byUser.syn_user_admin.cookie),
    rpc('myAttendanceHistory', [], byUser.syn_user_admin.cookie),
    rpc('teamAttendanceHistory', [null]),
    rpc('myAttendanceHistory', ['legacy-token'], byUser.syn_user_employee_a.cookie),
    rpc('teamAttendanceHistory', [null], byUser.syn_user_employee_a.cookie),
  ]);

  const expectedEmployeeId = EXPECTED_EMPLOYEES[0].legacyId;
  const ownIds = ['employee-a-late', 'employee-a-early', 'employee-a-stored']
    .map((suffix) => FIXTURE_PREFIX + suffix);
  const own = employeeRows.payload?.result;
  check('preview_my_history_uses_legacy_envelope_and_employee_scope',
    employeeRows.response.status === 200
      && employeeRows.payload?.ok === true
      && Array.isArray(own)
      && own.length === ownIds.length
      && own.every((row) => row.EmployeeID === expectedEmployeeId)
      && JSON.stringify(own.map((row) => row.AttendanceID)) === JSON.stringify(ownIds));

  const lateTolerance = expectedTolerance();
  const lateExpected = Math.max(0, 510 - (480 + lateTolerance));
  const late = own?.find((row) => row.AttendanceID === ownIds[0]);
  const early = own?.find((row) => row.AttendanceID === ownIds[1]);
  const stored = own?.find((row) => row.AttendanceID === ownIds[2]);
  check('preview_history_normalizes_business_date_and_utc_time_without_coordinate_fields',
    late?.Date === '2099-10-26'
      && late?.CheckInTime === '08:30'
      && !Object.hasOwn(late || {}, 'CheckInLat')
      && !Object.hasOwn(late || {}, 'CheckInLng'));
  check('preview_history_recalculates_missing_late_and_early_but_keeps_stored_values',
    late?.LateMin === lateExpected
      && early?.EarlyMin === 30
      && stored?.LateMin === 17);

  check('preview_team_history_is_chronological_and_returns_bounded_synthetic_rows',
    teamRows.response.status === 200
      && teamRows.payload?.ok === true
      && teamRows.payload?.result?.length === fixtures.length
      && teamRows.payload?.result?.[0]?.Date === '2099-10-27'
      && teamRows.payload?.result?.at(-1)?.Date === '2099-10-24');
  check('preview_my_history_without_employee_link_returns_empty_array',
    adminMyRows.response.status === 200
      && adminMyRows.payload?.ok === true
      && Array.isArray(adminMyRows.payload?.result)
      && adminMyRows.payload.result.length === 0);
  check('preview_team_history_requires_allowed_role_and_session',
    employeeTeam.response.status === 403 && noSession.response.status === 401);
  check('preview_old_gas_token_slot_is_not_used_for_authentication', rawToken.response.status === 400);

  for (const userId of ['syn_user_manager', 'syn_user_payroll']) {
    const teamAccess = await rpc('teamAttendanceHistory', [null], byUser[userId].cookie);
    check(`preview_team_history_allows_${userId === 'syn_user_manager' ? 'manager' : 'payroll'}`,
      teamAccess.response.status === 200
        && teamAccess.payload?.ok === true
        && teamAccess.payload?.result?.length === fixtures.length);
  }

  const [checkInGuard, checkOutGuard, locationConfig, ...fileOperations] = await Promise.all([
    rpc('checkIn', [null], byUser.syn_user_employee_a.cookie),
    rpc('checkOut', [null], byUser.syn_user_employee_a.cookie),
    rpc('getLocationConfig', [null], byUser.syn_user_employee_a.cookie),
    rpc('getAttendancePhoto', [null]),
    rpc('updateAttendancePhoto', [null]),
    rpc('uploadCheckInSelfie', [null]),
  ]);
  check('preview_checkin_checkout_require_csrf_without_writing',
    checkInGuard.response.status === 403 && checkInGuard.payload?.ok === false
      && checkOutGuard.response.status === 403 && checkOutGuard.payload?.ok === false);
  check('preview_location_config_is_synthetic_test_d1_only',
    locationConfig.response.status === 200
      && locationConfig.payload?.ok === true
      && locationConfig.payload?.result?.officeLat === -8.81
      && locationConfig.payload?.result?.officeLng === 115.12
      && locationConfig.payload?.result?.radiusM === 100);
  check('preview_selfie_file_operations_remain_unimplemented',
    fileOperations.every((item) => item.response.status === 501 && item.payload?.ok === false));
}

async function main() {
  verifyPreviewTarget();
  const now = new Date();
  const fixtures = expectedFixtures(now);
  verifySyntheticSourceRows(fixtures);

  if (process.argv.includes('--preflight-only')) {
    for (const item of checks) process.stdout.write(`PASS ${item.name}\n`);
    process.stdout.write(`Preflight complete: ${checks.length} checks; no writes performed.\n`);
    return;
  }

  const accounts = queryRows(
    'SELECT id, password_version FROM users WHERE id IN ('
      + ACCOUNTS.map((account) => sqlValue(account.id)).join(', ') + ')',
  );
  const sessions = ACCOUNTS.map((expected) => {
    const account = accounts.find((row) => row.id === expected.id);
    if (!account) throw new CheckFailure('synthetic_test_account_missing');
    return makeSession({ ...expected, password_version: account.password_version }, now);
  });
  executeD1(seedStatements(fixtures, sessions));
  executeD1(seedStatements(fixtures, sessions));

  const afterSeed = verifySyntheticSourceRows(fixtures);
  check('attendance_history_fixture_seed_is_repeatable', afterSeed.length === fixtures.length);
  const stateBeforeReads = snapshotReadTables();
  await runPreviewChecks(fixtures, sessions);
  check('history_reads_do_not_mutate_attendance_events_audit_or_roster',
    snapshotReadTables() === stateBeforeReads);

  for (const item of checks) process.stdout.write(`PASS ${item.name}\n`);
  process.stdout.write(`Preview attendance validation complete: ${checks.length} checks passed.\n`);
}

main().catch((error) => {
  const failedCheck = error instanceof CheckFailure
    ? error.checkName
    : 'preview_attendance_validation_failed';
  process.stderr.write(`FAIL ${failedCheck}\n`);
  process.exitCode = 1;
});
