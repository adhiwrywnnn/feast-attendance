import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequest } from '../../../../functions/_middleware.ts';

const PREVIEW_ENV = {
  FEAST_API_ENV: 'test',
  API_STAGING: {
    async fetch() { throw new Error('unexpected staging request'); },
  },
};

function context(path = '/api/rpc', { headers = {}, env = PREVIEW_ENV, method = 'POST', body = '{}' } = {}) {
  const request = new Request(`https://test-site.pages.dev${path}`, {
    method,
    headers: {
      origin: 'https://test-site.pages.dev',
      'content-type': 'application/json',
      ...headers,
    },
    ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
  });
  let nextCalls = 0;
  return {
    request,
    env,
    next: async () => {
      nextCalls += 1;
      return new Response('static-next');
    },
    get nextCalls() { return nextCalls; },
  };
}

async function withService(ctx, stub, callback) {
  const original = ctx.env.API_STAGING;
  ctx.env = { ...ctx.env, API_STAGING: { fetch: stub } };
  try {
    return await callback();
  } finally {
    ctx.env.API_STAGING = original;
  }
}

test('static routes continue through Pages without calling the API upstream', async () => {
  const ctx = context('/', { method: 'GET' });
  const response = await onRequest(ctx);
  assert.equal(await response.text(), 'static-next');
  assert.equal(ctx.nextCalls, 1);
});

test('production GAS mode passes same-origin protected login to Pages Functions', async () => {
  const ctx = context('/api/auth/login', { env: { FEAST_API_ENV: 'gas' }, headers: { 'x-requested-with': 'XMLHttpRequest' } });
  const response = await onRequest(ctx);

  assert.equal(await response.text(), 'static-next');
  assert.equal(ctx.nextCalls, 1);
});

test('preview API fails closed when staging configuration is missing', async () => {
  const ctx = context('/api/rpc', { env: {} });
  let outbound = 0;
  const response = await withService(ctx, async () => { outbound += 1; return new Response(); }, () => onRequest(ctx));

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: 'api_staging_not_configured' });
  assert.equal(outbound, 0);
  assert.equal(ctx.nextCalls, 0);
});

test('wrong mode or missing staging service binding cannot be used as an upstream', async (t) => {
  for (const [label, env] of [
    ['wrong mode', { ...PREVIEW_ENV, FEAST_API_ENV: 'production' }],
    ['missing binding', { FEAST_API_ENV: 'test' }],
  ]) {
    await t.test(label, async () => {
      const ctx = context('/api/rpc', { env });
      let outbound = 0;
      const response = env.API_STAGING
        ? await withService(ctx, async () => { outbound += 1; return new Response(); }, () => onRequest(ctx))
        : await onRequest(ctx);
      assert.equal(response.status, 503);
      assert.equal(outbound, 0);
      assert.equal(ctx.nextCalls, 0);
    });
  }
});

test('explicit cross-origin requests are rejected before the staging Worker', async () => {
  const ctx = context('/api/rpc', { headers: { origin: 'https://attacker.example' } });
  let outbound = 0;
  const response = await withService(ctx, async () => { outbound += 1; return new Response(); }, () => onRequest(ctx));

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { ok: false, error: 'cross_origin_denied' });
  assert.equal(outbound, 0);
});

test('same-origin API is forwarded to staging with only session/CSRF headers', async () => {
  const ctx = context('/api/rpc?source=test', {
    headers: {
      cookie: 'feast_session=session-value; feast_csrf=csrf-value',
      'x-csrf-token': 'csrf-value',
      'x-request-id': 'test-request-123',
      authorization: 'Bearer must-not-forward',
      referer: 'https://test-site.pages.dev/attendance',
    },
    body: JSON.stringify({ fn: 'getDashboardData', args: [] }),
  });
  let outboundRequest;

  const response = await withService(ctx, async (input, init) => {
    outboundRequest = new Request(input, init);
    return new Response(JSON.stringify({ ok: false, error: 'not_implemented' }), {
      status: 501,
      headers: {
        'content-type': 'application/json',
        'set-cookie': 'feast_session=staging; HttpOnly; Secure; SameSite=Lax; Path=/',
        'cache-control': 'no-store',
      },
    });
  }, () => onRequest(ctx));

  assert.equal(outboundRequest.url, 'https://test-site.pages.dev/api/rpc?source=test');
  assert.equal(outboundRequest.method, 'POST');
  assert.equal(await outboundRequest.text(), JSON.stringify({ fn: 'getDashboardData', args: [] }));
  assert.equal(outboundRequest.headers.get('cookie'), 'feast_session=session-value; feast_csrf=csrf-value');
  assert.equal(outboundRequest.headers.get('x-csrf-token'), 'csrf-value');
  assert.equal(outboundRequest.headers.get('x-request-id'), 'test-request-123');
  assert.equal(outboundRequest.headers.get('origin'), 'https://test-site.pages.dev');
  assert.equal(outboundRequest.headers.get('referer'), 'https://test-site.pages.dev/attendance');
  assert.equal(outboundRequest.headers.get('authorization'), null);
  assert.equal(response.status, 501);
  assert.match(response.headers.get('set-cookie'), /feast_session=staging/);
  assert.equal(ctx.nextCalls, 0);
});

test('session bootstrap POST is forwarded as GET to the staging Worker', async () => {
  const ctx = context('/api/auth/me', { headers: { cookie: 'feast_session=test; feast_csrf=csrf', 'x-csrf-token': 'csrf' } });
  let forwarded;
  const response = await withService(ctx, async request => {
    forwarded = request;
    return Response.json({ ok: true });
  }, () => onRequest(ctx));
  assert.equal(response.status, 200);
  assert.equal(forwarded.method, 'GET');
  assert.equal(forwarded.headers.get('cookie'), 'feast_session=test; feast_csrf=csrf');
});

test('oversized request is rejected without making an upstream call', async () => {
  const ctx = context('/api/rpc', {
    headers: { 'content-length': String(6 * 1024 * 1024 + 1) },
  });
  let outbound = 0;
  const response = await withService(ctx, async () => { outbound += 1; return new Response(); }, () => onRequest(ctx));

  assert.equal(response.status, 413);
  assert.equal(outbound, 0);
});

test('upstream network errors and redirects are returned as generic 502s', async (t) => {
  await t.test('network error', async () => {
    const ctx = context();
    const response = await withService(ctx, async () => { throw new Error('private endpoint detail'); }, () => onRequest(ctx));
    assert.equal(response.status, 502);
    const payload = await response.json();
    assert.deepEqual(payload, { ok: false, error: 'api_staging_unavailable' });
    assert.equal(JSON.stringify(payload).includes('private endpoint'), false);
  });

  await t.test('redirect', async () => {
    const ctx = context();
    const response = await withService(ctx, async () => new Response(null, {
      status: 302,
      headers: { location: 'https://production.example' },
    }), () => onRequest(ctx));
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { ok: false, error: 'api_staging_unavailable' });
  });
});
