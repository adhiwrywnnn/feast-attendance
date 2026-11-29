import test from 'node:test';
import assert from 'node:assert/strict';

import { createRpcClient, RpcError } from '../src/services/rpcClient.ts';

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('legacy RPC keeps its token inside the transport and preserves the envelope result', async () => {
  const requests = [];
  const client = createRpcClient({
    backend: 'legacy',
    fetcher: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      if (requests.length === 1) {
        return response({
          ok: true,
          result: { token: 'legacy-secret', username: 'dewi', fullName: 'Dewi', role: 'Manager' },
        });
      }
      return response({ ok: true, result: [{ code: 'AM' }] });
    },
  });

  const login = await client.call('login', ['dewi', 'password']);
  const shifts = await client.call('listShifts');

  assert.equal(login.username, 'dewi');
  assert.deepEqual(shifts, [{ code: 'AM' }]);
  assert.equal(requests[0].url, '/api/auth/login');
  assert.deepEqual(requests[0].body, { username: 'dewi', password: 'password' });
  assert.deepEqual(requests[1].body, { fn: 'listShifts', args: ['legacy-secret'] });
  assert.equal(requests[1].init.credentials, 'same-origin');
});

test('Worker RPC uses the cookie session and empty legacy slot without forwarding a token', async () => {
  const requests = [];
  const client = createRpcClient({
    backend: 'worker',
    cookieReader: () => 'theme=dark; feast_csrf=csrf%2Bvalue',
    fetcher: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return response({ ok: true, result: { ok: true } });
    },
  });

  await client.call('changePassword', ['old-password', 'new-password']);

  assert.deepEqual(requests[0].body, {
    fn: 'changePassword',
    args: [null, 'old-password', 'new-password'],
  });
  assert.equal(requests[0].init.credentials, 'same-origin');
  assert.equal(requests[0].init.headers['X-CSRF-Token'], 'csrf+value');
  assert.equal(requests[0].init.headers.Authorization, undefined);
});

test('Worker login does not retain or forward any response token', async () => {
  const requests = [];
  const client = createRpcClient({
    backend: 'worker',
    fetcher: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return response({ ok: true, result: { token: 'must-not-be-used', username: 'dewi' } });
    },
  });

  await client.call('login', ['dewi', 'password']);
  await client.call('listShifts');

  assert.deepEqual(requests, [
    { username: 'dewi', password: 'password' },
    { fn: 'listShifts', args: [null] },
  ]);
});

test('RPC errors retain the backend message and notify the session-expiry handler', async () => {
  let expired = null;
  const client = createRpcClient({
    backend: 'worker',
    fetcher: async () => response({ ok: false, error: 'Sesi tidak valid. Silakan login ulang.' }, 401),
    onSessionExpired: (error) => { expired = error; },
  });

  await assert.rejects(
    client.call('getDashboardData'),
    (error) => error instanceof RpcError && error.message === 'Sesi tidak valid. Silakan login ulang.'
      && error.status === 401,
  );
  assert.equal(expired.message, 'Sesi tidak valid. Silakan login ulang.');
});

test('HTTP failures cannot be mistaken for successful RPC envelopes', async () => {
  const client = createRpcClient({
    backend: 'legacy',
    fetcher: async () => response({ ok: true, result: 'not-accepted' }, 502),
  });

  await assert.rejects(client.call('setShift', []), (error) => {
    assert.ok(error instanceof RpcError);
    assert.equal(error.status, 502);
    assert.match(error.message, /502/);
    return true;
  });
});

test('retryable RPCs retry transient server failures without retrying business mutations', async () => {
  const attempts = new Map();
  const client = createRpcClient({
    backend: 'legacy',
    delay: async () => {},
    fetcher: async (_url, init) => {
      const fn = JSON.parse(init.body).fn;
      const count = (attempts.get(fn) || 0) + 1;
      attempts.set(fn, count);
      if (count === 1) return response({ ok: false, error: 'temporary' }, 503);
      return response({ ok: true, result: { ok: true } });
    },
  });

  await client.call('listShifts');
  await assert.rejects(client.call('setShift', ['EMP-1', '2026-10-23', 'AM']), /temporary/);

  assert.equal(attempts.get('listShifts'), 2);
  assert.equal(attempts.get('setShift'), 1);
});

test('attendance and push mutations are never retried automatically', async () => {
  const attempts = new Map();
  const client = createRpcClient({
    backend: 'worker',
    fetcher: async (_url, init) => {
      const fn = JSON.parse(init.body).fn;
      attempts.set(fn, (attempts.get(fn) || 0) + 1);
      return response({ ok: false, error: 'temporary' }, 503);
    },
  });

  for (const fn of ['checkIn', 'checkOut', 'uploadPayslipAsset', 'savePushSubscription', 'deletePushSubscription', 'sendTestPush']) {
    await assert.rejects(client.call(fn, []), /temporary/);
  }

  assert.deepEqual(Object.fromEntries(attempts), {
    checkIn: 1,
    checkOut: 1,
    uploadPayslipAsset: 1,
    savePushSubscription: 1,
    deletePushSubscription: 1,
    sendTestPush: 1,
  });
});
