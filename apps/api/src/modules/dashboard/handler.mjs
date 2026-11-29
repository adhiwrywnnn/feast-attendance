/** Compatibility handlers for the dashboard read RPCs. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import {
  dashboardCore,
  dashboardData,
  dashboardNotifications,
  myTodayShift,
} from './repository.mjs';

function headers(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function acceptsLegacyEmptyTokenSlot(args) {
  if (!Array.isArray(args)) return false;
  return args.length === 0 || (args.length === 1 && (args[0] === null || args[0] === ''));
}

function invalidArguments(ctx) {
  return rpcFail('Permintaan tidak valid.', { status: 400, headers: headers(ctx) });
}

function denied(session, message, ctx) {
  return rpcFail(message, { status: session ? 403 : 401, headers: headers(ctx) });
}

async function dashboardSession(request, env, ctx, args) {
  const session = await getSession(env, request);
  const deniedMessage = authorizationError(session, { permission: 'dashboard' });
  if (deniedMessage) return { response: denied(session, deniedMessage, ctx) };
  if (!acceptsLegacyEmptyTokenSlot(args)) return { response: invalidArguments(ctx) };
  return { session };
}

async function readDashboard(request, env, ctx, args, reader) {
  const { session, response } = await dashboardSession(request, env, ctx, args);
  if (response) return response;
  try {
    return rpcOk(await reader(env, session), headers(ctx));
  } catch {
    return rpcFail('Layanan dashboard belum tersedia.', { status: 503, headers: headers(ctx) });
  }
}

export function handleGetDashboardData(request, env, ctx, args) {
  return readDashboard(request, env, ctx, args, dashboardData);
}

export function handleGetDashboardCore(request, env, ctx, args) {
  return readDashboard(request, env, ctx, args, dashboardCore);
}

export function handleGetNotifications(request, env, ctx, args) {
  return readDashboard(request, env, ctx, args, dashboardNotifications);
}

export async function handleGetMyTodayShift(request, env, ctx, args) {
  const { session, response } = await dashboardSession(request, env, ctx, args);
  if (response) return response;
  try {
    return rpcOk(await myTodayShift(env, session), headers(ctx));
  } catch {
    return rpcFail('Layanan dashboard belum tersedia.', { status: 503, headers: headers(ctx) });
  }
}
