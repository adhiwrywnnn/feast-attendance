/** Read-only compatibility handler for RPC listEmployees. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import { listEmployeeRows } from './repository.mjs';

function acceptsLegacyEmptyTokenSlot(args) {
  if (!Array.isArray(args)) return false;
  return args.length === 0 || (args.length === 1 && (args[0] === null || args[0] === ''));
}

export async function handleListEmployees(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { permission: 'employees' });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: { 'x-request-id': ctx?.requestId },
    });
  }

  // Worker auth is cookie-based; the SPA's null compatibility slot is allowed,
  // but a legacy bearer token must never be treated as a Worker session.
  if (!acceptsLegacyEmptyTokenSlot(args)) {
    return rpcFail('Permintaan tidak valid.', {
      status: 400,
      headers: { 'x-request-id': ctx?.requestId },
    });
  }

  try {
    return rpcOk(await listEmployeeRows(env), { 'x-request-id': ctx?.requestId });
  } catch {
    return rpcFail('Layanan data karyawan belum tersedia.', {
      status: 503,
      headers: { 'x-request-id': ctx?.requestId },
    });
  }
}
