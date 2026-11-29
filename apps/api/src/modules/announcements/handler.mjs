/** Compatibility handlers for the user announcement read flow. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { securityFailure } from '../auth/security.mjs';
import { getSession } from '../auth/session.mjs';
import {
  listAdminAnnouncementRows,
  listAnnouncementRows,
  markAnnouncementRead,
  unreadAnnouncementCount,
} from './repository.mjs';

function headers(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function argsWithEmptyTokenSlot(args, expectedCount) {
  if (!Array.isArray(args)) return null;
  if (args.length === expectedCount) return args;
  if (args.length === expectedCount + 1 && (args[0] === null || args[0] === '')) return args.slice(1);
  return null;
}

function deniedResponse(session, message, ctx) {
  return rpcFail(message, { status: session ? 403 : 401, headers: headers(ctx) });
}

async function announcementSession(request, env, ctx) {
  const session = await getSession(env, request);
  if (!session) return { response: deniedResponse(null, 'Sesi tidak valid atau kedaluwarsa.', ctx) };
  const denied = authorizationError(session, { permission: 'announcement' });
  if (denied) return { response: deniedResponse(session, denied, ctx) };
  return { session };
}

export async function handleListAnnouncements(request, env, ctx, args) {
  const { session, response } = await announcementSession(request, env, ctx);
  if (response) return response;
  if (!argsWithEmptyTokenSlot(args, 0)) return rpcFail('Permintaan tidak valid.', { status: 400, headers: headers(ctx) });
  try {
    return rpcOk(await listAnnouncementRows(env, session), headers(ctx));
  } catch {
    return rpcFail('Layanan pengumuman belum tersedia.', { status: 503, headers: headers(ctx) });
  }
}

export async function handleListAdminAnnouncements(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { roles: ['Administrator'] });
  if (denied) return deniedResponse(session, denied, ctx);
  if (!argsWithEmptyTokenSlot(args, 0)) return rpcFail('Permintaan tidak valid.', { status: 400, headers: headers(ctx) });
  try {
    return rpcOk(await listAdminAnnouncementRows(env), headers(ctx));
  } catch {
    return rpcFail('Layanan pengumuman belum tersedia.', { status: 503, headers: headers(ctx) });
  }
}

export async function handleGetUnreadAnnouncementCount(request, env, ctx, args) {
  const { session, response } = await announcementSession(request, env, ctx);
  if (response) return response;
  if (!argsWithEmptyTokenSlot(args, 0)) return rpcFail('Permintaan tidak valid.', { status: 400, headers: headers(ctx) });
  try {
    return rpcOk({ count: await unreadAnnouncementCount(env, session) }, headers(ctx));
  } catch {
    return rpcFail('Layanan pengumuman belum tersedia.', { status: 503, headers: headers(ctx) });
  }
}

export async function handleMarkAnnouncementRead(request, env, ctx, args) {
  const { session, response } = await announcementSession(request, env, ctx);
  if (response) return response;
  const securityError = securityFailure(request, { csrf: true });
  if (securityError) return rpcFail(securityError, { status: 403, headers: headers(ctx) });
  const values = argsWithEmptyTokenSlot(args, 1);
  if (!values || !String(values[0] || '').trim()) {
    return rpcFail('Permintaan tidak valid.', { status: 400, headers: headers(ctx) });
  }
  try {
    await markAnnouncementRead(env, session, values[0]);
    return rpcOk({ ok: true }, headers(ctx));
  } catch {
    return rpcFail('Layanan pengumuman belum tersedia.', { status: 503, headers: headers(ctx) });
  }
}
