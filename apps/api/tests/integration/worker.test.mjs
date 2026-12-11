/**
 * Entrypoint tests: routing and middleware must work before business modules
 * are introduced. These use the real Worker object and deliberately do not
 * provide Cloudflare bindings, which proves the scaffold fails closed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.ts';

const TEST_ENV = { ENVIRONMENT: 'test', LOG_LEVEL: 'error' };

async function body(response) {
  return response.json();
}

function readinessEnv({ tableCount = 4, fail = false } = {}) {
  return {
    ...TEST_ENV,
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                if (fail) throw new Error('private query diagnostic');
                return { table_count: tableCount };
              },
            };
          },
        };
      },
    },
  };
}

test('liveness stays healthy without optional or required bindings and reveals no internal values', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/health', {
      headers: { 'x-request-id': 'health-123' },
    }),
    {
      ...TEST_ENV,
      BUSINESS_TIMEZONE: 'Asia/Makassar',
      SESSION_SIGNING_KEY: 'must-not-appear',
    },
  );
  const result = await body(response);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-request-id'), 'health-123');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'alive');
  assert.equal(result.service, 'feast-api');
  assert.equal(result.environment, 'test');
  assert.equal(JSON.stringify(result).includes('must-not-appear'), false);
  assert.equal('dependencies' in result, false);
});

test('auth readiness marks absent D1 as not configured while liveness remains independent', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/ready?scope=auth'),
    TEST_ENV,
  );
  const result = await body(response);

  assert.equal(response.status, 503);
  assert.equal(result.ok, false);
  assert.equal(result.ready, false);
  assert.equal(result.dependencies.d1.status, 'not_configured');
  assert.equal(result.dependencies.d1.required, true);
  assert.equal(result.dependencies.r2.status, 'not_configured');
  assert.equal(result.dependencies.queue.status, 'not_configured');
});

test('auth readiness passes with its D1 schema even when R2 and Queue are absent', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/ready?scope=auth'),
    readinessEnv(),
  );
  const result = await body(response);

  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.ready, true);
  assert.equal(result.dependencies.d1.status, 'healthy');
  assert.equal(result.dependencies.r2.status, 'not_configured');
  assert.equal(result.dependencies.queue.status, 'not_configured');
});

test('auth readiness fails closed when configured D1 is unhealthy without returning diagnostics', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/ready?scope=auth'),
    readinessEnv({ fail: true }),
  );
  const result = await body(response);

  assert.equal(response.status, 503);
  assert.equal(result.ok, false);
  assert.equal(result.dependencies.d1.status, 'unhealthy');
  assert.equal(JSON.stringify(result).includes('private query diagnostic'), false);
});

test('auth readiness treats an incomplete auth schema as unhealthy', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/ready?scope=auth'),
    readinessEnv({ tableCount: 3 }),
  );
  const result = await body(response);

  assert.equal(response.status, 503);
  assert.equal(result.dependencies.d1.status, 'unhealthy');
});

test('readiness rejects unknown feature scopes without leaking implementation details', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/ready?scope=payroll'),
    readinessEnv(),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await body(response), {
    ok: false,
    error: 'unsupported_readiness_scope',
  });
});

test('unknown routes return a safe JSON 404', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/nope'),
    TEST_ENV,
  );
  assert.equal(response.status, 404);
  assert.deepEqual(await body(response), { ok: false, error: 'not_found' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('OPTIONS is no-content without permissive CORS headers', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/rpc', { method: 'OPTIONS' }),
    TEST_ENV,
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('RPC rejects malformed JSON with the legacy error envelope', async () => {
  const response = await worker.fetch(
    new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    }),
    TEST_ENV,
  );
  assert.equal(response.status, 415);
  assert.deepEqual(await body(response), { ok: false, error: 'content-type' });
});

test('RPC refuses unknown and valid-but-unimplemented functions distinctly', async () => {
  const env = TEST_ENV;
  const unknown = await worker.fetch(
    new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fn: 'setupSpreadsheet', args: [] }),
    }),
    env,
  );
  assert.equal(unknown.status, 404);
  assert.match((await body(unknown)).error, /Endpoint tidak dikenal/);

  const known = await worker.fetch(
    new Request('https://api.example.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fn: 'createAnnouncement', args: ['token'] }),
    }),
    env,
  );
  assert.equal(known.status, 501);
  assert.match((await body(known)).error, /belum diimplementasikan/);
  assert.equal(known.headers.get('x-feast-worker'), 'scaffold');
});

test('scheduled and queue entrypoints fail closed without D1', async () => {
  const scheduled = await worker.scheduled(
    { scheduledTime: Date.parse('2026-10-07T02:15:00.000Z') },
    TEST_ENV,
  );
  assert.equal(scheduled.length, 5);
  assert.ok(scheduled.every((result) => result.reason === 'd1_binding_absent'));

  const message = {
    id: 'msg-no-db',
    body: JSON.stringify({ kind: 'push_notification', outbox_event_id: 'e', subscription_id: 's' }),
    acked: false,
    ack() { this.acked = true; },
    retry() { this.retried = true; },
  };
  const outcomes = await worker.queue({ messages: [message] }, TEST_ENV);
  assert.deepEqual(outcomes, [{ id: 'msg-no-db', status: 'skipped', reason: 'd1_binding_absent' }]);
  assert.equal(message.acked, true);
});
