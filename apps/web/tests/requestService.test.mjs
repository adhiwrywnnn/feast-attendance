import test from 'node:test';
import assert from 'node:assert/strict';

import { createRequestHistoryService } from '../src/services/requestService.ts';

test('request history service preserves legacy list, pending approval, and employee RPCs', async () => {
  const calls = [];
  const rpc = { call: async (fn, args) => { calls.push({ fn, args }); return []; } };
  const service = createRequestHistoryService(rpc);

  await service.list();
  await service.pendingApprovals();
  await service.balances();
  await service.employees();

  assert.deepEqual(calls, [
    { fn: 'listRequests', args: undefined },
    { fn: 'pendingApprovals', args: undefined },
    { fn: 'getLeaveBalances', args: undefined },
    { fn: 'listEmployees', args: undefined },
  ]);
});
