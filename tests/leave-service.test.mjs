import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../LeaveService.gs', import.meta.url), 'utf8');

test('getLeaveBalances returns default balances without writes and batch-reads source rows', () => {
  const tables = {
    Employees: [
      { EmployeeID: 'EMP-1', FullName: 'Synthetic One', Department: 'Kitchen' },
      { EmployeeID: 'EMP-2', FullName: 'Synthetic Two', Department: 'Office' },
    ],
    LeaveBalance: [],
    Settings: [{ Key: 'leave_default_quota', Value: '14' }],
  };
  const calls = { reads: {}, writes: 0, initializers: 0 };
  const session = { role: 'Administrator' };
  const context = {
    CONFIG: { DEFAULT_LEAVE_QUOTA: 18 },
    SHEET: { EMPLOYEES: 'Employees', LEAVE_BALANCE: 'LeaveBalance', SETTINGS: 'Settings' },
    Utilities: { formatDate: () => '2026' },
    Session: { getScriptTimeZone: () => 'Asia/Makassar' },
    requireSession: () => session,
    requireRole: () => ({ role: 'Administrator' }),
    perfStampAuth_: () => {},
    perfStampSheets_: () => {},
    perfStampCompute_: () => {},
    getAll(name) {
      calls.reads[name] = (calls.reads[name] || 0) + 1;
      return tables[name].map((row) => ({ ...row }));
    },
    findOneByField(name, field, value) {
      calls.reads[name] = (calls.reads[name] || 0) + 1;
      return tables[name].find((row) => String(row[field]) === String(value)) || null;
    },
    ensureHeaders_() { calls.initializers++; },
    appendRow(name, row) {
      calls.writes++;
      tables[name].push(row);
      return row;
    },
    updateRowByField() { calls.writes++; },
  };
  vm.runInNewContext(source, context, { filename: 'LeaveService.gs' });

  const result = JSON.parse(JSON.stringify(context.getLeaveBalances('test-token')));

  assert.deepEqual(result, [
    { employeeId: 'EMP-1', employeeName: 'Synthetic One', department: 'Kitchen', year: 2026, quota: 14, used: 0, adjusted: 0, remaining: 14 },
    { employeeId: 'EMP-2', employeeName: 'Synthetic Two', department: 'Office', year: 2026, quota: 14, used: 0, adjusted: 0, remaining: 14 },
  ]);
  assert.deepEqual(calls.reads, { Employees: 1, LeaveBalance: 1, Settings: 1 });
  assert.equal(calls.writes, 0);
  assert.equal(calls.initializers, 0);

  session.role = 'Employee';
  session.employeeId = 'EMP-2';
  session.fullName = 'Synthetic Two';
  session.department = 'Office';
  const ownBalance = JSON.parse(JSON.stringify(context.getLeaveBalances('test-token')));

  assert.deepEqual(ownBalance, [result[1]]);
  assert.deepEqual(calls.reads, { Employees: 1, LeaveBalance: 2, Settings: 2 });
  assert.equal(tables.LeaveBalance.length, 0);
  assert.equal(calls.writes, 0);
  assert.equal(calls.initializers, 0);
});
