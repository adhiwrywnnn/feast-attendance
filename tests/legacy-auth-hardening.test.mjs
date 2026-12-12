import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
import vm from 'node:vm';

const sheetSource = await readFile(new URL('../SheetService.gs', import.meta.url), 'utf8');
const authSource = await readFile(new URL('../AuthService.gs', import.meta.url), 'utf8');
const employeeSource = await readFile(new URL('../EmployeeService.gs', import.meta.url), 'utf8');
const rosterSource = await readFile(new URL('../RosterService.gs', import.meta.url), 'utf8');
const codeSource = await readFile(new URL('../Code.gs', import.meta.url), 'utf8');
const coreSource = await readFile(new URL('../js-core.html', import.meta.url), 'utf8');
const bootSource = await readFile(new URL('../js-boot.html', import.meta.url), 'utf8');
const servicesSource = await readFile(new URL('../js-services.html', import.meta.url), 'utf8');
const { onRequest: middleware } = await import('../functions/_middleware.ts');
const { onRequestPost: edgeLogin } = await import('../functions/api/auth/login.js');
const { onRequestPost: rpc } = await import('../functions/api/rpc.js');
const { onRequestPost: me } = await import('../functions/api/auth/me.js');
const { onRequestPost: logout } = await import('../functions/api/auth/logout.js');

function fixture() {
  const head = ['Username', 'FullName', 'PasswordHash', 'Salt', 'Role', 'Department', 'EmployeeID', 'ProfilePhoto', 'Active'];
  const rows = [['alice', 'Alice', 'sha256i$1000$hash', 'salt', 'Employee', 'Kitchen', 'EMP-1', 'large photo', true]];
  const entries = new Map();
  let cacheWrites = 0;
  const properties = new Map();
  const reads = [];
  const employees = [['EMP-1', true]];
  const employeeHead = ['EmployeeID', 'Active'];
  const employeeSheet = {
    getLastColumn: () => employeeHead.length,
    getLastRow: () => employees.length + 1,
    getRange(row, col, height = 1, width = 1) {
      return {
        getValues: () => (row === 1 ? [employeeHead] : employees.slice(row - 2, row - 2 + height))
          .map(values => values.slice(col - 1, col - 1 + width)),
        setValue(value) { employees[row - 2][col - 1] = value; return this; },
      };
    },
  };
  const sheet = {
    getLastColumn: () => head.length,
    getLastRow: () => rows.length + 1,
    getRange(row, col, height = 1, width = 1) {
      reads.push({ row, col, height, width });
      return {
        getValues: () => (row === 1 ? [head] : rows.slice(row - 2, row - 2 + height))
          .map(values => values.slice(col - 1, col - 1 + width)),
        setValue(value) {
          if (row === 1) head[col - 1] = value;
          else rows[row - 2][col - 1] = value;
          return this;
        },
        setFontWeight() { return this; },
      };
    },
    insertColumnAfter(col) { head.splice(col, 0, ''); rows.forEach(row => row.splice(col, 0, '')); },
    insertColumnBefore(col) { head.splice(col - 1, 0, ''); rows.forEach(row => row.splice(col - 1, 0, '')); },
    deleteColumn(col) { head.splice(col - 1, 1); rows.forEach(row => row.splice(col - 1, 1)); },
  };
  const cache = {
    get: key => entries.get(key) || null,
    put: (key, value) => { cacheWrites++; entries.set(key, value); },
    remove: key => entries.delete(key),
  };
  const context = {
    SHEET: { USERS: 'Users', EMPLOYEES: 'Employees' },
    SHEET_HEADERS: { Users: [...head] },
    CONFIG: { SESSION_TTL_SEC: 21600, LOGIN_LOCKOUT_THRESHOLD: 20, ROLES: ['Employee', 'Administrator', 'Payroll'] },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: name => name === 'Users' ? sheet : employeeSheet }), flush() {} },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    CacheService: { getScriptCache: () => cache },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => properties.get(key) || null,
      getProperties: () => Object.fromEntries(properties),
      setProperty: (key, value) => properties.set(key, value),
      deleteProperty: key => properties.delete(key),
    }) },
    Utilities: { getUuid: () => 'test-token', newBlob: value => ({ getBytes: () => [...Buffer.from(value, 'utf8')] }) },
    requireString_: value => String(value).trim(),
    logAudit_: () => {},
  };
  vm.runInNewContext(sheetSource, context, { filename: 'SheetService.gs' });
  vm.runInNewContext(authSource, context, { filename: 'AuthService.gs' });
  vm.runInNewContext(employeeSource, context, { filename: 'EmployeeService.gs' });
  context.verifyPassword_ = (password, _salt, hash) =>
    hash === 'sha256i$1000$hash' ? password === 'correct' : password === 'new-password';
  return { context, entries, properties, head, rows, employees, reads, get cacheWrites() { return cacheWrites; } };
}

function optimisticFixture({ csrf = 'feast_csrf=synthetic-csrf', profile, response } = {}) {
  const storage = new Map();
  const elements = new Map();
  const timers = [];
  const payload = profile === undefined
    ? { username: 'alice', fullName: 'Alice', role: 'Employee', department: 'Kitchen', employeeId: 'EMP-1', savedAt: Date.now() }
    : profile;
  if (payload) storage.set('feast_optimistic_profile', JSON.stringify(payload));
  let resolveResponse;
  const pending = response || new Promise(resolve => { resolveResponse = resolve; });
  let fetches = 0;
  let cleared = 0;
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      style: {}, classList: { add() {}, remove() {} }, textContent: '', innerHTML: '',
      addEventListener() {}, reset() {},
    });
    return elements.get(selector);
  };
  const context = {
    localStorage: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    document: { cookie: csrf }, location: { hash: '' },
    ROLE_PERMISSIONS: { Employee: ['dashboard'], Administrator: ['dashboard', 'administration'] },
    ROLE_LABEL: { Employee: 'Karyawan', Administrator: 'Administrator' },
    AppState: { user: null, sessionGeneration: 0, setUser(user) { this.user = user; this.sessionGeneration++; } },
    $: element,
    escapeHtml: value => String(value),
    initials: () => 'A',
    renderSidebar() {}, renderBottomNav() {}, renderBreadcrumb() {},
    clearPersistedCacheForCurrentUser_: () => { cleared++; },
    clearSensitivePersistedCache_() {},
    cacheBust() {}, loadPersistedCache_() {}, updateNotifDot() {}, refreshAnnouncementBadge() {},
    navigate: () => Promise.resolve(), scheduleAfterDashboardPaint_() {},
    setTimeout: callback => { timers.push(callback); return timers.length; },
    Toast: { show() {} },
    isSessionExpiredMessage_: message => /Sesi tidak valid|Sesi kedaluwarsa/.test(message || ''),
    fetch: () => { fetches++; return pending; },
    AuthService: { getProfilePhoto: () => Promise.resolve({}), logout: () => new Promise(() => {}) },
    window: {}, GAS_TOKEN: null, EMPLOYEE_CACHE: [], EMP_BY_ID: {}, PENDING_COUNT: 0,
    validateField: () => true, RULE_REQUIRED: {},
  };
  const core = coreSource.slice(coreSource.indexOf('    const OPTIMISTIC_PROFILE_KEY'), coreSource.indexOf('    const ROLE_LABEL'));
  const boot = bootSource.slice(bootSource.indexOf('    let sessionRestoreEpoch_'), bootSource.indexOf("    document.addEventListener('click'"));
  vm.runInNewContext(core + '\n' + boot, context);
  return { context, storage, element, resolveResponse, get fetches() { return fetches; }, get cleared() { return cleared; } };
}

test('optimistic restore renders immediately and removes profile and cached state on 401', async () => {
  const f = optimisticFixture();
  assert.equal(f.fetches, 1);
  assert.equal(f.context.AppState.user.username, 'alice');
  assert.match(f.element('#app-main').innerHTML, /Selamat datang, Alice/);
  assert.deepEqual([...f.context.AppState.permissions], ['dashboard']);
  f.resolveResponse(new Response('', { status: 401 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.context.AppState.user, null);
  assert.equal(f.storage.has('feast_optimistic_profile'), false);
  assert.equal(f.cleared, 1);
  assert.equal(f.element('#login-screen').style.display, 'flex');
});

test('optimistic profile is allowlisted and absent, stale or invalid cookies do not restore', () => {
  const f = optimisticFixture({ csrf: '' });
  f.context.saveOptimisticProfile_({
    username: 'alice', fullName: 'Alice', role: 'Employee', department: 'Kitchen', employeeId: 'EMP-1',
    token: 'secret-token', password: 'secret-password', hash: 'secret-hash',
  });
  const stored = JSON.parse(f.storage.get('feast_optimistic_profile'));
  assert.deepEqual(Object.keys(stored).sort(), ['department', 'employeeId', 'fullName', 'role', 'savedAt', 'username'].sort());
  assert.doesNotMatch(JSON.stringify(stored), /secret/);
  assert.equal(f.context.AppState.user, null);
  const expired = optimisticFixture({ profile: { ...stored, savedAt: Date.now() - 21600000 } });
  assert.equal(expired.context.AppState.user, null);
  assert.equal(expired.storage.has('feast_optimistic_profile'), false);
});

test('logout removes optimistic profile immediately before server logout completes', () => {
  const f = optimisticFixture();
  const logout = bootSource.match(/    function doLogout\(\) \{[\s\S]*?\n    \}/);
  assert.ok(logout);
  vm.runInNewContext(logout[0] + '\ndoLogout();', f.context);
  assert.equal(f.storage.has('feast_optimistic_profile'), false);
});

test('a late bootstrap 401 cannot reset a newer session', async () => {
  const f = optimisticFixture();
  vm.runInNewContext('sessionRestoreEpoch_++; AppState.setUser({ username: "new-user" });', f.context);
  f.resolveResponse(new Response('', { status: 401 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.context.AppState.user.username, 'new-user');
  assert.equal(f.cleared, 0);
});

test('bootstrap accepts authoritative user and clears the prior user cache when identity differs', async () => {
  const f = optimisticFixture();
  f.resolveResponse(Response.json({ ok: true, result: {
    username: 'bob', fullName: 'Bob', role: 'Administrator', employeeId: 'EMP-2', department: 'Office',
  } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.context.AppState.user.username, 'bob');
  assert.deepEqual([...f.context.AppState.permissions], ['dashboard', 'administration']);
  assert.equal(f.cleared, 1);
  assert.equal(JSON.parse(f.storage.get('feast_optimistic_profile')).username, 'bob');
});

test('GAS session-expired error in an HTTP 200 bootstrap also resets optimistic state', async () => {
  const f = optimisticFixture();
  f.resolveResponse(Response.json({ ok: false, error: 'Sesi kedaluwarsa. Silakan login ulang.' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.context.AppState.user, null);
  assert.equal(f.storage.has('feast_optimistic_profile'), false);
});

test('sensitive persisted caches are removed without deleting unrelated cache entries', () => {
  let stored = JSON.stringify({ 'alice:dashboard': { v: 'private' }, 'bob:pay:slips': { v: 'private' }, 'alice:cfg:loc': { v: 'public' } });
  const fn = coreSource.match(/    function clearSensitivePersistedCache_\(\) \{[\s\S]*?\n    \}/);
  assert.ok(fn);
  const prefixes = coreSource.match(/    const PERSIST_BLOCK_PREFIXES = .*/);
  const context = {
    localStorage: { getItem: () => stored, setItem: (_key, value) => { stored = value; } },
  };
  vm.runInNewContext(`const CACHE_STORE_KEY = 'feast_cache_v1';\n${prefixes[0]}\n${fn[0]}\nclearSensitivePersistedCache_();`, context);
  assert.deepEqual(Object.keys(JSON.parse(stored)), ['alice:cfg:loc']);
});

test('GAS ping warms user cache without exposing user data or creating a session', () => {
  let warmCalls = 0;
  const fail = () => { throw new Error('properties were accessed'); };
  const context = {
    PropertiesService: new Proxy({}, { get: fail }),
    cachedAuthUsers_: () => { warmCalls++; return [{ PasswordHash: 'synthetic-secret-hash' }]; },
    CacheService: { getScriptCache: () => ({ get: () => '[cached]' }) },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: text => ({ text, setMimeType() { return this; } }),
    },
  };
  vm.runInNewContext(codeSource, context);
  const post = JSON.parse(context.doPost({ postData: { contents: '{"fn":"ping","args":[]}' } }).text);
  const get = JSON.parse(context.doGet({ parameter: { ping: '1' } }).text);
  assert.equal(post.ok, true);
  assert.equal(get.ok, true);
  assert.equal(typeof post.pong, 'number');
  assert.equal(typeof get.pong, 'number');
  assert.equal(warmCalls, 2);
  assert.doesNotMatch(JSON.stringify([post, get]), /synthetic-secret-hash|PasswordHash/);
});

test('login bootstrap obtains a session and dashboard in one GAS invocation without exposing its token', async () => {
  const { context } = fixture();
  context.ContentService = {
    MimeType: { JSON: 'json' },
    createTextOutput: text => ({ text, setMimeType() { return this; } }),
  };
  vm.runInNewContext(codeSource, context);
  context.getDashboardDataForSession_ = () => ({
    todayShiftCode: 'M1', todayRecord: { Status: 'On Time' }, notifications: [],
  });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async (_url, options) => {
      calls++;
      const body = JSON.parse(options.body);
      assert.equal(body.fn, 'loginWithDashboard');
      return new Response(context.doPost({ postData: { contents: options.body } }).text, { headers: { 'content-type': 'application/json' } });
    };
    const request = new Request('https://example.test/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'correct', bootstrap: true }),
    });
    const response = await edgeLogin({ request, env: { GAS_EXEC_URL: 'https://gas.example.test' } });
    const body = await response.json();
    assert.equal(calls, 1);
    assert.equal(body.ok, true);
    assert.equal(body.result.dashboard.todayShiftCode, 'M1');
    assert.doesNotMatch(JSON.stringify(body), /test-token/);
    assert.ok(response.headers.getSetCookie().some(cookie => cookie.startsWith('feast_session=test-token;') && cookie.includes('HttpOnly')));
    assert.equal(context.requireSession('test-token').username, 'alice');
    const cacheSource = coreSource.slice(coreSource.indexOf('    let SESSION_READ_CACHE ='), coreSource.indexOf('    /* =========================================================\n       APP STATE'));
    const service = servicesSource.match(/    const DashboardService = \{[\s\S]*?\n    \};/);
    assert.ok(service);
    let rpcCalls = 0;
    const browser = {
      AppState: { user: body.result, sessionGeneration: 1 },
      gasCall: () => { rpcCalls++; throw new Error('unexpected dashboard RPC'); },
      EMPLOYEE_CACHE: [], EMP_BY_ID: {}, adaptEmployee: x => x,
    };
    const dashboard = vm.runInNewContext(cacheSource + '\n' + service[0] + '\nDashboardService;', browser);
    dashboard.prime(body.result.dashboard);
    assert.equal((await dashboard.get()).todayShiftCode, 'M1');
    assert.equal(rpcCalls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('bootstrap gracefully falls back only when the older GAS endpoint is absent', async () => {
  const { context } = fixture();
  const originalFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body.fn);
      if (body.fn === 'loginWithDashboard') return Response.json({ ok: false, error: 'Endpoint tidak dikenal: loginWithDashboard' });
      return Response.json({ ok: true, result: context.login(...body.args) });
    };
    const request = new Request('https://example.test/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'correct', bootstrap: true }),
    });
    const response = await edgeLogin({ request, env: { GAS_EXEC_URL: 'https://gas.example.test' } });
    assert.equal((await response.json()).ok, true);
    assert.deepEqual(calls, ['loginWithDashboard', 'login']);
  } finally { globalThis.fetch = originalFetch; }
});

test('dashboard failure does not invalidate a successful GAS login', () => {
  const { context } = fixture();
  vm.runInNewContext(codeSource, context);
  context.getDashboardDataForSession_ = () => { throw new Error('synthetic dashboard failure'); };
  const result = context.loginWithDashboard('alice', 'correct');
  assert.equal(result.dashboard, null);
  assert.equal(context.requireSession(result.session.token).username, 'alice');
});

test('login bootstrap reuses one spreadsheet handle throughout the execution', () => {
  const { context } = fixture();
  const active = context.SpreadsheetApp.getActiveSpreadsheet;
  let opens = 0;
  context.SpreadsheetApp.getActiveSpreadsheet = () => { opens++; return active(); };
  vm.runInNewContext(codeSource, context);
  context.getDashboardDataForSession_ = () => {
    context.sheet_('Users');
    context.sheet_('Employees');
    return { pendingCount: 0 };
  };
  assert.equal(context.loginWithDashboard('alice', 'correct').session.username, 'alice');
  assert.equal(opens, 1);
  context.sheet_('Users');
  assert.equal(opens, 2, 'the handle must not leak outside the bootstrap execution');
});

test('failed bootstrap releases its spreadsheet handle', () => {
  const { context } = fixture();
  const active = context.SpreadsheetApp.getActiveSpreadsheet;
  let opens = 0;
  context.SpreadsheetApp.getActiveSpreadsheet = () => { opens++; return active(); };
  vm.runInNewContext(codeSource, context);
  assert.throws(() => context.loginWithDashboard('alice', 'wrong'), /Username atau password salah/);
  assert.equal(opens, 1);
  context.sheet_('Users');
  assert.equal(opens, 2);
});

test('cold dashboard reads needed data without prewarming unrelated sheets', () => {
  const context = {
    CacheService: { getScriptCache: () => ({ get: () => null }) },
    SHEET: { EMPLOYEES: 'Employees', REQUESTS: 'Requests', SHIFTS: 'ShiftMaster' },
    warmSharedCaches_: () => { throw new Error('unexpected speculative warm'); },
    cacheKey_: name => name,
    cachedGetAll_: () => [],
    fmtDateOnly: () => '2026-11-28',
  };
  let warms = 0;
  context.warmSharedCaches_ = () => { warms++; };
  vm.runInNewContext(codeSource, context);
  const result = context.getDashboardCoreForSession_({ role: 'Employee', employeeId: '' });
  assert.equal(result.pendingCount, 0);
  assert.equal(warms, 0);
});

test('bootstrap checks revocation before loading dashboard data', () => {
  const { context } = fixture();
  vm.runInNewContext(codeSource, context);
  const login = context.login;
  let dashboardCalls = 0;
  context.login = (...args) => {
    const session = login(...args);
    context.bumpSessionVersion_('alice');
    return session;
  };
  context.getDashboardDataForSession_ = () => { dashboardCalls++; return {}; };
  assert.throws(() => context.loginWithDashboard('alice', 'correct'), /Sesi kedaluwarsa/);
  assert.equal(dashboardCalls, 0);
});

test('real user-cache warmup refills a miss and never includes user fields in ping response', () => {
  const f = fixture();
  f.context.ContentService = {
    MimeType: { JSON: 'json' },
    createTextOutput: text => ({ text, setMimeType() { return this; } }),
  };
  vm.runInNewContext(codeSource, f.context);
  assert.equal(f.entries.has('auth_users_v1'), false);
  const result = JSON.parse(f.context.doPost({ postData: { contents: '{"fn":"ping"}' } }).text);
  assert.equal(result.ok, true);
  assert.ok(f.entries.has('auth_users_v1'));
  assert.doesNotMatch(JSON.stringify(result), /alice|PasswordHash|hash|salt/i);
});

test('ping reports failure without leaking details when user cache cannot be warmed', () => {
  const context = {
    cachedAuthUsers_: () => { throw new Error('synthetic private failure'); },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: text => ({ text, setMimeType() { return this; } }),
    },
  };
  vm.runInNewContext(codeSource, context);
  const result = JSON.parse(context.doGet({ parameter: { ping: '1' } }).text);
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /private|failure/);
});

test('warmup setup is idempotent and WITA time gate skips 00:00–07:59', () => {
  let hour = '07';
  const triggers = [];
  const context = {
    Utilities: { formatDate: (_date, zone, format) => { assert.equal(zone, 'Asia/Makassar'); assert.equal(format, 'HH'); return hour; } },
    ScriptApp: {
      EventType: { CLOCK: 'clock' },
      getProjectTriggers: () => triggers,
      newTrigger: name => ({ timeBased: () => ({ everyMinutes: minutes => ({ create() {
        assert.equal(minutes, 5);
        triggers.push({ getHandlerFunction: () => name, getEventType: () => 'clock' });
      } }) }) }),
      deleteTrigger: trigger => { triggers.splice(triggers.indexOf(trigger), 1); },
    },
  };
  vm.runInNewContext(codeSource, context);
  assert.equal(context.warmupKeepAlive_(), undefined);
  hour = '08';
  assert.equal(typeof context.warmupKeepAlive_(), 'number');
  hour = '23';
  assert.equal(typeof context.warmupKeepAlive_(), 'number');
  assert.equal(context.setupWarmupTrigger_().created, true);
  assert.equal(context.setupWarmupTrigger_().created, false);
  assert.equal(triggers.length, 1);
  assert.equal(context.removeWarmupTrigger_().removed, 1);
  assert.equal(context.removeWarmupTrigger_().removed, 0);
});

test('sheet and roster caches never read or write PropertiesService on cache misses', () => {
  const { context } = fixture();
  context.PropertiesService.getScriptProperties = () => { throw new Error('properties must not be used'); };
  context.CacheService.getScriptCache = () => ({
    get() { throw new Error('cache unavailable'); },
    put() { throw new Error('cache unavailable'); },
  });
  context.getAll = () => [{ source: 'sheet' }];
  assert.equal(context.cachedGetAll_('Employees')[0].source, 'sheet');
  context.ss_ = () => ({ getId: () => 'synthetic' });
  context.ScriptApp = { getOAuthToken: () => 'synthetic' };
  context.UrlFetchApp = { fetch: () => ({
    getResponseCode: () => 200,
    getContentText: () => JSON.stringify({ valueRanges: [{ values: [['Name'], ['Synthetic']] }] }),
  }) };
  assert.doesNotThrow(() => context.batchCachedGetAll_(['Employees']));
  vm.runInNewContext(rosterSource, context, { filename: 'RosterService.gs' });
  context.getEmployeeRows_ = () => [{ name: 'Synthetic', employeeId: '1', rowNum: 3, cells: ['M1'] }];
  assert.equal(context.cachedEmployeeRows_()[0].name, 'Synthetic');
});

test('quota cleanup deletes only fallback caches and expired well-formed sessions', () => {
  const { context, properties } = fixture();
  const entries = {
    'm:Employees': 'synthetic-cache',
    roster_grid_tier2: 'synthetic-roster',
    'sess_expired': JSON.stringify({ exp: Date.now() - 1000 }),
    'sess_active': JSON.stringify({ exp: Date.now() + 60000 }),
    'sess_invalid': '{bad-json',
    'sess_missing_exp': JSON.stringify({ session: {} }),
    'sessver_alice': JSON.stringify({ v: 'synthetic-version', exp: Date.now() - 1000 }),
    secret: 'synthetic-secret',
  };
  for (const [key, value] of Object.entries(entries)) properties.set(key, value);
  const result = context.cleanupPropertiesQuota_();
  assert.equal(result.deletedCacheKeys, 2);
  assert.equal(result.deletedExpiredSessions, 1);
  assert.ok(result.estimatedBytesBefore > result.estimatedBytesAfter);
  for (const key of ['m:Employees', 'roster_grid_tier2', 'sess_expired']) assert.equal(properties.has(key), false);
  for (const key of ['sess_active', 'sess_invalid', 'sess_missing_exp', 'sessver_alice', 'secret']) assert.equal(properties.get(key), entries[key]);
  assert.doesNotMatch(JSON.stringify(result), /synthetic|alice|sess_/);
  const again = context.cleanupPropertiesQuota_();
  assert.equal(again.deletedCacheKeys + again.deletedExpiredSessions, 0);
});

test('quota cleanup rechecks session expiry while holding the session write lock', () => {
  const { context, properties } = fixture();
  properties.set('sess_refresh', JSON.stringify({ exp: Date.now() - 1000 }));
  const original = context.PropertiesService.getScriptProperties;
  context.PropertiesService.getScriptProperties = () => {
    const store = original();
    return { ...store, getProperties() {
      const snapshot = store.getProperties();
      properties.set('sess_refresh', JSON.stringify({ exp: Date.now() + 60000 }));
      return snapshot;
    } };
  };
  assert.equal(context.cleanupPropertiesQuota_().deletedExpiredSessions, 0);
  assert.ok(properties.has('sess_refresh'));
});

test('login caches projected fields without reading or storing photos', () => {
  const f = fixture();
  const { context, entries, reads } = f;
  const session = context.login('alice', 'correct');
  assert.equal(session.username, 'alice');
  const cached = entries.get('auth_users_v1');
  assert.ok(cached);
  assert.doesNotMatch(cached, /ProfilePhoto|large photo/);
  assert.equal(reads.some(r => r.row > 1 && r.col <= 8 && r.col + r.width > 8), false);
  const cacheWrites = f.cacheWrites;
  context.login('alice', 'correct');
  assert.equal(f.cacheWrites, cacheWrites);
  assert.equal(context.requireSession(session.token).username, 'alice');
});

test('login fails rather than issuing an unusable session when storage rejects the write', () => {
  const { context } = fixture();
  const original = context.PropertiesService.getScriptProperties;
  context.PropertiesService.getScriptProperties = () => {
    const store = original();
    return { ...store, setProperty(key, value) {
      if (key.startsWith('sess_')) throw new Error('synthetic storage failure');
      return store.setProperty(key, value);
    } };
  };
  assert.throws(() => context.login('alice', 'correct'), /sesi.*tersedia/i);
});

test('login fails if the session write cannot be read back intact', () => {
  const { context } = fixture();
  const original = context.PropertiesService.getScriptProperties;
  context.PropertiesService.getScriptProperties = () => {
    const store = original();
    return { ...store, getProperty(key) {
      if (key.startsWith('sess_')) return null;
      return store.getProperty(key);
    } };
  };
  assert.throws(() => context.login('alice', 'correct'), /sesi.*tersedia/i);
});

test('legacy edgeLogin also refuses a session when storage fails', () => {
  const { context } = fixture();
  context.requireEdgeAuthSecret_ = () => {};
  const original = context.PropertiesService.getScriptProperties;
  context.PropertiesService.getScriptProperties = () => ({
    ...original(),
    setProperty() { throw new Error('synthetic storage failure'); },
  });
  assert.throws(() => context.edgeLogin('alice', { username: 'alice', role: 'Employee' }, 'secret', '0'), /sesi.*tersedia/i);
});

test('login rejects an old cached password and uses the current role', () => {
  const { context, rows } = fixture();
  context.login('alice', 'correct');
  rows[0][4] = 'Payroll';
  assert.equal(context.login('alice', 'correct').role, 'Payroll');
  rows[0][2] = 'sha256i$1000$new-hash';
  assert.throws(() => context.login('alice', 'correct'), /Username atau password salah/);
  context.invalidateSheetCache_('Users');
  assert.equal(context.login('alice', 'new-password').role, 'Payroll');
});

test('stale active KV cannot authenticate an old password after a GAS password change', async () => {
  const { context, rows } = fixture();
  context.login('alice', 'correct');
  rows[0][2] = 'sha256i$1000$new-hash';
  const originalFetch = globalThis.fetch;
  let gasCalls = 0;
  try {
    globalThis.fetch = async (_url, options) => {
      gasCalls++;
      const body = JSON.parse(options.body);
      try { return Response.json({ ok: true, result: context.login(...body.args) }); }
      catch (error) { return Response.json({ ok: false, error: error.message }); }
    };
    const env = {
      GAS_EXEC_URL: 'https://gas.example.test',
      EDGE_AUTH_SECRET: 'test-secret-at-least-24-characters',
      EDGE_TOKEN_ENABLED: 'true',
      AUTH_KV: { get: async () => JSON.stringify({ active: true, profile: { username: 'alice' }, pv: '0' }), put: async () => {} },
    };
    const request = new Request('https://example.test/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'correct' }),
    });
    const response = await edgeLogin({ request, env });
    assert.equal((await response.json()).ok, false);
    assert.equal(response.headers.getSetCookie().length, 0);
    assert.equal(gasCalls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('session reads use the cached projection and apply the latest cached role', () => {
  const { context, rows, reads } = fixture();
  const session = context.login('alice', 'correct');
  const before = reads.length;
  assert.equal(context.requireSession(session.token).role, 'Employee');
  assert.equal(context.requireSession(session.token).role, 'Employee');
  assert.equal(reads.length, before);
  rows[0][4] = 'Payroll';
  context.invalidateSheetCache_('Users');
  assert.equal(context.requireSession(session.token).role, 'Payroll');
});

test('manual account edits remain cached until invalidation; login still checks the Sheet', () => {
  const { context, rows } = fixture();
  const session = context.login('alice', 'correct');
  context.verifyEdgeSession_ = () => ({ username: 'alice' });
  assert.equal(context.requireSession('edge.test.signature').username, 'alice');
  rows[0][8] = false;
  assert.throws(() => context.login('alice', 'correct'), /Sesi tidak valid/);
  assert.equal(context.requireSession(session.token).username, 'alice');
  context.invalidateSheetCache_('Users');
  assert.throws(() => context.requireSession(session.token), /Sesi tidak valid/);
  assert.throws(() => context.requireRole('edge.test.signature', ['Employee']), /Sesi tidak valid/);
  rows[0][8] = 'TRUE';
  context.invalidateSheetCache_('Users');
  assert.equal(context.requireSession(session.token).username, 'alice');
  rows.push([...rows[0]]);
  context.invalidateSheetCache_('Users');
  assert.throws(() => context.requireSession(session.token), /Sesi tidak valid/);
});

test('header checks retain cache unless structure changes and user writes invalidate projection', () => {
  const { context, entries, head } = fixture();
  context.cachedAuthUsers_();
  context.ensureHeaders_('Users', context.SHEET_HEADERS.Users);
  assert.ok(entries.has('auth_users_v1'));
  head.push('Extra');
  context.ensureHeaders_('Users', [...context.SHEET_HEADERS.Users, 'Added']);
  assert.equal(entries.has('auth_users_v1'), false);
  context.cachedAuthUsers_();
  context.invalidateSheetCache_('Users');
  assert.equal(entries.has('auth_users_v1'), false);
});

test('a cache miss or unavailable cache falls back to the Sheet without photos', () => {
  const { context, reads } = fixture();
  context.CacheService.getScriptCache = () => ({
    get() { throw new Error('unavailable'); },
    put() { throw new Error('unavailable'); },
    remove() { throw new Error('unavailable'); },
  });
  assert.equal(context.login('alice', 'correct').username, 'alice');
  assert.equal(reads.some(r => r.row > 1 && r.col <= 8 && r.col + r.width > 8), false);
});

test('missing Active header fails closed for an existing session', () => {
  const { context, head } = fixture();
  const session = context.login('alice', 'correct');
  head[8] = 'Missing';
  context.invalidateSheetCache_('Users');
  assert.throws(() => context.requireSession(session.token), /Kolom pengguna tidak ditemukan/);
});

test('deactivating an employee disables every linked account and revokes existing sessions', () => {
  const { context, rows, employees, entries } = fixture();
  const session = context.login('alice', 'correct');
  rows.push(['bob', 'Bob', 'sha256i$1000$hash', 'salt', 'Employee', 'Kitchen', 'EMP-1', '', true]);
  context.invalidateSheetCache_('Users');
  const bob = context.login('bob', 'correct');
  // Use a distinct stored token for Bob, since the fixture UUID is deterministic.
  const bobRecord = JSON.parse(context.kvGet_('sess_' + bob.token));
  bobRecord.session.token = 'bob-token';
  context.kvPut_('sess_bob-token', JSON.stringify(bobRecord));
  const aliceRecord = { session: { ...session }, exp: Date.now() + 60000 };
  context.kvPut_('sess_alice-token', JSON.stringify(aliceRecord));
  context.requireRole = () => ({ username: 'admin', role: 'Administrator' });
  context.deactivateEmployee('admin-token', 'EMP-1');
  assert.equal(employees[0][1], false);
  assert.equal(rows[0][8], false);
  assert.equal(rows[1][8], false);
  assert.equal(entries.has('auth_users_v1'), false);
  assert.throws(() => context.requireSession('alice-token'), /Sesi kedaluwarsa/);
  assert.throws(() => context.requireSession('bob-token'), /Sesi kedaluwarsa/);
  assert.throws(() => context.login('alice', 'correct'), /Sesi tidak valid/);
});

test('deactivation revokes a real signed edge session even if the projection cache is stale', () => {
  const { context, entries } = fixture();
  context.login('alice', 'correct');
  const secret = 'test-secret-at-least-24-characters';
  context.edgeAuthSecret_ = () => secret;
  context.Utilities.computeHmacSha256Signature = (text, key) => [...createHmac('sha256', key).update(text).digest()];
  context.Utilities.base64EncodeWebSafe = bytes => Buffer.from(bytes).toString('base64url');
  context.Utilities.base64DecodeWebSafe = value => [...Buffer.from(value, 'base64url')];
  context.Utilities.newBlob = bytes => ({ getDataAsString: () => Buffer.from(bytes).toString('utf8') });
  const payload = Buffer.from(JSON.stringify({
    iss: 'feast-edge-auth', username: 'alice', role: 'Employee', pv: '0',
    exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString('base64url');
  const token = `edge.${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
  assert.equal(context.requireSession(token).username, 'alice');
  const staleProjection = entries.get('auth_users_v1');
  context.requireRole = () => ({ username: 'admin', role: 'Administrator' });
  context.deactivateEmployee('admin-token', 'EMP-1');
  entries.set('auth_users_v1', staleProjection);
  assert.throws(() => context.requireSession(token), /Sesi kedaluwarsa/);
});

test('deactivation fails closed when session revocation cannot be stored', () => {
  const { context, rows, employees } = fixture();
  context.login('alice', 'correct');
  context.requireRole = () => ({ username: 'admin', role: 'Administrator' });
  const original = context.PropertiesService.getScriptProperties;
  context.PropertiesService.getScriptProperties = () => {
    const store = original();
    return { ...store, setProperty() { throw new Error('store unavailable'); } };
  };
  assert.throws(() => context.deactivateEmployee('admin-token', 'EMP-1'), /store unavailable/);
  assert.equal(rows[0][8], true);
  assert.equal(employees[0][1], true);
});

test('edge login cannot issue a token from a stale active KV record after deactivation', async () => {
  const { context } = fixture();
  context.login('alice', 'correct');
  context.requireRole = () => ({ username: 'admin', role: 'Administrator' });
  context.deactivateEmployee('admin-token', 'EMP-1');
  const originalFetch = globalThis.fetch;
  let gasCalls = 0;
  let record = { active: true, pv: '0', profile: { username: 'alice' } };
  try {
    globalThis.fetch = async (_url, options) => {
      gasCalls++;
      const body = JSON.parse(options.body);
      assert.equal(body.fn, 'login');
      let result;
      try { result = { ok: true, result: context.login(...body.args) }; }
      catch (error) { result = { ok: false, error: error.message }; }
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
    };
    const env = {
      GAS_EXEC_URL: 'https://gas.example.test',
      EDGE_AUTH_SECRET: 'test-secret-at-least-24-characters',
      EDGE_TOKEN_ENABLED: 'true',
      AUTH_KV: { get: async () => JSON.stringify(record), put: async () => {} },
    };
    const request = () => new Request('https://example.test/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'correct' }),
    });
    const response = await edgeLogin({ request: request(), env });
    assert.equal((await response.json()).ok, false);
    assert.equal(gasCalls, 1);
    record = { active: false };
    const inactive = await edgeLogin({ request: request(), env });
    assert.equal((await inactive.json()).ok, false);
    assert.equal(gasCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('RPC never serves old shared or per-user edge cache entries', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  let calls = 0;
  let cacheReads = 0;
  try {
    globalThis.caches = { default: { match: async () => {
      cacheReads++;
      return new Response(JSON.stringify({ ok: true, result: 'stale private data' }));
    } } };
    globalThis.fetch = async (_url, options) => {
      calls++;
      assert.equal(options.method, 'POST');
      return new Response(JSON.stringify({ ok: false, error: 'Sesi tidak valid. Silakan login ulang.' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    };
    for (const fn of ['listEmployees', 'getLocationConfig', 'listShifts', 'listUsers', 'myPayslips']) {
      const request = new Request('https://example.test/api/rpc', {
        method: 'POST', headers: { 'Content-Type': 'application/json', cookie: 'feast_session=expired-or-invalid' },
        body: JSON.stringify({ fn, args: ['expired-or-invalid'] }),
      });
      const response = await rpc({ request, env: { GAS_EXEC_URL: 'https://gas.example.test', PERF_LOG: 'false' } });
      assert.equal((await response.json()).ok, false);
    }
    assert.equal(calls, 5);
    assert.equal(cacheReads, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete globalThis.caches;
    else globalThis.caches = originalCaches;
  }
});

test('cookie login, reload bootstrap, protected RPC and server-side logout', async () => {
  const { context } = fixture();
  context.sessionInfo = token => {
    const s = context.requireSession(token);
    return { username: s.username, role: s.role, fullName: s.fullName, employeeId: s.employeeId };
  };
  const env = { FEAST_API_ENV: 'gas', GAS_EXEC_URL: 'https://gas.example.test', PERF_LOG: 'false' };
  const originalFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      try {
        const result = body.fn === 'listEmployees'
          ? (context.requireSession(body.args[0]), [{ EmployeeID: 'EMP-1' }])
          : context[body.fn](...body.args);
        return Response.json({ ok: true, result });
      } catch (e) { return Response.json({ ok: false, error: e.message }); }
    };
    const dispatch = (path, method, headers, body, handler) => {
      const request = new Request('https://example.test' + path, {
        method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      return middleware({ request, env, next: () => handler({ request, env }) });
    };
    const loginResponse = await dispatch('/api/auth/login', 'POST', {
      origin: 'https://example.test', 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest'
    }, { username: 'alice', password: 'correct' }, edgeLogin);
    const loginPayload = await loginResponse.json();
    assert.equal(loginPayload.ok, true);
    assert.equal(loginPayload.result.username, 'alice');
    assert.equal(JSON.stringify(loginPayload).includes('test-token'), false);
    const setCookies = loginResponse.headers.getSetCookie();
    const sessionCookie = setCookies.find(value => value.startsWith('feast_session='));
    const csrfCookie = setCookies.find(value => value.startsWith('feast_csrf='));
    assert.match(sessionCookie, /HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=21600/);
    assert.match(csrfCookie, /Secure; SameSite=Lax; Path=\/; Max-Age=21600/);
    const cookie = [sessionCookie.split(';')[0], csrfCookie.split(';')[0]].join('; ');
    const csrf = csrfCookie.split(';')[0].slice('feast_csrf='.length);
    const authHeaders = { origin: 'https://example.test', cookie, 'x-requested-with': 'XMLHttpRequest', 'x-csrf-token': csrf };

    const parallel = await Promise.all(Array.from({ length: 4 }, () =>
      dispatch('/api/rpc', 'POST', { ...authHeaders, 'content-type': 'application/json' },
        { fn: 'listEmployees', args: [null, 'synthetic-argument'] }, rpc)));
    for (const response of parallel) {
      assert.deepEqual(await response.json(), { ok: true, result: [{ EmployeeID: 'EMP-1' }] });
    }
    for (const call of calls.filter(call => call.fn === 'listEmployees')) {
      assert.deepEqual(call.args, ['test-token', 'synthetic-argument']);
    }

    const bootstrap = await dispatch('/api/auth/me', 'POST', authHeaders, undefined, me);
    assert.equal((await bootstrap.json()).result.username, 'alice');
    assert.equal(bootstrap.headers.get('cache-control'), 'no-store');

    const denied = await dispatch('/api/rpc', 'POST', { ...authHeaders, 'x-csrf-token': 'wrong', 'content-type': 'application/json' }, { fn: 'listEmployees', args: ['forged'] }, rpc);
    assert.equal(denied.status, 403);
    const noCsrf = await dispatch('/api/rpc', 'POST', { origin: 'https://example.test', cookie, 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/json' }, { fn: 'listEmployees', args: [] }, rpc);
    assert.equal(noCsrf.status, 403);
    const noCustomHeader = await dispatch('/api/rpc', 'POST', { origin: 'https://example.test', cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' }, { fn: 'listEmployees', args: [] }, rpc);
    assert.equal(noCustomHeader.status, 403);
    const cross = await dispatch('/api/rpc', 'POST', { ...authHeaders, origin: 'https://attacker.test', 'content-type': 'application/json' }, { fn: 'listEmployees', args: [] }, rpc);
    assert.equal(cross.status, 403);
    const missingOrigin = await dispatch('/api/rpc', 'POST', { cookie, 'x-requested-with': 'XMLHttpRequest', 'x-csrf-token': csrf, 'content-type': 'application/json' }, { fn: 'listEmployees', args: [] }, rpc);
    assert.equal(missingOrigin.status, 403);
    const good = await dispatch('/api/rpc', 'POST', { ...authHeaders, 'content-type': 'application/json' }, { fn: 'listEmployees', args: ['forged'] }, rpc);
    assert.equal((await good.json()).ok, true);
    assert.equal(calls.at(-1).args[0], 'test-token');
    const bypass = await dispatch('/api/rpc', 'POST', { ...authHeaders, 'content-type': 'application/json' }, { fn: 'login', args: ['alice', 'correct'] }, rpc);
    assert.equal(bypass.status, 403);
    const noSession = await dispatch('/api/rpc', 'POST', { ...authHeaders, cookie: `feast_csrf=${csrf}`, 'content-type': 'application/json' }, { fn: 'listEmployees', args: ['test-token'] }, rpc);
    assert.equal(noSession.status, 401);

    const out = await dispatch('/api/auth/logout', 'POST', authHeaders, undefined, logout);
    assert.equal((await out.json()).ok, true);
    assert.equal(out.headers.getSetCookie().filter(value => value.includes('Max-Age=0')).length, 2);
    assert.equal(context.kvGet_('sess_test-token'), null);
    const expired = await dispatch('/api/auth/me', 'POST', authHeaders, undefined, me);
    assert.equal((await expired.json()).ok, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('login does not set cookies when GAS session storage fails', async () => {
  const { context } = fixture();
  const originalStore = context.PropertiesService.getScriptProperties;
  context.PropertiesService.getScriptProperties = () => ({
    ...originalStore(),
    setProperty() { throw new Error('synthetic storage failure'); },
  });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      try { return Response.json({ ok: true, result: context.login(...body.args) }); }
      catch (error) { return Response.json({ ok: false, error: error.message }); }
    };
    const env = { FEAST_API_ENV: 'gas', GAS_EXEC_URL: 'https://gas.example.test' };
    const request = new Request('https://example.test/api/auth/login', {
      method: 'POST',
      headers: { origin: 'https://example.test', 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
      body: JSON.stringify({ username: 'alice', password: 'correct' }),
    });
    const response = await middleware({ request, env, next: () => edgeLogin({ request, env }) });
    assert.equal((await response.json()).ok, false);
    assert.equal(response.headers.getSetCookie().length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('bootstrap checks origin and custom header before session, then enforces CSRF', async () => {
  const env = { FEAST_API_ENV: 'gas' };
  const check = async headers => {
    const request = new Request('https://example.test/api/auth/me', { method: 'POST', headers });
    let forwarded = false;
    const response = await middleware({ request, env, next: () => { forwarded = true; return new Response('ok'); } });
    return { status: response.status, forwarded };
  };
  const browser = { origin: 'https://example.test', 'x-requested-with': 'XMLHttpRequest' };
  assert.equal((await check({ 'x-requested-with': 'XMLHttpRequest' })).status, 403);
  assert.equal((await check({ origin: 'https://attacker.test', 'x-requested-with': 'XMLHttpRequest' })).status, 403);
  assert.equal((await check({ origin: 'https://example.test' })).status, 403);
  assert.equal((await check(browser)).status, 401);
  assert.equal((await check({ ...browser, cookie: 'feast_session=' })).status, 401);
  assert.equal((await check({ ...browser, cookie: 'feast_session=test' })).status, 403);
  assert.equal((await check({ ...browser, cookie: 'feast_session=test; feast_csrf=one', 'x-csrf-token': 'two' })).status, 403);
  assert.equal((await check({ ...browser, cookie: 'feast_session=test; feast_csrf=one', 'x-csrf-token': 'one' })).forwarded, true);
  const direct = await me({ request: new Request('https://example.test/api/auth/me', { method: 'POST' }), env: {} });
  assert.equal(direct.status, 401);
});

test('logout retains cookies and reports failure if GAS cannot revoke the session', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ ok: false, error: 'storage unavailable' });
    const request = new Request('https://example.test/api/auth/logout', {
      method: 'POST', headers: { cookie: 'feast_session=test-token' }
    });
    const response = await logout({ request, env: { GAS_EXEC_URL: 'https://gas.example.test' } });
    assert.equal(response.status, 502);
    assert.equal(response.headers.getSetCookie().length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('service endpoints allow only their bearer secret without browser origin', async () => {
  const env = { FEAST_API_ENV: 'gas', PUSH_SHARED_SECRET: 'test-only-secret' };
  const request = new Request('https://example.test/api/send-push', {
    method: 'POST', headers: { authorization: 'Bearer test-only-secret' }
  });
  assert.equal((await middleware({ request, env, next: () => new Response('ok') })).status, 200);
  const bad = new Request('https://example.test/api/send-push', { method: 'POST' });
  assert.equal((await middleware({ request: bad, env, next: () => new Response('ok') })).status, 403);
});
