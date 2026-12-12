/**
 * Validate the Phase 4 roster read RPCs and draft-only write RPCs through the
 * isolated Pages Preview.
 *
 * The preflight verifies the test Worker, Preview branch, and exact D1 binding
 * before the script writes anything. Writes are limited to deterministic
 * synthetic roster rows, one synthetic Published guard sentinel, and
 * short-lived sessions for existing synthetic test users in feast_api_test.
 * Nothing is imported from Google.
 *
 * Usage:
 *   node scripts/validate-preview-roster.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write --preflight-only
 *   node scripts/validate-preview-roster.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { businessDate } from '../src/platform/clock.mjs';

const TARGET_DB = 'feast_api_test';
const TARGET_WORKER = 'feast-api-test';
const PROJECT = 'feast-attendance';
const PREVIEW_ORIGIN = 'https://test.feast-attendance.pages.dev';
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(API_DIR, '..', '..');
const WRANGLER = resolve(API_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const WORKER_CONFIG = resolve(API_DIR, 'wrangler.test.toml');
const PAGES_CONFIG = resolve(REPO_ROOT, 'wrangler.toml');
const FIXTURE_PREFIX = 'synthetic:phase4:roster-readonly:';
const WRITE_FIXTURE_PREFIX = 'synthetic:phase4:roster-write:';
const PHASE3_PREFIX = 'synthetic:phase3:';
const WRITE_DRAFT_PERIOD = '2099-07';
const WRITE_PUBLISHED_PERIOD = '2099-08';
const PUBLISHED_GUARD_ID = 'syn_roster_pub_phase4_write_guard';
const EMPLOYEES = [
  { id: 'syn_emp_a', legacyId: PHASE3_PREFIX + 'employee:a', externalId: PHASE3_PREFIX + 'employee:a' },
  { id: 'syn_emp_b', legacyId: PHASE3_PREFIX + 'employee:b', externalId: PHASE3_PREFIX + 'employee:b' },
];
const SHIFTS = [
  { id: 'syn_shift_am', legacyRowRef: PHASE3_PREFIX + 'shift:am', code: 'SYN_AM' },
  { id: 'syn_shift_pm', legacyRowRef: PHASE3_PREFIX + 'shift:pm', code: 'SYN_PM' },
];
const ACCOUNTS = [
  {
    id: 'syn_user_admin', legacyId: PHASE3_PREFIX + 'user:administrator',
    role: 'Administrator', employeeId: null,
  },
  {
    id: 'syn_user_manager', legacyId: PHASE3_PREFIX + 'user:manager',
    role: 'Manager', employeeId: null,
  },
  {
    id: 'syn_user_payroll', legacyId: PHASE3_PREFIX + 'user:payroll',
    role: 'Payroll', employeeId: null,
  },
  {
    id: 'syn_user_employee_a', legacyId: PHASE3_PREFIX + 'user:employee:a',
    role: 'Employee', employeeId: 'syn_emp_a',
  },
];
const WRITE_ENTRIES = [
  {
    employeeId: 'syn_emp_a', date: '2099-06-28', code: 'SYN_AM',
    shiftId: 'syn_shift_am', offDay: 0, source: 'manual', actorId: 'syn_user_manager',
  },
  {
    employeeId: 'syn_emp_a', date: '2099-06-29', code: 'SYN_AM',
    shiftId: 'syn_shift_am', offDay: 0, source: 'import', actorId: 'syn_user_admin',
  },
  {
    employeeId: 'syn_emp_a', date: '2099-07-25', code: 'OFF',
    shiftId: null, offDay: 1, source: 'import', actorId: 'syn_user_admin',
  },
  {
    employeeId: 'syn_emp_b', date: '2099-06-26', code: 'SYN_PM',
    shiftId: 'syn_shift_pm', offDay: 0, source: 'import', actorId: 'syn_user_admin',
  },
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

function parseToml(text) {
  const root = {};
  const tables = new Map();
  let current = root;
  for (const line of String(text).split(/\r?\n/)) {
    const header = line.match(/^\s*(\[\[|\[)([^\]]+)(\]\]|\])\s*(?:#.*)?$/);
    if (header) {
      const key = header[2].trim();
      if (header[1] === '[[') {
        if (!tables.has(key)) tables.set(key, []);
        current = {};
        tables.get(key).push(current);
      } else {
        if (!tables.has(key)) tables.set(key, []);
        if (tables.get(key).length === 0) tables.get(key).push({});
        current = tables.get(key)[0];
      }
      continue;
    }
    const assignment = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*(.*?)\s*(?:#.*)?$/);
    if (!assignment) continue;
    const raw = assignment[2].trim();
    let value = raw;
    if (raw.startsWith('"') && raw.endsWith('"')) {
      try { value = JSON.parse(raw); } catch { value = raw.slice(1, -1); }
    } else if (raw.startsWith("'") && raw.endsWith("'")) {
      value = raw.slice(1, -1);
    } else if (raw === 'true') {
      value = true;
    } else if (raw === 'false') {
      value = false;
    }
    current[assignment[1]] = value;
  }
  return { root, tables };
}

function readToml(path) {
  if (!existsSync(path)) throw new CheckFailure('required_test_configuration_missing');
  return parseToml(readFileSync(path, 'utf8'));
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
    throw new CheckFailure(`cloudflare_${operation}_operation_failed`);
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

function queryRows(sql) {
  const result = executeD1(sql);
  const rows = Array.isArray(result) ? result[0]?.results : null;
  if (!Array.isArray(rows)) throw new CheckFailure('test_db_read_failed');
  return rows;
}

function queryOne(sql) {
  const rows = queryRows(sql);
  if (!rows[0]) throw new CheckFailure('test_db_read_failed');
  return rows[0];
}

function sqlValue(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  return "'" + String(value).replaceAll("'", "''") + "'";
}

function activeD1Config() {
  const worker = readToml(WORKER_CONFIG);
  const db = (worker.tables.get('d1_databases') || []).find((entry) => entry.binding === 'DB');
  const vars = worker.tables.get('vars')?.[0] || {};
  check('test_worker_config_names_exact_worker_and_typescript_entrypoint',
    worker.root.name === TARGET_WORKER && worker.root.main === 'src/index/worker.ts');
  check('test_worker_config_uses_test_environment_and_dedicated_d1',
    vars.ENVIRONMENT === 'test'
      && db?.database_name === TARGET_DB
      && /^[0-9a-f-]{36}$/i.test(String(db?.database_id || '')));
  return { databaseId: String(db?.database_id || '') };
}

function previewBindingConfig() {
  const pages = readToml(PAGES_CONFIG);
  const previewVars = pages.tables.get('env.preview.vars')?.[0] || {};
  const services = pages.tables.get('env.preview.services') || [];
  const testService = services.some((entry) => (
    entry.binding === 'API_STAGING' && entry.service === TARGET_WORKER
  ));
  check('pages_preview_config_routes_api_staging_only_to_test_worker',
    previewVars.FEAST_API_ENV === 'test' && testService);
}

async function getPreview(path, options = {}) {
  const headers = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.cookie) headers.cookie = options.cookie;
  if (options.csrfToken) headers['x-csrf-token'] = options.csrfToken;
  if (options.method && options.method !== 'GET') headers.origin = PREVIEW_ORIGIN;
  try {
    const response = await fetch(PREVIEW_ORIGIN + path, {
      method: options.method || 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(20_000),
    });
    return { response, payload: await response.json() };
  } catch {
    throw new CheckFailure('preview_roster_request_failed');
  }
}

async function verifyCloudflareTarget(config) {
  check('explicit_test_database_confirmation',
    process.argv.includes('--confirm-test-d1=' + TARGET_DB)
      && process.argv.includes('--allow-test-d1-write'));
  previewBindingConfig();

  const databases = wranglerJson(['d1', 'list', '--json']);
  const target = databases.find((database) => database.name === TARGET_DB);
  check('named_test_database_exists_and_matches_test_config',
    Boolean(target?.uuid) && target.uuid === config.databaseId);

  const deployments = wranglerJson([
    'deployments', 'status', '--name', TARGET_WORKER, '--json',
  ]);
  const active = (deployments.versions || []).filter((version) => Number(version.percentage) > 0);
  check('test_worker_has_an_active_deployment', active.length > 0);

  let everyActiveVersionUsesTestDb = active.length > 0;
  for (const version of active) {
    const details = wranglerJson([
      'versions', 'view', version.version_id, '--name', TARGET_WORKER, '--json',
    ]);
    const binding = (details.resources?.bindings || []).find(
      (item) => item.type === 'd1' && item.name === 'DB',
    );
    if (!binding || binding.database_id !== target.uuid) everyActiveVersionUsesTestDb = false;
  }
  check('every_active_test_worker_version_binds_only_the_expected_test_database',
    everyActiveVersionUsesTestDb);

  const pagesDeployments = wranglerJson([
    'pages', 'deployment', 'list', '--project-name', PROJECT, '--json',
  ]);
  check('pages_preview_branch_test_exists', Array.isArray(pagesDeployments)
    && pagesDeployments.some((item) => (
      item.Environment === 'Preview'
      && item.Branch === 'test'
    )));

  const [liveness, readiness] = await Promise.all([
    getPreview('/api/health'),
    getPreview('/api/ready?scope=auth'),
  ]);
  check('pages_preview_reaches_test_worker_environment',
    liveness.response.status === 200
      && liveness.payload?.ok === true
      && liveness.payload?.environment === 'test');
  check('test_worker_auth_d1_readiness_is_healthy',
    readiness.response.status === 200
      && readiness.payload?.ok === true
      && readiness.payload?.ready === true
      && readiness.payload?.environment === 'test'
      && readiness.payload?.dependencies?.d1?.status === 'healthy');
  check('health_responses_do_not_expose_database_identifiers',
    !/"(?:account_id|database_id|secret|sql|query)"\s*:/i
      .test(JSON.stringify([liveness.payload, readiness.payload])));
}

function verifySyntheticSourceRows() {
  const employees = queryRows(
    'SELECT id, legacy_id, is_active FROM employees ORDER BY id',
  );
  check('d1_contains_only_the_two_existing_synthetic_employees', employees.length === EMPLOYEES.length
    && EMPLOYEES.every((expected) => employees.some((row) => (
      row.id === expected.id && row.legacy_id === expected.legacyId && Number(row.is_active) === 1
    ))));

  const shifts = queryRows('SELECT id, code, legacy_row_ref FROM shifts ORDER BY id');
  check('d1_contains_only_the_existing_synthetic_shifts', shifts.length === SHIFTS.length
    && SHIFTS.every((expected) => shifts.some((row) => (
      row.id === expected.id && row.code === expected.code && row.legacy_row_ref === expected.legacyRowRef
    ))));

  const accounts = queryRows(
    'SELECT id, legacy_id, role, employee_id, is_active, password_version FROM users ORDER BY id',
  );
  check('synthetic_admin_and_employee_test_accounts_are_available', ACCOUNTS.every((expected) => (
    accounts.some((row) => row.id === expected.id
      && row.legacy_id === expected.legacyId
      && row.role === expected.role
      && row.employee_id === expected.employeeId
      && Number(row.is_active) === 1
      && Number.isInteger(Number(row.password_version)))
  )));

  const rosterRows = queryRows(
    'SELECT id, employee_id, work_date, shift_id, shift_code, is_off_day, source, '
      + 'changed_by_user_id, legacy_row_ref '
      + 'FROM roster_entries ORDER BY employee_id, work_date',
  );
  const allOwned = rosterRows.every((row) => {
    const readFixture = row.legacy_row_ref
      && String(row.legacy_row_ref).startsWith(FIXTURE_PREFIX)
      && EMPLOYEES.some((employee) => employee.id === row.employee_id);
    const writeFixture = WRITE_ENTRIES.some((expected) => (
      row.employee_id === expected.employeeId
      && row.work_date === expected.date
      && row.shift_id === expected.shiftId
      && row.shift_code === expected.code
      && Number(row.is_off_day) === expected.offDay
      && row.source === expected.source
      && row.changed_by_user_id === expected.actorId
      && row.legacy_row_ref === null
    ));
    return Boolean(readFixture || writeFixture);
  });
  check('all_roster_rows_are_known_synthetic_fixtures', allOwned);

  const publications = queryRows(
    'SELECT id, period_key, revision, status, published_by_user_id, legacy_row_ref '
      + 'FROM roster_publications ORDER BY period_key, revision',
  );
  const onlySyntheticGuard = publications.length === 0 || (
    publications.length === 1
    && publications[0].id === PUBLISHED_GUARD_ID
    && publications[0].period_key === WRITE_PUBLISHED_PERIOD
    && Number(publications[0].revision) === 1
    && publications[0].status === 'Published'
    && publications[0].published_by_user_id === 'syn_user_admin'
    && publications[0].legacy_row_ref === WRITE_FIXTURE_PREFIX + 'published-guard'
  );
  check('no_nonfixture_roster_publication_rows_exist', onlySyntheticGuard);
  const draftPublication = queryOne(
    'SELECT COUNT(*) AS total FROM roster_publications WHERE period_key = '
      + sqlValue(WRITE_DRAFT_PERIOD) + " AND status = 'Published'",
  );
  check('isolated_draft_test_period_is_not_published', Number(draftPublication.total) === 0);
  return rosterRows;
}

function buildRosterFixtures(now) {
  const rows = [
    {
      employeeId: 'syn_emp_a', date: '2026-09-26', code: 'SYN_AM',
      shiftId: 'syn_shift_am', offDay: 0, suffix: 'a_20260926',
    },
    {
      employeeId: 'syn_emp_a', date: '2026-09-27', code: 'OFF',
      shiftId: null, offDay: 1, suffix: 'a_20260927',
    },
    {
      employeeId: 'syn_emp_a', date: '2026-10-25', code: 'SYN_PM',
      shiftId: 'syn_shift_pm', offDay: 0, suffix: 'a_20261025',
    },
    {
      employeeId: 'syn_emp_b', date: '2026-09-26', code: 'SYN_PM',
      shiftId: 'syn_shift_pm', offDay: 0, suffix: 'b_20260926',
    },
  ];
  const today = businessDate(now);
  if (!rows.some((row) => row.employeeId === 'syn_emp_b' && row.date === today)) {
    rows.push({
      employeeId: 'syn_emp_b', date: today, code: 'SYN_AM',
      shiftId: 'syn_shift_am', offDay: 0, suffix: 'b_today_' + today.replaceAll('-', ''),
    });
  }
  return rows.map((row) => ({
    ...row,
    id: 'syn_roster_phase4_' + row.suffix,
    legacyRowRef: FIXTURE_PREFIX + row.suffix,
  }));
}

function verifyNoSeedConflicts(existingRows, fixtures) {
  let noConflicts = true;
  for (const fixture of fixtures) {
    const sameId = existingRows.find((row) => row.id === fixture.id);
    const sameSlot = existingRows.find((row) => (
      row.employee_id === fixture.employeeId && row.work_date === fixture.date
    ));
    if (sameId && (sameId.legacy_row_ref !== fixture.legacyRowRef
        || sameId.employee_id !== fixture.employeeId || sameId.work_date !== fixture.date)) {
      noConflicts = false;
    }
    if (sameSlot && (sameSlot.id !== fixture.id || sameSlot.legacy_row_ref !== fixture.legacyRowRef)) {
      noConflicts = false;
    }
  }
  check('roster_seed_slots_have_no_unowned_conflicts', noConflicts);
}

function makeSession(account, now) {
  const rawToken = randomBytes(32).toString('hex');
  const csrfToken = randomBytes(24).toString('hex');
  const sessionId = createHash('sha256').update(rawToken).digest('hex');
  const accountRow = account.row;
  return {
    sessionId,
    cookie: 'feast_session=' + rawToken + '; feast_csrf=' + csrfToken,
    csrfToken,
    userId: accountRow.id,
    passwordVersion: Number(accountRow.password_version),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
  };
}

function seedStatements(fixtures, sessions, now) {
  const createdAt = now.toISOString();
  const rosterStatements = fixtures.map((row) => (
    'INSERT INTO roster_entries '
      + '(id, employee_id, work_date, shift_id, shift_code, is_off_day, source, '
      + 'legacy_row_ref, created_at, updated_at) VALUES ('
      + [
        row.id, row.employeeId, row.date, row.shiftId, row.code, row.offDay,
        'import', row.legacyRowRef, createdAt, createdAt,
      ].map(sqlValue).join(', ')
      + ') ON CONFLICT(id) DO UPDATE SET employee_id = excluded.employee_id, '
      + 'work_date = excluded.work_date, shift_id = excluded.shift_id, '
      + 'shift_code = excluded.shift_code, is_off_day = excluded.is_off_day, '
      + 'source = excluded.source, legacy_row_ref = excluded.legacy_row_ref, '
      + 'updated_at = excluded.updated_at'
  ));
  const sessionStatements = [];
  for (const session of sessions) {
    sessionStatements.push(
      'INSERT INTO sessions '
        + '(id, user_id, password_version_at_issue, issued_at, expires_at, last_seen_at, client_bucket) '
        + 'VALUES (' + [
          session.sessionId, session.userId, session.passwordVersion,
          session.issuedAt, session.expiresAt, session.issuedAt,
          'synthetic:phase4:roster-preview',
        ].map(sqlValue).join(', ') + ') ON CONFLICT(id) DO UPDATE SET '
        + 'user_id = excluded.user_id, password_version_at_issue = excluded.password_version_at_issue, '
        + 'issued_at = excluded.issued_at, expires_at = excluded.expires_at, '
        + 'last_seen_at = excluded.last_seen_at, client_bucket = excluded.client_bucket',
    );
  }
  const publishedGuardStatement = 'INSERT INTO roster_publications '
    + '(id, period_key, revision, status, published_at, published_by_user_id, '
    + 'snapshot_hash, entry_count, legacy_row_ref, created_at, updated_at) VALUES ('
    + [
      PUBLISHED_GUARD_ID,
      WRITE_PUBLISHED_PERIOD,
      1,
      'Published',
      '2099-07-25T12:00:00.000Z',
      'syn_user_admin',
      null,
      0,
      WRITE_FIXTURE_PREFIX + 'published-guard',
      createdAt,
      createdAt,
    ].map(sqlValue).join(', ')
    + ') ON CONFLICT(id) DO NOTHING';
  return { rosterStatements, sessionStatements, publishedGuardStatement };
}

async function seedFixtures(fixtures, accounts) {
  const now = new Date();
  const sessions = ACCOUNTS.map((expected) => {
    const account = accounts.find((row) => row.id === expected.id);
    if (!account) throw new CheckFailure('synthetic_test_account_missing');
    return makeSession({ row: account }, now);
  });
  const statements = seedStatements(fixtures, sessions, now);
  executeD1([
    ...statements.rosterStatements,
    ...statements.rosterStatements,
    ...statements.sessionStatements,
    statements.publishedGuardStatement,
  ].join('; '));

  const counts = queryOne(
    'SELECT COUNT(*) AS total, '
      + 'SUM(CASE WHEN legacy_row_ref LIKE ' + sqlValue(FIXTURE_PREFIX + '%') + ' THEN 1 ELSE 0 END) AS fixture '
      + 'FROM roster_entries',
  );
  check('read_roster_fixture_seed_is_idempotent_and_has_no_duplicates',
    Number(counts.fixture) === fixtures.length
      && Number(counts.total) >= fixtures.length);
  return sessions;
}

async function rpc(fn, args, cookie = '', csrfToken = '') {
  return getPreview('/api/rpc', {
    method: 'POST',
    cookie,
    csrfToken,
    body: { fn, args },
  });
}

function rosterResponseChecks(result) {
  const expectedIds = EMPLOYEES.map((employee) => employee.externalId);
  const rows = result?.rows;
  if (!Array.isArray(rows)) {
    return { shape: false, scope: false, period: false, cells: false };
  }
  const ids = rows.map((row) => row?.employee?.EmployeeID);
  const employee = rows.find((row) => row?.employee?.EmployeeID === EMPLOYEES[0].externalId);
  const other = rows.find((row) => row?.employee?.EmployeeID === EMPLOYEES[1].externalId);
  const dayKeys = Array.from({ length: 30 }, (_, index) => String(index + 1));
  const employeeKeys = [
    'EmployeeID', 'EmployeeNumber', 'FullName', 'Nickname', 'Department',
    'Position', 'HireDate', 'Phone', 'Email', 'Active',
  ];
  return {
    shape: rows.length === expectedIds.length
      && JSON.stringify(Object.keys(result || {}).sort())
        === JSON.stringify(['daysInPeriod', 'periodStart', 'rows']),
    scope: JSON.stringify(ids) === JSON.stringify(expectedIds)
      && employee && other
      && JSON.stringify(Object.keys(employee.employee).sort()) === JSON.stringify([...employeeKeys].sort()),
    period: result?.daysInPeriod === 30
      && result?.periodStart === '2026-09-26'
      && JSON.stringify(Object.keys(employee?.days || {})) === JSON.stringify(dayKeys),
    cells: employee && other
      && employee.days['1'] === 'SYN_AM'
      && employee.days['2'] === 'OFF'
      && employee.days['3'] === ''
      && employee.days['30'] === 'SYN_PM'
      && other.days['1'] === 'SYN_PM',
  };
}

async function runPreviewChecks(sessions, fixtures) {
  const admin = sessions.find((session) => session.userId === 'syn_user_admin');
  const manager = sessions.find((session) => session.userId === 'syn_user_manager');
  const payroll = sessions.find((session) => session.userId === 'syn_user_payroll');
  const employee = sessions.find((session) => session.userId === 'syn_user_employee_a');
  const [allRows, selfRows, noSession, invalidArgs, rawToken, todayMap] = await Promise.all([
    rpc('getRoster', [null, 10, 2026], admin.cookie),
    rpc('getRoster', [null, 10, 2026], employee.cookie),
    rpc('getRoster', [null, 10, 2026]),
    rpc('getRoster', [null, 13, 2026], admin.cookie),
    rpc('getRoster', ['not-a-session-token', 10, 2026], admin.cookie),
    rpc('getTodayRosterMap', [null], employee.cookie),
  ]);
  const rosterChecks = rosterResponseChecks(allRows.payload?.result);
  check('preview_getRoster_returns_legacy_rpc_envelope',
    allRows.response.status === 200 && allRows.payload?.ok === true);
  check('preview_getRoster_returns_expected_legacy_employee_fields_and_order', rosterChecks.scope);
  check('preview_getRoster_returns_expected_26_to_25_period_and_day_count', rosterChecks.period);
  check('preview_getRoster_preserves_shift_codes_off_days_and_empty_dates', rosterChecks.cells);
  check('preview_getRoster_has_only_legacy_result_fields', rosterChecks.shape);

  check('preview_employee_getRoster_is_limited_to_self',
    selfRows.response.status === 200
      && selfRows.payload?.ok === true
      && selfRows.payload?.result?.rows?.length === 1
      && selfRows.payload?.result?.rows?.[0]?.employee?.EmployeeID === EMPLOYEES[0].externalId);

  check('preview_getRoster_enforces_session_and_argument_validation',
    noSession.response.status === 401
      && invalidArgs.response.status === 400
      && rawToken.response.status === 400);

  const todayFixture = fixtures.find((row) => row.employeeId === 'syn_emp_b'
    && row.date === businessDate(new Date()));
  check('preview_getTodayRosterMap_uses_business_today_and_legacy_all-role_scope',
    todayMap.response.status === 200
      && todayMap.payload?.ok === true
      && todayFixture
      && todayMap.payload?.result?.[EMPLOYEES[1].externalId] === todayFixture.code
      && Object.keys(todayMap.payload.result).every((key) => key.startsWith(PHASE3_PREFIX + 'employee:')));

  const setArgs = [null, EMPLOYEES[0].externalId, '2099-06-28', 'SYN_AM'];
  const setShift = await rpc('setShift', setArgs, manager.cookie, manager.csrfToken);
  const setShiftRetry = await rpc('setShift', setArgs, manager.cookie, manager.csrfToken);
  check('preview_manager_setShift_returns_legacy_success_result',
    setShift.response.status === 200
      && setShift.payload?.ok === true
      && JSON.stringify(setShift.payload.result) === JSON.stringify({ ok: true }));
  check('preview_setShift_retry_keeps_one_employee_date_entry',
    setShiftRetry.response.status === 200
      && Number(queryOne(
        "SELECT COUNT(*) AS total FROM roster_entries WHERE employee_id = 'syn_emp_a' "
          + "AND work_date = '2099-06-28'",
      ).total) === 1);

  const importRows = [
    {
      empNum: EMPLOYEES[0].externalId,
      shifts: {
        '2099-06-29': 'SYN_AM',
        '2099-07-25': 'OFF',
        '2099-07-26': 'SYN_AM',
        '2099-06-30': 'NOT A CODE',
      },
    },
    { empNum: 'SYNTH-EMP-B', shifts: { '2099-06-26': 'SYN_PM' } },
    { empNum: 'SYNTH-UNKNOWN', shifts: { '2099-06-26': 'SYN_AM' } },
    { empNum: '', shifts: {} },
  ];
  const importArgs = [null, WRITE_DRAFT_PERIOD, importRows];
  const imported = await rpc('importRoster', importArgs, admin.cookie, admin.csrfToken);
  const importResult = imported.payload?.result;
  check('preview_importRoster_accepts_employee_id_and_employee_number_with_legacy_result',
    imported.response.status === 200
      && imported.payload?.ok === true
      && importResult?.ok === true
      && importResult?.cells === 3
      && importResult?.employees === 2
      && Array.isArray(importResult?.skipped)
      && importResult.skipped.length === 3
      && importResult.skipped.some((item) => String(item).includes('SYNTH-UNKNOWN'))
      && importResult.skipped.some((item) => String(item).includes('baris kosong'))
      && importResult.skipped.some((item) => String(item).includes('kode tidak valid')));

  const importRetry = await rpc('importRoster', importArgs, admin.cookie, admin.csrfToken);
  const expectedWriteRows = queryRows(
    'SELECT employee_id, work_date, shift_id, shift_code, is_off_day, source, changed_by_user_id '
      + 'FROM roster_entries WHERE '
      + WRITE_ENTRIES.map((entry) => `(employee_id = ${sqlValue(entry.employeeId)} AND work_date = ${sqlValue(entry.date)})`).join(' OR '),
  );
  const everyExpectedWrite = WRITE_ENTRIES.every((expected) => expectedWriteRows.some((row) => (
    row.employee_id === expected.employeeId
      && row.work_date === expected.date
      && row.shift_id === expected.shiftId
      && row.shift_code === expected.code
      && Number(row.is_off_day) === expected.offDay
      && row.source === expected.source
      && row.changed_by_user_id === expected.actorId
  )));
  check('preview_import_retry_is_idempotent_and_off_code_is_preserved',
    importRetry.response.status === 200
      && importRetry.payload?.result?.cells === 3
      && expectedWriteRows.length === WRITE_ENTRIES.length
      && everyExpectedWrite);
  check('preview_import_ignores_outside_dates_and_does_not_write_invalid_codes',
    !expectedWriteRows.some((row) => row.work_date === '2099-07-26'
      || row.work_date === '2099-06-30'));

  const employeeDenied = await rpc(
    'setShift', [null, EMPLOYEES[0].externalId, '2099-06-30', 'SYN_AM'],
    employee.cookie, employee.csrfToken,
  );
  const payrollDenied = await rpc(
    'importRoster', [null, WRITE_DRAFT_PERIOD, []], payroll.cookie, payroll.csrfToken,
  );
  const noSessionWrite = await rpc('setShift', setArgs);
  check('preview_roster_write_roles_allow_manager_admin_and_deny_employee_payroll',
    employeeDenied.response.status === 403 && payrollDenied.response.status === 403
      && noSessionWrite.response.status === 401);

  const rosterBeforePublishedAttempts = Number(queryOne('SELECT COUNT(*) AS total FROM roster_entries').total);
  const auditBeforePublishedAttempts = Number(queryOne('SELECT COUNT(*) AS total FROM audit_events').total);
  const publishedSet = await rpc(
    'setShift', [null, EMPLOYEES[0].externalId, '2099-07-26', 'SYN_AM'],
    admin.cookie, admin.csrfToken,
  );
  const publishedImport = await rpc(
    'importRoster', [null, WRITE_PUBLISHED_PERIOD, [
      { empNum: EMPLOYEES[0].externalId, shifts: { '2099-07-26': 'SYN_AM' } },
    ]],
    admin.cookie, admin.csrfToken,
  );
  const publishStillUnimplemented = await rpc(
    'publishRoster', [null, 8, 2099], admin.cookie, admin.csrfToken,
  );
  check('preview_published_period_rejects_setShift_and_import_without_writes',
    publishedSet.response.status === 409
      && publishedImport.response.status === 409
      && Number(queryOne('SELECT COUNT(*) AS total FROM roster_entries').total) === rosterBeforePublishedAttempts
      && Number(queryOne('SELECT COUNT(*) AS total FROM audit_events').total) === auditBeforePublishedAttempts);
  check('preview_publishRoster_remains_unimplemented',
    publishStillUnimplemented.response.status === 501
      && publishStillUnimplemented.payload?.ok === false);

  const setAudit = queryOne(
    "SELECT actor_user_id, actor_role, action, target_type, target_id, metadata_json "
      + "FROM audit_events WHERE action = 'SET_ROSTER_SHIFT' "
      + "AND target_id = '" + 'synthetic:phase3:employee:a@2099-06-28' + "' LIMIT 1",
  );
  const importAudits = queryRows(
    "SELECT actor_user_id, actor_role, target_type, target_id, metadata_json "
      + "FROM audit_events WHERE action = 'IMPORT_ROSTER' AND target_id = "
      + sqlValue(WRITE_DRAFT_PERIOD),
  );
  check('preview_roster_mutations_write_minimal_actor_and_period_audit',
    setAudit.actor_user_id === 'syn_user_manager'
      && setAudit.actor_role === 'Manager'
      && setAudit.target_type === 'roster_entry'
      && JSON.parse(setAudit.metadata_json).shift_code === 'SYN_AM'
      && importAudits.length >= 2
      && importAudits.every((row) => row.actor_user_id === 'syn_user_admin'
        && row.actor_role === 'Administrator'
        && row.target_type === 'roster_period'
        && row.target_id === WRITE_DRAFT_PERIOD
        && JSON.parse(row.metadata_json).cells === 3));

  const after = queryOne(
    'SELECT COUNT(*) AS total FROM roster_entries WHERE legacy_row_ref LIKE '
      + sqlValue(FIXTURE_PREFIX + '%'),
  );
  check('preview_draft_writes_leave_readonly_roster_fixture_unchanged',
    Number(after.total) === fixtures.length);
  verifySyntheticSourceRows();
}

async function main() {
  const workerConfig = activeD1Config();
  await verifyCloudflareTarget(workerConfig);
  const existingRoster = verifySyntheticSourceRows();
  const fixtures = buildRosterFixtures(new Date());
  verifyNoSeedConflicts(existingRoster, fixtures);

  if (process.argv.includes('--preflight-only')) {
    for (const item of checks) process.stdout.write(`PASS ${item.name}\n`);
    process.stdout.write(`Preflight complete: ${checks.length} checks; no writes performed.\n`);
    return;
  }

  const accountRows = queryRows(
    'SELECT id, password_version FROM users WHERE id IN '
      + '(' + ACCOUNTS.map((account) => sqlValue(account.id)).join(', ') + ')',
  );
  const sessions = await seedFixtures(fixtures, accountRows);
  await runPreviewChecks(sessions, fixtures);

  for (const item of checks) process.stdout.write(`PASS ${item.name}\n`);
  process.stdout.write(`Preview roster validation complete: ${checks.length} checks passed.\n`);
}

main().catch((error) => {
  const failedCheck = error instanceof CheckFailure ? error.checkName : 'preview_roster_validation_failed';
  process.stderr.write(`FAIL ${failedCheck}\n`);
  process.exitCode = 1;
});
