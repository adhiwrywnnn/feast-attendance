/**
 * HTTP routing.
 *
 * This Worker is NOT wired to production traffic. The live application
 * continues to be served by Cloudflare Pages through functions/api/rpc.js,
 * which this migration does not modify.
 *
 * `/api/rpc` preserves the legacy envelope. Phase 3 implements only the
 * reviewed auth calls; business calls remain explicit "not implemented" and
 * this Worker never proxies to Apps Script.
 */

import { json, noContent } from '../platform/http.mjs';
import {
  isWorkerAuthFunction,
  notImplementedResponse,
  parseRpcRequest,
} from '../contracts/rpc-compat.mjs';
import { handleHealth } from '../modules/health/handler.mjs';
import {
  handleAuthRpc,
  handleLogin,
  handleLogout,
  handleMe,
} from '../modules/auth/handler.mjs';
import { authorizationError } from '../modules/auth/guards.mjs';
import { getSession } from '../modules/auth/session.mjs';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/health$/, handler: healthRoute },
  { method: 'POST', pattern: /^\/api\/auth\/login$/, handler: authLoginRoute },
  { method: 'POST', pattern: /^\/api\/auth\/logout$/, handler: authLogoutRoute },
  { method: 'GET', pattern: /^\/api\/auth\/me$/, handler: authMeRoute },
  { method: 'POST', pattern: /^\/api\/rpc$/, handler: rpcRoute },
  { method: 'GET', pattern: /^\/api\/jobs\/recent$/, handler: jobsRoute },
];

export async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  for (const entry of ROUTES) {
    if (entry.method !== request.method) continue;
    if (!entry.pattern.test(path)) continue;
    return entry.handler({ request, env, ctx, url, path });
  }

  if (request.method === 'OPTIONS') {
    // No CORS headers: the API is same-origin by design. A permissive
    // policy would let any origin read authenticated responses.
    return noContent();
  }
  return json({ ok: false, error: 'not_found' }, { status: 404, headers: { 'x-request-id': ctx.requestId } });
}

async function healthRoute({ request, env, ctx }) {
  return handleHealth(request, env, ctx);
}

async function authLoginRoute({ request, env, ctx }) {
  return handleLogin(request, env, ctx);
}

async function authLogoutRoute({ request, env, ctx }) {
  return handleLogout(request, env, ctx);
}

async function authMeRoute({ request, env, ctx }) {
  return handleMe(request, env, ctx);
}

async function rpcRoute({ request, env, ctx }) {
  const maxBytes = Number(env?.MAX_RPC_BODY_BYTES) || 6 * 1024 * 1024;

  let body;
  try {
    body = await request.json();
  } catch {
    return json(
      { ok: false, error: 'content-type' },
      { status: 415, headers: { 'x-request-id': ctx.requestId } },
    );
  }

  const parsed = parseRpcRequest(body, maxBytes);
  if (parsed.error) return parsed.error;

  if (isWorkerAuthFunction(parsed.fn)) {
    return handleAuthRpc(request, env, ctx, parsed.fn, parsed.args);
  }

  ctx.logger.info('rpc_not_implemented', { fn: parsed.fn, rid: ctx.requestId });

  return notImplementedResponse(parsed.fn, {
    'x-request-id': ctx.requestId,
    serverTiming: 'feast-scaffold;desc="foundation"',
  });
}

async function jobsRoute({ request, env, ctx }) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { permission: 'administration' });
  if (denied) {
    return json(
      { ok: false, error: denied },
      { status: session ? 403 : 401, headers: { 'x-request-id': ctx.requestId } },
    );
  }
  const { recentJobRuns } = await import('../jobs/scheduled.mjs');
  const runs = await recentJobRuns(env, 20);
  return json(
    { ok: true, result: { jobs: runs } },
    { headers: { 'x-request-id': ctx.requestId } },
  );
}
