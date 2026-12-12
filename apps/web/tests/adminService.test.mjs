import test from 'node:test';
import assert from 'node:assert/strict';

import { createAdministrationService } from '../src/services/administrationService.ts';

test('administration service keeps legacy RPC names and normalizes safe read rows', async () => {
  const calls = [];
  const rpc = {
    call: async (fn) => {
      calls.push(fn);
      if (fn === 'listUsers') return [{ Username: 'admin', FullName: 'Admin', Role: 'Administrator', Department: 'Dapur', EmployeeID: 'EMP-A', Active: 1 }];
      if (fn === 'listDepartments') return [{ DepartmentID: 'DEP0', Name: 'Dapur', Active: true }];
      if (fn === 'listPositions') return [{ PositionID: 'POS0', Name: 'Chef', Department: 'Dapur', Active: true }];
      if (fn === 'listAdminAnnouncements') return [{ AnnouncementID: 'ANN-1', Title: 'Info', BodyHtml: '<p>Isi</p>', Audience: 'ALL', Status: 'Draft', ExpiresAt: '', CreatedAt: '2026-10-23T00:00:00.000Z', PublishedAt: '', Author: 'admin', AuthorName: 'Admin' }];
      return [{ Code: 'M1', Name: 'Pagi', StartTime: '08:00', EndTime: '16:00', Active: true }];
    },
  };
  const service = createAdministrationService(rpc);

  assert.deepEqual(await service.users(), [{ username: 'admin', fullName: 'Admin', role: 'Administrator', department: 'Dapur', employeeId: 'EMP-A', active: true }]);
  assert.deepEqual(await service.departments(), [{ id: 'DEP0', name: 'Dapur', active: true }]);
  assert.deepEqual(await service.positions(), [{ id: 'POS0', name: 'Chef', department: 'Dapur', active: true }]);
  assert.deepEqual(await service.shifts(), [{ code: 'M1', name: 'Pagi', start: '08:00', end: '16:00', active: true }]);
  assert.deepEqual(await service.announcements(), [{ id: 'ANN-1', title: 'Info', bodyHtml: '<p>Isi</p>', audience: 'ALL', status: 'Draft', expiresAt: '', createdAt: '2026-10-23T00:00:00.000Z', publishedAt: '', author: 'Admin' }]);
  assert.deepEqual(calls, ['listUsers', 'listDepartments', 'listPositions', 'listShifts', 'listAdminAnnouncements']);
});

test('administration service treats missing optional values as empty display values', async () => {
  const service = createAdministrationService({
    call: async (fn) => fn === 'listUsers'
      ? [{ Username: null, FullName: undefined, Role: null, Department: null, EmployeeID: null, Active: 0 }]
      : [],
  });
  assert.deepEqual(await service.users(), [{ username: '', fullName: '', role: '', department: '', employeeId: '', active: false }]);
});
