import test from 'node:test';
import assert from 'node:assert/strict';

import { filterRequests, formatRequestDateRange, formatRequestTimeRange, toRequestView } from '../src/features/requests/requestModel.ts';

test('request adapter keeps the visible fields and maps employee identity', () => {
  assert.deepEqual(toRequestView({
    RequestID: 'REQ-1', EmployeeID: 'EMP-1', Type: 'SickLeave', DateSubmitted: '2026-10-23T04:00:00.000Z',
    DateStart: '2026-10-21', DateEnd: '2026-10-22', Attachment: true,
    Reason: 'Synthetic sick leave', Status: 'Pending',
  }, { 'EMP-1': { FullName: 'Dewi Lestari', Department: 'Service' } }), {
    id: 'REQ-1', employeeId: 'EMP-1', employee: 'Dewi Lestari', department: 'Service',
    type: 'SickLeave', submittedAt: '2026-10-23T04:00:00.000Z', startDate: '2026-10-21', endDate: '2026-10-22',
    timeStart: '', timeEnd: '', shift: '', shift2: '', colleagueId: '', colleagueName: '',
    hasAttachment: true, reason: 'Synthetic sick leave', status: 'Pending', approvedBy: '', approvedAt: '',
  });
});

test('request date and time ranges preserve single values and ranges', () => {
  assert.equal(formatRequestDateRange('2026-10-21', '2026-10-21'), '21 Okt 2026');
  assert.equal(formatRequestDateRange('2026-10-21', '2026-10-22'), '21 Okt 2026 – 22 Okt 2026');
  assert.equal(formatRequestTimeRange('09:00', '09:00'), '09:00');
  assert.equal(formatRequestTimeRange('09:00', '17:00'), '09:00 – 17:00');
});

test('request attachment presence accepts legacy file references without exposing them', () => {
  const request = toRequestView({ RequestID: 'REQ-3', Attachment: 'legacy-drive-reference' }, {});
  assert.equal(request.hasAttachment, true);
  assert.equal(Object.hasOwn(request, 'attachment'), false);
});

test('request filtering matches type tabs and visible text search', () => {
  const requests = [
    toRequestView({ RequestID: 'REQ-1', EmployeeID: 'EMP-1', Type: 'Leave', Reason: 'Family event', Status: 'Pending' }, {}),
    toRequestView({ RequestID: 'REQ-2', EmployeeID: 'EMP-2', Type: 'Overtime', Reason: 'Private event', Status: 'Approved' }, {}),
  ];
  assert.deepEqual(filterRequests(requests, 'Leave', 'family'), [requests[0]]);
  assert.deepEqual(filterRequests(requests, '', 'emp-2'), [requests[1]]);
});
