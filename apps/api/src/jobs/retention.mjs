/** Retention operations for approved selfie, GPS, medical, and audit policy. */

import { all, hasDatabase } from '../platform/db.mjs';
import { randomId } from '../platform/http.mjs';
import {
  auditArchiveEligibleAt,
} from '../policies/retention.mjs';

function nowIso(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

const ACTIVE_HOLD = `
  h.status = 'active' AND (
    (h.target_type = 'all' AND h.target_id = 'global')
    OR (h.target_type = 'file_object' AND h.target_id = f.id)
    OR (h.target_type = 'employee' AND h.target_id = f.owner_employee_id)
    OR (h.target_type IN ('attendance_record', 'attendance_gps') AND EXISTS (
      SELECT 1 FROM attendance_records a
       WHERE (a.checkin_file_id = f.id OR a.checkout_file_id = f.id)
         AND h.target_id = a.id
    ))
    OR (h.target_type = 'request' AND EXISTS (
      SELECT 1 FROM requests r WHERE r.attachment_file_id = f.id AND h.target_id = r.id
    ))
    OR (h.target_type = 'payslip' AND EXISTS (
      SELECT 1 FROM payslips p WHERE p.pdf_file_id = f.id AND h.target_id = p.id
    ))
    OR (h.target_type = 'payroll_run' AND EXISTS (
      SELECT 1 FROM payslips p WHERE p.pdf_file_id = f.id AND h.target_id = p.payroll_run_id
    ))
  )`;

export async function expiredFileCandidates(env, now = new Date()) {
  if (!hasDatabase(env)) return [];
  const iso = nowIso(now);
  return all(env, `
    SELECT f.id, f.bucket_name, f.object_key, f.purpose, f.owner_employee_id,
           f.expires_at
      FROM file_objects f
     WHERE f.state IN ('active', 'failed')
       AND f.expires_at IS NOT NULL
       AND f.expires_at <= ?
       AND NOT EXISTS (SELECT 1 FROM legal_holds h WHERE ${ACTIVE_HOLD})
     ORDER BY f.expires_at, f.id`, [iso]);
}

/** Delete expired R2 objects only after a conditional D1 state transition. */
export async function sweepExpiredFiles(env, { now = new Date(), limit = 100 } = {}) {
  if (!hasDatabase(env)) return { processed: 0, skipped: 0, failed: 0, reason: 'd1_binding_absent' };
  if (!env?.FILES || typeof env.FILES.delete !== 'function') {
    return { processed: 0, skipped: 0, failed: 0, reason: 'r2_binding_absent' };
  }
  const candidates = (await expiredFileCandidates(env, now)).slice(0, Math.max(1, Math.min(Number(limit) || 100, 500)));
  let processed = 0;
  let failed = 0;
  for (const file of candidates) {
    const timestamp = nowIso(now);
    const claimed = await env.DB.prepare(
      `UPDATE file_objects AS f
          SET state = 'deleting', updated_at = ?
        WHERE id = ? AND state IN ('active', 'failed') AND expires_at <= ?
          AND NOT EXISTS (SELECT 1 FROM legal_holds h WHERE ${ACTIVE_HOLD})`,
    ).bind(timestamp, file.id, timestamp).run();
    const changes = Number(claimed?.meta?.changes ?? claimed?.changes ?? 0);
    if (changes !== 1) continue;
    try {
      await env.FILES.delete(file.object_key);
      await env.DB.prepare(
        `UPDATE file_objects SET state = 'deleted', deleted_at = ?, updated_at = ?
          WHERE id = ? AND state = 'deleting'`,
      ).bind(timestamp, timestamp, file.id).run();
      processed += 1;
    } catch {
      await env.DB.prepare(
        `UPDATE file_objects SET state = 'failed', updated_at = ?
          WHERE id = ? AND state = 'deleting'`,
      ).bind(timestamp, file.id).run();
      failed += 1;
    }
  }
  return { processed, skipped: candidates.length - processed - failed, failed };
}

export async function purgeExpiredGps(env, { now = new Date(), limit = 500 } = {}) {
  if (!hasDatabase(env)) return { processed: 0, skipped: 0, reason: 'd1_binding_absent' };
  const timestamp = nowIso(now);
  const rows = await all(env, `
    SELECT a.id, a.work_date
      FROM attendance_records a
     WHERE a.gps_expires_at IS NOT NULL
       AND a.gps_expires_at <= ?
       AND (a.checkin_lat IS NOT NULL OR a.checkin_lng IS NOT NULL
         OR a.checkout_lat IS NOT NULL OR a.checkout_lng IS NOT NULL)
       AND NOT EXISTS (
         SELECT 1 FROM legal_holds h
          WHERE h.status = 'active' AND (
            (h.target_type = 'all' AND h.target_id = 'global')
            OR (h.target_type = 'attendance_record' AND h.target_id = a.id)
            OR (h.target_type = 'attendance_gps' AND h.target_id = a.id)
            OR (h.target_type = 'employee' AND h.target_id = a.employee_id)
          )
       )
     ORDER BY a.gps_expires_at, a.id
     LIMIT ?`, [timestamp, Math.max(1, Math.min(Number(limit) || 500, 2_000))]);
  let processed = 0;
  for (const row of rows) {
    const result = await env.DB.prepare(
      `UPDATE attendance_records
          SET checkin_lat = NULL, checkin_lng = NULL, checkin_accuracy_m = NULL,
              checkout_lat = NULL, checkout_lng = NULL, checkout_accuracy_m = NULL,
              gps_purged_at = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND gps_expires_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM legal_holds h
             WHERE h.status = 'active' AND (
               (h.target_type = 'all' AND h.target_id = 'global')
               OR (h.target_type IN ('attendance_record', 'attendance_gps') AND h.target_id = attendance_records.id)
               OR (h.target_type = 'employee' AND h.target_id = attendance_records.employee_id)
             )
          )`,
    ).bind(timestamp, timestamp, row.id, timestamp).run();
    const changed = Number(result?.meta?.changes ?? result?.changes ?? 0) === 1;
    if (!changed) continue;
    await env.DB.prepare(
      `INSERT INTO audit_events
         (id, occurred_at, actor_label, actor_role, action, target_type, target_id,
          summary, metadata_json, created_at)
       VALUES (?, ?, 'system', 'System', 'GPS_PURGED', 'attendance_record', ?, ?, ?, ?)`,
    ).bind(
      `audit_${randomId(16)}`, timestamp, row.id, 'Koordinat GPS kedaluwarsa dihapus.',
      JSON.stringify({ work_date: row.work_date, reason: 'retention_expired' }), timestamp,
    ).run();
    processed += 1;
  }
  return { processed, skipped: rows.length - processed };
}

/**
 * Record which five-year-old audit events have been archived. The actual
 * archive target is deliberately required from configuration; no local job
 * silently treats a D1 row as archived without a durable destination.
 */
export async function archiveExpiredAuditEvents(env, { now = new Date(), limit = 500 } = {}) {
  if (!hasDatabase(env)) return { processed: 0, skipped: 0, reason: 'd1_binding_absent' };
  const archivePrefix = String(env?.AUDIT_ARCHIVE_PREFIX || '').trim();
  if (!archivePrefix) return { processed: 0, skipped: 0, reason: 'archive_target_unconfigured' };
  const timestamp = nowIso(now);
  const cutoff = new Date(timestamp);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 5);
  const rows = await all(env, `
    SELECT e.id, e.occurred_at
      FROM audit_events e
     WHERE NOT EXISTS (SELECT 1 FROM audit_event_archives a WHERE a.audit_event_id = e.id)
       AND e.occurred_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM legal_holds h WHERE h.status = 'active'
          AND ((h.target_type = 'all' AND h.target_id = 'global')
            OR (h.target_type = 'audit_event' AND h.target_id = e.id))
       )
     ORDER BY e.occurred_at, e.id
     LIMIT ?`, [cutoff.toISOString(), Math.max(1, Math.min(Number(limit) || 500, 2_000))]);

  // The archive export itself is owned by the operator/R2 transfer process.
  // This operation only writes a durable archive manifest after that path is
  // configured; it never mutates or deletes the append-only source event.
  let processed = 0;
  for (const row of rows) {
    const eligibleAt = auditArchiveEligibleAt(row.occurred_at);
    if (!eligibleAt || Date.parse(eligibleAt) > Date.parse(timestamp)) continue;
    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO audit_event_archives
         (audit_event_id, archived_at, archive_ref, created_at)
       VALUES (?, ?, ?, ?)`,
    ).bind(row.id, timestamp, `${archivePrefix.replace(/\/$/, '')}/${row.id}.json`, timestamp).run();
    if (Number(inserted?.meta?.changes ?? inserted?.changes ?? 0) === 1) processed += 1;
  }
  return { processed, skipped: rows.length - processed };
}
