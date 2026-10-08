/** D1-backed login throttling. Cache/KV is not authoritative for this guard. */

import { hasDatabase, all, transaction } from '../../platform/db.mjs';

export const DEFAULT_LOGIN_RATE_LIMIT = 12;
export const DEFAULT_LOGIN_RATE_WINDOW_SEC = 300;

function configValue(env, name, fallback, minimum, maximum) {
  const value = Number(env?.[name] || fallback);
  return Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
}

function rateConfig(env) {
  return {
    limit: configValue(env, 'LOGIN_RATE_LIMIT', DEFAULT_LOGIN_RATE_LIMIT, 1, 10_000),
    windowSec: configValue(env, 'LOGIN_RATE_WINDOW_SEC', DEFAULT_LOGIN_RATE_WINDOW_SEC, 1, 86_400),
  };
}

async function sha256Hex(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function coarseClientValue(ip) {
  const value = String(ip || '').trim();
  if (!value || value === 'unknown') return 'unknown';
  if (value.includes(':')) return value.split(':').slice(0, 4).join(':');
  const octets = value.split('.');
  return octets.length === 4 ? octets.slice(0, 3).join('.') : 'unknown';
}

export async function clientBucket(request) {
  const ip = request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]
    || 'unknown';
  return (await sha256Hex(`feast-login:${coarseClientValue(ip)}`)).slice(0, 16);
}

function nowIso(now) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

/**
 * Count one login attempt in both the normalized-username and coarse-client
 * buckets. The upserts and reads are one D1 batch, so concurrent isolates do
 * not rely on an in-memory counter.
 */
export async function consumeLoginAttempt(env, { username, request, now = new Date() }) {
  if (!hasDatabase(env)) return { allowed: false, reason: 'd1_binding_absent' };

  const { limit, windowSec } = rateConfig(env);
  const current = nowIso(now);
  const windowStart = new Date((now instanceof Date ? now : new Date(now)).getTime() - windowSec * 1000).toISOString();
  const bucket = await clientBucket(request);
  const keys = [`user:${String(username)}`, `client:${bucket}`];

  // Keep abandoned client buckets from growing without bound. This cleanup is
  // advisory; the upsert below remains the concurrency-controlled decision.
  await env.DB.prepare('DELETE FROM auth_login_limits WHERE updated_at <= ?').bind(windowStart).run();

  await transaction(env, keys.map((key) => ({
    sql: `INSERT INTO auth_login_limits (rate_key, window_started_at, attempt_count, updated_at)
          VALUES (?, ?, 1, ?)
          ON CONFLICT(rate_key) DO UPDATE SET
            window_started_at = CASE
              WHEN auth_login_limits.window_started_at <= ? THEN excluded.window_started_at
              ELSE auth_login_limits.window_started_at
            END,
            attempt_count = CASE
              WHEN auth_login_limits.window_started_at <= ? THEN 1
              ELSE auth_login_limits.attempt_count + 1
            END,
            updated_at = excluded.updated_at`,
    params: [key, current, current, windowStart, windowStart],
  })));

  const rows = await all(
    env,
    'SELECT rate_key, window_started_at, attempt_count FROM auth_login_limits WHERE rate_key IN (?, ?)',
    keys,
  );
  const blocked = rows.some((row) => row.window_started_at > windowStart && Number(row.attempt_count) > limit);
  return { allowed: !blocked, reason: blocked ? 'rate_limited' : null, bucket };
}

/** A successful login clears the username bucket but not the shared client bucket. */
export async function clearUserLoginAttempts(env, username) {
  if (!hasDatabase(env)) return;
  await env.DB.prepare('DELETE FROM auth_login_limits WHERE rate_key = ?').bind(`user:${String(username)}`).run();
}
