/**
 * HTTP helpers: response envelope, security headers, request id.
 */

/** Response headers applied to every reply. */
const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
};

export function json(body, { status = 200, headers = {} } = {}) {
  const responseHeaders = new Headers(BASE_HEADERS);
  responseHeaders.set('content-type', 'application/json; charset=utf-8');
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) responseHeaders.append(String(key).toLowerCase(), String(item));
    } else {
      responseHeaders.set(String(key).toLowerCase(), String(value));
    }
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: responseHeaders,
  });
}

export function noContent({ headers = {} } = {}) {
  const responseHeaders = new Headers(BASE_HEADERS);
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) responseHeaders.append(String(key).toLowerCase(), String(item));
    } else {
      responseHeaders.set(String(key).toLowerCase(), String(value));
    }
  }
  return new Response(null, { status: 204, headers: responseHeaders });
}

/**
 * The legacy `/api/rpc` envelope. Preserved verbatim so the compatibility
 * phase does not become a frontend rewrite:
 *   success { ok: true,  result }
 *   failure { ok: false, error }
 */
export function rpcOk(result, headers = {}) {
  return json({ ok: true, result }, { headers });
}

export function rpcFail(error, { status = 200, headers = {} } = {}) {
  return json({ ok: false, error: String(error) }, { status, headers });
}

/** Generate a request id when the caller did not supply a valid one. */
export function ensureRequestId(request) {
  const supplied = request?.headers?.get('x-request-id');
  if (supplied && /^[A-Za-z0-9_-]{8,32}$/.test(supplied)) return supplied;
  return randomId(16);
}

/** URL-safe random hex id of `bytes` bytes. */
export function randomId(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let out = '';
  for (const b of buf) out += b.toString(16).padStart(2, '0');
  return out;
}
