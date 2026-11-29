import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker from '../ops/gas-warmup/worker.mjs';

const env = { GAS_EXEC_URL: 'https://script.google.com/macros/s/synthetic-deployment/exec?existing=1' };
const event = (hour, minute = 0) => ({
  cron: '*/5 0-15 * * *',
  scheduledTime: Date.UTC(2026, 0, 1, hour, minute),
});

test('cron pings the configured GAS web app during WITA operating hours', async () => {
  const original = globalThis.fetch;
  const originalTimeout = AbortSignal.timeout;
  const requests = [];
  let timeoutMs;
  try {
    AbortSignal.timeout = ms => { timeoutMs = ms; return originalTimeout(ms); };
    globalThis.fetch = async (url, options) => {
      requests.push({ url: new URL(url), options });
      return Response.json({ ok: true, pong: 123 });
    };
    await worker.scheduled(event(0), env);
    await worker.scheduled(event(15, 55), env);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url.searchParams.get('ping'), '1');
    assert.equal(requests[0].url.searchParams.get('existing'), '1');
    assert.equal(requests[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(requests[0].options.body), { fn: 'ping', args: [] });
    assert.ok(requests[0].options.signal instanceof AbortSignal);
    assert.equal(timeoutMs, 8000);
  } finally { globalThis.fetch = original; AbortSignal.timeout = originalTimeout; }
});

test('standalone Worker config contains the intended UTC cron and no public route', async () => {
  const text = await readFile(new URL('../ops/gas-warmup/wrangler.jsonc', import.meta.url), 'utf8');
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
  assert.deepEqual(config.triggers.crons, ['*/5 0-15 * * *']);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.routes, undefined);
});

test('cron ignores events outside the UTC window or for another schedule', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = () => { throw new Error('unexpected request'); };
    await worker.scheduled(event(16), env);
    await worker.scheduled({ ...event(1), cron: '* * * * *' }, env);
    await worker.scheduled({ ...event(1), scheduledTime: NaN }, env);
  } finally { globalThis.fetch = original; }
});

test('cron fails closed for an invalid URL and does not expose it', async () => {
  for (const GAS_EXEC_URL of ['', 'http://script.google.com/macros/s/x/exec', 'https://attacker.test/exec']) {
    await assert.rejects(worker.scheduled(event(1), { GAS_EXEC_URL }), /^Error: GAS warm-up configuration invalid$/);
  }
});

test('cron rejects failed, non-JSON and malformed ping responses without leaking contents', async () => {
  const original = globalThis.fetch;
  try {
    for (const response of [
      new Response('sensitive response', { status: 500 }),
      new Response('<html>login</html>', { status: 200 }),
      Response.json({ ok: false, error: 'sensitive response' }),
      new Response(JSON.stringify({ ok: true, pong: 1, extra: 'x'.repeat(5000) }), { headers: { 'content-type': 'application/json' } }),
    ]) {
      globalThis.fetch = async () => response;
      await assert.rejects(worker.scheduled(event(1), env), /^Error: GAS warm-up request failed$/);
    }
    globalThis.fetch = async () => { throw new Error('sensitive-url'); };
    await assert.rejects(worker.scheduled(event(1), env), /^Error: GAS warm-up request failed$/);
  } finally { globalThis.fetch = original; }
});
