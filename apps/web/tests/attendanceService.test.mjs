import test from 'node:test';
import assert from 'node:assert/strict';

import { createAttendanceService } from '../src/services/attendanceService.ts';

test('attendance service preserves the legacy location, history, check-in, and check-out RPC payloads', async () => {
  const calls = [];
  const rpc = {
    call: async (fn, args) => {
      calls.push({ fn, args });
      return fn === 'getLocationConfig' ? { officeLat: -8.83, officeLng: 115.08, radiusM: 120 } : { ok: true };
    },
  };
  const service = createAttendanceService(rpc);

  assert.deepEqual(await service.locationConfig(), { officeLat: -8.83, officeLng: 115.08, radiusM: 120 });
  await service.myHistory();
  await service.teamHistory();
  await service.checkIn(-8.83, 115.08, 'catatan');
  await service.checkOut(-8.83, 115.08, 'data:image/jpeg;base64,AA', 'pulang');

  assert.deepEqual(calls, [
    { fn: 'getLocationConfig', args: undefined },
    { fn: 'myAttendanceHistory', args: undefined },
    { fn: 'teamAttendanceHistory', args: undefined },
    { fn: 'checkIn', args: [-8.83, 115.08, '', 'catatan'] },
    { fn: 'checkOut', args: [-8.83, 115.08, 'data:image/jpeg;base64,AA', 'pulang'] },
  ]);
});
