import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const [requestSource, validateSource, requestUiSource, coreSource] = await Promise.all([
  readFile(new URL('../RequestService.gs', import.meta.url), 'utf8'),
  readFile(new URL('../Validate.gs', import.meta.url), 'utf8'),
  readFile(new URL('../js-pages-b.html', import.meta.url), 'utf8'),
  readFile(new URL('../js-core.html', import.meta.url), 'utf8'),
]);
const formValidationSource = await readFile(new URL('../js-services.html', import.meta.url), 'utf8');

function createContext(attendanceRows = []) {
  const calls = { requests: [], attendance: [], writes: [], textWrites: [], audits: [] };
  const headers = [
    'AttendanceID', 'EmployeeID', 'Date', 'ShiftCode', 'CheckInTime', 'CheckInLat',
    'CheckInLng', 'CheckInGps', 'CheckInPhoto', 'CheckInNote', 'CheckOutTime',
    'CheckOutLat', 'CheckOutLng', 'CheckOutGps', 'CheckOutPhoto', 'CheckOutNote',
    'Status', 'LateMin', 'EarlyMin',
  ];
  const sheet = {
    getLastRow: () => 2,
    getRange: (row, column) => ({
      setValue(value) { calls.writes.push({ row, column, value }); },
    }),
  };
  const context = {
    SHEET: { REQUESTS: 'Requests', ATTENDANCE: 'Attendance', SHIFTS: 'Shifts' },
    SHEET_HEADERS: { Requests: ['RequestID', 'Notes', 'RejectionReason'] },
    requireSession: () => ({ employeeId: 'EMP-1', fullName: 'Staff Example' }),
    withScriptLock_: callback => callback(),
    ensureHeaders_: () => {},
    appendRow: (name, row) => {
      calls[name === 'Requests' ? 'requests' : 'attendance'].push({ ...row });
      return row;
    },
    genId: prefix => `${prefix}-1`,
    nowIso: () => '2026-11-16T12:00:00.000Z',
    cachedGetAll_: () => [],
    fmtDateOnly: value => String(value || '').slice(0, 10),
    fmtTimeHHmm_: value => String(value || '').slice(0, 5),
    readRowsByField_: (name, field, value) => name === 'Attendance' && field === 'EmployeeID' && value === 'EMP-1'
      ? attendanceRows
      : [],
    getShiftCodeForDate_: () => 'MD1',
    findOneByField: (name, field, value) => name === 'Shifts' && field === 'Code' && value === 'MD1'
      ? { Code: 'MD1' }
      : null,
    attendanceMetrics_: (shift, checkIn, checkOut) => ({
      status: checkIn ? 'On Time' : 'Incomplete',
      lateMin: 0,
      earlyMin: 0,
    }),
    sheet_: () => sheet,
    headers_: () => headers,
    writeTextSafe_: (target, row, column, value) => calls.textWrites.push({ row, column, value }),
    invalidateSheetCache_: () => {},
    logAudit_: (...args) => calls.audits.push(args),
  };

  vm.runInNewContext(validateSource, context, { filename: 'Validate.gs' });
  vm.runInNewContext(requestSource, context, { filename: 'RequestService.gs' });
  return { context, calls };
}

function correctionPayload(times) {
  return {
    type: 'Correction',
    dateStart: '2026-11-16',
    dateEnd: '2026-11-16',
    reason: 'Lupa mencatat waktu kehadiran',
    ...times,
  };
}

test('correction request stores only the selected clock-in time', () => {
  const { context, calls } = createContext();

  const request = context.createRequest('token', correctionPayload({ timeStart: '09:15' }));

  assert.equal(request.TimeStart, '09:15');
  assert.equal(request.TimeEnd, '');
  assert.equal(calls.requests.length, 1);
});

test('correction request stores only the selected clock-out time', () => {
  const { context, calls } = createContext();

  const request = context.createRequest('token', correctionPayload({ timeEnd: '18:15' }));

  assert.equal(request.TimeStart, '');
  assert.equal(request.TimeEnd, '18:15');
  assert.equal(calls.requests.length, 1);
});

test('correction request rejects both or neither time', () => {
  for (const times of [{}, { timeStart: '09:00', timeEnd: '18:00' }]) {
    const { context, calls } = createContext();

    assert.throws(
      () => context.createRequest('token', correctionPayload(times)),
      /Pilih tepat satu: koreksi jam masuk atau jam pulang/,
    );
    assert.equal(calls.requests.length, 0);
  }
});

test('approval updates only the selected time on an existing attendance row', () => {
  const row = {
    EmployeeID: 'EMP-1', Date: '2026-11-16', ShiftCode: 'MD1',
    CheckInTime: '09:00', CheckOutTime: '18:00', _row: 2,
  };
  const { context, calls } = createContext([row]);

  context.applyCorrection_({}, {
    RequestID: 'REQ-1', EmployeeID: 'EMP-1', DateStart: '2026-11-16',
    TimeStart: '', TimeEnd: '18:15',
  });

  assert.deepEqual(calls.textWrites, [{ row: 2, column: 11, value: '18:15' }]);
  assert.equal(calls.writes.some(write => write.column === 5), false);
  assert.equal(calls.writes.some(write => write.column === 8 && write.value === 'Valid'), false);
  assert.equal(calls.writes.some(write => write.column === 14 && write.value === 'Valid'), true);
});

test('approval keeps applying both times on legacy correction rows', () => {
  const row = {
    EmployeeID: 'EMP-1', Date: '2026-11-16', ShiftCode: 'MD1',
    CheckInTime: '09:00', CheckOutTime: '18:00', _row: 2,
  };
  const { context, calls } = createContext([row]);

  context.applyCorrection_({}, {
    RequestID: 'REQ-LEGACY', EmployeeID: 'EMP-1', DateStart: '2026-11-16',
    TimeStart: '09:15', TimeEnd: '18:15',
  });

  assert.deepEqual(calls.textWrites, [
    { row: 2, column: 5, value: '09:15' },
    { row: 2, column: 11, value: '18:15' },
  ]);
});

test('approval creates a partial attendance row when none exists', () => {
  const { context, calls } = createContext();

  context.applyCorrection_({}, {
    RequestID: 'REQ-2', EmployeeID: 'EMP-1', DateStart: '2026-11-16',
    TimeStart: '09:15', TimeEnd: '',
  });

  assert.equal(calls.attendance.length, 1);
  assert.equal(calls.attendance[0].CheckInTime, '09:15');
  assert.equal(calls.attendance[0].CheckInGps, 'Valid');
  assert.equal(calls.attendance[0].CheckOutTime, '');
  assert.equal(calls.attendance[0].CheckOutGps, '');
  assert.equal(calls.attendance[0].Status, 'On Time');
  assert.deepEqual(calls.textWrites, [{ row: 2, column: 5, value: '09:15' }]);
});

test('request form selects one correction target and sends its time in one legacy field', () => {
  assert.match(requestUiSource, /id="nr-correction-target"/);
  assert.match(requestUiSource, /<input type="time" lang="en-GB" class="input" id="nr-correction-time"/);
  assert.match(requestUiSource, /timeStart: values\.correctionTarget === 'checkIn' \? values\.correctionTime : ''/);
  assert.match(requestUiSource, /timeEnd: values\.correctionTarget === 'checkOut' \? values\.correctionTime : ''/);
  assert.match(coreSource, /r\.Type === 'Correction'[\s\S]*'Masuk: ' \+ tS[\s\S]*'Pulang: ' \+ tE/);
});

test('request time fields use native time pickers with an en-GB locale hint', () => {
  assert.equal((requestUiSource.match(/<input type="time" lang="en-GB" class="input" id="nr-(?:time-start|time-end|correction-time)"/g) || []).length, 5);
  assert.doesNotMatch(requestUiSource, /timePicker24_|<input type="text"[^>]*id="nr-(?:time-start|time-end|correction-time)"/);
  assert.match(formValidationSource, /RULE_TIME = \{ test: v => \/\^\(\[01\]\\d\|2\[0-3\]\):\[0-5\]\\d\$\//);
  assert.match(formValidationSource, /Format jam tidak valid \(HH:MM\)\./);
});
