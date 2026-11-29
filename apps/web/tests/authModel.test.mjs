import test from 'node:test';
import assert from 'node:assert/strict';

import { toAuthProfile } from '../src/features/auth/authModel.ts';

test('React auth profile contains display data but excludes GAS and Worker credentials', () => {
  const profile = toAuthProfile({
    token: 'legacy-token',
    sessionSecret: 'worker-secret',
    username: 'dewi',
    fullName: 'Dewi Lestari',
    role: 'Manager',
    department: 'Operations',
    employeeId: 'EMP-12',
  });

  assert.deepEqual(profile, {
    username: 'dewi',
    fullName: 'Dewi Lestari',
    role: 'Manager',
    department: 'Operations',
    employeeId: 'EMP-12',
  });
  assert.equal('token' in profile, false);
  assert.equal('sessionSecret' in profile, false);
});

test('React auth profile normalizes missing display fields and rejects invalid sessions', () => {
  assert.deepEqual(toAuthProfile({ username: 'employee' }), {
    username: 'employee',
    fullName: 'employee',
    role: 'Employee',
    department: '-',
    employeeId: '',
  });
  assert.throws(() => toAuthProfile({ role: 'Manager' }), /Sesi login tidak valid/);
});
