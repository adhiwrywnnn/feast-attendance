/**
 * Test-branch API isolation.
 *
 * This middleware intentionally intercepts every /api/* request before the
 * legacy Pages Functions can run. It forwards only to an explicitly
 * configured staging Worker and fails closed when configuration is absent.
 * In particular, there is no GAS URL or production fallback in this file.
 */

import { cookieValue, SESSION_COOKIE } from './_lib/browser-auth.mjs';

interface PreviewEnv {
  FEAST_API_ENV?: string;
  PUSH_SHARED_SECRET?: string;
  EDGE_AUTH_SECRET?: string;
  API_STAGING?: {
    fetch(request: Request): Promise<Response>;
  };
}

interface PagesContext {
  request: Request;
  env: PreviewEnv;
  next(): Promise<Response>;
}

const MAX_API_BODY_BYTES = 6 * 1024 * 1024;
const FORWARDED_HEADERS = [
  'accept',
  'content-type',
  'cookie',
  'origin',
  'referer',
  'x-csrf-token',
  'x-request-id',
] as const;

function jsonError(error: string, status: number): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function isSameOriginRequest(request: Request): boolean {
  const expectedOrigin = new URL(request.url).origin;
  const origin = request.headers.get('origin');
  if (origin && origin !== expectedOrigin) return false;

  const referer = request.headers.get('referer');
  if (!referer) return true;
  try {
    return new URL(referer).origin === expectedOrigin;
  } catch {
    return false;
  }
}

function isStrictSameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');
  if (!origin && !referer) return false;
  return isSameOriginRequest(request);
}

function isServiceRequest(request: Request, env: PreviewEnv, pathname: string): boolean {
  const secret = pathname === '/api/auth/sync' ? env.EDGE_AUTH_SECRET
    : (pathname === '/api/send-push' || pathname === '/api/push-health') ? env.PUSH_SHARED_SECRET : '';
  return !!secret && request.headers.get('authorization') === 'Bearer ' + secret;
}

export async function onRequest({ request, env, next }: PagesContext): Promise<Response> {
  const incomingUrl = new URL(request.url);
  if (!isApiPath(incomingUrl.pathname)) return next();

  // Production remains on the legacy GAS Functions until cutover. Only the
  // explicitly tagged preview environment may route API traffic to staging.
  if (env.FEAST_API_ENV === 'gas') {
    const method = request.method.toUpperCase();
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) &&
        !isServiceRequest(request, env, incomingUrl.pathname)) {
      if (!isStrictSameOrigin(request)) return jsonError('cross_origin_denied', 403);
      if (request.headers.get('x-requested-with') !== 'XMLHttpRequest') return jsonError('csrf_denied', 403);
      if (method === 'POST' && incomingUrl.pathname === '/api/auth/me' && !cookieValue(request, SESSION_COOKIE)) {
        return jsonError('Sesi tidak valid. Silakan login ulang.', 401);
      }
      if (incomingUrl.pathname !== '/api/auth/login') {
        const cookies = (request.headers.get('cookie') || '').split(';').map(part => part.trim())
          .filter(part => part.startsWith('feast_csrf='));
        const csrf = cookies.length === 1 ? cookies[0].slice('feast_csrf='.length) : '';
        if (!csrf || csrf !== request.headers.get('x-csrf-token')) return jsonError('csrf_denied', 403);
      }
    }
    return next();
  }

  // Missing/wrong preview mode must not fall through to production GAS.
  if (env.FEAST_API_ENV !== 'test') {
    return jsonError('api_staging_not_configured', 503);
  }

  if (!env.API_STAGING || typeof env.API_STAGING.fetch !== 'function') {
    return jsonError('api_staging_not_configured', 503);
  }
  if (!isSameOriginRequest(request)) return jsonError('cross_origin_denied', 403);

  const method = request.method.toUpperCase();
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) {
    return jsonError('method_not_allowed', 405);
  }

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_API_BODY_BYTES) return jsonError('payload_too_large', 413);

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  let body: ArrayBuffer | undefined;
  if (method !== 'GET' && method !== 'HEAD' && request.body) {
    body = await request.arrayBuffer();
    if (body.byteLength > MAX_API_BODY_BYTES) return jsonError('payload_too_large', 413);
  }

  // The legacy PWA uses POST to avoid old service workers caching session data;
  // the isolated staging Worker exposes the equivalent bootstrap as GET.
  const bootstrap = incomingUrl.pathname === '/api/auth/me' && method === 'POST';
  const forwardedRequest = new Request(request.url, {
    method: bootstrap ? 'GET' : method,
    headers,
    body: bootstrap ? undefined : body,
    redirect: 'manual',
  });
  let response: Response;
  try {
    response = await env.API_STAGING.fetch(forwardedRequest);
  } catch {
    return jsonError('api_staging_unavailable', 502);
  }

  // Never follow or return a redirect to an untrusted host from the upstream.
  if (response.status >= 300 && response.status < 400) {
    return jsonError('api_staging_unavailable', 502);
  }
  return response;
}
