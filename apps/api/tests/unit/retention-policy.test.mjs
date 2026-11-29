import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addCalendarDays,
  attendanceRetentionExpiry,
  auditArchiveEligibleAt,
  medicalRetentionExpiry,
  rosterPeriodEndForDate,
  rosterPeriodKeyForDate,
} from '../../../../packages/policy/retention.mjs';
import { expiryForFile } from '../../src/policies/retention.mjs';

test('roster period mapping uses the 26th through 25th calendar', () => {
  assert.equal(rosterPeriodKeyForDate('2026-01-25'), '2026-01');
  assert.equal(rosterPeriodKeyForDate('2026-01-26'), '2026-02');
  assert.equal(rosterPeriodEndForDate('2026-01-26'), '2026-02-25');
  assert.equal(rosterPeriodEndForDate('2026-02-25'), '2026-02-25');
});

test('selfie and GPS expiry is 30 days after the roster period end', () => {
  assert.equal(addCalendarDays('2026-02-25', 30), '2026-03-27');
  assert.equal(attendanceRetentionExpiry('2026-01-26'), '2026-03-26T16:00:00.000Z');
  assert.equal(expiryForFile({ purpose: 'attendance_checkin', workDate: '2026-01-26' }), '2026-03-26T16:00:00.000Z');
});

test('medical expiry starts at approval and audit archive uses five calendar years', () => {
  assert.equal(medicalRetentionExpiry('2026-10-10T03:04:05.000Z'), '2027-10-10T03:04:05.000Z');
  assert.equal(expiryForFile({ purpose: 'medical', approvedAt: '2026-10-10T03:04:05.000Z' }), '2027-10-10T03:04:05.000Z');
  assert.equal(auditArchiveEligibleAt('2021-02-03T04:05:06.000Z'), '2026-02-03T04:05:06.000Z');
});
