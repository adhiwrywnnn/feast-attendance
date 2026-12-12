/** Read-only compatibility handlers for legacy payroll list RPCs. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import { listEmployeePayslips, listPayrollHistoryRows } from './repository.mjs';

function responseHeaders(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function acceptsLegacyEmptyTokenSlot(args) {
  return Array.isArray(args)
    && (args.length === 0 || (args.length === 1 && (args[0] === null || args[0] === '')));
}

function invalidArguments(ctx) {
  return rpcFail('Permintaan tidak valid.', { status: 400, headers: responseHeaders(ctx) });
}

export async function handleListPayrollHistory(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { roles: ['Administrator', 'Payroll'] });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: responseHeaders(ctx),
    });
  }
  if (!acceptsLegacyEmptyTokenSlot(args)) return invalidArguments(ctx);

  try {
    return rpcOk(await listPayrollHistoryRows(env), responseHeaders(ctx));
  } catch {
    return rpcFail('Layanan riwayat payroll belum tersedia.', {
      status: 503,
      headers: responseHeaders(ctx),
    });
  }
}

export async function handleMyPayslips(request, env, ctx, args) {
  const session = await getSession(env, request);
  if (!session) {
    return rpcFail('Sesi tidak valid atau kedaluwarsa.', {
      status: 401,
      headers: responseHeaders(ctx),
    });
  }
  if (!acceptsLegacyEmptyTokenSlot(args)) return invalidArguments(ctx);

  try {
    return rpcOk(await listEmployeePayslips(env, session.employeeId), responseHeaders(ctx));
  } catch {
    return rpcFail('Layanan payslip belum tersedia.', {
      status: 503,
      headers: responseHeaders(ctx),
    });
  }
}
