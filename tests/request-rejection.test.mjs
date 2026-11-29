import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const [requestSource, validateSource, requestUiSource] = await Promise.all([
  readFile(new URL('../RequestService.gs', import.meta.url), 'utf8'),
  readFile(new URL('../Validate.gs', import.meta.url), 'utf8'),
  readFile(new URL('../js-pages-b.html', import.meta.url), 'utf8'),
]);

function createContext() {
  const request = {
    RequestID: 'REQ-1', EmployeeID: 'EMP-1', Type: 'Leave', Status: 'Pending',
    Notes: '[Effect] legacy operational note', RejectionReason: '',
  };
  const calls = { headers: 0, updates: [], notifications: 0, audits: 0 };
  const context = {
    SHEET: { REQUESTS: 'Requests' },
    SHEET_HEADERS: { Requests: ['RequestID', 'Notes', 'RejectionReason'] },
    requireRole: () => ({ fullName: 'Manager Example' }),
    withScriptLock_: callback => callback(),
    ensureHeaders_: (sheet, headers) => {
      assert.equal(sheet, 'Requests');
      assert.ok(headers.includes('RejectionReason'));
      calls.headers++;
    },
    findOneByField: (sheet, field, value) => sheet === 'Requests' && field === 'RequestID' && value === request.RequestID ? { ...request } : null,
    updateRowByField: (sheet, field, value, patch) => {
      calls.updates.push({ ...patch });
      Object.assign(request, patch);
      return true;
    },
    nowIso: () => '2026-11-12T12:00:00.000Z',
    notifyEmployees_: () => { calls.notifications++; },
    requestTypeLabel_: type => type,
    logAudit_: () => { calls.audits++; },
  };
  vm.runInNewContext(validateSource, context, { filename: 'Validate.gs' });
  vm.runInNewContext(requestSource, context, { filename: 'RequestService.gs' });
  return { context, request, calls };
}

test('request rejection requires a reason before touching Sheets', () => {
  const { context, calls } = createContext();

  assert.throws(() => context.rejectRequest('token', 'REQ-1', '   '), /Alasan penolakan wajib diisi/);
  assert.equal(calls.headers, 0);
  assert.equal(calls.updates.length, 0);
});

test('request rejection stores a separate reason and preserves Notes', () => {
  const { context, request, calls } = createContext();

  assert.deepEqual(JSON.parse(JSON.stringify(context.rejectRequest('token', 'REQ-1', '  Jadwal belum tersedia.  '))), { ok: true });
  assert.equal(calls.headers, 1);
  assert.deepEqual(calls.updates[0], {
    Status: 'Rejected',
    ApprovedBy: 'Manager Example',
    ApprovedAt: '2026-11-12T12:00:00.000Z',
    RejectionReason: 'Jadwal belum tersedia.',
  });
  assert.equal(request.Notes, '[Effect] legacy operational note');
  assert.equal(request.RejectionReason, 'Jadwal belum tersedia.');
  assert.equal(calls.notifications, 1);
  assert.equal(calls.audits, 1);

  context.rejectRequest('token', 'REQ-1', 'Reason should not replace the original.');
  assert.equal(calls.updates.length, 1);
  assert.equal(request.RejectionReason, 'Jadwal belum tersedia.');
  assert.equal(calls.notifications, 1);
});

test('request rejection enforces the Sheets reason limit', () => {
  const { context, calls } = createContext();

  assert.throws(() => context.rejectRequest('token', 'REQ-1', 'x'.repeat(501)), /Alasan penolakan maksimal 500 karakter/);
  assert.equal(calls.headers, 0);
  assert.equal(calls.updates.length, 0);
});

test('rejection UI opens the required reason form and sends its value', () => {
  const handlerStart = requestUiSource.indexOf("$$('[data-reject]', tableEl)");
  const inputStart = requestUiSource.indexOf("const reasonInput = $('#request-rejection-reason')", handlerStart);
  assert.notEqual(handlerStart, -1);
  assert.notEqual(inputStart, -1);

  const handler = requestUiSource.slice(handlerStart, inputStart);
  assert.match(handler, /Modal\.open\(\{/);
  assert.match(handler, /id="request-rejection-reason"[^>]*maxlength="500"/);
  assert.match(handler, /if \(!rejectionReason\)/);
  assert.match(handler, /RequestService\.reject\(request\.id, rejectionReason\)/);
});
