import test from 'node:test';
import assert from 'node:assert/strict';

import { buildRosterDates, rosterShiftClass, toRosterView } from '../src/features/roster/rosterModel.ts';

test('roster period dates span the 26th through the selected month 25th', () => {
  const dates = buildRosterDates(0, 2026);
  assert.equal(dates.length, 31);
  assert.equal(dates[0].date, '2025-12-26');
  assert.equal(dates[0].dayNum, 26);
  assert.equal(dates[6].date, '2026-01-01');
  assert.equal(dates[6].isMonthStart, true);
  assert.equal(dates.at(-1).date, '2026-01-25');
});

test('roster adapter preserves employee fields and one-based legacy day codes', () => {
  const roster = toRosterView({
    daysInPeriod: 2,
    rows: [{
      employee: { EmployeeID: 'EMP-1', FullName: 'Dewi Lestari', Department: 'Service' },
      days: { 1: 'AM', 2: 'OFF' },
    }],
  });
  assert.deepEqual(roster.rows[0], {
    employee: { id: 'EMP-1', fullName: 'Dewi Lestari', department: 'Service' },
    days: ['AM', 'OFF'],
  });
});

test('roster shift class follows the legacy morning, afternoon, evening, off, and other rules', () => {
  assert.equal(rosterShiftClass(''), 'shift-OFF');
  assert.equal(rosterShiftClass('EXOFF'), 'shift-OFF');
  assert.equal(rosterShiftClass('M'), 'shift-M');
  assert.equal(rosterShiftClass('MD1'), 'shift-MD');
  assert.equal(rosterShiftClass('E2'), 'shift-E');
  assert.equal(rosterShiftClass('ON'), 'shift-OTHER');
});
