/** Opaque D1-backed sessions and cookie serialization. */

import { first, hasDatabase } from '../../platform/db.mjs';
import { randomId } from '../../platform/http.mjs';

export const SESSION_COOKIE_NAME = 'feast_session';
export const CSRF_COOKIE_NAME = 'feast_csrf';
export const DEFAULT_SESSION_TTL_SEC = 6 * 60 * 60;

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return bytesToHex(bytes);
}

function ttlSeconds(env) {
  const value = Number(env?.SESSION_TTL_SEC || DEFAULT_SESSION_TTL_SEC);
  return Number.isInteger(value) && value >= 300 && value <= 86_400 ? value : DEFAULT_SESSION_TTL_SEC;
}

function secureCookies(request, env) {
  const configured = String(env?.COOKIE_SECURE || '').toLowerCase();
  if (configured === 'true') return true;
  if (configured === 'false') return false;
  return String(env?.ENVIRONMENT || '').toLowerCase() !== 'local'
    || new URL(request.url).protocol === 'https:';
}

function cookieAttributes(request, env, { httpOnly = false, maxAge = null } = {}) {
  const parts = ['Path=/', 'SameSite=Lax'];
  if (maxAge !== null) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  if (httpOnly) parts.push('HttpOnly');
  if (secureCookies(request, env)) parts.push('Secure');
  return parts.join('; ');
}

function cookieLine(name, value, request, env, options) {
  return `${name}=${value}; ${cookieAttributes(request, env, options)}`;
}

export function getCookie(header, name) {
  const target = String(name);
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (key !== target) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return part.slice(index + 1).trim();
    }
  }
  return '';
}

function profileFromRow(row) {
  return {
    username: String(row.username_display || row.username_normalized || ''),
    fullName: String(row.full_name || row.username_display || row.username_normalized || 'Pengguna'),
    role: String(row.role || 'Employee'),
    department: String(row.department_name || ''),
    employeeId: String(row.employee_legacy_id || ''),
  };
}

function internalSessionFromRow(row) {
  return {
    userId: String(row.user_id),
    sessionId: String(row.session_id),
    usernameNormalized: String(row.username_normalized),
    passwordVersion: Number(row.password_version),
    ...profileFromRow(row),
  };
}

async function clientBucket(request) {
  const ip = request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]
    || 'unknown';
  const value = String(ip).includes(':')
    ? String(ip).split(':').slice(0, 4).join(':')
    : String(ip).split('.').slice(0, 3).join('.');
  return (await sha256Hex(`feast-session:${value || 'unknown'}`)).slice(0, 16);
}

export async function createSession(env, request, user, { now = new Date() } = {}) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const issuedAt = (now instanceof Date ? now : new Date(now));
  const issuedIso = issuedAt.toISOString();
  const expiresAt = new Date(issuedAt.getTime() + ttlSeconds(env) * 1000).toISOString();
  const client = await clientBucket(request);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const rawToken = randomId(32);
    const sessionId = await sha256Hex(rawToken);
    try {
      await env.DB.prepare(
        `INSERT INTO sessions
           (id, user_id, password_version_at_issue, issued_at, expires_at, last_seen_at, client_bucket)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        sessionId,
        user.id,
        Number(user.password_version),
        issuedIso,
        expiresAt,
        issuedIso,
        client,
      ).run();

      return {
        session: {
          ...profileFromRow(user),
          sessionId,
        },
        cookie: cookieLine(SESSION_COOKIE_NAME, rawToken, request, env, {
          httpOnly: true,
          maxAge: ttlSeconds(env),
        }),
        csrfCookie: cookieLine(CSRF_COOKIE_NAME, randomId(24), request, env, {
          maxAge: ttlSeconds(env),
        }),
      };
    } catch (error) {
      if (!/UNIQUE constraint failed/i.test(String(error?.message || error)) || attempt === 1) throw error;
    }
  }
  throw new Error('session_issue_failed');
}

export async function getSession(env, request, { now = new Date() } = {}) {
  if (!hasDatabase(env)) return null;
  const rawToken = getCookie(request.headers.get('cookie'), SESSION_COOKIE_NAME);
  if (!rawToken || rawToken.length > 256) return null;
  const sessionId = await sha256Hex(rawToken);
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const row = await first(
    env,
    `SELECT s.id AS session_id, s.user_id, s.password_version_at_issue,
            u.username_normalized, u.username_display, u.full_name, u.role,
            u.password_version, d.name AS department_name, e.legacy_id AS employee_legacy_id
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN departments d ON d.id = u.department_id
       LEFT JOIN employees e ON e.id = u.employee_id
      WHERE s.id = ?
        AND s.revoked_at IS NULL
        AND s.expires_at > ?
        AND u.is_active = 1
        AND s.password_version_at_issue = u.password_version`,
    [sessionId, nowIso],
  );
  return row ? internalSessionFromRow(row) : null;
}

export async function touchSession(env, session, { now = new Date() } = {}) {
  if (!hasDatabase(env) || !session?.sessionId) return;
  await env.DB.prepare(
    'UPDATE sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL',
  ).bind(
    (now instanceof Date ? now : new Date(now)).toISOString(),
    session.sessionId,
  ).run();
}

export async function revokeSession(env, request, { now = new Date() } = {}) {
  if (!hasDatabase(env)) return;
  const rawToken = getCookie(request.headers.get('cookie'), SESSION_COOKIE_NAME);
  if (!rawToken) return;
  const sessionId = await sha256Hex(rawToken);
  await env.DB.prepare(
    `UPDATE sessions SET revoked_at = ?, revoked_reason = 'logout'
       WHERE id = ? AND revoked_at IS NULL`,
  ).bind(
    (now instanceof Date ? now : new Date(now)).toISOString(),
    sessionId,
  ).run();
}

export function clearSessionCookies(request, env) {
  return [
    cookieLine(SESSION_COOKIE_NAME, '', request, env, { httpOnly: true, maxAge: 0 }),
    cookieLine(CSRF_COOKIE_NAME, '', request, env, { maxAge: 0 }),
  ];
}

export function publicSession(session) {
  if (!session) return null;
  return {
    username: session.username,
    fullName: session.fullName,
    role: session.role,
    department: session.department,
    employeeId: session.employeeId,
  };
}
