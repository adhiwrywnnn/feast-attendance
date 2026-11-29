/** D1 persistence for administrator-controlled legal holds. */

import { all, first, hasDatabase, transaction } from '../../platform/db.mjs';
import { randomId } from '../../platform/http.mjs';

const TARGET_TABLES = new Map([
  ['file_object', 'file_objects'],
  ['attendance_record', 'attendance_records'],
  ['attendance_gps', 'attendance_records'],
  ['request', 'requests'],
  ['audit_event', 'audit_events'],
  ['payroll_run', 'payroll_runs'],
  ['payslip', 'payslips'],
  ['roster_entry', 'roster_entries'],
  ['employee', 'employees'],
]);

function requireDatabase(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
}

export function normalizeHoldTarget(targetType, targetId) {
  const type = String(targetType || '').trim().toLowerCase();
  const id = String(targetId || '').trim();
  if (type === 'all') return id === 'global' ? { targetType: type, targetId: id } : null;
  if (!TARGET_TABLES.has(type) || !id || id.length > 200) return null;
  return { targetType: type, targetId: id };
}

async function targetExists(env, targetType, targetId) {
  if (targetType === 'all') return targetId === 'global';
  const table = TARGET_TABLES.get(targetType);
  if (!table) return false;
  return Boolean(await first(env, `SELECT 1 AS present FROM ${table} WHERE id = ? LIMIT 1`, [targetId]));
}

async function activeHoldForTarget(env, targetType, targetId) {
  return first(
    env,
    `SELECT id, target_type, target_id, status
       FROM legal_holds
      WHERE target_type = ? AND target_id = ? AND status = 'active'
      LIMIT 1`,
    [targetType, targetId],
  );
}

export async function listLegalHolds(env, { status = null } = {}) {
  requireDatabase(env);
  const where = status ? 'WHERE h.status = ?' : '';
  const params = status ? [status] : [];
  return all(env, `
    SELECT h.id, h.target_type, h.target_id, h.reason, h.status,
           h.placed_at, h.released_at,
           placer.full_name AS placed_by_name,
           releaser.full_name AS released_by_name
      FROM legal_holds h
      LEFT JOIN users placer ON placer.id = h.placed_by_user_id
      LEFT JOIN users releaser ON releaser.id = h.released_by_user_id
      ${where}
     ORDER BY h.placed_at DESC, h.id DESC`, params);
}

export async function placeLegalHold(env, {
  targetType,
  targetId,
  reason,
  actor,
  requestId,
  now,
}) {
  requireDatabase(env);
  const target = normalizeHoldTarget(targetType, targetId);
  const safeReason = String(reason || '').trim();
  if (!target || !safeReason || safeReason.length > 500) {
    const error = new Error('invalid_legal_hold');
    error.code = 'invalid_legal_hold';
    throw error;
  }
  if (!(await targetExists(env, target.targetType, target.targetId))) {
    const error = new Error('legal_hold_target_not_found');
    error.code = 'legal_hold_target_not_found';
    throw error;
  }

  // Repeating the same placement is safe and returns the existing hold. The
  // partial unique index remains the race-safe backstop for concurrent calls.
  const existing = await activeHoldForTarget(env, target.targetType, target.targetId);
  if (existing) {
    return {
      id: existing.id,
      targetType: existing.target_type,
      targetId: existing.target_id,
      status: existing.status,
      idempotent: true,
    };
  }

  const timestamp = new Date(now || Date.now()).toISOString();
  const holdId = `hold_${randomId(16)}`;
  const auditId = `audit_${randomId(16)}`;
  try {
    await transaction(env, [
      {
        sql: `INSERT INTO legal_holds
                (id, target_type, target_id, reason, placed_by_user_id,
                 placed_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [holdId, target.targetType, target.targetId, safeReason, actor.userId,
          timestamp, timestamp, timestamp],
      },
      {
        sql: `INSERT INTO audit_events
                (id, occurred_at, actor_user_id, actor_label, actor_role, action,
                 target_type, target_id, request_id, summary, metadata_json, created_at)
              VALUES (?, ?, ?, ?, ?, 'LEGAL_HOLD_PLACED', 'legal_hold', ?, ?, ?, ?, ?)`,
        params: [auditId, timestamp, actor.userId, actor.fullName, actor.role, holdId,
          requestId || null, 'Legal hold dipasang.', JSON.stringify({ target_type: target.targetType }), timestamp],
      },
    ]);
  } catch (error) {
    if (/UNIQUE constraint failed/i.test(String(error?.message || error))) {
      const raced = await activeHoldForTarget(env, target.targetType, target.targetId);
      if (raced) {
        return {
          id: raced.id,
          targetType: raced.target_type,
          targetId: raced.target_id,
          status: raced.status,
          idempotent: true,
        };
      }
    }
    throw error;
  }
  return { id: holdId, targetType: target.targetType, targetId: target.targetId, status: 'active', idempotent: false };
}

export async function releaseLegalHold(env, { holdId, actor, requestId, now }) {
  requireDatabase(env);
  const id = String(holdId || '').trim();
  if (!id || id.length > 200) {
    const error = new Error('invalid_legal_hold');
    error.code = 'invalid_legal_hold';
    throw error;
  }
  const hold = await first(env, `SELECT id, target_type, target_id, status FROM legal_holds WHERE id = ?`, [id]);
  if (!hold) {
    const error = new Error('legal_hold_not_found');
    error.code = 'legal_hold_not_found';
    throw error;
  }
  if (hold.status === 'released') return { id, status: 'released', idempotent: true };

  const timestamp = new Date(now || Date.now()).toISOString();
  const auditId = `audit_${randomId(16)}`;
  await transaction(env, [
    {
      sql: `UPDATE legal_holds
               SET status = 'released', released_by_user_id = ?, released_at = ?, updated_at = ?
             WHERE id = ? AND status = 'active'`,
      params: [actor.userId, timestamp, timestamp, id],
    },
    {
      sql: `INSERT INTO audit_events
              (id, occurred_at, actor_user_id, actor_label, actor_role, action,
               target_type, target_id, request_id, summary, metadata_json, created_at)
            SELECT ?, ?, ?, ?, ?, 'LEGAL_HOLD_RELEASED', 'legal_hold', ?, ?, ?, ?, ?
             WHERE changes() = 1`,
      params: [auditId, timestamp, actor.userId, actor.fullName, actor.role, id,
        requestId || null, 'Legal hold dilepas.', JSON.stringify({ target_type: hold.target_type }), timestamp],
    },
  ]);
  return { id, status: 'released', idempotent: false };
}
