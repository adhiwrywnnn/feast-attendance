/**
 * TypeScript entrypoint for the isolated staging Worker.
 *
 * Domain modules remain JavaScript during the incremental migration. The
 * staging Wrangler template points here; production remains on its existing
 * route and entrypoint until a separately approved cutover.
 */

import { route } from './router.mjs';
import { createLogger, classifyError } from '../platform/logger.mjs';
import { ensureRequestId } from '../platform/http.mjs';
import { runScheduledTick } from '../jobs/scheduled.mjs';
import { handleQueueBatch } from '../jobs/queue.mjs';

interface Env {
  ENVIRONMENT?: string;
  LOG_LEVEL?: string;
  BUSINESS_TIMEZONE?: string;
  [binding: string]: unknown;
}

interface ScheduledEventLike {
  scheduledTime?: number;
}

interface QueueMessageLike {
  id: string;
  body: string;
  ack(): void;
  retry(): void;
}

interface QueueBatchLike {
  messages: QueueMessageLike[];
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = ensureRequestId(request);
    const ctx = {
      requestId,
      logger: createLogger(env, {
        env: String(env?.ENVIRONMENT || 'unknown'),
        request_id: requestId,
      }),
      startedAt: Date.now(),
    };

    try {
      const response = await route(request, env, ctx);
      if (!response) throw new TypeError('route returned no response');
      ctx.logger.info('http_request', {
        method: request.method,
        route: new URL(request.url).pathname,
        status: response.status,
        status_class: `${String(response.status)[0]}xx`,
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

  /** Cron schedules are UTC; job rules use Asia/Makassar and durable D1 locks. */
  async scheduled(event: ScheduledEventLike, env: Env): Promise<unknown> {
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

  /** Queue redelivery is expected; per-message dedupe lives in D1. */
  async queue(batch: QueueBatchLike, env: Env): Promise<unknown> {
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
