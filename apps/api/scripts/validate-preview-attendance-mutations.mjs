/**
 * Positive check-in/check-out validation through the isolated Pages Preview.
 * This script never resets or cleans up D1. Its read-only preflight must pass
 * before it creates one short-lived synthetic session or calls a mutation RPC.
 *
 * Read-only preflight:
 *   node scripts/validate-preview-attendance-mutations.mjs --confirm-test-d1=feast_api_test --preflight-only
 * Positive test, only after separate approval:
 *   node scripts/validate-preview-attendance-mutations.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { addBusinessDays, businessDate } from '../src/platform/clock.mjs';
import { OVERNIGHT_SHIFT_CODES } from '../src/shared/legacy-constants.mjs';
import {
  extractSafeFailureCheckName,
  PreviewValidationFailure,
  TEST_DATABASE,
  TEST_EMPLOYEE_ID,
  TEST_USER_ID,
  TEST_WORKER,
  MIN_TIME_BEFORE_BUSINESS_ROLLOVER_MS,
  runAttendanceMutationFlow,
  runAttendanceMutationValidation,
} from './attendance-mutation-preview-core.mjs';

const PREVIEW_ORIGIN = 'https://test.feast-attendance.pages.dev';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const API_DIR = resolve(REPO_ROOT, 'apps', 'api');
const WORKER_CONFIG = resolve(API_DIR, 'wrangler.test.toml');
const ROSTER_VALIDATOR = resolve(API_DIR, 'scripts', 'validate-preview-roster.mjs');
const WRANGLER = resolve(API_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const SYNTHETIC_OFFICE = { latitude: -8.81, longitude: 115.12, radiusM: 100 };
const EXPECTED_PREFLIGHT_CHECKS = [
  'test_worker_config_names_exact_worker_and_typescript_entrypoint',
  'test_worker_config_uses_test_environment_and_dedicated_d1',
  'pages_preview_config_routes_api_staging_only_to_test_worker',
  'named_test_database_exists_and_matches_test_config',
  'every_active_test_worker_version_binds_only_the_expected_test_database',
  'pages_preview_branch_test_exists',
  'pages_preview_reaches_test_worker_environment',
  'test_worker_auth_d1_readiness_is_healthy',
];

class CheckFailure extends Error {
  constructor(checkName) {
    super(checkName);
    this.checkName = checkName;
  }
}

function parseTomlValue(rawValue) {
  const raw = String(rawValue).trim();
  if ((raw.startsWith('"') && raw.endsWith('"'))
      || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
}

function parseWranglerToml(text) {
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
    if (assignment) current[assignment[1]] = parseTomlValue(assignment[2]);
  }
  return { root, tables };
}

function readTestWorkerConfig() {
  if (!existsSync(WORKER_CONFIG)) throw new CheckFailure('test_worker_config_missing');
  let parsed;
  try {
    parsed = parseWranglerToml(readFileSync(WORKER_CONFIG, 'utf8'));
  } catch {
    throw new CheckFailure('test_worker_config_unreadable');
  }
  const vars = parsed.tables.get('vars')?.[0] || {};
  const d1 = (parsed.tables.get('d1_databases') || []).find((row) => row.binding === 'DB');
  return {
    name: parsed.root.name,
    main: parsed.root.main,
    environment: vars.ENVIRONMENT,
    allowPreciseGps: vars.ALLOW_PRECISE_GPS,
    databaseBinding: d1?.binding,
    databaseName: d1?.database_name,
    databaseId: d1?.database_id,
  };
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
    throw new CheckFailure(`test_target_${operation}_failed`);
  }
}

function wranglerJson(args) {
  try {
    return JSON.parse(safeWrangler(args));
  } catch (error) {
    if (error instanceof CheckFailure) throw error;
    throw new CheckFailure('test_target_metadata_invalid');
  }
}

function executeD1(sql) {
  return wranglerJson([
    'd1', 'execute', TEST_DATABASE, '--remote', '--command', sql, '--json',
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
  return `'${String(value).replaceAll("'", "''")}'`;
}

function numericSetting(row) {
  if (!row) return NaN;
  let value = row.value_text;
  if (value === null || value === undefined) value = row.value_json;
  if (typeof value === 'string' && /^[\[{]/.test(value.trim())) {
    try { value = JSON.parse(value); } catch { return NaN; }
  }
  return Number(value);
}

function readOnlyTargetPreflight() {
  try {
    // The roster CLI requires its write-confirmation flag even for preflight;
    // --preflight-only returns before its seed path and performs read-only checks.
    const output = execFileSync(process.execPath, [
      ROSTER_VALIDATOR,
      `--confirm-test-d1=${TEST_DATABASE}`,
      '--allow-test-d1-write',
      '--preflight-only',
    ], {
      cwd: API_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    const passed = new Set(
      [...String(output).matchAll(/^PASS ([a-z0-9_]+)$/gm)].map((match) => match[1]),
    );
    if (!EXPECTED_PREFLIGHT_CHECKS.every((name) => passed.has(name))) {
      throw new CheckFailure('existing_read_only_target_preflight_incomplete');
    }
    return true;
  } catch (error) {
    if (error instanceof CheckFailure) throw error;
    const subprocessOutput = [error?.stderr, error?.stdout]
      .map((part) => String(part ?? ''))
      .join('\n');
    const failedCheck = extractSafeFailureCheckName(subprocessOutput);
    if (failedCheck) throw new CheckFailure(failedCheck);
    throw new CheckFailure('existing_read_only_target_preflight_failed');
  }
}

function plainTextBindingValue(binding) {
  const raw = binding?.value ?? binding?.text ?? '';
  const value = String(raw);
  return value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

function verifyActiveWorkerSettings(expectedDatabaseId) {
  const deployment = wranglerJson([
    'deployments', 'status', '--name', TEST_WORKER, '--json',
  ]);
  const active = (deployment.versions || [])
    .filter((version) => Number(version.percentage) > 0);
  if (active.length === 0) throw new CheckFailure('active_test_worker_version_missing');

  let everyVersionMatches = true;
  for (const version of active) {
    const details = wranglerJson([
      'versions', 'view', version.version_id, '--name', TEST_WORKER, '--json',
    ]);
    const bindings = details.resources?.bindings || [];
    const d1Bindings = bindings.filter((binding) => binding.type === 'd1' && binding.name === 'DB');
    const environment = bindings.find((binding) => (
      binding.type === 'plain_text' && binding.name === 'ENVIRONMENT'
    ));
    const gpsPolicy = bindings.find((binding) => (
      binding.type === 'plain_text' && binding.name === 'ALLOW_PRECISE_GPS'
    ));
    if (d1Bindings.length !== 1
        || d1Bindings[0].database_id !== expectedDatabaseId
        || plainTextBindingValue(environment) !== 'test'
        || plainTextBindingValue(gpsPolicy).toLowerCase() !== 'false') {
      everyVersionMatches = false;
    }
  }
  if (!everyVersionMatches) throw new CheckFailure('active_test_worker_config_not_safe');
  return { activeVersionBindingsMatch: true, activeVersionPreciseGpsDisabled: true };
}

function readFixture(workDate) {
  const employeeRows = queryRows(
    `SELECT id, legacy_id, is_active FROM employees WHERE id = ${sqlValue(TEST_EMPLOYEE_ID)}`,
  );
  const userRows = queryRows(
    `SELECT id, legacy_id, role, employee_id, is_active, password_version `
      + `FROM users WHERE id = ${sqlValue(TEST_USER_ID)}`,
  );
  const settingRows = queryRows(
    "SELECT setting_key, value_text, value_json FROM app_settings "
      + "WHERE setting_key IN ('restaurant_lat', 'restaurant_lng', 'gps_radius_m')",
  );
  const settings = new Map(settingRows.map((row) => [row.setting_key, row]));
  const officeLat = numericSetting(settings.get('restaurant_lat'));
  const officeLng = numericSetting(settings.get('restaurant_lng'));
  const radiusM = numericSetting(settings.get('gps_radius_m'));
  const currentAttendanceRows = queryRows(
    `SELECT id FROM attendance_records WHERE employee_id = ${sqlValue(TEST_EMPLOYEE_ID)} `
      + `AND work_date = ${sqlValue(workDate)}`,
  );
  const yesterday = addBusinessDays(workDate, -1);
  const overnightCodes = OVERNIGHT_SHIFT_CODES.map(sqlValue).join(', ');
  const openOvernightRows = queryRows(
    `SELECT id FROM attendance_records WHERE employee_id = ${sqlValue(TEST_EMPLOYEE_ID)} `
      + `AND work_date = ${sqlValue(yesterday)} AND shift_code IN (${overnightCodes}) `
      + "AND COALESCE(checkin_at, '') <> '' AND COALESCE(checkout_at, '') = ''",
  );

  return {
    employee: employeeRows[0] ? {
      id: employeeRows[0].id,
      legacyId: employeeRows[0].legacy_id,
      isActive: employeeRows[0].is_active,
    } : null,
    user: userRows[0] ? {
      id: userRows[0].id,
      legacyId: userRows[0].legacy_id,
      role: userRows[0].role,
      employeeId: userRows[0].employee_id,
      isActive: userRows[0].is_active,
      passwordVersion: userRows[0].password_version,
    } : null,
    location: {
      officeLat,
      officeLng,
      radiusM,
      synthetic: Number.isFinite(officeLat)
        && Number.isFinite(officeLng)
        && Number.isFinite(radiusM)
        && Math.abs(officeLat - SYNTHETIC_OFFICE.latitude) < 0.000001
        && Math.abs(officeLng - SYNTHETIC_OFFICE.longitude) < 0.000001
        && Math.abs(radiusM - SYNTHETIC_OFFICE.radiusM) < 0.000001,
    },
    workDate,
    currentAttendanceRows,
    openOvernightRows,
  };
}

function collectPreflight(workerConfig) {
  const readOnlyPreflightPassed = readOnlyTargetPreflight();
  const activeConfig = verifyActiveWorkerSettings(workerConfig.databaseId);
  const now = new Date();
  const workDate = businessDate(now);
  const fixture = readFixture(workDate);
  return {
    now,
    workerConfig,
    target: {
      readOnlyPreflightPassed,
      databaseName: workerConfig.databaseName,
      databaseId: workerConfig.databaseId,
      workerName: TEST_WORKER,
      ...activeConfig,
      pagesBranch: 'test',
      pagesEnvironment: 'Preview',
      healthEnvironment: 'test',
      authReady: true,
    },
    fixture,
  };
}

function ensureConfirmation(args) {
  const confirm = args.includes(`--confirm-test-d1=${TEST_DATABASE}`);
  const preflightOnly = args.includes('--preflight-only');
  const allowTestD1Write = args.includes('--allow-test-d1-write');
  if (!confirm) throw new CheckFailure('explicit_test_database_confirmation_required');
  if (!preflightOnly && !allowTestD1Write) {
    throw new CheckFailure('explicit_remote_write_confirmation_required');
  }
  return { confirmTestD1: confirm ? TEST_DATABASE : '', preflightOnly, allowTestD1Write };
}

function makeSession(user, now = new Date()) {
  const rawToken = randomBytes(32).toString('hex');
  const csrfToken = randomBytes(24).toString('hex');
  const sessionId = createHash('sha256').update(rawToken).digest('hex');
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
  return {
    sessionId,
    userId: user.id,
    passwordVersion: Number(user.passwordVersion),
    issuedAt,
    expiresAt,
    csrfToken,
    cookie: `feast_session=${rawToken}; feast_csrf=${csrfToken}`,
  };
}

function seedSession(observation) {
  const session = makeSession(observation.fixture.user);
  const statement = 'INSERT INTO sessions '
    + '(id, user_id, password_version_at_issue, issued_at, expires_at, last_seen_at, client_bucket) '
    + 'VALUES (' + [
      session.sessionId,
      session.userId,
      session.passwordVersion,
      session.issuedAt,
      session.expiresAt,
      session.issuedAt,
      'synthetic:phase4:attendance-mutation-preview',
    ].map(sqlValue).join(', ') + ')';
  executeD1(statement);
  return session;
}

async function previewRpc(session, fn, args, { withCsrf = true } = {}) {
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    origin: PREVIEW_ORIGIN,
    cookie: session.cookie,
  };
  if (withCsrf) headers['x-csrf-token'] = session.csrfToken;
  try {
    const response = await fetch(`${PREVIEW_ORIGIN}/api/rpc`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fn, args }),
      signal: AbortSignal.timeout(20_000),
    });
    let payload = null;
    try { payload = await response.json(); } catch { /* report only a safe failure code */ }
    return { status: response.status, payload };
  } catch {
    throw new CheckFailure('preview_rpc_request_failed');
  }
}

function readAttendanceSnapshot(employeeId, workDate) {
  const rows = queryRows(
    'SELECT id, employee_id, work_date, legacy_id, checkin_at, checkout_at, status, '
      + 'late_minutes, early_minutes, checkin_lat, checkin_lng, checkout_lat, checkout_lng, '
      + 'created_at, updated_at, version FROM attendance_records '
      + `WHERE employee_id = ${sqlValue(employeeId)} AND work_date = ${sqlValue(workDate)}`,
  );
  const attendanceId = rows.length === 1 ? rows[0].id : '';
  const events = attendanceId
    ? queryRows(
      'SELECT event_type, COUNT(*) AS count FROM attendance_events '
        + `WHERE attendance_record_id = ${sqlValue(attendanceId)} GROUP BY event_type`,
    )
    : [];
  const audits = attendanceId
    ? queryRows(
      'SELECT action, COUNT(*) AS count FROM audit_events '
        + `WHERE target_type = 'attendance_record' AND target_id = ${sqlValue(attendanceId)} `
        + 'AND action IN (\'CHECK_IN\', \'CHECK_OUT\') GROUP BY action',
    )
    : [];
  return { rows, events, audits };
}

function currentWindowStillSafe(observation) {
  const now = new Date();
  if (businessDate(now) !== observation.fixture.workDate) return false;
  const nextStart = Date.parse(`${addBusinessDays(observation.fixture.workDate, 1)}T00:00:00.000Z`)
    - 8 * 60 * 60 * 1000;
  if (nextStart - now.getTime() < MIN_TIME_BEFORE_BUSINESS_ROLLOVER_MS) return false;
  try {
    const rows = queryRows(
      `SELECT id FROM attendance_records WHERE employee_id = ${sqlValue(TEST_EMPLOYEE_ID)} `
        + `AND work_date = ${sqlValue(observation.fixture.workDate)}`,
    );
    return rows.length === 0;
  } catch {
    return false;
  }
}

async function main() {
  const options = ensureConfirmation(process.argv.slice(2));
  const workerConfig = readTestWorkerConfig();
  const result = await runAttendanceMutationValidation({
    preflight: async () => collectPreflight(workerConfig),
    preflightOnly: options.preflightOnly,
    options,
    beforeWriteGuard: currentWindowStillSafe,
    seedSession,
    runMutationFlow: async (observation, session) => runAttendanceMutationFlow({
      rpc: (fn, args, rpcOptions) => previewRpc(session, fn, args, rpcOptions),
      readSnapshot: readAttendanceSnapshot,
      employeeId: TEST_EMPLOYEE_ID,
      workDate: observation.fixture.workDate,
      expectedLocation: observation.fixture.location,
    }),
  });

  for (const item of result.checks) {
    if (item.passed) process.stdout.write(`PASS ${item.name}\n`);
  }
  if (result.mode === 'preflight-only') {
    process.stdout.write(`Read-only preflight passed: ${result.checks.length} checks; no writes performed.\n`);
  } else {
    process.stdout.write(`Positive attendance RPC validation passed: ${result.checks.length} checks.\n`);
  }
}

main().catch((error) => {
  const checkName = error instanceof PreviewValidationFailure || error instanceof CheckFailure
    ? error.checkName
    : 'preview_attendance_mutation_validation_failed';
  process.stderr.write(`FAIL ${checkName}\n`);
  process.exitCode = 1;
});
