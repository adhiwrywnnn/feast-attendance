import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const [requestSource, validateSource] = await Promise.all([
  readFile(new URL('../RequestService.gs', import.meta.url), 'utf8'),
  readFile(new URL('../Validate.gs', import.meta.url), 'utf8'),
]);

function loadCreateContext(notifyManagersOverride) {
  const calls = { requests: [], adminPushes: [], audits: [] };
  const notifyManagers = notifyManagersOverride || ((...args) => calls.adminPushes.push(args));
  const context = {
    SHEET: { REQUESTS: 'Requests', USERS: 'Users' },
    SHEET_HEADERS: { Requests: ['RequestID', 'EmployeeID', 'Type', 'Status'] },
    requireSession: () => ({ employeeId: 'EMP-1', fullName: 'Staff Example' }),
    withScriptLock_: callback => callback(),
    ensureHeaders_: () => {},
    appendRow: (sheet, request) => {
      assert.equal(sheet, 'Requests');
      calls.requests.push({ ...request });
      return request;
    },
    genId: prefix => `${prefix}-1`,
    nowIso: () => '2026-11-23T12:00:00.000Z',
    cachedGetAll_: () => [],
    fmtDateOnly: value => String(value || '').slice(0, 10),
    fmtTimeHHmm_: value => String(value || '').slice(0, 5),
    requestTypeLabel_: type => type,
    logAudit_: (...args) => calls.audits.push(args),
    notifyManagers_: notifyManagers,
  };
  vm.runInNewContext(validateSource, context, { filename: 'Validate.gs' });
  vm.runInNewContext(requestSource, context, { filename: 'RequestService.gs' });
  return { context, calls };
}

test('a new pending request sends one push to request approvers', () => {
  const { context, calls } = loadCreateContext();

  const request = context.createRequest('token', {
    type: 'PH',
    dateStart: '2026-11-23',
    dateEnd: '2026-11-23',
    reason: 'Family event.',
  });

  assert.equal(request.Status, 'Pending');
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.adminPushes.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.adminPushes[0])), [
    'Pengajuan Baru',
    'Ada pengajuan PH baru yang menunggu persetujuan.',
    'requests',
    { tag: 'req-new-REQ-1' },
  ]);
});

test('a push exception does not make a saved request submission fail', () => {
  const { context, calls } = loadCreateContext(() => { throw new Error('push unavailable'); });

  const request = context.createRequest('token', {
    type: 'PH',
    dateStart: '2026-11-23',
    dateEnd: '2026-11-23',
    reason: 'Family event.',
  });

  assert.equal(request.RequestID, 'REQ-1');
  assert.equal(calls.requests.length, 1);
});

function loadApprovalContext() {
  const request = {
    RequestID: 'REQ-2',
    EmployeeID: 'EMP-2',
    Type: 'PH',
    DateStart: '2026-11-23',
    Status: 'Pending',
    Notes: '',
  };
  const calls = { employeePushes: [], audits: [] };
  const context = {
    SHEET: { REQUESTS: 'Requests', USERS: 'Users' },
    SHEET_HEADERS: { Requests: ['RequestID', 'EmployeeID', 'Type', 'Status'] },
    requireRole: () => ({ fullName: 'Manager Example', username: 'manager.test' }),
    withScriptLock_: callback => callback(),
    ensureHeaders_: () => {},
    findOneByField: (sheet, field, value) => {
      if (sheet === 'Requests' && field === 'RequestID' && value === request.RequestID) return request;
      return null;
    },
    updateRowByField: (sheet, field, value, patch) => {
      Object.assign(request, patch);
      return true;
    },
    nowIso: () => '2026-11-23T12:00:00.000Z',
    requestTypeLabel_: type => type,
    notifyEmployees_: (...args) => calls.employeePushes.push(args),
    logAudit_: (...args) => calls.audits.push(args),
  };
  vm.runInNewContext(validateSource, context, { filename: 'Validate.gs' });
  vm.runInNewContext(requestSource, context, { filename: 'RequestService.gs' });
  return { context, request, calls };
}

test('approval notifies the requester once and remains idempotent', () => {
  const { context, request, calls } = loadApprovalContext();

  context.approveRequest('token', 'REQ-2');
  context.approveRequest('token', 'REQ-2');

  assert.equal(request.Status, 'Approved');
  assert.equal(calls.employeePushes.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.employeePushes[0])), [
    ['EMP-2'],
    'Request Disetujui',
    'Pengajuan PH Anda disetujui.',
    'requests',
    { tag: 'req-REQ-2' },
  ]);
});
