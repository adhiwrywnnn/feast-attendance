/**
 * Queue consumer.
 *
 * Retry safety: a message may be delivered more than once. Every delivery
 * is recorded in `notification_deliveries` with a UNIQUE dedupe_key, so a
 * redelivery is detected as a duplicate insert instead of sending a second
 * notification to the employee.
 *
 * dedupe_key composition:
 *   sha256(outbox_event_id + ':' + subscription_id)
 *
 * Phase 5 replaces the body of `deliver` with the Web Push send; the
 * dedupe and attempt bookkeeping are already correct here.
 */

import { hasDatabase, insertIfAbsent, all as dbAll, first, transaction } from '../platform/db.mjs';
import { utcNowIso } from '../platform/clock.mjs';
import { randomId } from '../platform/http.mjs';

/** Delivery kinds this consumer understands. */
export const MESSAGE_KINDS = ['push_notification', 'file_cleanup', 'retention_sweep'];

export function messageKindOf(body) {
  const kind = String(body?.kind || '');
  return MESSAGE_KINDS.includes(kind) ? kind : 'unknown';
}

/** Derive the delivery dedupe key. Stable across redeliveries. */
export function deliveryDedupeKey(outboxEventId, subscriptionId) {
  return `${outboxEventId}:${subscriptionId}`;
}

/**
 * Handle one batch. Returns a per-message outcome so a partial failure is
 * visible rather than collapsing into one aggregate boolean.
 */
export async function handleQueueBatch(batch, env, ctx) {
  const messages = batch?.messages || [];
  const outcomes = [];

  for (const message of messages) {
    let body = null;
    try {
      body = JSON.parse(message.body);
    } catch {
      outcomes.push({ id: message.id, status: 'failed', reason: 'unparseable_body' });
      message.ack();
      continue;
    }

    const kind = messageKindOf(body);
    if (kind === 'unknown') {
      outcomes.push({ id: message.id, status: 'failed', reason: 'unknown_kind' });
      message.retry();
      continue;
    }

    if (!hasDatabase(env)) {
      outcomes.push({ id: message.id, status: 'skipped', reason: 'd1_binding_absent' });
      message.ack();
      continue;
    }

    try {
      const result = await processMessage(kind, body, env, ctx);
      outcomes.push({ id: message.id, kind, ...result });
      if (result.status === 'sent' || result.status === 'duplicate') message.ack();
      else message.retry();
    } catch (error) {
      ctx.logger.error('queue_message_failed', {
        event: kind,
        error_class: error?.name || 'error',
      });
      outcomes.push({ id: message.id, kind, status: 'failed', reason: 'exception' });
      message.retry();
    }
  }
  return outcomes;
}

async function processMessage(kind, body, env, ctx) {
  const now = utcNowIso();

  switch (kind) {
    case 'push_notification':
      return processPushNotification(body, env, ctx, now);
    case 'file_cleanup':
    case 'retention_sweep':
      return { status: 'skipped', reason: 'not_implemented' };
    default:
      return { status: 'failed', reason: 'unknown_kind' };
  }
}

async function processPushNotification(body, env, ctx, now) {
  const outboxId = String(body.outbox_event_id || '');
  const subscriptionId = String(body.subscription_id || '');
  if (!outboxId || !subscriptionId) {
    return { status: 'failed', reason: 'missing_reference' };
  }

  const outbox = await first(env, 'SELECT * FROM notification_outbox WHERE id = ?', [outboxId]);
  if (!outbox) return { status: 'failed', reason: 'outbox_event_missing' };

  const subscription = await first(env, 'SELECT * FROM push_subscriptions WHERE id = ?', [subscriptionId]);
  if (!subscription || !subscription.is_active) {
    await recordDelivery(env, {
      outboxId,
      subscriptionId: subscription ? subscriptionId : null,
      status: 'expired_subscription',
      now,
    });
    return { status: 'sent', reason: 'subscription_inactive' };
  }

  // The idempotency gate: a duplicate INSERT returns false and no second
  // push is attempted.
  const inserted = await insertIfAbsent(
    env,
    `INSERT INTO notification_deliveries
       (id, outbox_event_id, subscription_id, dedupe_key, status, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'sent', 1, ?, ?)`,
    [randomId(12), outboxId, subscriptionId, deliveryDedupeKey(outboxId, subscriptionId), now, now],
  );

  if (!inserted) {
    ctx.logger.info('push_duplicate_suppressed', { event: 'push_notification' });
    return { status: 'duplicate', reason: 'dedupe_key_exists' };
  }

  // Phase 5 performs the actual Web Push POST here and records the real
  // response_status. Until then nothing is sent to the push service.
  return { status: 'sent', reason: 'recorded_not_transmitted' };
}

async function recordDelivery(env, { outboxId, subscriptionId, status, now }) {
  return insertIfAbsent(
    env,
    `INSERT INTO notification_deliveries
       (id, outbox_event_id, subscription_id, dedupe_key, status, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    [randomId(12), outboxId, subscriptionId, deliveryDedupeKey(outboxId, subscriptionId), status, now, now],
  );
}

/** Mark an outbox event as fully processed once every delivery resolved. */
export async function finalizeOutboxEvent(env, outboxEventId, now = utcNowIso()) {
  if (!hasDatabase(env)) return;
  const pending = await dbAll(
    env,
    `SELECT id FROM notification_outbox
      WHERE id = ?
        AND status IN ('pending', 'processing')
        AND NOT EXISTS (
          SELECT 1 FROM notification_deliveries d
           WHERE d.outbox_event_id = notification_outbox.id
             AND d.status IN ('failed', 'dead_letter')
        )
        AND NOT EXISTS (
          SELECT 1 FROM push_subscriptions s, json_each(notification_outbox.audience_employee_ids_json) j
           WHERE s.employee_id = j.value AND s.is_active = 1
             AND NOT EXISTS (
               SELECT 1 FROM notification_deliveries d2
                WHERE d2.outbox_event_id = notification_outbox.id
                  AND d2.subscription_id = s.id
             )
        )`,
    [outboxEventId],
  );
  if (pending.length === 0) return;
  await transaction(env, [
    {
      sql: "UPDATE notification_outbox SET status = 'sent', updated_at = ? WHERE id = ?",
      params: [now, outboxEventId],
    },
  ]);
}
