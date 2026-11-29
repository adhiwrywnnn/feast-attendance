import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../RosterService.gs', import.meta.url), 'utf8');

test('Employee getRoster reads the same period row and days without loading or writing the wide grid', () => {
  const periodDates = Array.from({ length: 31 }, (_, i) => {
    const date = new Date(2026, 2, 26 + i);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  });
  const extraDates = Array.from({ length: 96 }, (_, i) => {
    const date = new Date(2026, 3, 26 + i);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  });
  const width = 2 + periodDates.length + extraDates.length;
  const employeeDays = periodDates.map((_, i) => i === 2 ? new Date(2026, 2, 28) : ({ 0: 'M1', 1: 'OFF', 10: 'MD', 30: 'E2' })[i] || '');
  const grid = [
    ['NAME', 'EMP ID', ...periodDates, ...extraDates],
    ['', '', ...Array(width - 2).fill('')],
    ['Synthetic One', 'EMP-1', ...Array(width - 2).fill('other')],
    ['Synthetic Two', 'EMP-2', ...employeeDays, ...Array(extraDates.length).fill('unrequested')],
    ['Synthetic Three', 'EMP-3', ...Array(width - 2).fill('other')],
  ];
  const reads = [];
  let writes = 0;
  const rosterSheet = {
    getLastRow: () => grid.length,
    getLastColumn: () => width,
    getRange(row, col, numRows = 1, numCols = 1) {
      reads.push({ row, col, numRows, numCols });
      return {
        getValues() {
          return grid.slice(row - 1, row - 1 + numRows)
            .map((values) => values.slice(col - 1, col - 1 + numCols));
        },
        setValue() { writes++; },
        setValues() { writes++; },
        setNumberFormat() { writes++; return this; },
      };
    },
    deleteColumns() { writes++; },
    appendRow() { writes++; },
  };
  const session = { role: 'Employee', employeeId: 'EMP-2' };
  const context = {
    SHEET: { ROSTER: 'Roster', EMPLOYEES: 'Employees' },
    requirePermission: () => session,
    perfStampAuth_: () => {},
    perfStampSheets_: () => {},
    perfStampCompute_: () => {},
    sheet_: (name) => {
      assert.equal(name, 'Roster');
      return rosterSheet;
    },
    cachedGetAll_: (name) => {
      assert.equal(name, 'Employees');
      return [
        { EmployeeID: 'EMP-1', EmployeeNumber: '101', FullName: 'Synthetic One', Active: true },
        { EmployeeID: 'EMP-2', EmployeeNumber: '102', FullName: 'Synthetic Two', Nickname: 'Bee', Department: 'Office', Position: 'Cashier', HireDate: '2020-01-01', Phone: '555-0102', Email: 'two@example.test', Active: true },
        { EmployeeID: 'EMP-3', EmployeeNumber: '103', FullName: 'Synthetic Three', Active: true },
      ];
    },
    fmtDateOnly(value) {
      const date = value instanceof Date ? value : new Date(value);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    },
    Utilities: { formatDate: (value) => value.toISOString().slice(0, 10) },
    Session: { getScriptTimeZone: () => 'Asia/Makassar' },
    kvGet_: (key) => key === 'roster_prune_last' ? context.fmtDateOnly(new Date()) : null,
    kvPut_: () => { writes++; },
    CacheService: {
      getScriptCache: () => ({ get: () => null, put: () => { writes++; }, remove: () => { writes++; } }),
    },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: () => null, setProperty: () => { writes++; }, deleteProperty: () => { writes++; } }),
    },
    toJsonSafe_: (value) => value instanceof Date ? value.toISOString() : value,
  };
  vm.runInNewContext(source, context, { filename: 'RosterService.gs' });

  const result = JSON.parse(JSON.stringify(context.getRoster('employee-token', 3, 2026)));
  const expectedDays = Object.fromEntries(employeeDays.map((code, i) => [i + 1, code instanceof Date ? code.toISOString() : code]));

  assert.deepEqual(result, {
    daysInPeriod: 31,
    periodStart: '2026-03-26',
    rows: [{
      employee: {
        EmployeeID: 'EMP-2', EmployeeNumber: '102', FullName: 'Synthetic Two', Nickname: 'Bee',
        Department: 'Office', Position: 'Cashier', HireDate: '2020-01-01', Phone: '555-0102',
        Email: 'two@example.test', Active: true,
      },
      days: expectedDays,
    }],
  });
  assert.ok(reads.some((range) => range.row === 3 && range.col === 2 && range.numRows === 3 && range.numCols === 1));
  assert.ok(reads.some((range) => range.row === 4 && range.col === 3 && range.numRows === 1 && range.numCols === 31));
  assert.equal(reads.some((range) => range.row === 3 && range.col === 1 && range.numRows === 3 && range.numCols === width), false);
  assert.equal(writes, 0);
});
