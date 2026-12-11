import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const bootSource = await readFile(new URL('js-boot.html', root), 'utf8');
const routesSource = await readFile(new URL('js-routes.html', root), 'utf8');
const dashboardSource = await readFile(new URL('js-pages-a.html', root), 'utf8');
const schedulerSource = bootSource.match(/    function scheduleAfterDashboardPaint_\([\s\S]*?\n    }\n/);

assert.ok(schedulerSource, 'startup scheduler helper is present');

function loadScheduler() {
  const frames = [];
  const timers = new Map();
  let nextTimerId = 1;
  const context = {
    window: { requestAnimationFrame: callback => frames.push(callback) },
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.runInNewContext(`${schedulerSource[0]}\nscheduleAfterDashboardPaint_;`, context);
  return {
    schedule: context.scheduleAfterDashboardPaint_,
    frames,
    timers,
    runTimer(delay) {
      const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `timer for ${delay}ms exists`);
      timers.delete(entry[0]);
      entry[1].callback();
    },
  };
}

test('startup prefetch waits for dashboard data and a rendered frame before idle scheduling', async () => {
  assert.match(dashboardSource, /return DashboardService\.get\(\)\.then\(/);
  assert.match(routesSource, /resolve\(ROUTES\[route\]\.render\(main\)\)/);
  assert.match(bootSource, /scheduleAfterDashboardPaint_\(dashboardReady,/);

  const scheduler = loadScheduler();
  let resolveDashboard;
  const dashboardReady = new Promise(resolve => { resolveDashboard = resolve; });
  let starts = 0;

  scheduler.schedule(dashboardReady, () => { starts += 1; });
  assert.equal(scheduler.frames.length, 0, 'no frame wait begins while primary dashboard data is pending');
  resolveDashboard();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(scheduler.frames.length, 1);
  scheduler.frames.shift()();
  assert.equal(starts, 0, 'one frame is not enough to start prefetch');
  scheduler.frames.shift()();
  assert.equal(starts, 1, 'prefetch becomes eligible after the dashboard DOM had a paint opportunity');
});

test('a stalled dashboard request cannot postpone startup prefetch indefinitely', () => {
  const scheduler = loadScheduler();
  let starts = 0;

  scheduler.schedule(new Promise(() => {}), () => { starts += 1; });
  scheduler.runTimer(4000);
  assert.equal(scheduler.frames.length, 1, 'readiness timeout still schedules a paint opportunity');
  scheduler.runTimer(500);
  assert.equal(starts, 1, 'paint fallback eventually releases startup prefetch');
  scheduler.frames.shift()();
  scheduler.frames.shift()();
  assert.equal(starts, 1, 'late animation frames cannot start prefetch twice');
});
