import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const reportSource = await readFile(new URL('../ReportService.gs', import.meta.url), 'utf8');
const autoAttendanceSource = await readFile(new URL('../AutoAttendanceService.gs', import.meta.url), 'utf8');
const auditSource = await readFile(new URL('../AuditService.gs', import.meta.url), 'utf8');

test('attendanceAnalytics keeps its payload and reads autofill settings once per matching dataset', () => {
  const attendance = [
    { EmployeeID: 'EMP-1', Date: '2026-10-01', ShiftCode: 'M1', CheckInTime: '08:00', CheckInGps: 'Valid', CheckOutTime: '16:00', CheckOutGps: 'Valid', Status: 'Present', LateMin: 0 },
    { EmployeeID: 'EMP-1', Date: '2026-10-02', ShiftCode: 'E1', CheckInTime: '23:00', CheckInGps: 'Valid', CheckOutTime: '07:00', CheckOutGps: 'Rejected', Status: 'Late', LateMin: 30 },
    { EmployeeID: 'EMP-2', Date: '2026-10-09', ShiftCode: 'M1', CheckInTime: '', CheckInGps: '', CheckOutTime: '', CheckOutGps: '', Status: '', LateMin: 0, Department: '' },
    { EmployeeID: 'EMP-2', Date: '2026-10-10', ShiftCode: ' off ', CheckInTime: '', CheckInGps: '', CheckOutTime: '', CheckOutGps: '', Status: 'Libur', LateMin: 0 },
    { EmployeeID: 'EMP-1', Date: '2026-09-30', ShiftCode: 'OFF', Status: 'Libur' },
    { EmployeeID: 'EMP-2', Date: '2026-11-01', ShiftCode: 'OFF', Status: 'Libur' },
  ];
  const reads = {};
  const logs = [];
  const employees = {
    'EMP-1': { FullName: 'Synthetic One', Department: 'Kitchen' },
    'EMP-2': { FullName: 'Synthetic Two', Department: 'Office' },
  };
  const context = {
    SHEET: { ATTENDANCE: 'Attendance', SETTINGS: 'Settings' },
    CONFIG: { AUTO_FILL_CODES_KEY: 'auto_fill_codes', AUTO_FILL_DEFAULT_CODES: 'OFF,EXOFF,DC,PH,AL,UPL,ON' },
    requireRole(token, roles) {
      reads.authorization = [token, Array.from(roles)];
      return { role: 'Manager' };
    },
    perfStampAuth_: () => {},
    perfStampSheets_: () => {},
    perfStampCompute_: () => {},
    fmtTimeHHmm_(value) { return value === null || value === undefined ? '' : String(value); },
    cachedGetAll_(name) {
      reads[name] = (reads[name] || 0) + 1;
      if (name === 'Attendance') return attendance.map((row) => ({ ...row }));
      if (name === 'Settings') return [{ Key: 'auto_fill_codes', Value: 'OFF, EXOFF' }];
      return [];
    },
    enrichEmployeeNames_(rows) {
      rows.forEach((row) => {
        const employee = employees[row.EmployeeID];
        if (employee) {
          row.EmployeeName = employee.FullName;
          if (!row.Department) row.Department = employee.Department;
        }
      });
      return rows;
    },
    Logger: { log: (...args) => logs.push(args) },
  };
  vm.runInNewContext(autoAttendanceSource, context, { filename: 'AutoAttendanceService.gs' });
  vm.runInNewContext(reportSource, context, { filename: 'ReportService.gs' });
  context.scheduledWorkHoursByEmp_ = () => ({ 'EMP-1': 120, 'EMP-2': 40 });

  const result = JSON.parse(JSON.stringify(context.attendanceAnalytics('manager-token', '2026-10')));

  assert.deepEqual(reads.authorization, ['manager-token', ['Administrator', 'Manager']]);
  assert.deepEqual(logs, []);
  assert.equal(reads.Attendance, 1);
  assert.equal(reads.Settings, 1);
  assert.deepEqual(result, {
    summary: { employees: 2, records: 3, late: 1, onTime: 1, incomplete: 1, gpsRejected: 1, totalHoursHr: 16, lateRate: 33 },
    byEmployee: [
      { employeeId: 'EMP-1', employeeName: 'Synthetic One', department: 'Kitchen', records: 2, onTime: 1, late: 1, incomplete: 0, gpsRejected: 1, lateMinTotal: 30, avgCheckIn: '15:30', avgDurationHr: 8, totalHoursHr: 16, targetHoursHr: 120 },
      { employeeId: 'EMP-2', employeeName: 'Synthetic Two', department: 'Office', records: 1, onTime: 0, late: 0, incomplete: 1, gpsRejected: 0, lateMinTotal: 0, avgCheckIn: '', avgDurationHr: 0, totalHoursHr: 0, targetHoursHr: 40 },
    ],
    byDepartment: [
      { department: 'Kitchen', employees: 1, records: 2, late: 1, onTime: 1, incomplete: 0, gpsRejected: 1, hours: 16 },
      { department: 'Office', employees: 1, records: 1, late: 0, onTime: 0, incomplete: 1, gpsRejected: 0, hours: 0 },
    ],
    weekly: [
      { week: 1, records: 2, late: 1, onTime: 1, incomplete: 0, hours: 16 },
      { week: 2, records: 1, late: 0, onTime: 0, incomplete: 1, hours: 0 },
    ],
  });
});

test('listAuditLog parses each timestamp once and preserves full stable descending order', () => {
  const rows = [
    { LogID: 'older', Timestamp: '2026-01-02T00:00:00.000Z', Target: 'one' },
    { LogID: 'newer-a', Timestamp: '2026-01-03T00:00:00.000Z', Target: 'two' },
    { LogID: 'invalid', Timestamp: 'not-a-date', Target: 'three' },
    { LogID: 'newer-b', Timestamp: '2026-01-03T00:00:00.000Z', Target: 'four' },
    { LogID: 'oldest', Timestamp: '2026-01-01T00:00:00.000Z', Target: 'five' },
  ];
  const expected = rows.map((row) => ({ ...row })).sort((a, b) => new Date(b.Timestamp) - new Date(a.Timestamp));
  let timestampParses = 0;
  const NativeDate = Date;
  class CountingDate extends NativeDate {
    constructor(...args) {
      timestampParses++;
      super(...args);
    }
  }
  const permissionCalls = [];
  const context = {
    Date: CountingDate,
    SHEET: { AUDIT: 'AuditLog' },
    requirePermission(token, permission) { permissionCalls.push([token, permission]); },
    cachedGetAll_(name) {
      assert.equal(name, 'AuditLog');
      return rows.map((row) => ({ ...row }));
    },
  };
  vm.runInNewContext(auditSource, context, { filename: 'AuditService.gs' });

  const result = JSON.parse(JSON.stringify(context.listAuditLog('admin-token')));

  assert.deepEqual(permissionCalls, [['admin-token', 'audit-log']]);
  assert.equal(result.length, rows.length);
  assert.deepEqual(result, expected);
  assert.equal(timestampParses, rows.length);
});
