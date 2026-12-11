import test from 'node:test';
import assert from 'node:assert/strict';

import { createAnalyticsService } from '../src/services/analyticsService.ts';

test('analytics service preserves attendanceAnalytics name and calendar period argument', async () => {
  const calls = [];
  const rpc = { call: async (fn, args) => { calls.push({ fn, args }); return { weekly: [] }; } };
  const service = createAnalyticsService(rpc);

  await service.get('2026-10');

  assert.deepEqual(calls, [{ fn: 'attendanceAnalytics', args: ['2026-10'] }]);
});
