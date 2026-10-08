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
