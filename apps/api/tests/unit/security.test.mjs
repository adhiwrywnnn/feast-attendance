/**
 * Security tests for the Worker scaffold.
 *
 * These cover the invariants that must hold before any business module is
 * added: the logger cannot be made to emit PII, the compatibility envelope
 * is preserved, RBAC matches the legacy matrix, and an undecided retention
 * policy cannot cause a deletion.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createLogger, isLoggableField, classifyError } from '../../src/platform/logger.mjs';
import { rpcOk, rpcFail, ensureRequestId, json } from '../../src/platform/http.mjs';
import {
  hasPermission, permissionsFor, requirePermission, requireRole, canAccessEmployee, isRole,
} from '../../src/policies/rbac.mjs';
import {
  loadDecisions, decisionFor, isDecided, selectExpiredForCleanup, RETENTION_CLASSES,
} from '../../src/policies/retention.mjs';
import {
  isKnownRpcFunction, isWorkerAuthFunction, parseRpcRequest, isSessionExpiredMessage,
} from '../../src/contracts/rpc-compat.mjs';
import { LEGACY_RPC_FUNCTIONS, ROLE_PERMISSIONS, SESSION_EXPIRED_MARKERS } from '../../src/shared/legacy-constants.mjs';
import { isOvernightShift, businessDaysInclusive, addBusinessDays } from '../../src/platform/clock.mjs';
import { authorizationError } from '../../src/modules/auth/guards.mjs';

// --- logging -----------------------------------------------------------

test('the logger drops every field that could carry PII or a secret', () => {
  const forbidden = [
    'password', 'password_hash', 'secret', 'edge_auth_secret', 'token',
    'session_token', 'salt', 'hash', 'credential',
    'lat', 'lng', 'checkin_lat', 'checkout_lng', 'gps', 'latitude',
    'data_uri', 'dataUri', 'base64', 'blob', 'attachment',
    'medical', 'sicknote', 'salary', 'gross', 'deduction', 'net_amount',
    'payslip', 'bank_transfer', 'phone', 'email', 'full_name', 'fullName',
    'username', 'employee_name', 'address', 'endpoint', 'p256dh', 'auth_key',
  ];
  for (const field of forbidden) {
    assert.equal(isLoggableField(field), false, `${field} must not be loggable`);
  }
});

test('the logger emits only allowlisted fields', () => {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(JSON.parse(line));
  try {
    const log = createLogger({ LOG_LEVEL: 'debug' }, { request_id: 'abc123' });
    log.info('test', {
      fn: 'checkIn',
      route: '/api/rpc',
      status: 200,
      duration_ms: 12,
      password: 'hunter2',
      checkin_lat: -8.81,
      salary_cents: 100,
    });
  } finally {
    console.log = original;
  }
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), [
    'duration_ms', 'fn', 'level', 'msg', 'request_id', 'route', 'status',
  ]);
});

test('log fields are truncated rather than emitted whole', () => {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(JSON.parse(line));
  try {
    createLogger({ LOG_LEVEL: 'debug' }).info('x', { fn: 'a'.repeat(500) });
  } finally {
    console.log = original;
  }
  assert.ok(lines[0].fn.length <= 67, 'fn is truncated to its allowlisted width');
});

test('classifyError never returns the message', () => {
  assert.equal(classifyError(new TypeError('secret value here')), 'type_error');
  assert.equal(classifyError(new Error('boom')), 'error');
  assert.equal(classifyError(null), 'unknown');
});

// --- compatibility contract --------------------------------------------

test('the RPC whitelist matches the legacy surface exactly', () => {
  assert.equal(LEGACY_RPC_FUNCTIONS.length, 88);
  assert.ok(LEGACY_RPC_FUNCTIONS.every((fn) => isKnownRpcFunction(fn)));
  for (const unknown of ['setupSpreadsheet', 'setupPushTriggers', 'warmSharedCaches', 'getEmployee']) {
    assert.equal(isKnownRpcFunction(unknown), false, `${unknown} must not be routable`);
  }
});

test('the auth compatibility adapter handles only the reviewed auth RPCs', () => {
  for (const fn of ['login', 'logout', 'changePassword', 'changeUsername', 'resetPassword']) {
    assert.equal(isWorkerAuthFunction(fn), true);
  }
  for (const fn of ['getDashboardData', 'loginWithDashboard', 'edgeLogin', 'checkIn']) {
    assert.equal(isWorkerAuthFunction(fn), false);
  }
});

test('the rpc envelope shape is preserved', async () => {
  const ok = await rpcOk({ a: 1 }).json();
  assert.deepEqual(ok, { ok: true, result: { a: 1 } });

  const fail = await rpcFail('boom', { status: 400 }).json();
  assert.deepEqual(fail, { ok: false, error: 'boom' });

  assert.equal(rpcFail('x').status, 200, 'the legacy path returns 200 with ok:false');
});

test('every response is no-store and sniff-proof', async () => {
  const response = json({});
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
});

test('a valid rpc request parses and an unknown function is refused', async () => {
  const ok = parseRpcRequest({ fn: 'checkIn', args: ['tok'] }, 1000);
  assert.equal(ok.fn, 'checkIn');
  assert.deepEqual(ok.args, ['tok']);
  assert.equal(ok.error, undefined);

  // setupSpreadsheet clears every sheet. It is reachable through
  // google.script.run in the legacy deployment, and it must not be
  // reachable through the RPC surface.
  const unknown = parseRpcRequest({ fn: 'setupSpreadsheet', args: [] }, 1000);
  assert.equal(unknown.fn, undefined);
  assert.equal(unknown.error.status, 404);
  assert.match((await unknown.error.json()).error, /Endpoint tidak dikenal/);

  const noName = parseRpcRequest({ args: [] }, 1000);
  assert.equal(noName.error.status, 400);
});

test('an oversized body is refused with the legacy status', () => {
  const big = { fn: 'checkIn', args: ['x'.repeat(200)] };
  const result = parseRpcRequest(big, 10);
  assert.ok(result.error);
});

test('a session error keeps a string the frontend still recognises', () => {
  assert.ok(isSessionExpiredMessage(SESSION_EXPIRED_MARKERS[0]));
  assert.ok(isSessionExpiredMessage(`Something else: ${SESSION_EXPIRED_MARKERS[1]}`));
  assert.equal(isSessionExpiredMessage('gagal'), false);
});

test('a caller supplied request id is only accepted in a safe shape', () => {
  const good = new Request('https://example.test/api/health', {
    headers: { 'x-request-id': 'abc-123_456' },
  });
  assert.equal(ensureRequestId(good), 'abc-123_456');

  const injected = new Request('https://example.test/api/health', {
    headers: { 'x-request-id': 'a'.repeat(200) },
  });
  const generated = ensureRequestId(injected);
  assert.notEqual(generated, 'a'.repeat(200));
  assert.match(generated, /^[0-9a-f]{32}$/);

  assert.match(ensureRequestId(new Request('https://example.test/')), /^[0-9a-f]{32}$/);
});

// --- RBAC --------------------------------------------------------------

test('the permission matrix matches Config.gs', () => {
  for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
    assert.deepEqual(permissionsFor(role), permissions);
    assert.ok(permissions.includes('dashboard'));
  }
  assert.equal(hasPermission('Administrator', 'audit-log'), true);
  assert.equal(hasPermission('Manager', 'audit-log'), false);
  assert.equal(hasPermission('Payroll', 'approvals'), false);
  assert.equal(hasPermission('Employee', 'administration'), false);
  assert.equal(hasPermission('Employee', 'payroll'), true);
  assert.equal(hasPermission('Nobody', 'dashboard'), false);
});

test('an unknown role gets no permissions at all', () => {
  assert.deepEqual(permissionsFor('root'), []);
  assert.equal(isRole('root'), false);
});

test('guards return a message the frontend can display', () => {
  assert.equal(requireRole({ role: 'Administrator' }, ['Administrator']), null);
  assert.ok(requireRole({ role: 'Employee' }, ['Administrator']));
  assert.ok(requireRole(null, ['Administrator']));
  assert.equal(requirePermission({ role: 'Manager' }, 'approvals'), null);
  assert.ok(requirePermission({ role: 'Payroll' }, 'approvals'));
  assert.ok(requirePermission(undefined, 'dashboard'));
});

test('an employee can only reach their own records', () => {
  const employee = { role: 'Employee', employeeId: 'emp_1' };
  assert.equal(canAccessEmployee(employee, 'emp_1'), true);
  assert.equal(canAccessEmployee(employee, 'emp_2'), false);
  assert.equal(canAccessEmployee(employee, null), false);

  for (const role of ['Administrator', 'Manager', 'Payroll']) {
    assert.equal(canAccessEmployee({ role, employeeId: null }, 'emp_2'), true);
  }
  assert.equal(canAccessEmployee(null, 'emp_1'), false);
});

test('central authorization guard preserves role, permission, and ownership boundaries', () => {
  assert.equal(authorizationError({ role: 'Administrator' }, { permission: 'administration' }), null);
  assert.match(authorizationError({ role: 'Employee' }, { permission: 'administration' }), /izin/);
  assert.equal(
    authorizationError({ role: 'Employee', employeeId: 'emp_1' }, { targetEmployeeId: 'emp_1' }),
    null,
  );
  assert.match(
    authorizationError({ role: 'Employee', employeeId: 'emp_1' }, { targetEmployeeId: 'emp_2' }),
    /izin/,
  );
});

// --- retention ---------------------------------------------------------

test('approved retention decisions are explicit and undecided classes stay blocked', () => {
  const decisions = loadDecisions({});
  assert.equal(decisionFor(decisions, 'attendance_checkin').days, 30);
  assert.equal(isDecided(decisionFor(decisions, 'attendance_checkin')), true);
  assert.equal(decisionFor(decisions, 'medical').mode, 'approved_at');
  for (const purpose of RETENTION_CLASSES.filter((value) => !['attendance_checkin', 'attendance_checkout', 'medical'].includes(value))) {
    assert.equal(isDecided(decisionFor(decisions, purpose)), false, `${purpose} must remain undecided`);
  }
});

test('approved selfie and medical expiries are eligible while undecided classes are skipped', () => {
  const decisions = loadDecisions({});
  const files = [
    { id: 'f1', purpose: 'attendance_checkin', expires_at: '2020-01-01T00:00:00.000Z' },
    { id: 'f2', purpose: 'medical', expires_at: '2020-01-01T00:00:00.000Z' },
    { id: 'f3', purpose: 'profile', expires_at: '2020-01-01T00:00:00.000Z' },
  ];
  const { eligible, skipped } = selectExpiredForCleanup(decisions, files, new Date('2026-10-07T00:00:00Z'));
  assert.deepEqual(eligible.map((file) => file.id), ['f1', 'f2']);
  assert.deepEqual(skipped, [{ id: 'f3', purpose: 'profile', reason: 'retention_undecided' }]);
});

test('legal hold always wins over an otherwise expired retention decision', () => {
  const decisions = loadDecisions();
  const now = new Date('2026-10-07T00:00:00Z');
  const { eligible, skipped } = selectExpiredForCleanup(decisions, [
    { id: 'held', purpose: 'attendance_checkin', expires_at: '2020-01-01T00:00:00.000Z', legal_hold_active: true },
    { id: 'fresh', purpose: 'attendance_checkin', expires_at: '2026-12-01T00:00:00.000Z' },
    { id: 'undated', purpose: 'attendance_checkin', expires_at: null },
  ], now);

  assert.deepEqual(eligible, []);
  assert.deepEqual(skipped, [{ id: 'held', purpose: 'attendance_checkin', reason: 'legal_hold' }]);
});

// --- business clock ----------------------------------------------------

test('overnight shifts are derived from the times, not a code list', () => {
  assert.equal(isOvernightShift('21:00', '05:00'), true);
  assert.equal(isOvernightShift('08:00', '16:00'), false);
  assert.equal(isOvernightShift('22:00', '22:00'), true, 'equal times wrap to next day');
  assert.equal(isOvernightShift(null, '05:00'), false);
  assert.equal(isOvernightShift('AL', null), false);
});

test('leave day counting is inclusive and safe', () => {
  assert.equal(businessDaysInclusive('2026-10-01', '2026-10-01'), 1);
  assert.equal(businessDaysInclusive('2026-10-01', '2026-10-03'), 3);
  assert.equal(businessDaysInclusive('2026-10-03', '2026-10-01'), 0, 'reversed range is zero, not negative');
  assert.equal(businessDaysInclusive('bad', '2026-10-01'), 0);
  assert.equal(addBusinessDays('2026-10-31', 1), '2026-11-01');
});
