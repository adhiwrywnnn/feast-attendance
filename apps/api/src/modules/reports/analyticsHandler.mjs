/** Administrator/Manager compatibility handler for attendanceAnalytics. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import { attendanceAnalytics, attendanceAnalyticsPeriodRange } from './analyticsRepository.mjs';

function headers(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function parsePeriod(args) {
  if (!Array.isArray(args)) return null;
  if (args.length === 1) return args[0];
  if (args.length === 2 && (args[0] === null || args[0] === '')) return args[1];
  return null;
}

export async function handleAttendanceAnalytics(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { roles: ['Administrator', 'Manager'] });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: headers(ctx),
    });
  }

  const period = String(parsePeriod(args) || '').trim();
  const range = attendanceAnalyticsPeriodRange(period);
  if (!range) {
    return rpcFail('Periode tidak valid. Gunakan format YYYY-MM.', {
      status: 400,
      headers: headers(ctx),
    });
  }

  try {
    return rpcOk(await attendanceAnalytics(env, range), headers(ctx));
  } catch {
    return rpcFail('Layanan analytics belum tersedia.', {
      status: 503,
      headers: headers(ctx),
    });
  }
}
