/** Read-only D1 projections for the legacy request-history RPCs. */

import { all, hasDatabase } from '../../platform/db.mjs';

function requestSql({ employeeScoped, statusScoped }) {
  const conditions = [];
  if (employeeScoped) conditions.push('e.legacy_id = ?');
  if (statusScoped) conditions.push('r.status = ?');
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return `
    SELECT r.legacy_id, r.id, e.legacy_id AS employee_legacy_id,
           r.request_type, r.submitted_at, r.date_start, r.date_end,
           r.time_start, r.time_end, r.requested_shift_code, r.target_shift_code,
           r.counterpart_employee_id, r.counterpart_legacy_name,
           CASE WHEN r.attachment_file_id IS NOT NULL
                  OR (r.attachment_legacy_ref IS NOT NULL AND trim(r.attachment_legacy_ref) <> '')
                THEN 1 ELSE 0 END AS has_attachment,
           r.reason, r.status, reviewer.full_name AS reviewer_name, r.reviewed_at
      FROM requests r
      JOIN employees e ON e.id = r.employee_id
      LEFT JOIN users reviewer ON reviewer.id = r.reviewed_by_user_id
      ${where}
     ORDER BY r.submitted_at DESC,
              CASE WHEN r.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
              CASE WHEN r.legacy_row_ref GLOB 'row:[0-9]*'
                   THEN CAST(substr(r.legacy_row_ref, 5) AS INTEGER) END,
              r.id`;
}

function legacyRequest(row) {
  return {
    RequestID: String(row.legacy_id || row.id || ''),
    EmployeeID: String(row.employee_legacy_id || ''),
    Type: String(row.request_type || ''),
    DateSubmitted: String(row.submitted_at || ''),
    DateStart: String(row.date_start || ''),
    DateEnd: String(row.date_end || ''),
    TimeStart: String(row.time_start || ''),
    TimeEnd: String(row.time_end || ''),
    ShiftCode: String(row.requested_shift_code || ''),
    ShiftCode2: String(row.target_shift_code || ''),
    ColleagueID: String(row.counterpart_employee_id || ''),
    ColleagueName: String(row.counterpart_legacy_name || ''),
    // Legacy UI only checks presence. Never return a Drive ID or data URI.
    Attachment: Number(row.has_attachment) === 1,
    Reason: String(row.reason || ''),
    Status: String(row.status || ''),
    ApprovedBy: String(row.reviewer_name || ''),
    ApprovedAt: String(row.reviewed_at || ''),
  };
}

/** Employee scope is a legacy ID; empty scope safely matches no employee. */
export async function listRequestRows(env, { employeeLegacyId = null, status = null } = {}) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const employeeScoped = employeeLegacyId !== null;
  const statusScoped = status !== null;
  const params = [];
  if (employeeScoped) params.push(employeeLegacyId);
  if (statusScoped) params.push(status);
  const rows = await all(env, requestSql({ employeeScoped, statusScoped }), params);
  return rows.map(legacyRequest);
}
