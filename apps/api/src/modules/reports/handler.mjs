/** Read-only reportData compatibility handlers for attendance reports. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import {
  attendanceReport,
  attendanceReportPeriodRange,
  employeeSummaryReport,
  lateAttendanceReport,
  payrollReport,
  requestReport,
} from './repository.mjs';

const LEGACY_REPORTS = new Set([
  'attendance', 'leave', 'overtime', 'payroll', 'employee-summary', 'late-report',
]);

function headers(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function invalidArguments(ctx) {
  return rpcFail('Permintaan tidak valid.', { status: 400, headers: headers(ctx) });
}

function parseReportArgs(args) {
  if (!Array.isArray(args)) return null;
  if (args.length === 2) return args;
  if (args.length === 3 && (args[0] === null || args[0] === '')) return args.slice(1);
  return null;
}

export async function handleReportData(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { permission: 'reports' });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: headers(ctx),
    });
  }

  const parsedArgs = parseReportArgs(args);
  if (!parsedArgs) return invalidArguments(ctx);
  const reportKey = String(parsedArgs[0] || '').trim();
  const period = String(parsedArgs[1] || '').trim();
  const range = attendanceReportPeriodRange(period);
  if (!range) {
    return rpcFail('Periode tidak valid. Gunakan format YYYY-MM.', {
      status: 400,
      headers: headers(ctx),
    });
  }
  if (!LEGACY_REPORTS.has(reportKey)) {
    return rpcFail(`Jenis laporan tidak dikenal: ${reportKey}`, {
      status: 400,
      headers: headers(ctx),
    });
  }
  try {
    let result;
    switch (reportKey) {
      case 'attendance': result = await attendanceReport(env, range); break;
      case 'late-report': result = await lateAttendanceReport(env, range); break;
      case 'leave': result = await requestReport(env, range, 'Leave'); break;
      case 'overtime': result = await requestReport(env, range, 'Overtime'); break;
      case 'payroll': result = await payrollReport(env, period); break;
      case 'employee-summary': result = await employeeSummaryReport(env); break;
      default: return invalidArguments(ctx);
    }
    return rpcOk(result, headers(ctx));
  } catch {
    return rpcFail('Layanan laporan belum tersedia.', {
      status: 503,
      headers: headers(ctx),
    });
  }
}
