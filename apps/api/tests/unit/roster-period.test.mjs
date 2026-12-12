import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isRosterBusinessDate,
  normalizeRosterShiftCode,
  rosterPeriod,
  rosterPeriodFromKey,
  rosterPeriodKeyForDate,
} from '../../src/modules/roster/domain.mjs';

test('roster periods span the 26th through the 25th without local-time shifts', () => {
  const period = rosterPeriod(10, 2026);
  assert.equal(period.periodStart, '2026-09-26');
  assert.equal(period.periodEnd, '2026-10-25');
  assert.equal(period.dates.length, 30);
  assert.equal(period.dates[0], '2026-09-26');
  assert.equal(period.dates[5], '2026-10-01');
  assert.equal(period.dates.at(-1), '2026-10-25');
});

test('period length follows the previous month including leap February', () => {
  assert.equal(rosterPeriod(3, 2026).dates.length, 28);
  assert.equal(rosterPeriod(3, 2024).dates.length, 29);
  assert.equal(rosterPeriod(4, 2026).dates.length, 31);
  assert.equal(rosterPeriod(5, 2026).dates.length, 30);
  assert.equal(rosterPeriod(1, 2026).periodStart, '2025-12-26');
});

test('invalid month/year types and ranges are rejected', () => {
  for (const [month, year] of [
    [0, 2026], [13, 2026], [3.5, 2026], ['3', 2026], [3, 1899], [3, 10_000], [3, null],
  ]) {
    assert.equal(rosterPeriod(month, year), null, `${String(month)} / ${String(year)}`);
  }
});

test('roster period key validation and date-to-period mapping honor the 26th cutoff', () => {
  assert.equal(rosterPeriodFromKey('2026-10').periodStart, '2026-09-26');
  assert.equal(rosterPeriodFromKey('2026-10').periodEnd, '2026-10-25');
  for (const value of ['2026-00', '2026-13', '2026-1', 'x026-10', 202610]) {
    assert.equal(rosterPeriodFromKey(value), null, String(value));
  }
  assert.equal(rosterPeriodKeyForDate('2026-09-25'), '2026-09');
  assert.equal(rosterPeriodKeyForDate('2026-09-26'), '2026-10');
  assert.equal(rosterPeriodKeyForDate('2026-12-26'), '2027-01');
});

test('roster business dates are strict ISO Gregorian dates and shift codes normalize safely', () => {
  for (const date of ['2026-02-28', '2024-02-29', '2026-10-09']) {
    assert.equal(isRosterBusinessDate(date), true, date);
  }
  for (const date of ['2026-02-29', '2026-04-31', '2026-1-01', '2026-10-09T00:00:00Z', null]) {
    assert.equal(isRosterBusinessDate(date), false, String(date));
  }
  assert.equal(normalizeRosterShiftCode(' syn_am '), 'SYN_AM');
  assert.equal(normalizeRosterShiftCode('OFF'), 'OFF');
  for (const code of ['', 'CODE_TOO_LONG', 'A B', '<X>', null]) {
    assert.equal(normalizeRosterShiftCode(code), null, String(code));
  }
});
