import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { onRequestPost as login } from '../functions/api/auth/login.js';

const root = new URL('../', import.meta.url);
const [core, services, pages, routes, boot] = await Promise.all(
  ['js-core.html', 'js-services.html', 'js-pages-a.html', 'js-routes.html', 'js-boot.html']
    .map(name => readFile(new URL(name, root), 'utf8'))
);
const between = (source, start, end) => {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first);
  return source.slice(first, last);
};

test('login bootstrap mounts dashboard and completes initial frames without RPC requests', async () => {
  const dashboard = {
    todayShiftCode: 'M1', todayRecord: { Status: 'On Time' }, todayShift: { Code: 'M1' },
    pendingCount: 2, pendingItems: [], activeEmployeeCount: 1, employees: [], notifications: [],
  };
  const originalFetch = globalThis.fetch;
  const requests = [];
  try {
    globalThis.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.fn, 'loginWithDashboard');
      return Response.json({ ok: true, result: {
        session: { token: 'synthetic-token', username: 'alice', fullName: 'Alice', role: 'Employee', employeeId: 'EMP-1' },
        dashboard,
      } });
    };
    const frames = [];
    const timers = [];
    const elements = new Map();
    const element = key => {
      if (!elements.has(key)) elements.set(key, {
        innerHTML: '', textContent: '', style: {}, classList: { add() {}, remove() {} },
        insertAdjacentHTML() {}, addEventListener() {},
      });
      return elements.get(key);
    };
    const handlers = new Map();
    const context = {
      AppState: { user: null, sessionGeneration: 0, permissions: [], route: '', setUser(user) { this.user = user; this.sessionGeneration++; } },
      ROLE_PERMISSIONS: { Employee: ['dashboard', 'attendance'] }, ROLE_LABEL: { Employee: 'Karyawan' },
      EMPLOYEE_CACHE: [], EMP_BY_ID: {}, PENDING_COUNT: 0,
      location: { hash: '' }, window: { innerWidth: 1200, requestAnimationFrame: cb => frames.push(cb), requestIdleCallback: cb => timers.push(cb) },
      document: {
        addEventListener: (name, fn) => handlers.set(name, fn),
        removeEventListener: name => handlers.delete(name),
      },
      setTimeout: cb => { timers.push(cb); return timers.length; }, clearTimeout() {},
      requestAnimationFrame: cb => frames.push(cb),
      $: element, $$: () => [], renderSidebar() {}, renderBottomNav() {}, renderBreadcrumb() {},
      escapeHtml: String, fmtDate: () => 'date', ic: () => '', initials: () => 'A',
      isOffShiftCode: () => false, statusToneFor: () => 'neutral', statusLabel: String,
      adaptEmployee: x => x, timeAgo: () => '', updateNotifDot() {}, cacheBust() {},
      loadPersistedCache_() {}, Toast: { show() {} },
      refreshAnnouncementBadge: () => { requests.push('/api/rpc:badge'); },
      prefetchCoreData_: () => { requests.push('/api/rpc:prefetch'); },
      PushCtrl: { resync: () => { requests.push('/api/rpc:push'); return Promise.resolve(); } },
      AuthService: { getProfilePhoto: () => { requests.push('/api/rpc:photo'); return Promise.resolve({}); } },
      fetch: async (path, options) => {
        requests.push(path);
        if (path !== '/api/auth/login') throw new Error('unexpected RPC');
        return login({ request: new Request('https://example.test' + path, options), env: { GAS_EXEC_URL: 'https://gas.example.test' } });
      },
    };
    const source = [
      between(core, '    function authLoginRpc_(', '    function isSessionExpiredMessage_'),
      between(core, '    let SESSION_READ_CACHE =', '    /* =========================================================\n       APP STATE'),
      services.match(/    const DashboardService = \{[\s\S]*?\n    \};/)[0],
      between(pages, '    function renderDashboard(', '    function renderAnnouncements('),
      'const ROUTES = { dashboard: { render: renderDashboard } };',
      between(routes, '    function navigate(route)', "    window.addEventListener('hashchange'"),
      between(boot, '    function scheduleAfterDashboardPaint_(', "    $('#login-form').addEventListener"),
      '({ authLoginRpc_, startAuthenticatedSession_ })',
    ].join('\n');
    const app = vm.runInNewContext(source, context);
    const result = await app.authLoginRpc_('alice', 'correct', 0);
    app.startAuthenticatedSession_(result, true);
    while (frames.length) frames.shift()();
    await new Promise(resolve => setImmediate(resolve));
    while (frames.length) frames.shift()();
    await new Promise(resolve => setImmediate(resolve));
    while (timers.length) timers.shift()();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['/api/auth/login']);
    assert.match(element('#dash-stats').innerHTML, /M1/);
    handlers.get('pointerdown')();
    assert.deepEqual(requests, ['/api/auth/login', '/api/rpc:badge', '/api/rpc:push']);
    assert.equal(handlers.has('keydown'), false);
  } finally { globalThis.fetch = originalFetch; }
});

test('deferred bootstrap work is discarded after the session changes', () => {
  const handlers = new Map();
  let scope = 'old-session';
  let calls = 0;
  const context = {
    document: {
      addEventListener: (name, fn) => handlers.set(name, fn),
      removeEventListener: name => handlers.delete(name),
    },
    sessionReadCacheScope_: () => scope,
    refreshAnnouncementBadge: () => { calls++; },
    PushCtrl: { resync: () => { calls++; return Promise.resolve(); } },
  };
  const source = between(boot, '    function deferBootstrapServices_()', '    function startAuthenticatedSession_');
  vm.runInNewContext(source + '\ndeferBootstrapServices_();', context);
  scope = 'new-session';
  handlers.get('keydown')();
  assert.equal(calls, 0);
  assert.equal(handlers.size, 0);
});

test('incomplete bootstrap data falls back to normal dashboard loading', () => {
  let primed = false;
  let navigated = false;
  let scheduled = false;
  const context = {
    AppState: { setUser() {}, permissions: [] },
    ROLE_PERMISSIONS: { Employee: ['dashboard'] }, ROLE_LABEL: { Employee: 'Karyawan' },
    PENDING_COUNT: 0, ANNOUNCEMENT_UNREAD: 0,
    $: () => ({ style: {}, textContent: '', classList: { add() {} } }),
    initials: () => 'A', cacheBust() {}, loadPersistedCache_() {}, updateNotifDot() {},
    DashboardService: { prime() { primed = true; } },
    navigate() { navigated = true; return Promise.resolve(); },
    scheduleAfterDashboardPaint_() { scheduled = true; },
    setTimeout() {}, Toast: { show() {} },
  };
  const source = between(boot, '    let sessionRestoreEpoch_', "    $('#login-form').addEventListener");
  vm.runInNewContext(source + '\nstartAuthenticatedSession_({username:"alice",fullName:"Alice",role:"Employee",dashboard:{}},true);', context);
  assert.equal(primed, false);
  assert.equal(navigated, true);
  assert.equal(scheduled, true);
});
