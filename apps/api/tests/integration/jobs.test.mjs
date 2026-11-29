/**
 * Job and queue tests.
 *
 * The claim is the concurrency control, so these tests exercise overlap
 * rather than assuming it away: a second claim for the same scope must fail,
 * a redelivered message must not notify twice, and the job ledger must
 * survive a duplicate tick.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  claimJob, completeJob, runScheduledTick, recentJobRuns, lockFor, JOBS,
} from '../../src/jobs/scheduled.mjs';
import {
  handleQueueBatch, messageKindOf, deliveryDedupeKey, MESSAGE_KINDS,
} from '../../src/jobs/queue.mjs';
import {
  sweepExpiredFiles, purgeExpiredGps, archiveExpiredAuditEvents,
} from '../../src/jobs/retention.mjs';
import { createLogger } from '../../src/platform/logger.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

/**
 * Minimal D1-shaped adapter over node:sqlite.
 *
 * D1's API is `prepare(sql).bind(...params).run()|.first()|.all()` plus
 * `batch()`. The shim provides exactly that surface so the job modules run
 * unmodified against a real database.
 */
function fakeEnv(db, extra = {}) {
  const prepare = (sql) => {
    const statement = db.prepare(sql);
    return {
      bind: (...params) => ({
        run: () => statement.run(...params),
        first: async () => statement.get(...params),
        all: async () => ({ results: statement.all(...params) }),
      }),
      run: (...params) => statement.run(...params),
      first: async () => statement.get(...params),
      all: async () => ({ results: statement.all(...params) }),
    };
  };
  return {
    ENVIRONMENT: 'test',
    LOG_LEVEL: 'error',
    DB: {
      prepare,
      batch: async (statements) => statements.map((s) => (s.run ? s.run() : s.run())),
    },
    ...extra,
  };
}

function quietCtx() {
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  return {
    logger: createLogger({ LOG_LEVEL: 'error' }),
    restore: () => Object.assign(console, original),
  };
}

test('a job lock is claimed once and refused on overlap', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    const first = await claimJob(env, 'auto_fill_attendance', '2026-10-07');
    assert.equal(first.claimed, true);
    assert.equal(first.lockKey, 'auto_fill_attendance:2026-10-07');

    // A second isolate running the same tick must not get the lock.
    const second = await claimJob(env, 'auto_fill_attendance', '2026-10-07');
    assert.equal(second.claimed, false);
    assert.equal(second.reason, 'lock_held');

    const lock = await lockFor(env, 'auto_fill_attendance', '2026-10-07');
    assert.ok(lock);
    assert.equal(lock.released_at, null);
  } finally {
    ctx.restore();
    db.close();
  }
});

test('a different scope gets its own lock', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    assert.equal((await claimJob(env, 'auto_fill_attendance', '2026-10-07')).claimed, true);
    assert.equal((await claimJob(env, 'auto_fill_attendance', '2026-10-08')).claimed, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_locks').get().n, 2);
  } finally {
    ctx.restore();
    db.close();
  }
});

test('a completed job records its run and releases its lock', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    const claim = await claimJob(env, 'file_retention', 'global');
    await completeJob(env, {
      jobRunId: claim.jobRunId,
      lockKey: claim.lockKey,
      status: 'succeeded',
      counts: { processed: 5, skipped: 2 },
      startedAt: '2026-10-07T00:00:00.000Z',
    });

    const runs = await recentJobRuns(env);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'succeeded');
    assert.equal(runs[0].processed_count, 5);
    assert.equal(runs[0].skipped_count, 2);
    assert.ok(runs[0].finished_at);

    const lock = await lockFor(env, 'file_retention', 'global');
    assert.ok(lock.released_at, 'the lock is released so the next tick can run');
  } finally {
    ctx.restore();
    db.close();
  }
});

test('a released scope remains a dedupe marker while its lease is fresh', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    const first = await claimJob(env, 'file_retention', 'global', new Date('2026-10-07T00:00:00.000Z'));
    assert.equal(first.claimed, true);
    await completeJob(env, { jobRunId: first.jobRunId, lockKey: first.lockKey, startedAt: '2026-10-07T00:00:00.000Z' });

    const second = await claimJob(env, 'file_retention', 'global', new Date('2026-10-07T00:15:00.000Z'));
    assert.equal(second.claimed, false, 'a duplicate delivery must not run a completed scope twice');
    assert.equal(second.reason, 'lock_held');
  } finally {
    ctx.restore();
    db.close();
  }
});

test('an expired lock is recoverable after an isolate dies', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    const first = await claimJob(env, 'file_retention', 'global', new Date('2026-10-07T00:00:00.000Z'));
    assert.equal(first.claimed, true);
    db.prepare('UPDATE job_locks SET expires_at = ? WHERE lock_key = ?')
      .run('2026-01-01T00:00:00.000Z', first.lockKey);

    const recovered = await claimJob(env, 'file_retention', 'global', new Date('2026-10-08T00:00:00.000Z'));
    assert.equal(recovered.claimed, true);
  } finally {
    ctx.restore();
    db.close();
  }
});

test('two ticks of the same minute do not double-count', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  const now = new Date('2026-10-07T02:15:00.000Z');
  try {
    const first = await runScheduledTick(env, ctx, now);
    const second = await runScheduledTick(env, ctx, now);

    const firstClaims = first.filter((r) => r.status === 'skipped' && r.reason === 'not_implemented').length;
    assert.equal(firstClaims, JOBS.length);
    assert.ok(
      second.every((r) => r.status === 'skipped' && r.reason === 'lock_held'),
      'the second tick finds every lock held',
    );

    // Exactly one job_run row per job, not two.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_runs').get().n, JOBS.length);
  } finally {
    ctx.restore();
    db.close();
  }
});

test('a later minute re-runs only the per-tick jobs', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    await runScheduledTick(env, ctx, new Date('2026-10-07T02:15:00.000Z'));
    await runScheduledTick(env, ctx, new Date('2026-10-07T02:30:00.000Z'));

    // Only the 15-minute reminder job is scoped per tick. The daily and
    // global jobs hold one lock per day, so a second tick within the same
    // minute window must not re-run them.
    const perTick = JOBS.filter((j) => j.scopes === 'tick').length;
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_runs').get().n, JOBS.length + perTick);

    // A new day releases the daily scope for the next day, and the per-tick
    // job runs again because its scope is a different minute.
    await runScheduledTick(env, ctx, new Date('2026-10-08T02:15:00.000Z'));
    const perDay = JOBS.filter((j) => j.scopes === 'day').length;
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM job_runs').get().n,
      JOBS.length + perTick * 2 + perDay,
    );
  } finally {
    ctx.restore();
    db.close();
  }
});

test('an unknown job name is a programming error', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    await assert.rejects(() => claimJob(env, 'not_a_job', 'x'), /unknown_job/);
  } finally {
    ctx.restore();
    db.close();
  }
});

test('an absent D1 binding is handled without throwing', async () => {
  const ctx = quietCtx();
  try {
    const result = await claimJob({}, 'auto_fill_attendance', '2026-10-07');
    assert.equal(result.claimed, false);
    assert.equal(result.reason, 'd1_binding_absent');
  } finally {
    ctx.restore();
  }
});

test('retention sweep deletes expired files but skips legal-held objects', async () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_ret', 'EMP-RET', 'FU-RET', 'Retention Employee', 1, '2026-01-01', '2026-01-01');
    INSERT INTO file_objects
      (id, purpose, bucket_name, object_key, content_type, byte_size, state, owner_employee_id, expires_at, created_at, updated_at)
    VALUES ('file_expired', 'attendance_checkin', 'bucket', 'attendance/expired.jpg', 'image/jpeg', 10, 'active', 'emp_ret', '2026-01-01T00:00:00.000Z', '2026-01-01', '2026-01-01'),
           ('file_held', 'attendance_checkout', 'bucket', 'attendance/held.jpg', 'image/jpeg', 10, 'active', 'emp_ret', '2026-01-01T00:00:00.000Z', '2026-01-01', '2026-01-01');
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, is_active, password_version, created_at, updated_at)
    VALUES ('admin_ret', 'admin-ret', 'admin-ret', 'Retention Admin', 'Administrator', 1, 1, '2026-01-01', '2026-01-01');
    INSERT INTO legal_holds
      (id, target_type, target_id, reason, placed_by_user_id, placed_at, created_at, updated_at)
    VALUES ('hold_file', 'file_object', 'file_held', 'case', 'admin_ret', '2026-01-01', '2026-01-01', '2026-01-01');
  `);
  const deleted = [];
  const env = fakeEnv(db, { FILES: { async delete(key) { deleted.push(key); } } });
  const result = await sweepExpiredFiles(env, { now: new Date('2026-02-01T00:00:00.000Z') });
  assert.deepEqual(result, { processed: 1, skipped: 0, failed: 0 });
  assert.deepEqual(deleted, ['attendance/expired.jpg']);
  assert.equal(db.prepare('SELECT state FROM file_objects WHERE id = ?').get('file_expired').state, 'deleted');
  assert.equal(db.prepare('SELECT state FROM file_objects WHERE id = ?').get('file_held').state, 'active');
  db.close();
});

test('scheduled retention stays gated and runs file/GPS cleanup only when explicitly enabled', async () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_sched_ret', 'EMP-SCHED-RET', 'FU-SCHED-RET', 'Scheduled Retention Employee', 1, '2026-01-01', '2026-01-01');
    INSERT INTO file_objects
      (id, purpose, bucket_name, object_key, content_type, byte_size, state, owner_employee_id, expires_at, created_at, updated_at)
    VALUES ('file_sched_ret', 'attendance_checkin', 'bucket', 'attendance/scheduled.jpg', 'image/jpeg', 10, 'active', 'emp_sched_ret', '2026-01-01T00:00:00.000Z', '2026-01-01', '2026-01-01');
  `);
  const deleted = [];
  const env = fakeEnv(db, {
    ENABLE_RETENTION_JOBS: 'true',
    FILES: { async delete(key) { deleted.push(key); } },
  });
  const ctx = quietCtx();
  try {
    const results = await runScheduledTick(env, ctx, new Date('2026-02-01T00:00:00.000Z'));
    const retention = results.find((result) => result.job === 'file_retention');
    assert.equal(retention?.status, 'succeeded');
    assert.equal(retention?.counts.processed, 1);
    assert.deepEqual(deleted, ['attendance/scheduled.jpg']);
    assert.equal(db.prepare('SELECT state FROM file_objects WHERE id = ?').get('file_sched_ret').state, 'deleted');
  } finally {
    ctx.restore();
    db.close();
  }
});

test('scheduled retention refuses unknown environments even with the opt-in flag', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db, {
    ENVIRONMENT: 'unknown',
    ENABLE_RETENTION_JOBS: 'true',
    FILES: { async delete() {} },
  });
  const ctx = quietCtx();
  try {
    const results = await runScheduledTick(env, ctx, new Date('2026-02-01T00:00:00.000Z'));
    const retention = results.find((result) => result.job === 'file_retention');
    assert.equal(retention?.status, 'skipped');
    assert.equal(retention?.reason, 'not_implemented');
  } finally {
    ctx.restore();
    db.close();
  }
});

test('GPS purge clears precise fields and leaves a legal-held attendance record untouched', async () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_gps', 'EMP-GPS', 'FU-GPS', 'GPS Employee', 1, '2026-01-01', '2026-01-01');
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, is_active, password_version, created_at, updated_at)
    VALUES ('admin_gps', 'admin-gps', 'admin-gps', 'GPS Admin', 'Administrator', 1, 1, '2026-01-01', '2026-01-01');
    INSERT INTO attendance_records
      (id, employee_id, work_date, checkin_lat, checkin_lng, checkout_lat, checkout_lng,
       gps_expires_at, record_origin, created_at, updated_at)
    VALUES ('att_purge', 'emp_gps', '2026-01-01', -8.83, 115.08, -8.84, 115.09,
            '2026-02-01T00:00:00.000Z', 'migration', '2026-01-01', '2026-01-01'),
           ('att_hold', 'emp_gps', '2026-01-02', -8.83, 115.08, NULL, NULL,
            '2026-02-01T00:00:00.000Z', 'migration', '2026-01-01', '2026-01-01');
    INSERT INTO legal_holds
      (id, target_type, target_id, reason, placed_by_user_id, placed_at, created_at, updated_at)
    VALUES ('hold_att', 'attendance_record', 'att_hold', 'case', 'admin_gps', '2026-01-01', '2026-01-01', '2026-01-01');
  `);
  const env = fakeEnv(db);
  const result = await purgeExpiredGps(env, { now: new Date('2026-02-02T00:00:00.000Z') });
  assert.deepEqual(result, { processed: 1, skipped: 0 });
  const purged = db.prepare('SELECT checkin_lat, checkout_lng, gps_purged_at FROM attendance_records WHERE id = ?').get('att_purge');
  assert.equal(purged.checkin_lat, null);
  assert.equal(purged.checkout_lng, null);
  assert.ok(purged.gps_purged_at);
  assert.equal(db.prepare('SELECT checkin_lat FROM attendance_records WHERE id = ?').get('att_hold').checkin_lat, -8.83);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'GPS_PURGED'").get().n, 1);
  db.close();
});

test('audit archive requires an explicit target and never deletes source events', async () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO audit_events (id, occurred_at, action, target_type, target_id, summary, created_at)
    VALUES ('audit_old', '2020-01-01T00:00:00.000Z', 'TEST', 'employee', 'emp', 'old', '2020-01-01'),
           ('audit_fresh', '2026-01-01T00:00:00.000Z', 'TEST', 'employee', 'emp', 'fresh', '2026-01-01');
  `);
  const noTarget = await archiveExpiredAuditEvents(fakeEnv(db), { now: new Date('2026-10-01T00:00:00.000Z') });
  assert.equal(noTarget.reason, 'archive_target_unconfigured');
  const result = await archiveExpiredAuditEvents(fakeEnv(db, { AUDIT_ARCHIVE_PREFIX: 'r2/audit' }), { now: new Date('2026-10-01T00:00:00.000Z') });
  assert.equal(result.processed, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_event_archives').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 2);
  db.close();
});

// --- queue -------------------------------------------------------------

function message(body) {
  const state = { acked: false, retried: false };
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    body: JSON.stringify(body),
    ack() { state.acked = true; },
    retry() { state.retried = true; },
    state,
  };
}

test('message kinds are validated', () => {
  assert.equal(messageKindOf({ kind: 'push_notification' }), 'push_notification');
  assert.equal(messageKindOf({ kind: 'nonsense' }), 'unknown');
  assert.equal(messageKindOf({}), 'unknown');
  assert.ok(MESSAGE_KINDS.includes('push_notification'));
});

test('the delivery dedupe key is stable across redeliveries', () => {
  assert.equal(deliveryDedupeKey('nb_1', 'psub_1'), deliveryDedupeKey('nb_1', 'psub_1'));
  assert.notEqual(deliveryDedupeKey('nb_1', 'psub_1'), deliveryDedupeKey('nb_1', 'psub_2'));
});

async function seedPush(env) {
  env.DB.prepare(`
    INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_1', 'EMP-1', 'FU-1', 'Test', 1, '2026-01-01', '2026-01-01')`).run();
  env.DB.prepare(`
    INSERT INTO push_subscriptions
      (id, employee_id, endpoint, endpoint_hash, keys_p256dh, keys_auth, is_active, created_at, updated_at)
    VALUES ('psub_1', 'emp_1', 'https://push.test/1', 'h1', 'k1', 'k2', 1, '2026-01-01', '2026-01-01')`).run();
  env.DB.prepare(`
    INSERT INTO notification_outbox
      (id, event_key, event_type, audience_employee_ids_json, title, body, available_at, created_at, updated_at)
    VALUES ('nb_1', 'payslip:pay_1', 'payslip_published', '["emp_1"]', 't', 'b', '2026-01-01', '2026-01-01', '2026-01-01')`).run();
}

test('a redelivered push is recorded once and acked both times', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    await seedPush(env);
    const body = { kind: 'push_notification', outbox_event_id: 'nb_1', subscription_id: 'psub_1' };

    const first = message(body);
    const firstOutcomes = await handleQueueBatch({ messages: [first] }, env, ctx);
    assert.equal(firstOutcomes[0].status, 'sent');
    assert.equal(first.state.acked, true);

    // The same message delivered again.
    const second = message(body);
    const secondOutcomes = await handleQueueBatch({ messages: [second] }, env, ctx);
    assert.equal(secondOutcomes[0].status, 'duplicate');
    assert.equal(second.state.acked, true, 'a duplicate is acked, not retried');

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_deliveries').get().n, 1);
  } finally {
    ctx.restore();
    db.close();
  }
});

test('an inactive subscription is recorded as expired and not resent', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    await seedPush(env);
    env.DB.prepare('UPDATE push_subscriptions SET is_active = 0 WHERE id = ?').run('psub_1');

    const msg = message({ kind: 'push_notification', outbox_event_id: 'nb_1', subscription_id: 'psub_1' });
    const outcomes = await handleQueueBatch({ messages: [msg] }, env, ctx);
    assert.equal(outcomes[0].status, 'sent');
    assert.equal(outcomes[0].reason, 'subscription_inactive');

    const delivery = db.prepare('SELECT status FROM notification_deliveries').get();
    assert.equal(delivery.status, 'expired_subscription');
  } finally {
    ctx.restore();
    db.close();
  }
});

test('an unknown message kind is retried, an unparseable body is not', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    const unknown = message({ kind: 'mystery' });
    const unknownOutcomes = await handleQueueBatch({ messages: [unknown] }, env, ctx);
    assert.equal(unknownOutcomes[0].reason, 'unknown_kind');
    assert.equal(unknown.state.retried, true);
    assert.equal(unknown.state.acked, false);

    const broken = {
      id: 'msg-bad',
      body: 'not json',
      acked: false,
      retried: false,
      ack() { this.acked = true; },
      retry() { this.retried = true; },
    };
    const brokenOutcomes = await handleQueueBatch({ messages: [broken] }, env, ctx);
    assert.equal(brokenOutcomes[0].reason, 'unparseable_body');
    assert.equal(broken.acked, true);
    assert.equal(broken.retried, false, 'a poison message is dropped, not retried forever');
  } finally {
    ctx.restore();
    db.close();
  }
});

test('a delivery for a missing outbox event is reported, not silently dropped', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const ctx = quietCtx();
  try {
    const msg = message({ kind: 'push_notification', outbox_event_id: 'nb_missing', subscription_id: 'psub_1' });
    const outcomes = await handleQueueBatch({ messages: [msg] }, env, ctx);
    assert.equal(outcomes[0].reason, 'outbox_event_missing');
    assert.equal(msg.state.retried, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_deliveries').get().n, 0);
  } finally {
    ctx.restore();
    db.close();
  }
});
