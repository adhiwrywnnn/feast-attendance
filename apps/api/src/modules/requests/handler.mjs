/** Read-only compatibility handlers for legacy request-history RPCs. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import { businessDate } from '../../platform/clock.mjs';
import { listLeaveBalanceRows } from './leaveRepository.mjs';
import { listRequestRows } from './repository.mjs';

function responseHeaders(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function acceptsLegacyEmptyTokenSlot(args) {
  if (!Array.isArray(args)) return false;
  return args.length === 0 || (args.length === 1 && (args[0] === null || args[0] === ''));
}

function invalidArguments(ctx) {
  return rpcFail('Permintaan tidak valid.', { status: 400, headers: responseHeaders(ctx) });
}

function unavailable(ctx) {
  return rpcFail('Layanan pengajuan belum tersedia.', { status: 503, headers: responseHeaders(ctx) });
}

async function readRequests(request, env, ctx, args, { pendingOnly = false } = {}) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, pendingOnly
    ? { roles: ['Administrator', 'Manager'] }
    : { permission: 'requests' });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: responseHeaders(ctx),
    });
  }
  if (!acceptsLegacyEmptyTokenSlot(args)) return invalidArguments(ctx);

  try {
    const employeeLegacyId = !pendingOnly && session.role === 'Employee'
      ? session.employeeId
      : null;
    const rows = await listRequestRows(env, {
      employeeLegacyId,
      status: pendingOnly ? 'Pending' : null,
    });
    return rpcOk(rows, responseHeaders(ctx));
  } catch {
    return unavailable(ctx);
  }
}

export function handleListRequests(request, env, ctx, args) {
  return readRequests(request, env, ctx, args);
}

export function handlePendingApprovals(request, env, ctx, args) {
  return readRequests(request, env, ctx, args, { pendingOnly: true });
}

export async function handleGetLeaveBalances(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { permission: 'requests' });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: responseHeaders(ctx),
    });
  }
  if (!acceptsLegacyEmptyTokenSlot(args)) return invalidArguments(ctx);

  const year = Number(businessDate(new Date()).slice(0, 4));
  try {
    const employeeLegacyId = session.role === 'Employee' ? session.employeeId : null;
    return rpcOk(await listLeaveBalanceRows(env, { year, employeeLegacyId }), responseHeaders(ctx));
  } catch {
    return rpcFail('Layanan saldo cuti belum tersedia.', {
      status: 503,
      headers: responseHeaders(ctx),
    });
  }
}
