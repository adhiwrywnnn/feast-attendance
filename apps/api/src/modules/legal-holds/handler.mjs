/** Administrator-only legal-hold compatibility handlers. */

import { rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { securityFailure } from '../auth/security.mjs';
import { getSession } from '../auth/session.mjs';
import {
  listLegalHolds,
  placeLegalHold,
  releaseLegalHold,
} from './repository.mjs';

function headers(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function denied(session, error, ctx) {
  return rpcFail(error, { status: session ? 403 : 401, headers: headers(ctx) });
}

async function adminSession(request, env, ctx, { mutate = false } = {}) {
  const session = await getSession(env, request);
  const permissionError = authorizationError(session, { roles: ['Administrator'] });
  if (permissionError) return { response: denied(session, permissionError, ctx) };
  if (mutate) {
    const securityError = securityFailure(request, { csrf: true });
    if (securityError) return { response: rpcFail(securityError, { status: 403, headers: headers(ctx) }) };
  }
  return { session };
}

function argsWithoutLegacySlot(args, count) {
  if (!Array.isArray(args)) return null;
  if (args.length === count) return args;
  if (args.length === count + 1 && (args[0] === null || args[0] === '')) return args.slice(1);
  return null;
}

function mapError(error, ctx) {
  const code = String(error?.code || '');
  if (code === 'invalid_legal_hold') return rpcFail('Parameter legal hold tidak valid.', { status: 400, headers: headers(ctx) });
  if (code === 'legal_hold_target_not_found') return rpcFail('Target legal hold tidak ditemukan.', { status: 404, headers: headers(ctx) });
  if (code === 'legal_hold_not_found') return rpcFail('Legal hold tidak ditemukan.', { status: 404, headers: headers(ctx) });
  if (/UNIQUE constraint failed/i.test(String(error?.message || error))) {
    return rpcFail('Target sudah memiliki legal hold aktif.', { status: 409, headers: headers(ctx) });
  }
  return rpcFail('Layanan legal hold belum tersedia.', { status: 503, headers: headers(ctx) });
}

export async function handleListLegalHolds(request, env, ctx, args) {
  const { session, response } = await adminSession(request, env, ctx);
  if (response) return response;
  const values = argsWithoutLegacySlot(args, 0);
  if (!values && argsWithoutLegacySlot(args, 1) === null) {
    return rpcFail('Permintaan tidak valid.', { status: 400, headers: headers(ctx) });
  }
  const statusArgs = values || argsWithoutLegacySlot(args, 1);
  const status = statusArgs?.[0] ? String(statusArgs[0]) : null;
  if (status && !['active', 'released'].includes(status)) {
    return rpcFail('Status legal hold tidak valid.', { status: 400, headers: headers(ctx) });
  }
  try {
    return rpcOk(await listLegalHolds(env, { status }), headers(ctx));
  } catch {
    return rpcFail('Layanan legal hold belum tersedia.', { status: 503, headers: headers(ctx) });
  }
}

export async function handlePlaceLegalHold(request, env, ctx, args) {
  const { session, response } = await adminSession(request, env, ctx, { mutate: true });
  if (response) return response;
  const values = argsWithoutLegacySlot(args, 3);
  if (!values) return rpcFail('Parameter legal hold tidak valid.', { status: 400, headers: headers(ctx) });
  try {
    const result = await placeLegalHold(env, {
      targetType: values[0],
      targetId: values[1],
      reason: values[2],
      actor: session,
      requestId: ctx?.requestId,
      now: typeof ctx?.now === 'function' ? ctx.now() : new Date(),
    });
    return rpcOk(result, headers(ctx));
  } catch (error) {
    return mapError(error, ctx);
  }
}

export async function handleReleaseLegalHold(request, env, ctx, args) {
  const { session, response } = await adminSession(request, env, ctx, { mutate: true });
  if (response) return response;
  const values = argsWithoutLegacySlot(args, 1);
  if (!values) return rpcFail('Parameter legal hold tidak valid.', { status: 400, headers: headers(ctx) });
  try {
    const result = await releaseLegalHold(env, {
      holdId: values[0],
      actor: session,
      requestId: ctx?.requestId,
      now: typeof ctx?.now === 'function' ? ctx.now() : new Date(),
    });
    return rpcOk(result, headers(ctx));
  } catch (error) {
    return mapError(error, ctx);
  }
}
