/** Read-only D1 projection for the legacy listAuditLog RPC. */

import { all, hasDatabase } from '../../platform/db.mjs';

export async function listAuditRows(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const rows = await all(env, `
    SELECT id, legacy_id, occurred_at, actor_label, actor_role, action, summary
      FROM audit_events
     ORDER BY occurred_at DESC, id DESC`);
  return rows.map((row) => ({
    LogID: String(row.legacy_id || row.id || ''),
    Timestamp: String(row.occurred_at || ''),
    Actor: String(row.actor_label || ''),
    Role: String(row.actor_role || ''),
    Action: String(row.action || ''),
    Target: String(row.summary || ''),
  }));
}
