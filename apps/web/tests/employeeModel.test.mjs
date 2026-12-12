import test from 'node:test';
import assert from 'node:assert/strict';

import { employeeTodayLabel, filterEmployees, toEmployeeView } from '../src/features/employees/employeeModel.ts';

test('employee adapter preserves the directory fields and active status', () => {
  assert.deepEqual(toEmployeeView({
    EmployeeID: 'EMP-1', EmployeeNumber: 'FU-1001', FullName: 'Dewi Lestari', Nickname: 'Dewi',
    Department: 'Service', Position: 'Captain', HireDate: '2024-02-01', Phone: '0812',
    Email: 'dewi@example.test', Active: false,
  }), {
    id: 'EMP-1', employeeNumber: 'FU-1001', fullName: 'Dewi Lestari', nickname: 'Dewi',
    department: 'Service', position: 'Captain', hireDate: '2024-02-01', phone: '0812',
    email: 'dewi@example.test', active: false,
  });
});

test('today shift label distinguishes inactive, unassigned, off-day, and working employees', () => {
  assert.equal(employeeTodayLabel(false, 'AM'), '—');
  assert.equal(employeeTodayLabel(true, ''), 'Tidak Terjadwal');
  assert.equal(employeeTodayLabel(true, 'off'), 'Libur');
  assert.equal(employeeTodayLabel(true, 'AM'), 'Kerja · AM');
});

test('employee search matches name, number, department, and position while filtering department', () => {
  const rows = [
    toEmployeeView({ EmployeeID: 'EMP-1', EmployeeNumber: 'FU-1001', FullName: 'Dewi Lestari', Department: 'Service', Position: 'Captain' }),
    toEmployeeView({ EmployeeID: 'EMP-2', EmployeeNumber: 'FU-1002', FullName: 'Bima Putra', Department: 'Kitchen', Position: 'Chef' }),
  ];

  assert.deepEqual(filterEmployees(rows, 'chef', ''), [rows[1]]);
  assert.deepEqual(filterEmployees(rows, 'fu-1001', 'Service'), [rows[0]]);
  assert.deepEqual(filterEmployees(rows, '', 'Bar'), []);
});
