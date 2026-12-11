import test from 'node:test';
import assert from 'node:assert/strict';

import { createEmployeeDirectoryService } from '../src/services/employeeService.ts';

test('employee directory service preserves legacy list and today-roster RPC names', async () => {
  const calls = [];
  const rpc = { call: async (fn, args) => { calls.push({ fn, args }); return []; } };
  const service = createEmployeeDirectoryService(rpc);

  await service.list();
  await service.todayMap();

  assert.deepEqual(calls, [
    { fn: 'listEmployees', args: undefined },
    { fn: 'getTodayRosterMap', args: undefined },
  ]);
});
