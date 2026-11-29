import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditLogService, toAuditLogView } from '../src/services/auditService.ts';

test('audit adapter exposes the legacy display fields only', () => {
  assert.deepEqual(toAuditLogView({
    LogID: 'LOG-SYN-1', Timestamp: '2026-10-23T03:00:00.000Z', Actor: 'Synthetic Admin',
    Role: 'Administrator', Action: 'CHECK_IN', Target: 'Synthetic target', Metadata: 'hidden',
  }), {
    id: 'LOG-SYN-1', timestamp: '2026-10-23T03:00:00.000Z', actor: 'Synthetic Admin',
    role: 'Administrator', action: 'CHECK_IN', target: 'Synthetic target',
  });
});

test('audit service preserves the legacy listAuditLog RPC name', async () => {
  const calls = [];
  const rpc = { call: async (fn, args) => { calls.push({ fn, args }); return []; } };
  await createAuditLogService(rpc).list();
  assert.deepEqual(calls, [{ fn: 'listAuditLog', args: undefined }]);
});
