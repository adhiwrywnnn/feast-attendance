import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../RosterService.gs', import.meta.url), 'utf8');

function dateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function makeSheet(initialRows = [], maxColumns = 40) {
  const rows = initialRows.map(row => row.slice());
  const writes = [];
  let singleCellWrites = 0;

  function cell(row, col) {
    if (!rows[row - 1]) rows[row - 1] = [];
    if (rows[row - 1][col - 1] === undefined) rows[row - 1][col - 1] = '';
    return rows[row - 1][col - 1];
  }

  return {
    rows,
    writes,
    get singleCellWrites() { return singleCellWrites; },
    getLastRow() {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].some(value => value !== '' && value !== null && value !== undefined)) return i + 1;
      }
      return 0;
    },
    getLastColumn() {
      let last = 0;
      rows.forEach(row => row.forEach((value, i) => {
        if (value !== '' && value !== null && value !== undefined) last = Math.max(last, i + 1);
      }));
      return last;
    },
    getMaxColumns: () => maxColumns,
    insertColumnsAfter(after, count) {
      rows.forEach(row => {
        row.splice(after, 0, ...Array(count).fill(''));
      });
      maxColumns += count;
    },
    getRange(row, col, numRows = 1, numCols = 1) {
      return {
        getValues() {
          return Array.from({ length: numRows }, (_, r) =>
            Array.from({ length: numCols }, (_, c) => cell(row + r, col + c))
          );
        },
        setValues(values) {
          writes.push({ row, col, numRows, numCols });
          values.forEach((valuesRow, r) => {
            if (!rows[row + r - 1]) rows[row + r - 1] = [];
            valuesRow.forEach((value, c) => {
              if (value !== undefined) rows[row + r - 1][col + c - 1] = value;
            });
          });
          return this;
        },
        setValue(value) {
          singleCellWrites++;
          rows[row - 1][col - 1] = value;
          return this;
        },
        setNumberFormat() { return this; },
        clearContent() {
          writes.push({ row, col, numRows, numCols, clear: true });
          for (let r = row; r < row + numRows; r++) {
            for (let c = col; c < col + numCols; c++) rows[r - 1][c - 1] = '';
          }
          return this;
        },
      };
    },
  };
}

function makeHarness() {
  const previousDates = [];
  for (let date = new Date(2026, 8, 26); date <= new Date(2026, 9, 25); date.setDate(date.getDate() + 1)) {
    previousDates.push(new Date(date));
  }
  const previousValues = Array(previousDates.length);
  const roster = makeSheet([
    ['NAME', 'EMP ID', ...previousDates],
    ['', '', ...previousDates.map(() => '')],
    ['Synthetic One', 'EMP-1', ...previousValues.fill('M')],
    ['Synthetic Two', 'EMP-2', ...Array(previousDates.length).fill('E')],
  ]);
  const archive = makeSheet([], 3);
  const employees = [
    { EmployeeID: 'EMP-1', EmployeeNumber: '101', FullName: 'Synthetic One' },
    { EmployeeID: 'EMP-2', EmployeeNumber: '102', FullName: 'Synthetic Two' },
    { EmployeeID: 'EMP-3', EmployeeNumber: '103', FullName: 'Synthetic Three' },
  ];
  const reads = { employees: 0 };
  const context = {
    SHEET: { ROSTER: 'Roster', EMPLOYEES: 'Employees' },
    requireRole: () => ({ fullName: 'Synthetic Admin' }),
    getAll(name) {
      assert.equal(name, 'Employees');
      reads.employees++;
      return employees;
    },
    sheet_(name) {
      assert.equal(name, 'Roster');
      return roster;
    },
    ss_: () => ({
      getSheetByName: name => name === 'ROSTER_ARCHIVE' && archive.getLastRow() ? archive : null,
      insertSheet: name => {
        assert.equal(name, 'ROSTER_ARCHIVE');
        return archive;
      },
    }),
    fmtDateOnly: dateKey,
    Utilities: {
      formatDate(value, _timezone, format) {
        if (format === 'EEE') return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][value.getDay()];
        return dateKey(value);
      },
    },
    Session: { getScriptTimeZone: () => 'Asia/Makassar' },
    CacheService: { getScriptCache: () => ({ remove() {} }) },
    PropertiesService: { getScriptProperties: () => ({ deleteProperty() {} }) },
    kvGet_: () => dateKey(new Date()),
    kvPut_: () => {},
    logAudit_: () => {},
    withScriptLock_: fn => fn(),
  };
  vm.runInNewContext(source, context, { filename: 'RosterService.gs' });
  return { context, roster, archive, reads };
}

test('full roster import archives the old grid and rewrites the selected period from column C in batches', () => {
  const { context, roster, archive, reads } = makeHarness();
  const periodDates = [];
  for (let date = new Date(2026, 9, 26); date <= new Date(2026, 10, 25); date.setDate(date.getDate() + 1)) {
    periodDates.push(dateKey(new Date(date)));
  }

  const result = JSON.parse(JSON.stringify(context.importRoster('token', '2026-11', [
    { empNum: 'EMP-1', shifts: { [periodDates[0]]: 'M2', [periodDates[2]]: 'OFF' } },
    { empNum: 'EMP-3', shifts: { [periodDates.at(-1)]: 'E1' } },
  ])));

  assert.deepEqual(result, { ok: true, cells: 3, employees: 2, skipped: [] });
  assert.equal(reads.employees, 1, 'employee master is batch-read once');
  assert.equal(roster.getLastColumn(), 2 + periodDates.length, 'old dates do not remain after the active period');
  assert.deepEqual(roster.rows[0].slice(2).map(dateKey), periodDates, 'new period begins in column C');
  assert.equal(roster.rows[2][2], 'M2');
  assert.equal(roster.rows[2][4], 'OFF');
  assert.equal(roster.rows[2][3], '', 'an omitted shift cell is cleared');
  assert.ok(roster.rows[3].slice(2).every(value => value === ''), 'an omitted employee schedule is cleared');
  assert.equal(roster.rows[4][1], 'EMP-3', 'new employees receive a roster row');
  assert.equal(roster.rows[4][2 + periodDates.length - 1], 'E1');
  assert.equal(archive.rows.length, 1 + (2 * 30), 'previous non-empty shifts are archived before replacement');
  assert.equal(roster.singleCellWrites, 0, 'roster cells are written with range batches, not per-cell setValue');
  assert.ok(roster.writes.some(write => write.row === 3 && write.col === 3 && write.numRows === 3 && write.numCols === periodDates.length));
});

test('an upload with no valid shift cells does not archive or clear the existing roster', () => {
  const { context, roster, archive } = makeHarness();
  const before = JSON.stringify(roster.rows);

  assert.throws(
    () => context.importRoster('token', '2026-11', [{ empNum: 'EMP-1', shifts: {} }]),
    /Tidak ada sel shift valid/
  );
  assert.equal(JSON.stringify(roster.rows), before);
  assert.equal(archive.getLastRow(), 0);
});
