import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const coreSource = await readFile(new URL('js-core.html', root), 'utf8');
const servicesSource = await readFile(new URL('js-services.html', root), 'utf8');

function sourceBetween(source, start, end, label) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.notEqual(first, -1, `${label} start exists`);
  assert.notEqual(last, -1, `${label} end exists`);
  return source.slice(first, last);
}

const readCacheSource = sourceBetween(
  coreSource,
  '    let SESSION_READ_CACHE =',
  '    /* =========================================================\n       APP STATE',
  'session read cache'
);
const employeeCacheFunctions = sourceBetween(
  coreSource,
  '    function refreshEmployeeCache()',
  '    function refreshPendingCount()',
  'employee cache functions'
);
const employeeAdapter = coreSource.match(/    function adaptEmployee\(e\) \{[\s\S]*?\n    \}/)?.[0];
const payrollAdapters = coreSource.match(/    function adaptPayrollRow\(r\)[^\n]*\n    function adaptPayslipRow\(r\)[^\n]*/)?.[0];
const cacheUserNameSource = coreSource.match(/    function cacheUserName_\(\)[^\n]*/)?.[0];
const cacheBustSource = sourceBetween(
  coreSource,
  '    function cacheBust(keyPrefix)',
  '    /* Sensitive legacy view reads',
  'cache invalidation'
);
const appStateSource = sourceBetween(coreSource, '    const AppState = {', '    const ROLE_PERMISSIONS =', 'app state');
const employeeServiceSource = servicesSource.match(/    const EmployeeService = \{[\s\S]*?\n    \};/)?.[0];
const payrollServiceSource = servicesSource.match(/    const PayrollService = \{[\s\S]*?\n    \};/)?.[0];
const dashboardServiceSource = servicesSource.match(/    const DashboardService = \{[\s\S]*?\n    \};/)?.[0];

assert.ok(employeeAdapter, 'employee adapter is present');
assert.ok(payrollAdapters, 'payroll adapters are present');
assert.ok(cacheUserNameSource, 'cache username helper is present');
assert.ok(employeeServiceSource, 'employee service is present');
assert.ok(payrollServiceSource, 'payroll service is present');
assert.ok(dashboardServiceSource, 'dashboard service is present');

function makeHarness() {
  const calls = [];
  const storageWrites = [];
  const responses = Object.create(null);
  const context = {
    GAS_TOKEN: null,
    EMPLOYEE_CACHE: [],
    EMP_BY_ID: {},
    EventBus: { emit() {} },
    console: { log() {} },
    localStorage: { getItem() { return null; }, setItem(key, value) { storageWrites.push({ key, value }); } },
    gasCall(name, ...args) {
      calls.push({ name, args });
      const queued = responses[name] && responses[name].length ? responses[name].shift() : [];
      if (queued && queued.error) return Promise.reject(queued.error);
      return Promise.resolve(typeof queued === 'function' ? queued(...args) : queued);
    },
  };
  const setup = [
    "const DATA_CACHE = {}; const CACHE_STORE_KEY = 'test-cache';",
    cacheUserNameSource,
    cacheBustSource,
    readCacheSource,
    employeeAdapter,
    payrollAdapters,
    employeeCacheFunctions,
    appStateSource,
    employeeServiceSource,
    payrollServiceSource,
    dashboardServiceSource,
    '({ AppState, EmployeeService, PayrollService, DashboardService })',
  ].join('\n');
  const app = vm.runInNewContext(setup, context);
  return {
    ...app,
    calls,
    context,
    storageWrites,
    respond(name, ...values) { responses[name] = values; },
    login(username, role, token) {
      app.AppState.token = token;
      context.GAS_TOKEN = token;
      app.AppState.setUser({ username, role });
    },
    logout() {
      app.AppState.setUser(null);
      app.AppState.token = null;
      context.GAS_TOKEN = null;
    },
    count(name) { return calls.filter(call => call.name === name).length; },
  };
}

test('employee directory and payroll reads reuse successful results within one session', async () => {
  const app = makeHarness();
  app.login('employee-a', 'Employee', 'session-a');
  app.respond('listEmployees', [{ EmployeeID: 'EMP-A', FullName: 'Synthetic A', Active: true }]);
  app.respond('listPayrollHistory', [{ PayrollID: 'PAY-A', Period: '2026-01' }]);
  app.respond('myPayslips', [{ PayslipID: 'SLIP-A', Period: '2026-01' }]);
  app.respond('getDashboardCore', { employees: [{ EmployeeID: 'EMP-A', FullName: 'Synthetic A', Active: true }] });

  const [employees1, employees2] = await Promise.all([app.EmployeeService.list(), app.EmployeeService.list()]);
  assert.equal(employees1[0].id, 'EMP-A');
  assert.equal(employees2[0].id, 'EMP-A');
  assert.equal((await app.EmployeeService.list())[0].id, 'EMP-A');
  await app.PayrollService.history();
  await app.PayrollService.history();
  await app.PayrollService.myPayslips();
  await app.PayrollService.myPayslips();
  await app.DashboardService.get();
  await app.DashboardService.get();

  assert.equal(app.count('listEmployees'), 1);
  assert.equal(app.count('listPayrollHistory'), 1);
  assert.equal(app.count('myPayslips'), 1);
  assert.equal(app.count('getDashboardCore'), 1);
  assert.equal(app.storageWrites.length, 0, 'sensitive read results are not persisted');
});

test('login dashboard bootstrap primes session-only cache without a duplicate RPC', async () => {
  const app = makeHarness();
  app.login('employee-a', 'Employee', 'session-a');
  app.DashboardService.prime({ todayShiftCode: 'M1', notifications: [], employees: [] });
  assert.equal((await app.DashboardService.get()).todayShiftCode, 'M1');
  assert.equal(app.count('getDashboardCore'), 0);
  assert.equal(app.count('getDashboardData'), 0);
  assert.equal(app.storageWrites.length, 0);
});

test('failed reads are not cached', async () => {
  const app = makeHarness();
  app.login('employee-a', 'Employee', 'session-a');
  app.respond('listEmployees', { error: new Error('synthetic RPC failure') }, [
    { EmployeeID: 'EMP-A', FullName: 'Synthetic A', Active: true },
  ]);

  await assert.rejects(app.EmployeeService.list(), /synthetic RPC failure/);
  assert.equal((await app.EmployeeService.list())[0].id, 'EMP-A');
  await app.EmployeeService.list();
  assert.equal(app.count('listEmployees'), 2);
});

test('different users, roles, and login sessions cannot reuse cached values', async () => {
  const app = makeHarness();
  app.respond('listEmployees',
    [{ EmployeeID: 'EMP-A', FullName: 'Synthetic A', Active: true }],
    [{ EmployeeID: 'EMP-B', FullName: 'Synthetic B', Active: true }],
    [{ EmployeeID: 'EMP-C', FullName: 'Synthetic C', Active: true }]
  );

  app.login('employee-a', 'Employee', 'session-a');
  assert.equal((await app.EmployeeService.list())[0].id, 'EMP-A');
  app.login('employee-b', 'Employee', 'session-b');
  assert.equal((await app.EmployeeService.list())[0].id, 'EMP-B');
  app.login('employee-b', 'Payroll', 'session-c');
  assert.equal((await app.EmployeeService.list())[0].id, 'EMP-C');

  assert.equal(app.count('listEmployees'), 3);
});

test('a pending read from an old session cannot repopulate the new session cache', async () => {
  const app = makeHarness();
  let resolveOldRead;
  const oldRead = new Promise(resolve => { resolveOldRead = resolve; });
  app.respond('listEmployees',
    () => oldRead,
    [{ EmployeeID: 'EMP-B', FullName: 'Synthetic B', Active: true }]
  );
  app.login('employee-a', 'Employee', 'session-a');
  const oldRequest = app.EmployeeService.list();
  await new Promise(resolve => setImmediate(resolve));

  app.login('employee-b', 'Employee', 'session-b');
  resolveOldRead([{ EmployeeID: 'EMP-A', FullName: 'Synthetic A', Active: true }]);
  await oldRequest;
  assert.equal(app.context.EMPLOYEE_CACHE.length, 0, 'old session results do not repopulate shared employee state');
  assert.equal((await app.EmployeeService.list())[0].id, 'EMP-B');
  await app.EmployeeService.list();
  assert.equal(app.count('listEmployees'), 2);
});

test('logout and a later login clear the previous session cache', async () => {
  const app = makeHarness();
  app.respond('myPayslips',
    [{ PayslipID: 'SLIP-A', Period: '2026-01', Net: 100 }],
    [{ PayslipID: 'SLIP-B', Period: '2026-01', Net: 200 }]
  );
  app.login('employee-a', 'Employee', 'session-a');
  assert.equal((await app.PayrollService.myPayslips())[0].net, 100);
  app.logout();
  app.login('employee-a', 'Employee', 'session-b');
  assert.equal((await app.PayrollService.myPayslips())[0].net, 200);
  assert.equal(app.count('myPayslips'), 2);
});

test('employee mutations invalidate the directory result', async () => {
  const app = makeHarness();
  app.login('admin-a', 'Administrator', 'session-admin');
  app.respond('listEmployees', ...Array.from({ length: 5 }, (_, i) => [
    { EmployeeID: `EMP-${i}`, FullName: `Synthetic ${i}`, Active: true },
  ]));

  await app.EmployeeService.list();
  await app.EmployeeService.add({ FullName: 'Synthetic Add' });
  await app.EmployeeService.list();
  await app.EmployeeService.update('EMP-1', { FullName: 'Synthetic Update' });
  await app.EmployeeService.list();
  await app.EmployeeService.deactivate('EMP-2');
  await app.EmployeeService.list();
  await app.EmployeeService.bulkImport([{ FullName: 'Synthetic Import' }]);
  await app.EmployeeService.list();

  assert.equal(app.count('listEmployees'), 5);
  assert.equal(app.count('addEmployee'), 1);
  assert.equal(app.count('updateEmployee'), 1);
  assert.equal(app.count('deactivateEmployee'), 1);
  assert.equal(app.count('bulkImportEmployees'), 1);
});

test('payroll import and publish invalidate history and payslip results', async () => {
  const app = makeHarness();
  app.login('payroll-a', 'Payroll', 'session-payroll');
  app.respond('listPayrollHistory', ...Array.from({ length: 3 }, (_, i) => [
    { PayrollID: `PAY-${i}`, Period: `2026-0${i + 1}` },
  ]));
  app.respond('myPayslips', ...Array.from({ length: 3 }, (_, i) => [
    { PayslipID: `SLIP-${i}`, Period: `2026-0${i + 1}` },
  ]));

  await app.PayrollService.history();
  await app.PayrollService.myPayslips();
  await app.PayrollService.import('2026-02', []);
  await app.PayrollService.history();
  await app.PayrollService.myPayslips();
  await app.PayrollService.publish('PAY-1');
  await app.PayrollService.history();
  await app.PayrollService.myPayslips();

  assert.equal(app.count('listPayrollHistory'), 3);
  assert.equal(app.count('myPayslips'), 3);
  assert.equal(app.count('importPayroll'), 1);
  assert.equal(app.count('publishPayroll'), 1);
});

test('sensitive legacy reads are memory-only and excluded from the persistent cache', () => {
  assert.doesNotMatch(readCacheSource, /localStorage|sessionStorage|indexedDB|caches\./i);
  assert.match(servicesSource, /return cachedSessionReadCall_\('dashboard', 60000/);
  assert.match(servicesSource, /cachedSessionReadCall_\('dashboard:full', 60000/);
  const prefixesMatch = coreSource.match(/const PERSIST_BLOCK_PREFIXES = (\[[^\]]+\]);/);
  assert.ok(prefixesMatch, 'persistent cache denylist exists');
  const blocked = vm.runInNewContext(prefixesMatch[1]);
  assert.ok(blocked.includes('emp:'));
  assert.ok(blocked.includes('pay:'));
  assert.ok(blocked.includes('dashboard'));
});
