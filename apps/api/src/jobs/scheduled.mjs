/**
 * Job orchestration for the scheduled handler.
 *
 * Idempotency contract, per docs/cloudflare-migration/01 §9 and
 * 02-data-model.md §10:
 *
 *   A cron tick may fire twice, or an isolate may be evicted mid-run.
 *   Therefore every job claims a row in `job_locks` with a single INSERT.
 *   A duplicate INSERT fails on the primary key, which is the concurrency
 *   control — not an in-memory flag, which evaporates with the isolate.
 *
 * The durable bookkeeping is active for every job. Retention primitives live
 * in `jobs/retention.mjs`, but the scheduler keeps their entries gated until
 * the R2 binding, audit archive destination, and remaining job policies are
 * explicitly configured in a non-production environment.
 */

import { hasDatabase, all as dbAll, first, transaction } from '../platform/db.mjs';
import { utcNowIso } from '../platform/clock.mjs';
import { randomId } from '../platform/http.mjs';
import { purgeExpiredGps, sweepExpiredFiles } from './retention.mjs';

/**
 * Job catalogue. `scopes` decides the lock seed:
 *   'tick'   -> one lock per cron expression and minute (e.g. reminders)
 *   'day'    -> one lock per business day (e.g. daily retention)
 *   'global' -> one reusable singleton lock for a non-periodic job
 */
export const JOBS = [
  {
    name: 'checkin_checkout_reminders',
    scopes: 'tick',
    implemented: false,
    description: 'Queue check-in / check-out reminder pushes. Phase 5.',
  },
  {
    name: 'auto_fill_attendance',
    scopes: 'day',
    implemented: false,
    description: 'Create placeholder attendance for off/on-call roster codes. Phase 5.',
  },
  {
    name: 'file_retention',
    scopes: 'day',
    implemented: false,
    description: 'Delete approved expired file_objects when the explicit non-production flag and R2 cleanup are configured.',
  },
  {
    name: 'expired_session_cleanup',
    scopes: 'day',
    implemented: false,
    description: 'Remove expired sessions. Phase 5.',
  },
  {
    name: 'roster_prune',
    scopes: 'day',
    implemented: false,
    description: 'Legacy moved roster columns to an archive sheet after 60 days. Phase 4.',
  },
];

const JOB_BY_NAME = new Map(JOBS.map((job) => [job.name, job]));
const JOB_LOCK_TTL_MS = 30 * 60 * 1000;

function retentionJobsEnabled(env) {
  const environment = String(env?.ENVIRONMENT || '').toLowerCase();
  return new Set(['development', 'local', 'test', 'staging']).has(environment)
    && String(env?.ENABLE_RETENTION_JOBS || '').toLowerCase() === 'true';
}

/**
 * Execute only the retention operations whose policy is approved. The flag is
 * deliberately opt-in and production is always refused; audit archiving
 * remains a separate operation until its durable archive destination is set.
 */
export async function runRetentionMaintenance(env, now = new Date()) {
  if (!retentionJobsEnabled(env)) {
    return { enabled: false, reason: 'retention_disabled', processed: 0, skipped: 0, failed: 0 };
  }
  const files = await sweepExpiredFiles(env, { now });
  const gps = await purgeExpiredGps(env, { now });
  const reasons = [files.reason, gps.reason].filter(Boolean);
  return {
    enabled: true,
    reason: reasons[0] || null,
    processed: Number(files.processed || 0) + Number(gps.processed || 0),
    skipped: Number(files.skipped || 0) + Number(gps.skipped || 0),
    failed: Number(files.failed || 0) + Number(gps.failed || 0),
    files,
    gps,
  };
}

/**
 * Claim a job run. Returns { claimed: false } when another isolate already
 * holds the lock for this scope, which is the expected outcome on overlap
 * rather than an error.
 */
export async function claimJob(env, jobName, scopeKey, now = new Date()) {
  const job = JOB_BY_NAME.get(jobName);
  if (!job) throw new Error(`unknown_job:${jobName}`);

  const lockKey = `${jobName}:${scopeKey}`;
  const jobRunId = randomId(12);
  const iso = utcNowIso(now);

  if (!hasDatabase(env)) {
    return { claimed: false, reason: 'd1_binding_absent', jobRunId };
  }

  const expiresAt = utcNowIso(new Date(now.getTime() + JOB_LOCK_TTL_MS));
  let claimed = true;
  try {
    // Reusing an expired row and inserting the replacement happen in one D1
    // batch. A released row remains as the completed-scope dedupe marker, so
    // a duplicate cron delivery cannot run the same job twice.
    await transaction(env, [
      {
        sql: `DELETE FROM job_locks
                WHERE lock_key = ?
                  AND expires_at IS NOT NULL
                  AND expires_at <= ?`,
        params: [lockKey, iso],
      },
      {
        sql: `INSERT INTO job_locks
                (lock_key, job_name, scope_key, acquired_at, heartbeat_at, expires_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [lockKey, jobName, scopeKey, iso, iso, expiresAt, iso, iso],
      },
    ]);
  } catch (error) {
    if (/UNIQUE constraint failed/i.test(String(error?.message || error))) claimed = false;
    else throw error;
  }

  if (!claimed) return { claimed: false, reason: 'lock_held', jobRunId };

  await env.DB.prepare(
    `INSERT INTO job_runs
       (id, job_name, status, started_at, trigger_source, created_at, updated_at)
     VALUES (?, ?, 'running', ?, ?, ?, ?)`,
  ).bind(jobRunId, jobName, iso, scopeKey, iso, iso).run();

  return { claimed: true, jobRunId, lockKey, job };
}

/** Release a claim and close the job run. */
export async function completeJob(env, { jobRunId, lockKey, status = 'succeeded', counts = {}, errorClass = null, startedAt = null }) {
  if (!hasDatabase(env)) return;
  const finishedAt = utcNowIso();
  const duration = startedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : null;

  await env.DB.prepare(
    `UPDATE job_runs
        SET status = ?, finished_at = ?, duration_ms = ?,
            processed_count = ?, skipped_count = ?, failed_count = ?,
            error_class = ?, updated_at = ?
      WHERE id = ?`,
  ).bind(
    status,
    finishedAt,
    duration,
    counts.processed || 0,
    counts.skipped || 0,
    counts.failed || 0,
    errorClass,
    finishedAt,
    jobRunId,
  ).run();

  if (lockKey) {
    await env.DB.prepare(
      'UPDATE job_locks SET released_at = ?, updated_at = ? WHERE lock_key = ?',
    ).bind(finishedAt, finishedAt, lockKey).run();
  }
}

/**
 * Run one tick of every job. Safe to call repeatedly: each job either
 * claims its lock or reports that another run holds it.
 */
export async function runScheduledTick(env, ctx, now = new Date()) {
  const results = [];
  const scopeByMode = (mode) => {
    if (mode === 'tick') return now.toISOString().slice(0, 16);
    if (mode === 'day') return now.toISOString().slice(0, 10);
    return 'global';
  };

  for (const job of JOBS) {
    const scopeKey = scopeByMode(job.scopes);
    const startedAt = utcNowIso(now);

    try {
      const claim = await claimJob(env, job.name, scopeKey, now);
      if (!claim.claimed) {
        results.push({ job: job.name, status: 'skipped', reason: claim.reason });
        ctx.logger.info('job_skipped', { job_name: job.name, job_run_id: claim.jobRunId });
        continue;
      }

      if (job.name === 'file_retention' && retentionJobsEnabled(env)) {
        const outcome = await runRetentionMaintenance(env, now);
        const status = outcome.reason ? 'skipped' : 'succeeded';
        await completeJob(env, {
          jobRunId: claim.jobRunId,
          lockKey: claim.lockKey,
          status,
          counts: outcome,
          startedAt,
        });
        results.push({ job: job.name, status, reason: outcome.reason, counts: outcome });
        ctx.logger.info('retention_job', { job_name: job.name, job_run_id: claim.jobRunId, status });
        continue;
      }

      if (!job.implemented) {
        await completeJob(env, {
          jobRunId: claim.jobRunId,
          lockKey: claim.lockKey,
          status: 'skipped',
          startedAt,
        });
        results.push({ job: job.name, status: 'skipped', reason: 'not_implemented' });
        ctx.logger.info('job_stub', { job_name: job.name, job_run_id: claim.jobRunId });
        continue;
      }

      // Phase 5 inserts business work here.
      await completeJob(env, { jobRunId: claim.jobRunId, lockKey: claim.lockKey, startedAt });
      results.push({ job: job.name, status: 'succeeded' });
    } catch (error) {
      results.push({ job: job.name, status: 'failed', error: String(error?.message || error) });
      ctx.logger.error('job_failed', { job_name: job.name, error_class: error?.name || 'error' });
    }
  }
  return results;
}

/** Inspect recent job runs. Admin-only in Phase 3; exposed here for tests. */
export async function recentJobRuns(env, limit = 20) {
  return dbAll(
    env,
    'SELECT id, job_name, status, started_at, finished_at, processed_count, skipped_count, failed_count FROM job_runs ORDER BY started_at DESC LIMIT ?',
    [Math.min(Math.max(Number(limit) || 20, 1), 200)],
  );
}

export async function lockFor(env, jobName, scopeKey) {
  return first(env, 'SELECT * FROM job_locks WHERE lock_key = ?', [`${jobName}:${scopeKey}`]);
}
