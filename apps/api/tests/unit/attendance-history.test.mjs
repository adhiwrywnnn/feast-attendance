import test from 'node:test';
import assert from 'node:assert/strict';

import {
  earlyMinutesForHistory,
  legacyAttendanceArgs,
  lateMinutesForHistory,
  normalizeAttendanceDate,
  normalizeAttendanceTime,
  toLegacyAttendanceHistoryRow,
} from '../../src/modules/attendance/domain.mjs';

test('attendance work dates stay business dates and UTC timestamps become Makassar clock times', () => {
  assert.equal(normalizeAttendanceDate('2099-10-26'), '2099-10-26');
  assert.equal(normalizeAttendanceDate('2099-02-30'), '');
  assert.equal(normalizeAttendanceTime('2099-10-25T16:35:00.000Z'), '00:35');
  assert.equal(normalizeAttendanceTime('08:30:45'), '08:31');
  assert.equal(normalizeAttendanceTime('not-a-timestamp'), '');
});

test('legacy late fallback honors tolerance and early fallback supports overnight shifts', () => {
  const morning = { start_time: '08:00', end_time: '16:00' };
  assert.equal(lateMinutesForHistory(morning, '08:30', 5), 25);
  assert.equal(lateMinutesForHistory(morning, '08:05', 5), 0);
  assert.equal(earlyMinutesForHistory(morning, '15:30'), 30);
  assert.equal(earlyMinutesForHistory({ start_time: '16:00', end_time: '00:00' }, '23:50'), 10);
  assert.equal(earlyMinutesForHistory({ start_time: '16:00', end_time: '00:00' }, '00:30'), 0);
});

test('history projection emits only UI-consumed legacy fields and photo-presence markers', () => {
  const result = toLegacyAttendanceHistoryRow({
    attendance_id: 'internal-row',
    attendance_legacy_id: 'ATT-SYN-1',
    employee_legacy_id: 'EMP-SYN-A',
    work_date: '2099-10-26',
    shift_code: 'SYN_AM',
    checkin_at: '2099-10-26T00:30:00.000Z',
    checkin_gps_status: 'Valid',
    checkin_file_id: 'private-file-reference',
    checkout_at: '2099-10-26T08:00:00.000Z',
    checkout_gps_status: 'Valid',
    checkout_file_id: null,
    status: 'Late',
    late_minutes: null,
    early_minutes: 0,
    shift_start_time: '08:00',
    shift_end_time: '16:00',
    checkin_lat: -8.12345,
    checkin_lng: 115.12345,
    checkin_note: 'sensitive note',
  }, 5);

  assert.deepEqual(result, {
    AttendanceID: 'ATT-SYN-1',
    EmployeeID: 'EMP-SYN-A',
    Date: '2099-10-26',
    ShiftCode: 'SYN_AM',
    CheckInTime: '08:30',
    CheckInPhoto: 'present',
    CheckInGps: 'Valid',
    CheckOutTime: '16:00',
    CheckOutPhoto: '',
    CheckOutGps: 'Valid',
    Status: 'Late',
    LateMin: 25,
    EarlyMin: 0,
  });
  assert.doesNotMatch(JSON.stringify(result), /private-file-reference|115\.12345|sensitive note/);
});

test('history projection reduces GPS output to safe verdicts instead of echoing stored text', () => {
  const result = toLegacyAttendanceHistoryRow({
    attendance_id: 'internal-row',
    employee_legacy_id: 'EMP-SYN-A',
    work_date: '2099-10-26',
    checkin_at: '2099-10-26T00:30:00.000Z',
    checkin_gps_status: 'Rejected near -8.12345, 115.12345',
    checkout_gps_status: '',
    status: 'On Time',
  });
  assert.equal(result.CheckInGps, 'Rejected');
  assert.equal(result.CheckOutGps, '');
  assert.doesNotMatch(JSON.stringify(result), /-8\.12345|115\.12345/);
});

test('legacy token slot is accepted only when empty', () => {
  assert.deepEqual(legacyAttendanceArgs([]), []);
  assert.deepEqual(legacyAttendanceArgs([null]), []);
  assert.deepEqual(legacyAttendanceArgs(['']), []);
  assert.equal(legacyAttendanceArgs(['legacy-token']), null);
  assert.equal(legacyAttendanceArgs([null, 'extra']), null);
});
