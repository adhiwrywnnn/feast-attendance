/** HTTP and compatibility handlers for Phase 3 authentication. */

import { first, hasDatabase, transaction } from '../../platform/db.mjs';
import { randomId, rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from './guards.mjs';
import {
  createPasswordCredential,
  DUMMY_LEGACY_CREDENTIAL,
  generateTemporaryPassword,
  validatePasswordPolicy,
  verifyPassword,
} from './password.mjs';
import { consumeLoginAttempt, clearUserLoginAttempts } from './rate-limit.mjs';
import {
  clearSessionCookies,
  createSession,
  getSession,
  publicSession,
  revokeSession,
  touchSession,
} from './session.mjs';
import { isSameOrigin, securityFailure } from './security.mjs';

const MAX_AUTH_BODY_BYTES = 32 * 1024;
const LOGIN_ERROR = 'Username atau password salah.';

export { authorizationError } from './guards.mjs';

function requestHeaders(ctx, extra = {}) {
  return { 'x-request-id': ctx?.requestId, ...extra };
}

function authError(message, status, ctx, headers = {}) {
  return rpcFail(message, { status, headers: requestHeaders(ctx, headers) });
}

function contentTypeError(request, ctx) {
  const contentType = String(request.headers.get('content-type') || '').toLowerCase();
  return contentType.includes('application/json')
    ? null
    : authError('content-type', 415, ctx);
}

async function readJson(request, ctx) {
  const contentError = contentTypeError(request, ctx);
  if (contentError) return { response: contentError };
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_AUTH_BODY_BYTES) {
    return { response: authError('payload too large', 413, ctx) };
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return { response: authError('bad json', 400, ctx) };
  }
  let size;
  try {
    size = JSON.stringify(body).length;
  } catch {
    return { response: authError('Permintaan tidak valid.', 400, ctx) };
  }
  if (size > MAX_AUTH_BODY_BYTES) return { response: authError('payload too large', 413, ctx) };
  return { body };
}

function normalizeUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function validUsername(value) {
  return value.length > 0 && value.length <= 60;
}

async function findUserWithCredential(env, username) {
  return first(
    env,
    `SELECT u.id, u.username_normalized, u.username_display, u.full_name, u.role,
            u.department_id, u.employee_id, u.is_active, u.password_version,
            c.hash_algorithm, c.password_hash, c.salt_or_params,
            d.name AS department_name, e.legacy_id AS employee_legacy_id
       FROM users u
       JOIN auth_credentials c ON c.user_id = u.id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN employees e ON e.id = u.employee_id
      WHERE u.username_normalized = ?`,
    [username],
  );
}

function setCookieHeaders(headers, cookies) {
  return { ...headers, 'set-cookie': cookies };
}

function authArgs(args, count) {
  if (!Array.isArray(args)) return null;
  if (args.length === count) return args;
  // The current PWA still places its now-empty GAS_TOKEN slot first. Accept
  // only an empty compatibility slot; a raw legacy token is never consumed.
  if (args.length === count + 1 && (args[0] === null || args[0] === '')) return args.slice(1);
  return null;
}

async function authenticateCredentials(request, env, ctx, usernameInput, passwordInput) {
  const originError = securityFailure(request);
  if (originError) return authError(originError, 403, ctx);

  const username = normalizeUsername(usernameInput);
  const password = String(passwordInput || '');
  if (!validUsername(username) || !password) {
    return authError('Username dan password wajib diisi.', 400, ctx);
  }
  if (!hasDatabase(env)) return authError('Layanan login belum tersedia.', 503, ctx);

  const rate = await consumeLoginAttempt(env, { username, request });
  if (!rate.allowed) {
    return authError(
      rate.reason === 'd1_binding_absent'
        ? 'Layanan login belum tersedia.'
        : 'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.',
      rate.reason === 'd1_binding_absent' ? 503 : 429,
      ctx,
    );
  }

  const user = await findUserWithCredential(env, username);
  const credential = user || DUMMY_LEGACY_CREDENTIAL;
  const verified = await verifyPassword(password, credential, env);
  if (!user || Number(user.is_active) !== 1 || !verified.ok) return authError(LOGIN_ERROR, 200, ctx);

  await clearUserLoginAttempts(env, username);
  const now = new Date();
  if (verified.needsRehash) {
    const rehashed = await createPasswordCredential(password, { env, now: now.toISOString() });
    await env.DB.prepare(
      `UPDATE auth_credentials
          SET hash_algorithm = ?, password_hash = ?, salt_or_params = ?,
              migrated_at = COALESCE(migrated_at, ?), changed_at = ?, updated_at = ?
        WHERE user_id = ?`,
    ).bind(
      rehashed.hash_algorithm,
      rehashed.password_hash,
      rehashed.salt_or_params,
      rehashed.migrated_at,
      rehashed.changed_at,
      rehashed.updated_at,
      user.id,
    ).run();
  }

  const issued = await createSession(env, request, user, { now });
  return rpcOk(publicSession(issued.session), setCookieHeaders(requestHeaders(ctx), [issued.cookie, issued.csrfCookie]));
}

export async function handleLogin(request, env, ctx) {
  const parsed = await readJson(request, ctx);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return authError('Permintaan tidak valid.', 400, ctx);
  }
  return authenticateCredentials(request, env, ctx, body.username, body.password);
}

export async function handleMe(request, env, ctx) {
  const session = await getSession(env, request);
  if (!session) return authError('Sesi tidak valid. Silakan login ulang.', 200, ctx);
  await touchSession(env, session);
  return rpcOk(publicSession(session), requestHeaders(ctx));
}

export async function handleLogout(request, env, ctx) {
  const securityError = securityFailure(request, { csrf: true });
  if (securityError && (!isSameOrigin(request) || await getSession(env, request))) {
    return authError(securityError, 403, ctx);
  }
  await revokeSession(env, request);
  return rpcOk({ ok: true }, setCookieHeaders(requestHeaders(ctx), clearSessionCookies(request, env)));
}

async function handleChangePassword(request, env, ctx, args) {
  const securityError = securityFailure(request, { csrf: true });
  if (securityError) return authError(securityError, 403, ctx);
  const session = await getSession(env, request);
  if (!session) return authError('Sesi tidak valid. Silakan login ulang.', 200, ctx);
  const passwordArgs = authArgs(args, 2);
  if (!passwordArgs) return authError('Permintaan password tidak valid.', 400, ctx);

  const currentPassword = String(passwordArgs[0] || '');
  const newPassword = String(passwordArgs[1] || '');
  const user = await findUserWithCredential(env, session.usernameNormalized);
  if (!user) return authError('Akun tidak ditemukan.', 200, ctx);
  const verified = await verifyPassword(currentPassword, user, env);
  if (!verified.ok) return authError('Password saat ini salah.', 200, ctx);
  const policyError = validatePasswordPolicy(newPassword);
  if (policyError) return authError(policyError, 400, ctx);

  const now = new Date().toISOString();
  const credential = await createPasswordCredential(newPassword, { env, now });
  const nextVersion = Number(user.password_version) + 1;
  await transaction(env, [
    {
      sql: `UPDATE auth_credentials
               SET hash_algorithm = ?, password_hash = ?, salt_or_params = ?,
                   migrated_at = NULL, changed_at = ?, updated_at = ?
             WHERE user_id = ?`,
      params: [credential.hash_algorithm, credential.password_hash, credential.salt_or_params, now, now, user.id],
    },
    {
      sql: 'UPDATE users SET password_version = ?, updated_at = ? WHERE id = ?',
      params: [nextVersion, now, user.id],
    },
    {
      sql: `UPDATE sessions
               SET revoked_at = ?, revoked_reason = 'password_changed'
             WHERE user_id = ? AND id <> ? AND revoked_at IS NULL`,
      params: [now, user.id, session.sessionId],
    },
    {
      sql: 'UPDATE sessions SET password_version_at_issue = ?, last_seen_at = ? WHERE id = ?',
      params: [nextVersion, now, session.sessionId],
    },
  ]);
  return rpcOk({ ok: true }, requestHeaders(ctx));
}

async function handleResetPassword(request, env, ctx, args) {
  const securityError = securityFailure(request, { csrf: true });
  if (securityError) return authError(securityError, 403, ctx);
  if (!hasDatabase(env)) return authError('Layanan password belum tersedia.', 503, ctx);

  const session = await getSession(env, request);
  const denied = authorizationError(session, { roles: ['Administrator'] });
  if (denied) return authError(denied, session ? 403 : 401, ctx);

  const usernameArgs = authArgs(args, 1);
  if (!usernameArgs) return authError('Permintaan username tidak valid.', 400, ctx);
  const username = normalizeUsername(usernameArgs[0]);
  if (!validUsername(username)) return authError('Permintaan username tidak valid.', 400, ctx);

  const user = await first(
    env,
    `SELECT u.id, u.username_normalized, u.username_display, u.password_version,
            c.user_id AS credential_user_id
       FROM users u
       LEFT JOIN auth_credentials c ON c.user_id = u.id
      WHERE u.username_normalized = ?`,
    [username],
  );
  if (!user || !user.credential_user_id) return authError('User tidak ditemukan.', 200, ctx);

  const now = new Date().toISOString();
  const tempPassword = generateTemporaryPassword();
  const credential = await createPasswordCredential(tempPassword, { env, now });
  const nextVersion = Number(user.password_version) + 1;
  const auditId = randomId(16);
  const results = await transaction(env, [
    {
      sql: `UPDATE auth_credentials
               SET hash_algorithm = ?, password_hash = ?, salt_or_params = ?,
                   migrated_at = NULL, changed_at = ?, updated_at = ?
             WHERE user_id = ?`,
      params: [credential.hash_algorithm, credential.password_hash, credential.salt_or_params, now, now, user.id],
    },
    {
      sql: 'UPDATE users SET password_version = ?, updated_at = ? WHERE id = ?',
      params: [nextVersion, now, user.id],
    },
    {
      sql: `UPDATE sessions
               SET revoked_at = ?, revoked_reason = 'password_reset'
             WHERE user_id = ? AND revoked_at IS NULL`,
      params: [now, user.id],
    },
    {
      sql: `INSERT INTO audit_events
              (id, occurred_at, actor_user_id, actor_label, actor_role, action,
               target_type, target_id, request_id, summary, created_at)
            VALUES (?, ?, ?, ?, ?, 'RESET_PASSWORD', 'user', ?, ?,
                    'Password sementara diterbitkan untuk pengguna.', ?)`,
      params: [auditId, now, session.userId, session.username, session.role, user.id, ctx?.requestId, now],
    },
  ]);
  const credentialChanges = results[0]?.meta?.changes ?? results[0]?.changes;
  const userChanges = results[1]?.meta?.changes ?? results[1]?.changes;
  if (credentialChanges !== 1 || userChanges !== 1) {
    return authError('User tidak ditemukan.', 200, ctx);
  }

  // The existing admin UI displays this once so an administrator can hand it
  // to the user directly; it is never logged or sent through another channel.
  return rpcOk({ ok: true, tempPassword }, requestHeaders(ctx));
}

async function handleChangeUsername(request, env, ctx, args) {
  const securityError = securityFailure(request, { csrf: true });
  if (securityError) return authError(securityError, 403, ctx);
  const session = await getSession(env, request);
  if (!session) return authError('Sesi tidak valid. Silakan login ulang.', 200, ctx);
  const usernameArgs = authArgs(args, 1);
  if (!usernameArgs) return authError('Permintaan username tidak valid.', 400, ctx);

  const username = normalizeUsername(usernameArgs[0]);
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) {
    return authError('Username hanya boleh huruf kecil, angka, titik, strip, underscore (3-40 karakter).', 400, ctx);
  }
  const conflict = await first(env, 'SELECT id FROM users WHERE username_normalized = ? AND id <> ?', [username, session.userId]);
  if (conflict) return authError(`Username "${username}" sudah digunakan.`, 400, ctx);
  const now = new Date().toISOString();
  await env.DB.prepare(
    'UPDATE users SET username_normalized = ?, username_display = ?, updated_at = ? WHERE id = ?',
  ).bind(username, username, now, session.userId).run();
  return rpcOk({ ok: true, username }, requestHeaders(ctx));
}

/**
 * Auth functions supported by the Worker compatibility adapter. No function
 * accepts a raw legacy session token; the browser session is the cookie.
 */
export async function handleAuthRpc(request, env, ctx, fn, args) {
  switch (fn) {
    case 'login':
      return authenticateCredentials(request, env, ctx, args?.[0], args?.[1]);
    case 'logout':
      return handleLogout(request, env, ctx);
    case 'changePassword':
      return handleChangePassword(request, env, ctx, args);
    case 'resetPassword':
      return handleResetPassword(request, env, ctx, args);
    case 'changeUsername':
      return handleChangeUsername(request, env, ctx, args);
    default:
      return null;
  }
}
