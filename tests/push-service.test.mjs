import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../PushService.gs', import.meta.url), 'utf8');
const announcementSource = await readFile(new URL('../AnnouncementService.gs', import.meta.url), 'utf8');

function loadPushService(overrides = {}) {
  const context = {
    CONFIG: { PUSH_REMINDER_ADVANCE_MIN: 15 },
    SHEET: { SETTINGS: 'Settings', EMPLOYEES: 'Employees' },
    cachedGetAll_(name) {
      if (name === 'Settings') return [
        { Key: 'push_enabled', Value: 'true' },
        { Key: 'push_worker_url', Value: 'https://push.example.test' },
        { Key: 'push_shared_secret', Value: 'test-only' },
        { Key: 'push_reminder_advance_min', Value: '15' },
      ];
      return [];
    },
    ...overrides,
  };
  vm.runInNewContext(source, context, { filename: 'PushService.gs' });
  return context;
}

function workerResponse(payload, code = 200) {
  return {
    getResponseCode: () => code,
    getContentText: () => JSON.stringify(payload),
  };
}

test('notify_ reports zero accepted Web Push deliveries as failure', () => {
  const context = loadPushService({
    UrlFetchApp: { fetch: () => workerResponse({ ok: true, sent: 0, total: 2, expired: [] }) },
  });

  const result = context.notify_([{ endpoint: 'https://push.example.test/sub', keys: { p256dh: 'p', auth: 'a' } }], 'title', 'body', 'announcement');

  assert.equal(result.ok, false);
  assert.equal(result.sent, 0);
  assert.equal(result.total, 2);
  assert.match(result.reason, /0\/2/);
  assert.equal('body' in result, false);
});

test('notify_ reports accepted deliveries as success', () => {
  const context = loadPushService({
    UrlFetchApp: { fetch: () => workerResponse({ ok: true, sent: 1, total: 2, expired: [] }) },
  });

  const result = context.notify_([{ endpoint: 'https://push.example.test/sub', keys: { p256dh: 'p', auth: 'a' } }], 'title', 'body', 'announcement');

  assert.equal(result.ok, true);
  assert.equal(result.sent, 1);
  assert.equal(result.total, 2);
});

test('announcement reports the delivery counts returned by the push worker', () => {
  const context = loadPushService({
    UrlFetchApp: { fetch: () => workerResponse({ ok: true, sent: 0, total: 2, expired: [] }) },
  });
  vm.runInNewContext(announcementSource, context, { filename: 'AnnouncementService.gs' });
  context.pushSubsForAnnouncementAudience_ = () => [
    { endpoint: 'https://push.example.test/sub-1', keys: { p256dh: 'p1', auth: 'a1' } },
    { endpoint: 'https://push.example.test/sub-2', keys: { p256dh: 'p2', auth: 'a2' } },
  ];
  context.stripHtmlForSnippet_ = () => 'Announcement body';

  const result = context.notifyAnnouncement_({
    AnnouncementID: 'ANN-1',
    Audience: 'ALL',
    Title: 'Announcement',
    BodyHtml: '<p>Announcement body</p>',
  });

  assert.equal(result.ok, false);
  assert.equal(result.targetCount, 2);
  assert.equal(result.sent, 0);
  assert.equal(result.total, 2);
});

test('check-in retries after failed delivery and stores the dedup marker only after success', () => {
  const fixedNow = Date.parse('2026-11-09T07:50:00.000Z');
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  const saved = {};
  let nextDelivery = { ok: false, sent: 0, total: 1 };
  const context = loadPushService({
    Date: FixedDate,
    Utilities: { formatDate: () => '07:50' },
    Session: { getScriptTimeZone: () => 'Asia/Makassar' },
    fmtDateOnly: () => '2026-11-09',
    findDateColumns_: () => ({ '2026-11-09': 2 }),
    cachedEmployeeRows_: () => [{ employeeId: 'EMP-1', cells: ['', 'M1'] }],
    cachedGetAll_(name) {
      if (name === 'Settings') return [
        { Key: 'push_enabled', Value: 'true' },
        { Key: 'push_reminder_advance_min', Value: '15' },
      ];
      if (name === 'Employees') return [{ EmployeeID: 'EMP-1', FullName: 'Synthetic', Active: true }];
      return [];
    },
    shiftByCode_: () => ({ Name: 'Pagi', StartTime: '08:00' }),
    kvGetJson_: (key) => saved[key] || null,
    kvPutJson_: (key, value) => { saved[key] = JSON.parse(JSON.stringify(value)); },
  });
  context.checkedInToday_ = () => ({});
  context.ensurePushConfig_ = () => {};
  context.selfHealPushTrigger_ = () => {};
  context.selfHealWarmupTrigger_ = () => {};
  context.notifyEmployees_ = () => nextDelivery;
  context.sendCheckOutReminders_ = () => ({ ok: false, due: 0, sent: 0 });

  const failedAttempt = context.sendCheckInReminders_();
  assert.equal(failedAttempt.due, 1);
  assert.equal(failedAttempt.sent, 0);
  assert.equal(saved.push_rem_done, undefined);

  nextDelivery = { ok: true, sent: 1, total: 1 };
  const retry = context.sendCheckInReminders_();
  assert.equal(retry.sent, 1);
  assert.deepEqual(Array.from(saved.push_rem_done.ids), ['EMP-1']);

  const duplicate = context.sendCheckInReminders_();
  assert.equal(duplicate.due, 0);
});

test('self-heal replaces the old reminder trigger with a five-minute trigger', () => {
  const oldTrigger = { getHandlerFunction: () => 'sendCheckInReminders_' };
  const triggers = [oldTrigger];
  const deleted = [];
  const created = [];
  const properties = {};
  const context = loadPushService({
    kvGet_: (key) => properties[key] || null,
    kvPut_: (key, value) => { properties[key] = value; },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger(trigger) {
        deleted.push(trigger);
        const index = triggers.indexOf(trigger);
        if (index !== -1) triggers.splice(index, 1);
      },
      newTrigger(handler) {
        return { timeBased: () => ({ everyMinutes: (minutes) => ({ create: () => {
          const trigger = { handler, minutes, getHandlerFunction: () => handler };
          created.push(trigger);
          triggers.push(trigger);
          return trigger;
        } }) }) };
      },
    },
  });
  context.selfHealWarmupTrigger_ = () => {};

  context.selfHealPushTrigger_();

  assert.deepEqual(deleted, [oldTrigger]);
  assert.equal(created.length, 1);
  assert.equal(created[0].minutes, 5);
  assert.equal(properties.push_reminder_trigger_version, '5m-v1');
});
