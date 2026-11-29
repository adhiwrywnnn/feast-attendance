import test from 'node:test';
import assert from 'node:assert/strict';

import { createRosterService } from '../src/services/rosterService.ts';

test('roster service preserves the legacy read, shift-list, and single-cell mutation RPC arguments', async () => {
  const calls = [];
  const rpc = { call: async (fn, args) => { calls.push({ fn, args }); return {}; } };
  const service = createRosterService(rpc);

  await service.get(9, 2026);
  await service.shifts();
  await service.setShift('EMP-1', '2026-10-23', 'AM');

  assert.deepEqual(calls, [
    { fn: 'getRoster', args: [9, 2026] },
    { fn: 'listShifts', args: undefined },
    { fn: 'setShift', args: ['EMP-1', '2026-10-23', 'AM'] },
  ]);
});
