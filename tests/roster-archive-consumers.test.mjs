import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const [rosterSource, leaveSource, reportSource, pushSource] = await Promise.all([
  'RosterService.gs', 'LeaveService.gs', 'ReportService.gs', 'PushService.gs',
].map(file => readFile(new URL(`../${file}`, import.meta.url), 'utf8')));

function dateKey(value) {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function makeContext() {
  let nowMs = new Date(2026, 9, 26, 0, 30).getTime();
  class TestDate extends Date {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }

  const activeDates = [];
  for (let date = new Date(2026, 9, 26); date <= new Date(2026, 10, 25); date.setDate(date.getDate() + 1)) {
    activeDates.push(new Date(date));
  }
  const header = ['NAME', 'EMP ID', ...activeDates];
  const activeRow = ['Synthetic One', 'EMP-1', ...activeDates.map(() => '')];
  const rosterGrid = [header, ['', '', ...activeDates.map(() => '')], activeRow];
  const rosterSheet = {
    getLastRow: () => rosterGrid.length,
    getLastColumn: () => header.length,
    getRange(row, col, numRows = 1, numCols = 1) {
      return { getValues: () => rosterGrid.slice(row - 1, row - 1 + numRows)
        .map(values => values.slice(col - 1, col - 1 + numCols)) };
    },
  };

  const archive = [];
  for (let date = new Date(2026, 8, 26); date <= new Date(2026, 9, 25); date.setDate(date.getDate() + 1)) {
    const key = dateKey(date);
    archive.push({ Date: key, EmployeeID: 'EMP-1', ShiftCode: key === '2026-10-02' ? 'AL' : 'M' });
  }
  archive[archive.length - 1].ShiftCode = 'N1';

  const employee = { EmployeeID: 'EMP-1', EmployeeNumber: '101', FullName: 'Synthetic One', Active: true };
  const adjustments = [];
  const notifications = [];
  const context = {
    Date: TestDate,
    SHEET: { ROSTER: 'Roster', EMPLOYEES: 'Employees', SHIFTS: 'Shifts' },
    OFF_SHIFT_CODES: ['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH'],
    requirePermission: () => ({ role: 'Administrator' }),
    perfStampAuth_: () => {}, perfStampSheets_: () => {}, perfStampCompute_: () => {},
    sheet_: name => {
      assert.equal(name, 'Roster');
      return rosterSheet;
    },
    cachedEmployeeRows_: () => [{ employeeId: 'EMP-1', rowNum: 3, cells: activeRow }],
    cachedGetAll_: name => name === 'ROSTER_ARCHIVE' ? archive : name === 'Employees' ? [employee] : [],
    fmtDateOnly: dateKey,
    Utilities: {
      formatDate(value, _timezone, format) {
        const date = new Date(value);
        if (format === 'HH:mm') return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
        if (format === 'yyyy') return String(date.getFullYear());
        return dateKey(date);
      },
    },
    Session: { getScriptTimeZone: () => 'Asia/Makassar' },
    kvGet_: () => null,
    kvPut_: () => {},
    kvGetJson_(key) { return key === 'push_rem_out_done' ? { day: '2026-10-26', ids: [] } : null; },
    kvPutJson_: () => {},
    logAudit_: () => {},
    Logger: { log: () => {} },
    toJsonSafe_: value => value,
  };

  for (const [name, source] of [
    ['RosterService.gs', rosterSource], ['LeaveService.gs', leaveSource],
    ['ReportService.gs', reportSource], ['PushService.gs', pushSource],
  ]) vm.runInNewContext(source, context, { filename: name });

  context.cachedEmployeeRows_ = () => [{ employeeId: 'EMP-1', rowNum: 3, cells: activeRow }];
  context.archiveOldRosterColumns_ = () => 0;
  context.adjustLeaveUsed_ = (employeeId, year, delta) => {
    adjustments.push({ employeeId, year, delta });
    return true;
  };
  context.leaveApprovedForDate_ = () => false;
  context.attendanceFlagsForDate_ = date => date === '2026-10-25'
    ? { in: { 'EMP-1': true }, out: {} }
    : { in: {}, out: {} };
  context.shiftByCode_ = code => code === 'N1'
    ? { Name: 'Night', StartTime: '22:00', EndTime: '00:00' }
    : { Name: 'Morning', StartTime: '08:00', EndTime: '16:00' };

  return {
    context, archive, adjustments, notifications,
    setNow(value) { nowMs = value.getTime(); },
    addNotification(value) { notifications.push(value); },
  };
}

test('archived roster remains available to display, leave reconciliation, reports, and reminders', () => {
  const { context, adjustments } = makeContext();

  assert.equal(context.getShiftCodeForDate_('EMP-1', new Date(2026, 9, 25)), 'N1');
  const roster = JSON.parse(JSON.stringify(context.getRoster('token', 9, 2026)));
  assert.equal(roster.rows[0].days[7], 'AL');
  assert.equal(roster.rows[0].days[30], 'N1');

  const leave = JSON.parse(JSON.stringify(context.applyRosterLeaveDeductions_({}, '2026-10')));
  assert.deepEqual(leave, { deducted: 1, refunded: 0, skippedByRequest: 0 });
  assert.deepEqual(adjustments, [{ employeeId: 'EMP-1', year: 2026, delta: 1 }]);

  assert.deepEqual(JSON.parse(JSON.stringify(context.scheduledWorkHoursByEmp_(2026, 10))), { 'EMP-1': 192 });

  const checkout = JSON.parse(JSON.stringify(context.planCheckOutReminders_(new Date(2026, 9, 26, 0, 30), 15)));
  assert.deepEqual(checkout.due.map(({ id, kind }) => ({ id, kind })), [{ id: 'EMP-1', kind: 'after' }]);
});

test('check-in reminders can use the archived shift when the active grid has moved on', () => {
  const { context, setNow } = makeContext();
  setNow(new Date(2026, 9, 25, 21, 50));
  const sent = [];
  context.selfHealWarmupTrigger_ = () => {};
  context.pushEnabled_ = () => true;
  context.ensurePushConfig_ = () => {};
  context.selfHealPushTrigger_ = () => {};
  context.pushSetting_ = () => '15';
  context.checkedInToday_ = () => ({});
  context.notifyEmployees_ = ids => { sent.push(...ids); return { ok: true }; };
  context.sendCheckOutReminders_ = () => null;

  const result = JSON.parse(JSON.stringify(context.sendCheckInReminders_()));
  assert.equal(result.sent, 1);
  assert.deepEqual(sent, ['EMP-1']);
});
