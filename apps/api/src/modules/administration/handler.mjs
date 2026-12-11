/** Administrator-only read handlers for safe master-data projections. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { getSession } from '../auth/session.mjs';
import { listDepartmentRows, listPositionRows, listUserRows } from './repository.mjs';

function headers(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function acceptsEmptyTokenSlot(args) {
  return Array.isArray(args)
    && (args.length === 0 || (args.length === 1 && (args[0] === null || args[0] === '')));
}

async function adminRead(request, env, ctx, args, read) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { roles: ['Administrator'] });
  if (denied) return rpcFail(denied, { status: session ? 403 : 401, headers: headers(ctx) });
  if (!acceptsEmptyTokenSlot(args)) return rpcFail('Permintaan tidak valid.', { status: 400, headers: headers(ctx) });
  try {
    return rpcOk(await read(env), headers(ctx));
  } catch {
    return rpcFail('Layanan administration belum tersedia.', { status: 503, headers: headers(ctx) });
  }
}

export function handleListUsers(request, env, ctx, args) {
  return adminRead(request, env, ctx, args, listUserRows);
}

export function handleListDepartments(request, env, ctx, args) {
  return adminRead(request, env, ctx, args, listDepartmentRows);
}

export function handleListPositions(request, env, ctx, args) {
  return adminRead(request, env, ctx, args, listPositionRows);
}
