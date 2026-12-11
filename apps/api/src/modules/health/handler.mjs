/**
 * Health endpoints deliberately separate process liveness from dependency
 * readiness. Public responses never contain resource identifiers or query
 * diagnostics.
 */

import { json } from '../../platform/http.mjs';
import { first, hasDatabase } from '../../platform/db.mjs';

const BUILD_VERSION = 'phase-4-shifts-read';
const AUTH_TABLES = ['users', 'auth_credentials', 'sessions', 'auth_login_limits'];

/** Liveness: if this handler can answer, the Worker is alive. */
export function handleHealth(request, env, ctx) {
  return json(
    {
      ok: true,
      service: 'feast-api',
      version: BUILD_VERSION,
      environment: String(env?.ENVIRONMENT || 'unknown'),
      status: 'alive',
    },
    { headers: { 'x-request-id': ctx.requestId } },
  );
}

/**
 * Readiness for an explicit feature scope.
 *
 * Auth requires D1 and its four auth tables. R2 and Queue are not auth
 * dependencies; if absent they are reported as not_configured and do not
 * make auth readiness fail.
 */
export async function handleReadiness(request, env, ctx) {
  const scope = new URL(request.url).searchParams.get('scope') || 'auth';
  if (scope !== 'auth') {
    return json(
      { ok: false, error: 'unsupported_readiness_scope' },
      { status: 400, headers: { 'x-request-id': ctx.requestId } },
    );
  }

  let d1Status = 'not_configured';
  if (hasDatabase(env)) {
    try {
      const placeholders = AUTH_TABLES.map(() => '?').join(', ');
      const row = await first(
        env,
        'SELECT COUNT(*) AS table_count FROM sqlite_master '
          + 'WHERE type = \'table\' AND name IN (' + placeholders + ')',
        AUTH_TABLES,
      );
      d1Status = Number(row?.table_count) === AUTH_TABLES.length ? 'healthy' : 'unhealthy';
    } catch {
      d1Status = 'unhealthy';
    }
  }

  const r2Configured = Boolean(env?.FILES && typeof env.FILES.get === 'function');
  const queueConfigured = Boolean(env?.JOBS && typeof env.JOBS.send === 'function');
  const ready = d1Status === 'healthy';

  return json(
    {
      ok: ready,
      service: 'feast-api',
      version: BUILD_VERSION,
      environment: String(env?.ENVIRONMENT || 'unknown'),
      scope,
      ready,
      dependencies: {
        d1: { status: d1Status, required: true },
        r2: { status: r2Configured ? 'not_required' : 'not_configured', required: false },
        queue: { status: queueConfigured ? 'not_required' : 'not_configured', required: false },
      },
    },
    {
      status: ready ? 200 : 503,
      headers: { 'x-request-id': ctx.requestId },
    },
  );
}
