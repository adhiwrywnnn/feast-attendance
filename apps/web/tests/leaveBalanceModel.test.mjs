import test from 'node:test';
import assert from 'node:assert/strict';

import { currentBusinessLeaveYear, toLeaveBalanceView } from '../src/features/requests/leaveBalanceModel.ts';

test('leave balance adapter normalizes the legacy fields and keeps remaining days', () => {
  assert.deepEqual(toLeaveBalanceView({
    employeeId: 'EMP-SYN-1', employeeName: 'Synthetic Employee', department: 'Synthetic Kitchen',
    year: '2026', quota: '12', used: '4', adjusted: '1', remaining: '9',
  }), {
    employeeId: 'EMP-SYN-1', employeeName: 'Synthetic Employee', department: 'Synthetic Kitchen',
    year: 2026, quota: 12, used: 4, adjusted: 1, remaining: 9,
  });
});

test('leave balance adapter treats missing numeric fields as zero', () => {
  assert.deepEqual(toLeaveBalanceView({ employeeId: 'EMP-SYN-2' }), {
    employeeId: 'EMP-SYN-2', employeeName: '', department: '',
    year: 0, quota: 0, used: 0, adjusted: 0, remaining: 0,
  });
});

test('leave balance year follows Asia/Makassar across the UTC year boundary', () => {
  assert.equal(currentBusinessLeaveYear(new Date('2026-12-31T16:30:00.000Z')), 2027);
});
