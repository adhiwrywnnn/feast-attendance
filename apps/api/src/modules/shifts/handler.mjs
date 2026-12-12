/** Read-only compatibility handler for RPC listShifts. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import { listShiftRows } from './repository.mjs';

function acceptsLegacyEmptyTokenSlot(args) {
  if (!Array.isArray(args)) return false;
  if (args.length === 0) return true;
  return args.length === 1 && (args[0] === null || args[0] === '');
}

export async function handleListShifts(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { permission: 'roster' });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: { 'x-request-id': ctx.requestId },
    });
  }

  // The SPA still calls gasCall('listShifts', GAS_TOKEN). A Worker login
  // intentionally has no GAS token, so only its empty/null compatibility
  // slot is accepted; a raw legacy token never authenticates this request.
  if (!acceptsLegacyEmptyTokenSlot(args)) {
    return rpcFail('Permintaan tidak valid.', {
      status: 400,
      headers: { 'x-request-id': ctx.requestId },
    });
  }

  try {
    const shifts = await listShiftRows(env);
    return rpcOk(shifts, { 'x-request-id': ctx.requestId });
  } catch {
    return rpcFail('Layanan master shift belum tersedia.', {
      status: 503,
      headers: { 'x-request-id': ctx.requestId },
    });
  }
}
