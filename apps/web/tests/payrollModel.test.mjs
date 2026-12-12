import test from 'node:test';
import assert from 'node:assert/strict';

import { formatPayrollCurrency, toPayrollHistoryView, toPayslipView } from '../src/features/payroll/payrollModel.ts';

test('payroll history adapts the legacy row shape without losing zero values', () => {
  assert.deepEqual(toPayrollHistoryView({
    PayrollID: 'PR-SYN-1', Period: '2026-09', ImportedBy: 'Synthetic Payroll',
    ImportedAt: '2026-09-30T02:00:00.000Z', EmployeeCount: 0, TotalAmount: 0, Status: 'Draft',
  }), {
    id: 'PR-SYN-1', period: '2026-09', importedBy: 'Synthetic Payroll',
    importedAt: '2026-09-30T02:00:00.000Z', employees: 0, totalAmount: 0, status: 'Draft',
  });
});

test('payslip adaptation keeps decimal cents and the draft state', () => {
  assert.deepEqual(toPayslipView({
    PayslipID: 'PS-SYN-1', Period: '2026-09', Gross: 7000000,
    Deductions: 100000.5, Net: 6899999.5, Status: 'Draft',
  }), {
    id: 'PS-SYN-1', period: '2026-09', gross: 7000000,
    deductions: 100000.5, net: 6899999.5, status: 'Pending',
  });
});

test('currency matches the legacy Indonesian rupiah display', () => {
  assert.equal(formatPayrollCurrency(10921499.5), 'Rp 10.921.499,5');
  assert.equal(formatPayrollCurrency(null), 'Rp 0');
});
