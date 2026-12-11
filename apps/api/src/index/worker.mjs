/**
 * Feast API Worker — HTTP entrypoint.
 *
 * Scope of this scaffold: routing, cookie auth/RBAC guards, health, read-only
 * employee/request/leave/payroll calls, dashboard, shifts and roster RPCs,
 * attendance history, and local/test check-in/out. Remaining business modules
 * are pending.
 *
 * This Worker is not attached to any route. See
 * `wrangler.production.toml.example`, whose route block is commented out.
 */

import { route } from './router.mjs';
import { createLogger, classifyError } from '../platform/logger.mjs';
import { ensureRequestId } from '../platform/http.mjs';
import { runScheduledTick } from '../jobs/scheduled.mjs';
import { handleQueueBatch } from '../jobs/queue.mjs';

export default {
  async fetch(request, env) {
    const requestId = ensureRequestId(request);
    const ctx = {
      requestId,
      logger: createLogger(env, { env: String(env?.ENVIRONMENT || 'unknown'), request_id: requestId }),
      startedAt: Date.now(),
    };

    try {
      const response = await route(request, env, ctx);
      ctx.logger.info('http_request', {
        method: request.method,
        route: new URL(request.url).pathname,
        status: response.status,
        status_class: String(response.status)[0] + 'xx',
        duration_ms: Date.now() - ctx.startedAt,
      });
      return response;
    } catch (error) {
      ctx.logger.error('http_request_failed', {
        method: request.method,
        route: new URL(request.url).pathname,
        error_class: classifyError(error),
        duration_ms: Date.now() - ctx.startedAt,
      });
      return new Response(JSON.stringify({ ok: false, error: 'internal_error' }), {
        status: 500,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-request-id': requestId,
        },
      });
    }
  },

  /**
   * Cron entrypoint. Cron schedules are UTC; every business boundary
   * inside a job uses Asia/Makassar. A tick may fire more than once, so
   * each job takes a durable lock before doing anything.
   */
  async scheduled(event, env, ctxFromPlatform) {
    const requestId = ensureRequestId(null);
    const ctx = {
      requestId,
      logger: createLogger(env, {
        env: String(env?.ENVIRONMENT || 'unknown'),
        request_id: requestId,
      }),
    };
    const now = event?.scheduledTime ? new Date(event.scheduledTime) : new Date();
    const results = await runScheduledTick(env, ctx, now);
    ctx.logger.info('scheduled_tick', { event: 'cron', count: results.length });
    return results;
  },

  /**
   * Queue entrypoint. Redelivery is expected; per-message dedupe lives in
   * notification_deliveries.
   */
  async queue(batch, env, ctxFromPlatform) {
    const requestId = ensureRequestId(null);
    const ctx = {
      requestId,
      logger: createLogger(env, {
        env: String(env?.ENVIRONMENT || 'unknown'),
        request_id: requestId,
      }),
    };
    return handleQueueBatch(batch, env, ctx);
  },
};
