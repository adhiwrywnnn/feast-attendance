import test from 'node:test';
import assert from 'node:assert/strict';

import { createPayrollReadService } from '../src/services/payrollService.ts';

test('payroll read service calls only the legacy history and self-payslip RPCs', async () => {
  const calls = [];
  const rpc = { call: async (fn, args) => { calls.push({ fn, args }); return []; } };
  const service = createPayrollReadService(rpc);

  await service.history();
  await service.myPayslips();

  assert.deepEqual(calls, [
    { fn: 'listPayrollHistory', args: undefined },
    { fn: 'myPayslips', args: undefined },
  ]);
});
