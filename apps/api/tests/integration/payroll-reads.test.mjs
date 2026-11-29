import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = '2026-10-23T04:00:00.000Z';

function fakeEnv(db) {
  return {
    ENVIRONMENT: 'test', LOG_LEVEL: 'error',
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          bind(...params) {
            return {
              async first() { return statement.get(...params) || null; },
              async all() { return { results: statement.all(...params) }; },
              async run() {
                const result = statement.run(...params);
                return { success: true, meta: { changes: Number(result.changes) } };
              },
            };
          },
        };
      },
    },
  };
}

function seedEmployee(db, id, legacyId, number) {
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, ?)
  `).run(id, legacyId, number, `Synthetic ${number}`, NOW, NOW);
}

function seedUser(db, { id, role, employeeId = null, name }) {
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
  `).run(id, id, id, name, role, employeeId, NOW, NOW);
}

function seedRun(db, { id, period, status, importedAt, importedBy, employeeCount, totalCents, revision = 1 }) {
  db.prepare(`
    INSERT INTO payroll_runs
      (id, period_key, status, imported_at, imported_by_label, employee_count,
       legacy_total_amount_cents, revision, legacy_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, period, status, importedAt, importedBy, employeeCount, totalCents, revision, `LEGACY-${id}`, NOW, NOW);
}

function seedPayslip(db, { id, runId, employeeId, period, status, grossCents, deductionsCents, netCents }) {
  db.prepare(`
    INSERT INTO payslips
      (id, payroll_run_id, employee_id, period_key, gross_amount_cents,
       deductions_amount_cents, net_amount_cents, status, legacy_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, runId, employeeId, period, grossCents, deductionsCents, netCents, status, `LEGACY-${id}`, NOW, NOW);
}

async function sessionCookie(db, env, { id, role, employeeId = null, employeeLegacyId = '' }) {
  const name = `Synthetic ${role}`;
  seedUser(db, { id, role, employeeId, name });
  const issued = await createSession(env, new Request('https://api.example.test/api/auth/login'), {
    id, username: id, usernameNormalized: id, fullName: name, role,
    employeeId: employeeLegacyId, password_version: 1,
  }, { now: new Date() });
  return issued.cookie.split(';', 1)[0];
}

async function rpc(env, fn, args = [], cookie = '') {
  const headers = { 'content-type': 'application/json', origin: 'https://api.example.test' };
  if (cookie) headers.cookie = cookie;
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST', headers, body: JSON.stringify({ fn, args }),
  }), env);
}

function seedPayroll(db) {
  seedEmployee(db, 'emp-a', 'EMP-A', 'SYN-001');
  seedEmployee(db, 'emp-b', 'EMP-B', 'SYN-002');
  seedRun(db, {
    id: 'run-aug', period: '2026-08', status: 'Published', importedAt: '2026-08-31T02:00:00.000Z',
    importedBy: 'Synthetic Payroll', employeeCount: 2, totalCents: 1038000000,
  });
  seedRun(db, {
    id: 'run-sep', period: '2026-09', status: 'Draft', importedAt: '2026-09-30T02:00:00.000Z',
    importedBy: 'Synthetic Payroll', employeeCount: 1, totalCents: 1092149950,
  });
  seedPayslip(db, {
    id: 'slip-a-aug', runId: 'run-aug', employeeId: 'emp-a', period: '2026-08', status: 'Published',
    grossCents: 600000000, deductionsCents: 10000000, netCents: 590000000,
  });
  seedPayslip(db, {
    id: 'slip-b-aug', runId: 'run-aug', employeeId: 'emp-b', period: '2026-08', status: 'Published',
    grossCents: 500000000, deductionsCents: 50000000, netCents: 450000000,
  });
  seedPayslip(db, {
    id: 'slip-a-sep', runId: 'run-sep', employeeId: 'emp-a', period: '2026-09', status: 'Draft',
    grossCents: 700000000, deductionsCents: 10000050, netCents: 689999950,
  });
}

test('listPayrollHistory preserves the legacy row shape, imported-by snapshot, and newest-first order', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedPayroll(db);
  const cookie = await sessionCookie(db, env, { id: 'payroll-user', role: 'Payroll' });

  const response = await rpc(env, 'listPayrollHistory', [], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result[0], {
    PayrollID: 'LEGACY-run-sep', Period: '2026-09', ImportedBy: 'Synthetic Payroll',
    ImportedAt: '2026-09-30T02:00:00.000Z', EmployeeCount: 1, TotalAmount: 10921499.5, Status: 'Draft',
  });
  assert.deepEqual(payload.result.map((row) => row.Period), ['2026-09', '2026-08']);
  db.close();
});

test('listPayrollHistory is limited to Administrator and Payroll roles', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedPayroll(db);
  const cookie = await sessionCookie(db, env, { id: 'manager-user', role: 'Manager' });

  const response = await rpc(env, 'listPayrollHistory', [], cookie);
  assert.equal(response.status, 403);
  db.close();
});

test('myPayslips is scoped to the session employee and preserves drafts and amounts', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedPayroll(db);
  const cookie = await sessionCookie(db, env, {
    id: 'employee-user', role: 'Employee', employeeId: 'emp-a', employeeLegacyId: 'EMP-A',
  });

  const response = await rpc(env, 'myPayslips', [], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.result, [
    { PayslipID: 'LEGACY-slip-a-sep', Period: '2026-09', Gross: 7000000, Deductions: 100000.5, Net: 6899999.5, Status: 'Draft' },
    { PayslipID: 'LEGACY-slip-a-aug', Period: '2026-08', Gross: 6000000, Deductions: 100000, Net: 5900000, Status: 'Published' },
  ]);
  assert.ok(payload.result.every((row) => !JSON.stringify(row).includes('slip-b')));
  db.close();
});

test('myPayslips returns an empty list when the session has no linked employee', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedPayroll(db);
  const cookie = await sessionCookie(db, env, { id: 'unlinked-user', role: 'Employee' });

  const response = await rpc(env, 'myPayslips', [], cookie);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).result, []);
  db.close();
});

test('payroll RPC rejects legacy bearer-token arguments on the Worker session path', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const cookie = await sessionCookie(db, env, { id: 'payroll-token-user', role: 'Payroll' });

  const response = await rpc(env, 'listPayrollHistory', ['legacy-gas-token'], cookie);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Permintaan tidak valid.');
  db.close();
});
