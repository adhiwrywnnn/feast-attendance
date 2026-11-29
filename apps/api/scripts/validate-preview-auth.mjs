/**
 * Seed repeatable synthetic auth/master-data fixtures and validate the
 * already-deployed isolated Preview. This script does not deploy or change
 * Cloudflare resources. Its only writes target feast_api_test and rows it
 * can prove belong to this fixture.
 *
 * Required explicit flags:
 *   --confirm-test-d1=feast_api_test --allow-test-d1-write
 *
 * Credentials are generated in memory for each run. Only PBKDF2 hashes and
 * parameters are written to D1; no credential, cookie, token, or hash is
 * printed or persisted by this script.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPasswordCredential } from '../src/modules/auth/password.mjs';

const TARGET_DB = 'feast_api_test';
const TARGET_WORKER = 'feast-api-test';
const PREVIEW_ORIGIN = 'https://test.feast-attendance.pages.dev';
const FIXTURE_PREFIX = 'synthetic:phase3:';
const OLD_TIMESTAMP = '2000-01-01T00:00:00.000Z';
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER = resolve(API_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

const employees = [
  { id: 'syn_emp_a', legacyId: FIXTURE_PREFIX + 'employee:a', number: 'SYNTH-EMP-A', name: 'Synthetic Employee A' },
  { id: 'syn_emp_b', legacyId: FIXTURE_PREFIX + 'employee:b', number: 'SYNTH-EMP-B', name: 'Synthetic Employee B' },
];

const accounts = [
  { id: 'syn_user_admin', marker: FIXTURE_PREFIX + 'user:administrator', username: 'test_phase3_admin', aliases: ['test_phase3_admin'], name: 'Synthetic Administrator', role: 'Administrator' },
  { id: 'syn_user_manager', marker: FIXTURE_PREFIX + 'user:manager', username: 'test_phase3_manager', aliases: ['test_phase3_manager', 'test_phase3_manager_renamed'], name: 'Synthetic Manager', role: 'Manager' },
  { id: 'syn_user_payroll', marker: FIXTURE_PREFIX + 'user:payroll', username: 'test_phase3_payroll', aliases: ['test_phase3_payroll'], name: 'Synthetic Payroll', role: 'Payroll' },
  { id: 'syn_user_employee_a', marker: FIXTURE_PREFIX + 'user:employee:a', username: 'test_phase3_employee_a', aliases: ['test_phase3_employee_a'], name: 'Synthetic Employee A', role: 'Employee', employeeId: 'syn_emp_a' },
  { id: 'syn_user_employee_b', marker: FIXTURE_PREFIX + 'user:employee:b', username: 'test_phase3_employee_b', aliases: ['test_phase3_employee_b'], name: 'Synthetic Employee B', role: 'Employee', employeeId: 'syn_emp_b' },
];

const shifts = [
  { id: 'syn_shift_am', marker: FIXTURE_PREFIX + 'shift:am', code: 'SYN_AM', name: 'Synthetic Morning', start: '08:00', end: '16:00', active: 1 },
  { id: 'syn_shift_pm', marker: FIXTURE_PREFIX + 'shift:pm', code: 'SYN_PM', name: 'Synthetic Evening', start: '16:00', end: '00:00', active: 0 },
];

const allTables = [
  'file_objects', 'departments', 'positions', 'shifts', 'employees', 'users',
  'auth_credentials', 'sessions', 'roster_publications', 'roster_entries',
  'attendance_records', 'attendance_events', 'requests', 'request_effects',
  'leave_balances', 'leave_ledger', 'payroll_runs', 'payslips',
  'payslip_components', 'payroll_component_registry', 'push_subscriptions',
  'notification_outbox', 'notification_deliveries', 'announcements',
  'announcement_reads', 'app_settings', 'audit_events', 'job_runs',
  'job_locks', 'job_dedupe', 'migration_runs', 'auth_login_limits',
];

const secrets = new Set();
const checks = [];
let failure = null;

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
    throw new CheckFailure('cloudflare_read_or_test_db_operation_failed');
  }
}

function wranglerJson(args) {
  try {
    return JSON.parse(safeWrangler(args));
  } catch (error) {
    if (error instanceof CheckFailure) throw error;
    throw new CheckFailure('cloudflare_metadata_response_invalid');
  }
}

function executeD1(sql) {
  return wranglerJson([
    'd1', 'execute', TARGET_DB, '--remote', '--command', sql, '--json',
  ]);
}

function queryD1(sql) {
  const result = executeD1(sql);
  const row = Array.isArray(result) ? result[0]?.results?.[0] : null;
  if (!row) throw new CheckFailure('test_db_read_failed');
  return row;
}

function sqlValue(value) {
  if (value === null || value === undefined) return 'NULL';
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function sqlValues(values) {
  return '(' + values.map(sqlValue).join(', ') + ')';
}

function roleAccountSql(account) {
  const usernames = account.aliases.map(sqlValue).join(', ');
  return '(id = ' + sqlValue(account.id)
    + ' AND legacy_id = ' + sqlValue(account.marker)
    + ' AND username_normalized IN (' + usernames + '))';
}

function expectedSeedRows() {
  const createdAt = new Date().toISOString();
  const statements = [];

  for (const employee of employees) {
    statements.push(
      'INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, legacy_row_ref, created_at, updated_at) VALUES '
      + sqlValues([
        employee.id, employee.legacyId, employee.number, employee.name, 1,
        employee.legacyId, createdAt, createdAt,
      ])
      + ' ON CONFLICT(id) DO UPDATE SET legacy_id = excluded.legacy_id, '
      + 'employee_number = excluded.employee_number, full_name = excluded.full_name, '
      + 'is_active = excluded.is_active, legacy_row_ref = excluded.legacy_row_ref, '
      + 'updated_at = excluded.updated_at',
    );
  }

  for (const shift of shifts) {
    statements.push(
      'INSERT INTO shifts (id, code, name, legacy_row_ref, start_time, end_time, is_active, created_at, updated_at) VALUES '
      + sqlValues([
        shift.id, shift.code, shift.name, shift.marker, shift.start, shift.end,
        shift.active, createdAt, createdAt,
      ])
      + ' ON CONFLICT(id) DO UPDATE SET code = excluded.code, name = excluded.name, '
      + 'legacy_row_ref = excluded.legacy_row_ref, start_time = excluded.start_time, '
      + 'end_time = excluded.end_time, is_active = excluded.is_active, updated_at = excluded.updated_at',
    );
  }

  for (const account of accounts) {
    statements.push(
      'INSERT INTO users (id, username_normalized, username_display, full_name, role, employee_id, is_active, password_version, legacy_id, created_at, updated_at) VALUES '
      + sqlValues([
        account.id, account.username, account.username, account.name, account.role,
        account.employeeId || null, 1, 1, account.marker, createdAt, createdAt,
      ])
      + ' ON CONFLICT(id) DO UPDATE SET username_normalized = excluded.username_normalized, '
      + 'username_display = excluded.username_display, full_name = excluded.full_name, '
      + 'role = excluded.role, employee_id = excluded.employee_id, is_active = 1, '
      + 'password_version = users.password_version + 1, updated_at = excluded.updated_at',
    );
  }

  return statements;
}

function preflightDatabase() {
  const countsSql = 'SELECT ' + allTables.map(
    (table) => '(SELECT COUNT(*) FROM ' + table + ') AS ' + table,
  ).join(', ');
  const counts = queryD1(countsSql);

  const userAllowed = accounts.map(roleAccountSql).join(' OR ');
  const employeeAllowed = employees.map(
    (employee) => '(id = ' + sqlValue(employee.id)
      + ' AND legacy_id = ' + sqlValue(employee.legacyId) + ')',
  ).join(' OR ');
  const shiftAllowed = shifts.map(
    (shift) => '(id = ' + sqlValue(shift.id)
      + ' AND code = ' + sqlValue(shift.code)
      + ' AND legacy_row_ref = ' + sqlValue(shift.marker) + ')',
  ).join(' OR ');
  const userIds = accounts.map((account) => sqlValue(account.id)).join(', ');
  const owner = queryD1(
    'SELECT '
    + '(SELECT COUNT(*) FROM users WHERE NOT (' + userAllowed + ')) AS unowned_users, '
    + '(SELECT COUNT(*) FROM employees WHERE NOT (' + employeeAllowed + ')) AS unowned_employees, '
    + '(SELECT COUNT(*) FROM shifts WHERE NOT (' + shiftAllowed + ')) AS unowned_shifts, '
    + '(SELECT COUNT(*) FROM auth_credentials WHERE user_id NOT IN (' + userIds + ')) AS unowned_credentials, '
    + '(SELECT COUNT(*) FROM sessions WHERE user_id NOT IN (' + userIds + ')) AS unowned_sessions, '
    + '(SELECT COUNT(*) FROM auth_login_limits WHERE rate_key NOT LIKE \'client:%\' AND rate_key NOT GLOB \'user:test_phase3_*\') AS unowned_login_limits, '
    + '(SELECT COUNT(*) FROM audit_events WHERE action <> \'RESET_PASSWORD\' '
    + 'OR actor_user_id IS NULL OR actor_user_id <> \'syn_user_admin\' '
    + 'OR actor_role <> \'Administrator\' OR target_type <> \'user\' '
    + 'OR target_id IS NULL OR target_id NOT IN (' + userIds + ') '
    + 'OR summary <> \'Password sementara diterbitkan untuk pengguna.\' '
    + 'OR metadata_json IS NOT NULL) AS unowned_audit_events',
  );

  const allowedTables = new Set([
    'shifts', 'employees', 'users', 'auth_credentials', 'sessions', 'auth_login_limits',
    'audit_events',
  ]);
  const unrelatedData = allTables.some((table) => !allowedTables.has(table) && Number(counts[table]) > 0);
  const fixtureCountsWithinLimit = Number(counts.users) <= accounts.length
    && Number(counts.auth_credentials) <= accounts.length
    && Number(counts.employees) <= employees.length
    && Number(counts.shifts) <= shifts.length;
  const owned = Object.values(owner).every((value) => Number(value) === 0);

  check('test_database_contains_no_unrelated_business_data', !unrelatedData);
  check('existing_auth_and_master_rows_are_fixture_owned', fixtureCountsWithinLimit && owned);
  return counts;
}

async function verifyPreviewAndBinding() {
  check(
    'explicit_test_database_confirmation',
    process.argv.includes('--confirm-test-d1=' + TARGET_DB)
      && process.argv.includes('--allow-test-d1-write'),
  );

  const databases = wranglerJson(['d1', 'list', '--json']);
  const target = databases.find((database) => database.name === TARGET_DB);
  check('named_test_database_exists', Boolean(target));

  const deployment = wranglerJson([
    'deployments', 'status', '--name', TARGET_WORKER, '--json',
  ]);
  const active = (deployment.versions || []).filter((version) => Number(version.percentage) > 0);
  check('test_worker_has_an_active_deployment', active.length > 0);

  let everyActiveVersionUsesTestDb = true;
  for (const version of active) {
    const details = wranglerJson([
      'versions', 'view', version.version_id, '--name', TARGET_WORKER, '--json',
    ]);
    const binding = (details.resources?.bindings || []).find(
      (item) => item.type === 'd1' && item.name === 'DB',
    );
    if (!binding || binding.database_id !== target.uuid) everyActiveVersionUsesTestDb = false;
  }
  check('active_worker_d1_binding_is_exactly_feast_api_test', everyActiveVersionUsesTestDb);

  const liveness = await api('/api/health');
  const readiness = await api('/api/ready?scope=auth');
  const livenessText = JSON.stringify(liveness.payload);
  const readinessText = JSON.stringify(readiness.payload);
  const exposesInternalHealthDetails = /"(?:account_id|database_id|secret|sql|query)"\s*:/i
    .test(livenessText + readinessText);
  check('preview_liveness_is_healthy_and_identifies_test_environment',
    liveness.response.status === 200
      && liveness.payload?.ok === true
      && liveness.payload?.status === 'alive'
      && liveness.payload?.environment === 'test');
  check('preview_auth_readiness_requires_healthy_d1_auth_schema',
    readiness.response.status === 200
      && readiness.payload?.ok === true
      && readiness.payload?.ready === true
      && readiness.payload?.scope === 'auth'
      && readiness.payload?.environment === 'test'
      && readiness.payload?.dependencies?.d1?.status === 'healthy'
      && readiness.payload?.dependencies?.d1?.required === true);
  check('preview_optional_dependencies_do_not_fail_liveness_or_auth_readiness',
    ['not_configured', 'not_required'].includes(readiness.payload?.dependencies?.r2?.status)
      && readiness.payload?.dependencies?.r2?.required === false
      && ['not_configured', 'not_required'].includes(readiness.payload?.dependencies?.queue?.status)
      && readiness.payload?.dependencies?.queue?.required === false);
  check('preview_health_responses_expose_no_internal_identifiers_or_queries',
    !exposesInternalHealthDetails);
}

async function seedFixtures() {
  const passwords = new Map();
  const credentialRows = [];
  const now = new Date().toISOString();

  for (const account of accounts) {
    const password = 'Test-' + randomBytes(30).toString('base64url') + '9!';
    const credential = await createPasswordCredential(password, {
      env: { PASSWORD_HASH_ITERATIONS: '50000' },
      now,
    });
    passwords.set(account.id, password);
    secrets.add(password);
    secrets.add(credential.password_hash);
    credentialRows.push({
      id: account.id,
      algorithm: credential.hash_algorithm,
      hash: credential.password_hash,
      params: credential.salt_or_params,
      migratedAt: credential.migrated_at,
      changedAt: credential.changed_at,
      createdAt: now,
      updatedAt: credential.updated_at,
    });
  }

  const statements = expectedSeedRows();
  for (const credential of credentialRows) {
    statements.push(
      'INSERT INTO auth_credentials (user_id, hash_algorithm, password_hash, salt_or_params, migrated_at, changed_at, created_at, updated_at) VALUES '
      + sqlValues([
        credential.id, credential.algorithm, credential.hash, credential.params,
        credential.migratedAt, credential.changedAt, credential.createdAt, credential.updatedAt,
      ])
      + ' ON CONFLICT(user_id) DO UPDATE SET hash_algorithm = excluded.hash_algorithm, '
      + 'password_hash = excluded.password_hash, salt_or_params = excluded.salt_or_params, '
      + 'migrated_at = excluded.migrated_at, changed_at = excluded.changed_at, updated_at = excluded.updated_at',
    );
  }
  try {
    executeD1(statements.join('; '));
  } catch {
    throw new CheckFailure('synthetic_fixture_seed_failed');
  }

  const counts = queryD1(
    'SELECT (SELECT COUNT(*) FROM users WHERE legacy_id LIKE \'synthetic:phase3:user:%\') AS users, '
    + '(SELECT COUNT(*) FROM auth_credentials WHERE user_id IN ('
    + accounts.map((account) => sqlValue(account.id)).join(', ')
    + ')) AS credentials, '
    + '(SELECT COUNT(*) FROM employees WHERE legacy_id LIKE \'synthetic:phase3:employee:%\') AS employees, '
    + '(SELECT COUNT(*) FROM shifts WHERE legacy_row_ref LIKE \'synthetic:phase3:shift:%\') AS shifts',
  );
  check(
    'synthetic_accounts_employees_and_shifts_seeded_idempotently',
    Number(counts.users) === accounts.length
      && Number(counts.credentials) === accounts.length
      && Number(counts.employees) === employees.length
      && Number(counts.shifts) === shifts.length,
  );

  return passwords;
}

function cookieData(response) {
  const lines = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  const pair = (name) => {
    const line = lines.find((item) => item.startsWith(name + '='));
    if (!line) return '';
    const value = line.slice(name.length + 1).split(';', 1)[0];
    if (value) secrets.add(value);
    return value;
  };
  return {
    lines,
    header: lines.map((line) => line.split(';', 1)[0]).filter(Boolean).join('; '),
    session: pair('feast_session'),
    csrf: pair('feast_csrf'),
  };
}

async function api(path, options = {}) {
  const headers = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.cookie) headers.cookie = options.cookie;
  if (options.csrf) headers['x-csrf-token'] = options.csrf;
  if (options.method && options.method !== 'GET') headers.origin = PREVIEW_ORIGIN;

  let response;
  let payload = null;
  try {
    response = await fetch(PREVIEW_ORIGIN + path, {
      method: options.method || 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(20_000),
    });
    payload = await response.json();
  } catch {
    throw new CheckFailure('preview_auth_request_failed');
  }

  const responseText = JSON.stringify(payload);
  for (const secret of secrets) {
    if (secret && responseText.includes(secret)) {
      throw new CheckFailure('sensitive_value_leaked_in_response');
    }
  }
  return { response, payload, cookies: cookieData(response) };
}

function sessionResult(result, username) {
  return result.response.status === 200
    && result.payload?.ok === true
    && result.payload?.result?.username === username
    && !Object.hasOwn(result.payload.result, 'token');
}

function csrfRequest(path, fn, args, cookie, csrf) {
  return api(path, {
    method: 'POST',
    cookie: cookie.header,
    csrf,
    body: { fn, args },
  });
}

async function loginDirect(account, password) {
  return api('/api/auth/login', {
    method: 'POST',
    body: { username: account.username, password },
  });
}

async function loginRpc(account, password) {
  return api('/api/rpc', {
    method: 'POST',
    body: { fn: 'login', args: [account.username, password] },
  });
}

function requireCookieSecurity(login) {
  const sessionLine = login.cookies.lines.find((line) => line.startsWith('feast_session='));
  const csrfLine = login.cookies.lines.find((line) => line.startsWith('feast_csrf='));
  const secureSession = Boolean(sessionLine)
    && /(?:^|;\s*)httponly(?:;|$)/i.test(sessionLine)
    && /(?:^|;\s*)secure(?:;|$)/i.test(sessionLine)
    && /(?:^|;\s*)samesite=lax(?:;|$)/i.test(sessionLine)
    && /(?:^|;\s*)path=\//i.test(sessionLine);
  const csrfReadable = Boolean(csrfLine)
    && !/(?:^|;\s*)httponly(?:;|$)/i.test(csrfLine)
    && /(?:^|;\s*)secure(?:;|$)/i.test(csrfLine)
    && /(?:^|;\s*)samesite=lax(?:;|$)/i.test(csrfLine);
  return secureSession && csrfReadable && Boolean(login.cookies.session) && Boolean(login.cookies.csrf);
}

async function expireSyntheticRateWindows() {
  const rows = executeD1(
    'SELECT rate_key FROM auth_login_limits',
  );
  const keys = (Array.isArray(rows) ? rows.flatMap((item) => item.results || []) : [])
    .map((row) => String(row.rate_key || ''));
  check(
    'rate_limit_rows_are_only_synthetic_test_keys',
    keys.every((key) => key.startsWith('client:') || key.startsWith('user:test_phase3_')),
  );
  if (keys.length > 0) {
    executeD1(
      'UPDATE auth_login_limits SET window_started_at = ' + sqlValue(OLD_TIMESTAMP)
      + ', updated_at = ' + sqlValue(OLD_TIMESTAMP),
    );
  }
}

async function runAuthChecks(passwords) {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const admin = byId.get('syn_user_admin');
  const manager = byId.get('syn_user_manager');
  const employeeA = byId.get('syn_user_employee_a');
  const employeeB = byId.get('syn_user_employee_b');

  const adminLogin = await loginDirect(admin, passwords.get(admin.id));
  check('direct_login_success_and_cookie_security', sessionResult(adminLogin, admin.username)
    && requireCookieSecurity(adminLogin));
  const adminCookies = adminLogin.cookies;

  const badDirect = await loginDirect(admin, 'Incorrect-Preview-Password-9!');
  secrets.add('Incorrect-Preview-Password-9!');
  check('direct_login_failure_is_generic', badDirect.response.status === 200
    && badDirect.payload?.ok === false
    && badDirect.payload?.error === 'Username atau password salah.');

  const adminMe = await api('/api/auth/me', { cookie: adminCookies.header });
  check('session_lookup_returns_own_profile', adminMe.response.status === 200
    && adminMe.payload?.ok === true
    && adminMe.payload?.result?.username === admin.username
    && !Object.hasOwn(adminMe.payload.result, 'token'));

  const adminSecond = await loginDirect(admin, passwords.get(admin.id));
  check('second_session_for_revocation_test', sessionResult(adminSecond, admin.username));

  const rpcManager = await loginRpc(manager, passwords.get(manager.id));
  check('rpc_login_preserves_legacy_success_envelope', sessionResult(rpcManager, manager.username));

  const rpcBad = await loginRpc(manager, 'Incorrect-RPC-Password-9!');
  secrets.add('Incorrect-RPC-Password-9!');
  check('rpc_login_error_envelope_is_compatible', rpcBad.response.status === 200
    && rpcBad.payload?.ok === false
    && rpcBad.payload?.error === 'Username atau password salah.');

  const adminJobs = await api('/api/jobs/recent', { cookie: adminCookies.header });
  const managerJobs = await api('/api/jobs/recent', { cookie: rpcManager.cookies.header });
  check('role_rbac_allows_administrator_and_denies_manager', adminJobs.response.status === 200
    && adminJobs.payload?.ok === true
    && managerJobs.response.status === 403
    && managerJobs.payload?.ok === false);

  const expectedShiftRows = shifts.map((shift) => ({
    Code: shift.code,
    Name: shift.name,
    StartTime: shift.start,
    EndTime: shift.end,
    Active: shift.active === 1,
  }));
  const listShifts = await csrfRequest(
    '/api/rpc',
    'listShifts',
    [''],
    adminCookies,
    adminCookies.csrf,
  );
  check('rpc_list_shifts_returns_legacy_shape_and_active_inactive_fixtures',
    listShifts.response.status === 200
      && listShifts.payload?.ok === true
      && JSON.stringify(listShifts.payload?.result) === JSON.stringify(expectedShiftRows));

  const unauthenticatedShifts = await api('/api/rpc', {
    method: 'POST',
    body: { fn: 'listShifts', args: [''] },
  });
  check('rpc_list_shifts_requires_session', unauthenticatedShifts.response.status === 401
    && unauthenticatedShifts.payload?.ok === false);

  const addShift = await csrfRequest(
    '/api/rpc',
    'addShift',
    ['', { Code: 'SYN_UNSUPPORTED', Name: 'Synthetic Unsupported' }],
    adminCookies,
    adminCookies.csrf,
  );
  const toggleShift = await csrfRequest(
    '/api/rpc',
    'toggleShift',
    ['', 'SYN_AM', false],
    adminCookies,
    adminCookies.csrf,
  );
  const deleteShift = await csrfRequest(
    '/api/rpc',
    'deleteShift',
    ['', 'SYN_AM'],
    adminCookies,
    adminCookies.csrf,
  );
  const shiftsAfterUnsupportedWrites = await csrfRequest(
    '/api/rpc',
    'listShifts',
    [''],
    adminCookies,
    adminCookies.csrf,
  );
  check('rpc_shift_mutations_remain_unimplemented_and_read_only',
    addShift.response.status === 501
      && toggleShift.response.status === 501
      && deleteShift.response.status === 404
      && shiftsAfterUnsupportedWrites.response.status === 200
      && JSON.stringify(shiftsAfterUnsupportedWrites.payload?.result) === JSON.stringify(expectedShiftRows));

  const employeeALogin = await loginDirect(employeeA, passwords.get(employeeA.id));
  const employeeBLogin = await loginDirect(employeeB, passwords.get(employeeB.id));
  check('synthetic_employee_accounts_login', sessionResult(employeeALogin, employeeA.username)
    && sessionResult(employeeBLogin, employeeB.username));

  const crossAccountChange = await csrfRequest(
    '/api/rpc',
    'changePassword',
    [null, passwords.get(employeeB.id), 'CrossAccount!Change9'],
    employeeALogin.cookies,
    employeeALogin.cookies.csrf,
  );
  secrets.add('CrossAccount!Change9');
  check('cross_account_credential_change_is_denied', crossAccountChange.response.status === 200
    && crossAccountChange.payload?.ok === false
    && crossAccountChange.payload?.error === 'Password saat ini salah.');
  const employeeBStillOwnsCredential = await loginDirect(employeeB, passwords.get(employeeB.id));
  check('cross_account_attempt_did_not_change_other_account', sessionResult(employeeBStillOwnsCredential, employeeB.username));

  const resetEmployeeA = await csrfRequest(
    '/api/rpc',
    'resetPassword',
    [null, employeeA.username],
    adminCookies,
    adminCookies.csrf,
  );
  const temporaryPassword = resetEmployeeA.payload?.result?.tempPassword;
  if (temporaryPassword) secrets.add(temporaryPassword);
  check('administrator_password_reset_returns_legacy_temporary_password_shape',
    resetEmployeeA.response.status === 200
      && resetEmployeeA.payload?.ok === true
      && resetEmployeeA.payload?.result?.ok === true
      && typeof temporaryPassword === 'string'
      && temporaryPassword.length === 12
      && /[A-Z]/.test(temporaryPassword)
      && /[a-z]/.test(temporaryPassword)
      && /\d/.test(temporaryPassword)
      && /[^a-zA-Z0-9]/.test(temporaryPassword));
  const resetSession = await api('/api/auth/me', { cookie: employeeALogin.cookies.header });
  check('administrator_password_reset_revokes_target_session', resetSession.response.status === 200
    && resetSession.payload?.ok === false);
  const resetOldPassword = await loginDirect(employeeA, passwords.get(employeeA.id));
  check('administrator_password_reset_rejects_old_password', resetOldPassword.response.status === 200
    && resetOldPassword.payload?.ok === false);
  const resetNewPassword = await loginDirect(employeeA, temporaryPassword);
  check('administrator_password_reset_accepts_temporary_password',
    sessionResult(resetNewPassword, employeeA.username));
  const managerReset = await csrfRequest(
    '/api/rpc',
    'resetPassword',
    [null, employeeB.username],
    rpcManager.cookies,
    rpcManager.cookies.csrf,
  );
  check('password_reset_is_administrator_only', managerReset.response.status === 403
    && managerReset.payload?.ok === false);

  const missingCsrf = await csrfRequest(
    '/api/rpc',
    'changePassword',
    [null, passwords.get(admin.id), 'Changed!Pass9'],
    adminCookies,
    '',
  );
  check('csrf_mutation_without_header_is_rejected', missingCsrf.response.status === 403
    && missingCsrf.payload?.ok === false);

  const nextAdminPassword = 'Changed!Pass9';
  secrets.add(nextAdminPassword);
  const changedPassword = await csrfRequest(
    '/api/rpc',
    'changePassword',
    [null, passwords.get(admin.id), nextAdminPassword],
    adminCookies,
    adminCookies.csrf,
  );
  check('rpc_password_change_accepts_empty_legacy_token_slot', changedPassword.response.status === 200
    && changedPassword.payload?.ok === true
    && changedPassword.payload?.result?.ok === true);

  const revokedOtherSession = await api('/api/auth/me', { cookie: adminSecond.cookies.header });
  check('password_change_revokes_other_sessions', revokedOtherSession.response.status === 200
    && revokedOtherSession.payload?.ok === false);

  const oldPassword = await loginDirect(admin, passwords.get(admin.id));
  check('old_password_rejected_after_change', oldPassword.response.status === 200
    && oldPassword.payload?.ok === false);
  const newPassword = await loginDirect(admin, nextAdminPassword);
  check('new_password_login_succeeds_after_change', sessionResult(newPassword, admin.username));
  const newMe = await api('/api/auth/me', { cookie: newPassword.cookies.header });
  check('changed_password_session_lookup_succeeds', newMe.response.status === 200
    && newMe.payload?.ok === true);

  const invalidUsername = await csrfRequest(
    '/api/rpc',
    'changeUsername',
    [null, '!invalid'],
    rpcManager.cookies,
    rpcManager.cookies.csrf,
  );
  check('rpc_username_change_rejects_invalid_value', invalidUsername.response.status === 400
    && invalidUsername.payload?.ok === false);
  const renamedUsername = 'test_phase3_manager_renamed';
  const renamed = await csrfRequest(
    '/api/rpc',
    'changeUsername',
    [null, renamedUsername],
    rpcManager.cookies,
    rpcManager.cookies.csrf,
  );
  check('rpc_username_change_success_envelope', renamed.response.status === 200
    && renamed.payload?.ok === true
    && renamed.payload?.result?.username === renamedUsername);
  const managerMe = await api('/api/auth/me', { cookie: rpcManager.cookies.header });
  check('changed_username_is_reflected_in_session_lookup', managerMe.response.status === 200
    && managerMe.payload?.ok === true
    && managerMe.payload?.result?.username === renamedUsername);

  const logout = await csrfRequest(
    '/api/rpc',
    'logout',
    [''],
    rpcManager.cookies,
    rpcManager.cookies.csrf,
  );
  const cleared = logout.cookies.lines.some((line) => line.startsWith('feast_session=') && /max-age=0/i.test(line))
    && logout.cookies.lines.some((line) => line.startsWith('feast_csrf=') && /max-age=0/i.test(line));
  const afterLogout = await api('/api/auth/me', { cookie: rpcManager.cookies.header });
  check('rpc_logout_revokes_session_and_clears_cookies', logout.response.status === 200
    && logout.payload?.ok === true && cleared
    && afterLogout.response.status === 200 && afterLogout.payload?.ok === false);

  const unauthenticatedRpc = await api('/api/rpc', {
    method: 'POST',
    body: { fn: 'changePassword', args: [null, 'Current!Pass1', 'Other!Pass9'] },
  });
  check('rpc_auth_mutation_without_session_is_denied', unauthenticatedRpc.response.status === 403
    && unauthenticatedRpc.payload?.ok === false
    && /CSRF/.test(unauthenticatedRpc.payload?.error || ''));

  const expiredSession = newPassword;
  check('session_expiry_test_session_reused_from_valid_login', sessionResult(expiredSession, admin.username));
  executeD1(
    'UPDATE sessions SET expires_at = ' + sqlValue(OLD_TIMESTAMP)
    + ' WHERE user_id = ' + sqlValue(admin.id) + ' AND revoked_at IS NULL',
  );
  const afterExpiry = await api('/api/auth/me', { cookie: expiredSession.cookies.header });
  check('expired_session_is_rejected', afterExpiry.response.status === 200
    && afterExpiry.payload?.ok === false);

  await expireSyntheticRateWindows();
  const rateUsername = 'test_phase3_manager_renamed';
  const rateAccount = { ...manager, username: rateUsername };
  let twelveAttemptsAllowed = true;
  for (let index = 0; index < 12; index += 1) {
    const attempt = await loginDirect(rateAccount, 'Incorrect-Rate-Password-9!');
    secrets.add('Incorrect-Rate-Password-9!');
    if (attempt.response.status !== 200 || attempt.payload?.ok !== false) {
      twelveAttemptsAllowed = false;
      break;
    }
  }
  check('rate_limit_allows_attempts_through_configured_window', twelveAttemptsAllowed);
  const blocked = await loginDirect(rateAccount, 'Incorrect-Rate-Password-9!');
  check('rate_limit_blocks_attempt_after_window_limit', blocked.response.status === 429
    && blocked.payload?.ok === false);

  await expireSyntheticRateWindows();
  const afterRateExpiry = await loginDirect(rateAccount, 'Incorrect-Rate-Password-9!');
  check('expired_rate_window_resets_for_next_attempt', afterRateExpiry.response.status === 200
    && afterRateExpiry.payload?.ok === false);
}

async function main() {
  if (!process.argv.includes('--confirm-test-d1=' + TARGET_DB)
      || !process.argv.includes('--allow-test-d1-write')) {
    throw new CheckFailure('explicit_test_database_confirmation_required');
  }

  await verifyPreviewAndBinding();
  const before = preflightDatabase();
  const passwords = await seedFixtures();
  await expireSyntheticRateWindows();
  await runAuthChecks(passwords);

  check('seed_rerun_is_guarded_by_fixture_ownership', Number(before.users) <= accounts.length);

  console.log(JSON.stringify({
    target: 'Preview test only',
    worker: TARGET_WORKER,
    database: TARGET_DB,
    synthetic_fixture: {
      accounts: accounts.length,
      roles: { Administrator: 1, Manager: 1, Payroll: 1, Employee: 2 },
      employees: employees.length,
      shifts: shifts.length,
      credentials_persisted_as_hashes_only: true,
    },
    checks,
    passed: checks.every((item) => item.passed),
  }));
}

main().catch((error) => {
  failure = error instanceof CheckFailure ? error.checkName : 'preview_validation_failed';
  if (!checks.some((item) => item.name === failure && item.passed === false)) {
    checks.push({ name: failure, passed: false });
  }
  console.log(JSON.stringify({
    target: 'Preview test only',
    worker: TARGET_WORKER,
    database: TARGET_DB,
    synthetic_fixture: {
      accounts: accounts.length,
      roles: { Administrator: 1, Manager: 1, Payroll: 1, Employee: 2 },
      employees: employees.length,
      shifts: shifts.length,
      credentials_persisted_as_hashes_only: true,
    },
    checks,
    passed: false,
  }));
  process.exitCode = 1;
});
