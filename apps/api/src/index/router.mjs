/**
 * HTTP routing.
 *
 * This Worker is NOT wired to production traffic. The live application
 * continues to be served by Cloudflare Pages through functions/api/rpc.js,
 * which this migration does not modify.
 *
 * `/api/rpc` preserves the legacy envelope. The Worker implements reviewed
 * auth, safe administration and announcement read slices, read-only
 * employee/request/leave/payroll/report slices, dashboard, shifts and roster,
 * attendance-history reads, Admin/Manager monthly attendance analytics,
 * Administrator-only audit reads, and local/test-only check-in/check-out.
 * All other business calls stay explicit "not implemented". It never proxies
 * to GAS.
 */

import { json, noContent } from '../platform/http.mjs';
import {
  isWorkerAuthFunction,
  notImplementedResponse,
  parseRpcRequest,
} from '../contracts/rpc-compat.mjs';
import { handleHealth, handleReadiness } from '../modules/health/handler.mjs';
import {
  handleAuthRpc,
  handleLogin,
  handleLogout,
  handleMe,
} from '../modules/auth/handler.mjs';
import { handleListShifts } from '../modules/shifts/handler.mjs';
import { handleListEmployees } from '../modules/employees/handler.mjs';
import { handleGetLeaveBalances, handleListRequests, handlePendingApprovals } from '../modules/requests/handler.mjs';
import { handleListPayrollHistory, handleMyPayslips } from '../modules/payroll/handler.mjs';
import { handleReportData } from '../modules/reports/handler.mjs';
import { handleAttendanceAnalytics } from '../modules/reports/analyticsHandler.mjs';
import { handleListAuditLog } from '../modules/audit/handler.mjs';
import {
  handleListLegalHolds,
  handlePlaceLegalHold,
  handleReleaseLegalHold,
} from '../modules/legal-holds/handler.mjs';
import {
  handleListDepartments,
  handleListPositions,
  handleListUsers,
} from '../modules/administration/handler.mjs';
import {
  handleGetUnreadAnnouncementCount,
  handleListAdminAnnouncements,
  handleListAnnouncements,
  handleMarkAnnouncementRead,
} from '../modules/announcements/handler.mjs';
import {
  handleCheckIn,
  handleCheckOut,
  handleGetLocationConfig,
  handleReverseGeocode,
  handleMyAttendanceHistory,
  handleTeamAttendanceHistory,
  handleUploadCheckInSelfie,
  handleGetAttendancePhoto,
} from '../modules/attendance/handler.mjs';
import {
  handleGetRoster,
  handleGetTodayRosterMap,
  handleImportRoster,
  handleSetShift,
} from '../modules/roster/handler.mjs';
import {
  handleGetDashboardCore,
  handleGetDashboardData,
  handleGetMyTodayShift,
  handleGetNotifications,
} from '../modules/dashboard/handler.mjs';
import { authorizationError } from '../modules/auth/guards.mjs';
import { getSession } from '../modules/auth/session.mjs';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/health$/, handler: healthRoute },
  { method: 'GET', pattern: /^\/api\/ready$/, handler: readinessRoute },
  { method: 'POST', pattern: /^\/api\/auth\/login$/, handler: authLoginRoute },
  { method: 'POST', pattern: /^\/api\/auth\/logout$/, handler: authLogoutRoute },
  { method: 'GET', pattern: /^\/api\/auth\/me$/, handler: authMeRoute },
  { method: 'POST', pattern: /^\/api\/rpc$/, handler: rpcRoute },
  { method: 'GET', pattern: /^\/api\/jobs\/recent$/, handler: jobsRoute },
];

export async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  for (const entry of ROUTES) {
    if (entry.method !== request.method) continue;
    if (!entry.pattern.test(path)) continue;
    return entry.handler({ request, env, ctx, url, path });
  }

  if (request.method === 'OPTIONS') {
    // No CORS headers: the API is same-origin by design. A permissive
    // policy would let any origin read authenticated responses.
    return noContent();
  }
  return json({ ok: false, error: 'not_found' }, { status: 404, headers: { 'x-request-id': ctx.requestId } });
}

async function healthRoute({ request, env, ctx }) {
  return handleHealth(request, env, ctx);
}

async function readinessRoute({ request, env, ctx }) {
  return handleReadiness(request, env, ctx);
}

async function authLoginRoute({ request, env, ctx }) {
  return handleLogin(request, env, ctx);
}

async function authLogoutRoute({ request, env, ctx }) {
  return handleLogout(request, env, ctx);
}

async function authMeRoute({ request, env, ctx }) {
  return handleMe(request, env, ctx);
}

async function rpcRoute({ request, env, ctx }) {
  const maxBytes = Number(env?.MAX_RPC_BODY_BYTES) || 6 * 1024 * 1024;

  let body;
  try {
    body = await request.json();
  } catch {
    return json(
      { ok: false, error: 'content-type' },
      { status: 415, headers: { 'x-request-id': ctx.requestId } },
    );
  }

  const parsed = parseRpcRequest(body, maxBytes);
  if (parsed.error) return parsed.error;

  if (isWorkerAuthFunction(parsed.fn)) {
    return handleAuthRpc(request, env, ctx, parsed.fn, parsed.args);
  }
  if (parsed.fn === 'listShifts') {
    return handleListShifts(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getDashboardData') {
    return handleGetDashboardData(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getDashboardCore') {
    return handleGetDashboardCore(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getNotifications') {
    return handleGetNotifications(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getMyTodayShift') {
    return handleGetMyTodayShift(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listEmployees') {
    return handleListEmployees(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listRequests') {
    return handleListRequests(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'pendingApprovals') {
    return handlePendingApprovals(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getLeaveBalances') {
    return handleGetLeaveBalances(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listPayrollHistory') {
    return handleListPayrollHistory(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'myPayslips') {
    return handleMyPayslips(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'reportData') {
    return handleReportData(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'attendanceAnalytics') {
    return handleAttendanceAnalytics(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listAuditLog') {
    return handleListAuditLog(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listLegalHolds') {
    return handleListLegalHolds(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'placeLegalHold') {
    return handlePlaceLegalHold(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'releaseLegalHold') {
    return handleReleaseLegalHold(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listUsers') {
    return handleListUsers(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listDepartments') {
    return handleListDepartments(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listPositions') {
    return handleListPositions(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listAnnouncements') {
    return handleListAnnouncements(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'listAdminAnnouncements') {
    return handleListAdminAnnouncements(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getUnreadAnnouncementCount') {
    return handleGetUnreadAnnouncementCount(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'markAnnouncementRead') {
    return handleMarkAnnouncementRead(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getRoster') {
    return handleGetRoster(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getTodayRosterMap') {
    return handleGetTodayRosterMap(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'myAttendanceHistory') {
    return handleMyAttendanceHistory(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'teamAttendanceHistory') {
    return handleTeamAttendanceHistory(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getLocationConfig') {
    return handleGetLocationConfig(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'reverseGeocode') {
    return handleReverseGeocode(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'checkIn') {
    return handleCheckIn(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'checkOut') {
    return handleCheckOut(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'uploadCheckInSelfie') {
    return handleUploadCheckInSelfie(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'getAttendancePhoto') {
    return handleGetAttendancePhoto(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'setShift') {
    return handleSetShift(request, env, ctx, parsed.args);
  }
  if (parsed.fn === 'importRoster') {
    return handleImportRoster(request, env, ctx, parsed.args);
  }

  ctx.logger.info('rpc_not_implemented', { fn: parsed.fn, rid: ctx.requestId });

  return notImplementedResponse(parsed.fn, {
    'x-request-id': ctx.requestId,
    serverTiming: 'feast-scaffold;desc="foundation"',
  });
}

async function jobsRoute({ request, env, ctx }) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { permission: 'administration' });
  if (denied) {
    return json(
      { ok: false, error: denied },
      { status: session ? 403 : 401, headers: { 'x-request-id': ctx.requestId } },
    );
  }
  const { recentJobRuns } = await import('../jobs/scheduled.mjs');
  const runs = await recentJobRuns(env, 20);
  return json(
    { ok: true, result: { jobs: runs } },
    { headers: { 'x-request-id': ctx.requestId } },
  );
}
