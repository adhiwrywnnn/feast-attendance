/**
 * Health endpoint.
 *
 * Reports what is wired, never what is secret: no env var values, no
 * database id, no bucket id, no queue name. Safe to expose to monitoring
 * without a second thought, though it should still be protected by an
 * internal route in production.
 */

import { json } from '../../platform/http.mjs';
import { appliedMigrations, hasDatabase, scalar, all as dbAll } from '../../platform/db.mjs';
import { businessDate, businessPeriodKey, utcNowIso } from '../../platform/clock.mjs';
import { isDecided, loadDecisions } from '../../policies/retention.mjs';

const BUILD_VERSION = 'phase-0-2-foundation';

export async function handleHealth(request, env, ctx) {
  const dbPresent = hasDatabase(env);
  const migrations = await appliedMigrations(env);
  const now = new Date();

  const checks = [];
  checks.push({
    name: 'd1_binding',
    ok: dbPresent,
    detail: dbPresent ? 'present' : 'absent',
  });

  let dbReachable = false;
  if (dbPresent) {
    try {
      dbReachable = (await scalar(env, 'SELECT 1')) === 1;
    } catch {
      dbReachable = false;
    }
  }
  checks.push({ name: 'd1_reachable', ok: dbReachable, detail: dbReachable ? 'ok' : 'unreachable' });

  checks.push({
    name: 'migrations_applied',
    ok: migrations.length > 0,
    detail: `${migrations.length} applied`,
  });

  checks.push({
    name: 'r2_binding',
    ok: Boolean(env?.FILES && typeof env.FILES.get === 'function'),
    detail: env?.FILES ? 'present' : 'absent',
  });

  checks.push({
    name: 'queue_producer',
    ok: Boolean(env?.JOBS && typeof env.JOBS.send === 'function'),
    detail: env?.JOBS ? 'present' : 'absent',
  });

  const retention = loadDecisions(await readSettings(env));
  const undecided = [...retention.values()].filter((e) => !isDecided(e)).map((e) => e.retentionClass);
  checks.push({
    name: 'retention_policy',
    ok: undecided.length === 0,
    detail: undecided.length === 0 ? 'all decided' : `${undecided.length} undecided`,
  });

  const ok = checks.every((c) => c.ok || c.name === 'retention_policy');

  return json(
    {
      ok,
      service: 'feast-api',
      version: BUILD_VERSION,
      environment: String(env?.ENVIRONMENT || 'unknown'),
      business_timezone: String(env?.BUSINESS_TIMEZONE || 'Asia/Makassar'),
      time: {
        utc: utcNowIso(now),
        business_date: businessDate(now),
        business_period: businessPeriodKey(now),
      },
      migrations: { applied: migrations.length },
      checks,
      note: 'Readiness reflects bindings only. Business modules are Phase 3+.',
    },
    {
      status: ok ? 200 : 503,
      headers: { 'x-request-id': ctx.requestId },
    },
  );
}

async function readSettings(env) {
  if (!hasDatabase(env)) return {};
  try {
    const rows = await dbAll(env, 'SELECT setting_key, value_text FROM app_settings');
    return Object.fromEntries(rows.map((r) => [r.setting_key, r.value_text]));
  } catch {
    return {};
  }
}
