/** Administrator-only compatibility handler for the read-only audit list. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import { listAuditRows } from './repository.mjs';

function responseHeaders(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function acceptsLegacyEmptyTokenSlot(args) {
  return Array.isArray(args)
    && (args.length === 0 || (args.length === 1 && (args[0] === null || args[0] === '')));
}

export async function handleListAuditLog(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { permission: 'audit-log' });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: responseHeaders(ctx),
    });
  }
  if (!acceptsLegacyEmptyTokenSlot(args)) {
    return rpcFail('Permintaan tidak valid.', { status: 400, headers: responseHeaders(ctx) });
  }

  try {
    return rpcOk(await listAuditRows(env), responseHeaders(ctx));
  } catch {
    return rpcFail('Layanan audit log belum tersedia.', {
      status: 503,
      headers: responseHeaders(ctx),
    });
  }
}
