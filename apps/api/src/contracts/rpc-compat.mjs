/**
 * Compatibility contract for the current frontend.
 *
 * The legacy SPA calls POST /api/rpc with { fn, args } and reads either
 * { ok: true, result } or { ok: false, error }. It detects an expired
 * session by matching the error string. Phase 3 implements only the reviewed
 * auth calls; this module fixes the contract so the adapter cannot drift.
 */

import {
  LEGACY_RPC_FUNCTIONS,
  SESSION_EXPIRED_MARKERS,
  WORKER_ONLY_RPC_FUNCTIONS,
} from '../shared/legacy-constants.mjs';
import { rpcFail } from '../platform/http.mjs';

const KNOWN_FUNCTIONS = new Set([...LEGACY_RPC_FUNCTIONS, ...WORKER_ONLY_RPC_FUNCTIONS]);
const WORKER_AUTH_FUNCTIONS = new Set([
  'login', 'logout', 'changePassword', 'changeUsername', 'resetPassword',
]);

/** Is this a function name the legacy frontend is allowed to call? */
export function isKnownRpcFunction(fn) {
  return KNOWN_FUNCTIONS.has(String(fn));
}

/** Auth calls implemented by the Worker in Phase 3. */
export function isWorkerAuthFunction(fn) {
  return WORKER_AUTH_FUNCTIONS.has(String(fn));
}

/** Parse and validate the legacy request body. */
export function parseRpcRequest(body, maxBodyBytes) {
  if (!body || typeof body !== 'object') {
    return { error: rpcFail('Permintaan tidak valid.', { status: 400 }) };
  }
  const fn = String(body.fn || '').trim();
  const args = Array.isArray(body.args) ? body.args : [];
  if (!fn) return { error: rpcFail('Endpoint tidak dikenal: ', { status: 400 }) };
  if (!isKnownRpcFunction(fn)) {
    // Mirrors Code.gs doPost, which rejects unknown names before dispatch.
    return { error: rpcFail(`Endpoint tidak dikenal: ${fn}`, { status: 404 }) };
  }
  let approxBytes = 0;
  try {
    approxBytes = JSON.stringify({ fn, args }).length;
  } catch {
    return { error: rpcFail('Permintaan tidak valid.', { status: 400 }) };
  }
  if (Number.isFinite(maxBodyBytes) && approxBytes > maxBodyBytes) {
    return { error: rpcFail('payload too large', { status: 413 }) };
  }
  return { fn, args, rid: String(body.rid || '').slice(0, 32) };
}

/**
 * The response the scaffold gives for a valid-but-unimplemented call.
 *
 * Returning the legacy envelope with an explicit message means a frontend
 * pointed at this Worker shows a real error instead of a broken UI, and
 * cannot mistake the scaffold for a working backend.
 */
export function notImplementedResponse(fn, headers = {}) {
  return rpcFail(
    `Fungsi '${fn}' belum diimplementasikan pada Feast API Worker. `
    + 'Produksi masih dilayani Apps Script bridge.',
    { status: 501, headers: { ...headers, 'x-feast-worker': 'scaffold' } },
  );
}

/** Response used when a session is missing or invalid. */
export function sessionExpiredResponse(headers = {}) {
  return rpcFail(SESSION_EXPIRED_MARKERS[0], { status: 401, headers });
}

/** Does this error message indicate an expired session? */
export function isSessionExpiredMessage(message) {
  const text = String(message || '');
  return SESSION_EXPIRED_MARKERS.some((marker) => text.includes(marker));
}
