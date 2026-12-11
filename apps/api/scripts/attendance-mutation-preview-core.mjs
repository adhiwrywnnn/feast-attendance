import { addBusinessDays, businessDate, toBusinessTime } from '../src/platform/clock.mjs';

export const TEST_DATABASE = 'feast_api_test';
export const TEST_WORKER = 'feast-api-test';
export const TEST_PREVIEW_BRANCH = 'test';
export const TEST_EMPLOYEE_ID = 'syn_emp_a';
export const TEST_USER_ID = 'syn_user_employee_a';
export const MIN_TIME_BEFORE_BUSINESS_ROLLOVER_MS = 10 * 60 * 1000;

const VALID_ATTENDANCE_STATUSES = new Set([
  'On Time', 'Late', 'Early Leave', 'Incomplete', 'Libur', 'On Call',
]);

export class PreviewValidationFailure extends Error {
  constructor(checkName) {
    super(checkName);
    this.name = 'PreviewValidationFailure';
    this.checkName = checkName;
  }
}

const SAFE_CHECK_NAME = /^[a-z][a-z0-9_]{0,95}$/;

export function extractSafeFailureCheckName(output) {
  const match = String(output ?? '').match(
    /(?:^|\r?\n)FAIL ([a-z][a-z0-9_]{0,95})(?:\r?\n|$)/,
  );
  return match?.[1] ?? null;
}

function addCheck(checks, name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

function validCoordinate(value, minimum, maximum) {
  if (value === null || value === undefined
      || (typeof value === 'string' && value.trim() === '')) return false;
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum && number <= maximum;
}

function validUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(String(value || ''));
}

function isSyntheticFixture(fixture) {
  return fixture?.employee?.id === TEST_EMPLOYEE_ID
    && String(fixture?.employee?.legacyId || '').startsWith('synthetic:')
    && Number(fixture?.employee?.isActive) === 1
    && fixture?.user?.id === TEST_USER_ID
    && String(fixture?.user?.legacyId || '').startsWith('synthetic:')
    && fixture?.user?.role === 'Employee'
    && fixture?.user?.employeeId === TEST_EMPLOYEE_ID
    && Number(fixture?.user?.isActive) === 1
    && Number.isInteger(Number(fixture?.user?.passwordVersion));
}

function timestampIsUtc(value) {
  if (typeof value !== 'string' || !value.endsWith('Z')) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function countFor(rows, key, value) {
  const row = Array.isArray(rows) ? rows.find((item) => item?.[key] === value) : null;
  return Number(row?.count || 0);
}

function totalCount(rows) {
  return Array.isArray(rows)
    ? rows.reduce((total, row) => total + Number(row?.count || 0), 0)
    : -1;
}

function stateSignature(state) {
  const row = state?.rows?.[0] || null;
  const sortCounts = (rows, key) => [...(rows || [])]
    .sort((a, b) => String(a?.[key] || '').localeCompare(String(b?.[key] || '')));
  return JSON.stringify({
    rowCount: Array.isArray(state?.rows) ? state.rows.length : -1,
    row: row && {
      id: row.id,
      work_date: row.work_date,
      checkin_at: row.checkin_at,
      checkout_at: row.checkout_at,
      status: row.status,
      late_minutes: row.late_minutes,
      early_minutes: row.early_minutes,
      created_at: row.created_at,
      updated_at: row.updated_at,
      version: row.version,
      checkin_lat: row.checkin_lat,
      checkin_lng: row.checkin_lng,
      checkout_lat: row.checkout_lat,
      checkout_lng: row.checkout_lng,
    },
    events: sortCounts(state?.events, 'event_type'),
    audits: sortCounts(state?.audits, 'action'),
  });
}

function assertCheck(checks, name, passed) {
  addCheck(checks, name, passed);
  if (!passed) throw new PreviewValidationFailure(name);
}

function successfulPayload(result) {
  return result?.status === 200 && result?.payload?.ok === true
    && result?.payload?.result && typeof result.payload.result === 'object'
    ? result.payload.result
    : null;
}

/**
 * Evaluate every read-only prerequisite before the CLI is allowed to create
 * even a short-lived synthetic session. The result contains names and booleans
 * only; never include config values, IDs, coordinates, or D1 query rows.
 */
export function evaluateMutationPreflight(observation, options = {}) {
  const checks = [];
  const config = observation?.workerConfig || {};
  const target = observation?.target || {};
  const fixture = observation?.fixture || {};
  const now = observation?.now instanceof Date
    ? observation.now
    : new Date(observation?.now || NaN);
  const currentDate = Number.isFinite(now.getTime()) ? businessDate(now) : '';
  const nextDateStartUtc = currentDate
    ? Date.parse(`${addBusinessDays(currentDate, 1)}T00:00:00.000Z`) - 8 * 60 * 60 * 1000
    : NaN;
  const remainingMs = nextDateStartUtc - now.getTime();

  addCheck(checks, 'explicit_test_database_confirmation',
    options.confirmTestD1 === TEST_DATABASE);
  addCheck(checks, 'explicit_remote_write_confirmation',
    options.preflightOnly === true || options.allowTestD1Write === true);
  addCheck(checks, 'test_worker_config_is_isolated',
    config.name === TEST_WORKER
      && config.main === 'src/index/worker.ts'
      && config.environment === 'test'
      && config.databaseBinding === 'DB'
      && config.databaseName === TEST_DATABASE
      && validUuid(config.databaseId));
  addCheck(checks, 'precise_gps_storage_is_disabled_in_test_config',
    String(config.allowPreciseGps).toLowerCase() === 'false');
  addCheck(checks, 'read_only_cloudflare_target_preflight_passed',
    target.readOnlyPreflightPassed === true
      && target.databaseName === TEST_DATABASE
      && target.databaseId === config.databaseId
      && target.workerName === TEST_WORKER
      && target.activeVersionBindingsMatch === true
      && target.activeVersionPreciseGpsDisabled === true
      && target.pagesBranch === TEST_PREVIEW_BRANCH
      && target.pagesEnvironment === 'Preview'
      && target.healthEnvironment === 'test'
      && target.authReady === true);
  addCheck(checks, 'synthetic_employee_and_employee_session_are_exact',
    isSyntheticFixture(fixture));
  addCheck(checks, 'synthetic_location_settings_are_valid',
    fixture.location?.synthetic === true
      && validCoordinate(fixture.location?.officeLat, -90, 90)
      && validCoordinate(fixture.location?.officeLng, -180, 180)
      && Number.isFinite(Number(fixture.location?.radiusM))
      && Number(fixture.location.radiusM) > 0
      && Number(fixture.location.radiusM) <= 10_000);
  addCheck(checks, 'business_date_is_current_and_has_safe_test_window',
    currentDate !== ''
      && fixture.workDate === currentDate
      && remainingMs >= MIN_TIME_BEFORE_BUSINESS_ROLLOVER_MS);
  addCheck(checks, 'synthetic_employee_has_no_attendance_for_business_date',
    Array.isArray(fixture.currentAttendanceRows)
      && fixture.currentAttendanceRows.length === 0);
  addCheck(checks, 'synthetic_employee_has_no_open_overnight_from_yesterday',
    Array.isArray(fixture.openOvernightRows)
      && fixture.openOvernightRows.length === 0);

  const failed = checks.find((item) => !item.passed);
  return { ok: !failed, checks, failure: failed?.name || '' };
}

/**
 * Orchestrate the gate so no seed/session write or RPC mutation can happen
 * until all preflight observations pass. Preflight-only mode is read-only.
 */
export async function runAttendanceMutationValidation({
  preflight,
  preflightOnly = false,
  options = {},
  seedSession,
  beforeWriteGuard = async () => true,
  runMutationFlow,
}) {
  let observation;
  try {
    observation = await preflight();
  } catch (error) {
    const checkName = typeof error?.checkName === 'string' && SAFE_CHECK_NAME.test(error.checkName)
      ? error.checkName
      : 'read_only_preflight_failed';
    throw new PreviewValidationFailure(checkName);
  }
  const report = evaluateMutationPreflight(observation, {
    ...options,
    preflightOnly,
  });
  if (!report.ok) throw new PreviewValidationFailure(report.failure);
  if (preflightOnly) {
    return { checks: report.checks, mode: 'preflight-only' };
  }

  let writeGuardPassed = false;
  try {
    writeGuardPassed = await beforeWriteGuard(observation);
  } catch {
    writeGuardPassed = false;
  }
  if (!writeGuardPassed) {
    throw new PreviewValidationFailure('final_read_only_write_guard_failed');
  }

  let auth;
  try {
    auth = await seedSession(observation);
  } catch {
    throw new PreviewValidationFailure('synthetic_session_seed_failed');
  }
  let flowChecks;
  try {
    flowChecks = await runMutationFlow(observation, auth);
  } catch (error) {
    if (error instanceof PreviewValidationFailure) throw error;
    throw new PreviewValidationFailure('positive_mutation_flow_failed');
  }
  return { checks: [...report.checks, ...flowChecks], mode: 'positive-mutation' };
}

/**
 * Run the positive and negative RPC sequence against an injected RPC client.
 * The client and D1 adapter are real Worker/DB in local tests and Preview
 * adapters in the guarded CLI. Only fixed check names leave this function.
 */
export async function runAttendanceMutationFlow({
  rpc,
  readSnapshot,
  employeeId = TEST_EMPLOYEE_ID,
  workDate,
  expectedLocation,
  now = () => new Date(),
}) {
  const checks = [];
  const read = async () => {
    try {
      return await readSnapshot(employeeId, workDate);
    } catch {
      throw new PreviewValidationFailure('synthetic_attendance_snapshot_unavailable');
    }
  };
  const call = async (fn, args, withCsrf) => {
    try {
      return await rpc(fn, args, { withCsrf });
    } catch {
      throw new PreviewValidationFailure('preview_rpc_request_failed');
    }
  };
  const initial = await read();
  assertCheck(checks, 'attendance_slot_is_empty_before_rpc_flow',
    Array.isArray(initial?.rows) && initial.rows.length === 0);

  const locationResponse = await call('getLocationConfig', [null], true);
  const location = successfulPayload(locationResponse)?.officeLat !== undefined
    ? successfulPayload(locationResponse)
    : null;
  assertCheck(checks, 'location_config_matches_synthetic_test_settings',
    Boolean(location)
      && Number(location.officeLat) === Number(expectedLocation?.officeLat)
      && Number(location.officeLng) === Number(expectedLocation?.officeLng)
      && Number(location.radiusM) === Number(expectedLocation?.radiusM));

  const coordinates = [null, location.officeLat, location.officeLng, '', 'Synthetic attendance validation'];
  const missingCsrf = await call('checkIn', coordinates, false);
  assertCheck(checks, 'missing_csrf_checkin_is_denied',
    missingCsrf.status === 403 && missingCsrf.payload?.ok === false);
  const afterDenied = await read();
  assertCheck(checks, 'denied_checkin_does_not_mutate_attendance',
    Array.isArray(afterDenied?.rows) && afterDenied.rows.length === 0);

  const initialDate = businessDate(now());
  assertCheck(checks, 'business_date_still_matches_before_positive_checkin',
    initialDate === workDate);
  const checkinResponse = await call('checkIn', coordinates, true);
  const checkinResult = successfulPayload(checkinResponse);
  if (!checkinResult) {
    const afterRejectedCheckin = await read();
    assertCheck(checks, 'rejected_checkin_left_target_slot_unchanged',
      afterRejectedCheckin.rows.length === 0);
    throw new PreviewValidationFailure('positive_checkin_was_rejected');
  }
  assertCheck(checks, 'positive_checkin_rpc_succeeded', true);
  assertCheck(checks, 'checkin_reports_selfie_as_unsupported',
    checkinResult.photoQueued === false && checkinResult.photoSkipped === true);

  const afterCheckin = await read();
  const rowAfterCheckin = afterCheckin.rows?.[0];
  assertCheck(checks, 'checkin_created_one_utc_business_date_record',
    afterCheckin.rows?.length === 1
      && rowAfterCheckin?.employee_id === employeeId
      && rowAfterCheckin?.work_date === workDate
      && timestampIsUtc(rowAfterCheckin?.checkin_at)
      && !rowAfterCheckin?.checkout_at
      && checkinResult.time === toBusinessTime(new Date(rowAfterCheckin.checkin_at))
      && checkinResult.attendanceId === rowAfterCheckin.legacy_id
      && checkinResult.status === rowAfterCheckin.status
      && Number(checkinResult.lateMin) === Number(rowAfterCheckin.late_minutes)
      && Number(checkinResult.earlyMin) === Number(rowAfterCheckin.early_minutes));
  assertCheck(checks, 'checkin_written_no_precise_gps',
    rowAfterCheckin?.checkin_lat === null
      && rowAfterCheckin?.checkin_lng === null
      && rowAfterCheckin?.checkout_lat === null
      && rowAfterCheckin?.checkout_lng === null);
  assertCheck(checks, 'checkin_created_exactly_one_event_and_audit',
    countFor(afterCheckin.events, 'event_type', 'checkin') === 1
      && countFor(afterCheckin.events, 'event_type', 'checkout') === 0
      && totalCount(afterCheckin.events) === 1
      && countFor(afterCheckin.audits, 'action', 'CHECK_IN') === 1
      && countFor(afterCheckin.audits, 'action', 'CHECK_OUT') === 0
      && totalCount(afterCheckin.audits) === 1);

  const afterCheckinSignature = stateSignature(afterCheckin);
  const duplicateCheckin = await call('checkIn', coordinates, true);
  assertCheck(checks, 'repeated_checkin_returns_safe_conflict',
    duplicateCheckin.status === 409 && duplicateCheckin.payload?.ok === false);
  const afterDuplicateCheckin = await read();
  assertCheck(checks, 'repeated_checkin_does_not_duplicate_record_event_or_audit',
    stateSignature(afterDuplicateCheckin) === afterCheckinSignature);

  assertCheck(checks, 'business_date_still_matches_before_positive_checkout',
    businessDate(now()) === workDate);
  const checkoutResponse = await call('checkOut', coordinates, true);
  const checkoutResult = successfulPayload(checkoutResponse);
  if (!checkoutResult) {
    throw new PreviewValidationFailure('positive_checkout_was_rejected');
  }
  assertCheck(checks, 'positive_checkout_rpc_succeeded', true);
  assertCheck(checks, 'checkout_reports_selfie_as_unsupported',
    checkoutResult.photoId === '' && checkoutResult.photoSkipped === true);

  const afterCheckout = await read();
  const finalRow = afterCheckout.rows?.[0];
  const checkinAt = Date.parse(finalRow?.checkin_at || '');
  const checkoutAt = Date.parse(finalRow?.checkout_at || '');
  assertCheck(checks, 'checkout_created_consistent_utc_time_and_status',
    afterCheckout.rows?.length === 1
      && finalRow?.employee_id === employeeId
      && finalRow?.work_date === workDate
      && timestampIsUtc(finalRow?.checkin_at)
      && timestampIsUtc(finalRow?.checkout_at)
      && Number.isFinite(checkinAt)
      && Number.isFinite(checkoutAt)
      && checkoutAt >= checkinAt
      && businessDate(new Date(checkinAt)) === workDate
      && businessDate(new Date(checkoutAt)) === workDate
      && VALID_ATTENDANCE_STATUSES.has(finalRow?.status)
      && checkoutResult.time === toBusinessTime(new Date(checkoutAt))
      && checkoutResult.attendanceId === finalRow.legacy_id
      && checkoutResult.status === finalRow.status
      && Number(checkoutResult.earlyMin) === Number(finalRow.early_minutes));
  assertCheck(checks, 'checkout_kept_precise_gps_null',
    finalRow?.checkin_lat === null
      && finalRow?.checkin_lng === null
      && finalRow?.checkout_lat === null
      && finalRow?.checkout_lng === null);
  assertCheck(checks, 'checkin_and_checkout_each_have_one_event_and_audit',
    countFor(afterCheckout.events, 'event_type', 'checkin') === 1
      && countFor(afterCheckout.events, 'event_type', 'checkout') === 1
      && totalCount(afterCheckout.events) === 2
      && countFor(afterCheckout.audits, 'action', 'CHECK_IN') === 1
      && countFor(afterCheckout.audits, 'action', 'CHECK_OUT') === 1
      && totalCount(afterCheckout.audits) === 2);

  const afterCheckoutSignature = stateSignature(afterCheckout);
  const duplicateCheckout = await call('checkOut', coordinates, true);
  assertCheck(checks, 'repeated_checkout_returns_safe_conflict',
    duplicateCheckout.status === 409 && duplicateCheckout.payload?.ok === false);
  const afterDuplicateCheckout = await read();
  assertCheck(checks, 'repeated_checkout_does_not_duplicate_record_event_or_audit',
    stateSignature(afterDuplicateCheckout) === afterCheckoutSignature);

  return checks;
}
