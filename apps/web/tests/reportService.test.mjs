import test from 'node:test';
import assert from 'node:assert/strict';

import { createReportsService } from '../src/services/reportService.ts';

test('report service maps implemented report types to the legacy reportData contract', async () => {
  const calls = [];
  const rpc = { call: async (fn, args) => { calls.push({ fn, args }); return { rows: [] }; } };
  const service = createReportsService(rpc);

  await service.attendance('2026-10');
  await service.leave('2026-10');
  await service.overtime('2026-10');
  await service.payroll('2026-10');
  await service.employeeSummary('2026-10');
  await service.late('2026-10');

  assert.deepEqual(calls, [
    { fn: 'reportData', args: ['attendance', '2026-10'] },
    { fn: 'reportData', args: ['leave', '2026-10'] },
    { fn: 'reportData', args: ['overtime', '2026-10'] },
    { fn: 'reportData', args: ['payroll', '2026-10'] },
    { fn: 'reportData', args: ['employee-summary', '2026-10'] },
    { fn: 'reportData', args: ['late-report', '2026-10'] },
  ]);
});
