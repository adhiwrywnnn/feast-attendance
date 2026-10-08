/**
 * Entrypoint tests: routing and middleware must work before business modules
 * are introduced. These use the real Worker object and deliberately do not
 * provide Cloudflare bindings, which proves the scaffold fails closed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';

const TEST_ENV = { ENVIRONMENT: 'test', LOG_LEVEL: 'error' };

async function body(response) {
  return response.json();
}

test('health is explicit about missing local bindings and never exposes env values', async () => {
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

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-request-id'), 'health-123');
  assert.equal(result.ok, false);
  assert.equal(result.service, 'feast-api');
  assert.equal(result.environment, 'test');
  assert.equal(result.checks.find((check) => check.name === 'retention_policy').ok, false);
  assert.equal(JSON.stringify(result).includes('must-not-appear'), false);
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
      body: JSON.stringify({ fn: 'getDashboardData', args: ['token'] }),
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
