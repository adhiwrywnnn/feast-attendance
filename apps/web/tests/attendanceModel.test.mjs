import test from 'node:test';
import assert from 'node:assert/strict';

import { haversineMeters, isInsideAttendanceRadius, toAttendanceView } from '../src/features/attendance/attendanceModel.ts';

test('attendance distance uses haversine meters and checks the configured radius', () => {
  assert.equal(haversineMeters(-8.83, 115.08, -8.83, 115.08), 0);
  assert.equal(isInsideAttendanceRadius(-8.83, 115.08, -8.83, 115.08, 100), true);
  assert.equal(isInsideAttendanceRadius(-8.83, 115.08, -8.83, 115.09, 100), false);
});

test('attendance adapter keeps legacy photo, GPS, status, and employee display semantics', () => {
  const row = toAttendanceView({
    AttendanceID: 'ATT-1', EmployeeID: 'EMP-1', Date: '2026-10-23', ShiftCode: 'AM',
    CheckInTime: '09:12:00', CheckOutTime: '', CheckInPhoto: 'drive-file-id', CheckOutPhoto: '',
    CheckInGps: 'Valid', CheckOutGps: '', Status: 'Late', LateMin: 12, EarlyMin: 0,
  }, { 'EMP-1': { FullName: 'Dewi Lestari', Department: 'Service' } });

  assert.deepEqual(row, {
    id: 'ATT-1', employeeId: 'EMP-1', employee: 'Dewi Lestari', department: 'Service',
    date: '2026-10-23', shift: 'AM', checkIn: '09:12', checkOut: '', checkInPhoto: 'drive-file-id',
    checkOutPhoto: '', status: 'Late', lateMin: 12, earlyMin: 0, gps: 'Valid',
  });
});

test('attendance GPS view returns rejected when either recorded location is invalid', () => {
  const row = toAttendanceView({
    EmployeeID: 'EMP-2', CheckInTime: '09:00', CheckInGps: 'Valid', CheckOutTime: '17:00', CheckOutGps: 'Rejected',
  }, {});
  assert.equal(row.gps, 'Rejected');
});
