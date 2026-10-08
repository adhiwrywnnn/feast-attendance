/**
 * Roster normalization tests.
 *
 * The legacy Roster sheet is a wide grid: NAME | EMP ID | <date> | <date> ...
 * with row 1 holding dates and row 3+ one row per employee. The target model
 * is one row per employee per date. These tests cover the grid shapes, the
 * merge with ROSTER_ARCHIVE, and the duplicate cases the legacy code can
 * produce.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeRosterGrid, buildDataset } from '../../../../ops/data-migration/src/transform.mjs';
import { ExceptionRegister } from '../../../../ops/data-migration/src/lib/exceptions.mjs';
import { prepareDataset, CLEAN_FIXTURE_DIR, ANOMALY_FIXTURE_DIR } from '../helpers.mjs';

const EMPLOYEES = [
  { EmployeeID: 'EMP-A1B2C3D4', EmployeeNumber: 'FU-1001', FullName: 'Satu', Active: true },
  { EmployeeID: 'EMP-B2C3D4E5', EmployeeNumber: 'FU-1002', FullName: 'Dua', Active: true },
];

const NUL = '\u0000';

function datasetWith(extra = {}) {
  const register = new ExceptionRegister();
  const dataset = buildDataset({
    Departments: [{ DepartmentID: 'DEP0', Name: 'Dapur', Active: true }],
    Positions: [],
    ShiftMaster: [{ Code: 'M1', Name: 'Pagi', StartTime: '08:00', EndTime: '16:00', Active: true }],
    Employees: EMPLOYEES,
    ...extra,
  }, { now: '2026-10-07T00:00:00.000Z', exceptions: register });
  return { dataset, register };
}

test('a structured grid becomes one entry per employee per date', () => {
  const { dataset, register } = datasetWith({
    Roster: {
      format: 'feast-roster-grid/v1',
      rows: [
        { row: 3, name: 'Satu', employee_id: 'EMP-A1B2C3D4', cells: { '2026-10-01': 'M1', '2026-10-02': 'AL' } },
        { row: 4, name: 'Dua', employee_id: 'EMP-B2C3D4E5', cells: { '2026-10-01': 'E' } },
      ],
    },
  });

  assert.equal(dataset.roster_entries.length, 3);
  const keys = dataset.roster_entries.map((e) => `${e.employee_id}|${e.work_date}`).sort();
  assert.deepEqual(keys, [
    'emp_emp-a1b2c3d4|2026-10-01',
    'emp_emp-a1b2c3d4|2026-10-02',
    'emp_emp-b2c3d4e5|2026-10-01',
  ]);
  assert.equal(new Set(keys).size, keys.length, 'no duplicate employee/date');
  assert.equal(register.byEntity('roster_entries').length, 0);
});

test('off-day codes are marked and codes without a ShiftMaster row survive', () => {
  const { dataset } = datasetWith({
    Roster: {
      rows: [
        { row: 3, name: 'Satu', employee_id: 'EMP-A1B2C3D4', cells: { '2026-10-01': 'M1', '2026-10-02': 'AL', '2026-10-03': 'UPL' } },
      ],
    },
  });
  const byDate = Object.fromEntries(dataset.roster_entries.map((e) => [e.work_date, e]));
  assert.equal(byDate['2026-10-01'].is_off_day, 0);
  assert.equal(byDate['2026-10-02'].is_off_day, 1, 'AL is in OFF_SHIFT_CODES');
  assert.equal(byDate['2026-10-03'].is_off_day, 1, 'UPL is in OFF_SHIFT_CODES');
  // UPL has no ShiftMaster row in the legacy seed, so the code is kept as
  // text with no shift_id rather than discarded.
  assert.equal(byDate['2026-10-03'].shift_code, 'UPL');
  assert.equal(byDate['2026-10-03'].shift_id, null);
});

test('a wide grid with date column headers is discovered', () => {
  const grid = normalizeRosterGrid([
    { NAME: 'Satu', 'EMP ID': 'EMP-A1B2C3D4', '2026-10-01': 'M1', '2026-10-02': 'M2' },
    { NAME: 'Dua', 'EMP ID': 'EMP-B2C3D4E5', '2026-10-01': 'OFF' },
  ]);
  assert.equal(grid.format, 'wide');
  assert.deepEqual(grid.dates, ['2026-10-01', '2026-10-02']);
  assert.equal(grid.rows[0].cells['2026-10-01'], 'M1');
  assert.equal(grid.rows[1].cells['2026-10-01'], 'OFF');
});

test('a wide grid also accepts Date-parsable header spellings', () => {
  const grid = normalizeRosterGrid([
    { NAME: 'Satu', 'EMP ID': 'EMP-A1B2C3D4', '01/10/2026': 'M1' },
  ]);
  assert.deepEqual(grid.dates, ['2026-10-01']);
});

test('the archive merges with the live grid and the live grid wins', () => {
  const { dataset, register } = datasetWith({
    Roster: {
      rows: [{ row: 3, name: 'Satu', employee_id: 'EMP-A1B2C3D4', cells: { '2026-10-01': 'M1' } }],
    },
    RosterArchive: [
      // Older, pruned column that does not overlap the live grid.
      { Date: '2026-09-01', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M2' },
      // Same date as the live grid with a different code.
      { Date: '2026-10-01', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M2' },
      // Same date and same code.
      { Date: '2026-10-02', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M1' },
    ],
  });

  const byDate = Object.fromEntries(dataset.roster_entries.map((e) => [e.work_date, e]));
  assert.equal(dataset.roster_entries.length, 3, 'three distinct employee/date pairs');
  assert.equal(byDate['2026-09-01'].shift_code, 'M2', 'archive-only date is imported');
  assert.equal(byDate['2026-10-01'].shift_code, 'M1', 'the live grid wins over the archive');
  assert.equal(byDate['2026-10-02'].shift_code, 'M1');

  assert.ok(register.byCode('roster_archive_superseded_by_live_grid').length > 0);
  assert.equal(register.byCode('roster_conflicting_codes').length, 0);
});

test('an identical code from both sides is reported once, as information', () => {
  const { dataset, register } = datasetWith({
    Roster: {
      rows: [{ row: 3, name: 'Satu', employee_id: 'EMP-A1B2C3D4', cells: { '2026-10-01': 'M1' } }],
    },
    RosterArchive: [{ Date: '2026-10-01', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M1' }],
  });
  assert.equal(dataset.roster_entries.length, 1);
  const duplicates = register.byCode('roster_duplicate_cell_same_code');
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].severity, 'info');
});

test('a conflicting archive code is reported rather than silently resolved', () => {
  const { register } = datasetWith({
    Roster: { rows: [] },
    RosterArchive: [
      { Date: '2026-09-01', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M1' },
      { Date: '2026-09-01', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M2' },
    ],
  });
  assert.equal(register.byCode('roster_conflicting_codes').length, 1);
  assert.equal(register.byCode('roster_conflicting_codes')[0].severity, 'error');
});

test('a second grid row for one employee is merged and reported', () => {
  // ensureEmployeeRow_ matches on strict ===, so whitespace or case in the
  // EMP ID column really does create a second row for the same person.
  const { dataset, register } = datasetWith({
    Roster: {
      rows: [
        { row: 3, name: 'Satu', employee_id: 'EMP-A1B2C3D4', cells: { '2026-10-01': 'M1' } },
        { row: 4, name: 'Satu', employee_id: ' emp-a1b2c3d4 ', cells: { '2026-10-02': 'M2' } },
      ],
    },
  });
  assert.equal(dataset.roster_entries.length, 2);
  assert.equal(new Set(dataset.roster_entries.map((e) => e.employee_id)).size, 1);
  assert.equal(register.byCode('roster_duplicate_employee_row').length, 1);
});

test('an employee matched only by EmployeeNumber still resolves', () => {
  // importRoster falls back from EmployeeID to EmployeeNumber, so a row
  // pasted from the external schedule still maps.
  const { dataset, register } = datasetWith({
    Roster: {
      rows: [{ row: 3, name: 'Satu', employee_id: 'FU-1002', cells: { '2026-10-01': 'M1' } }],
    },
  });
  assert.equal(dataset.roster_entries.length, 1);
  assert.equal(dataset.roster_entries[0].employee_id, 'emp_emp-b2c3d4e5');
  assert.equal(register.byEntity('roster_entries').length, 0);
});

test('an unresolvable employee is an error, not a dropped row', () => {
  const { dataset, register } = datasetWith({
    Roster: {
      rows: [{ row: 3, name: 'Ghost', employee_id: 'EMP-FFFFFFFF', cells: { '2026-10-01': 'M1' } }],
    },
  });
  assert.equal(dataset.roster_entries.length, 0);
  assert.equal(register.byCode('roster_employee_unresolved')[0].severity, 'error');
});

test('an archive row missing a date or code is reported', () => {
  const { register } = datasetWith({
    Roster: { rows: [] },
    RosterArchive: [
      { Date: '', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M1' },
      { Date: '2026-09-02', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: '' },
    ],
  });
  // Both rows share a legacy reference, so the register collapses them into
  // one entry with an occurrence count rather than two identical lines.
  const incomplete = register.byCode('roster_archive_row_incomplete');
  assert.equal(incomplete.length, 1);
  assert.equal(incomplete[0].count, 2);
  assert.equal(incomplete[0].severity, 'warning');
});

test('the clean fixture roster has no duplicate employee and date', () => {
  const { dataset, register } = prepareDataset(CLEAN_FIXTURE_DIR);
  const keys = dataset.roster_entries.map((e) => `${e.employee_id}${NUL}${e.work_date}`);
  assert.equal(keys.length, new Set(keys).size);
  assert.equal(dataset.roster_entries.length, 25, '21 grid cells plus 4 archive rows');
  assert.equal(register.byEntity('roster_entries').length, 0);
});

test('the anomaly fixture roster still has no duplicate employee and date', () => {
  const { dataset } = prepareDataset(ANOMALY_FIXTURE_DIR);
  const keys = dataset.roster_entries.map((e) => `${e.employee_id}${NUL}${e.work_date}`);
  assert.equal(keys.length, new Set(keys).size);
});
