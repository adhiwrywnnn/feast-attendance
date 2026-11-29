/** Read-only D1 projection for the legacy getLeaveBalances RPC. */

import { all, first, hasDatabase } from '../../platform/db.mjs';
import { DEFAULT_LEAVE_QUOTA } from '../../shared/legacy-constants.mjs';

function configuredLeaveQuota(value) {
  if (value === null || value === undefined || value === '') return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function balanceSql(employeeScoped) {
  return `
    SELECT e.legacy_id, e.full_name, e.department_legacy_name,
           d.name AS department_name,
           COALESCE(b.quota_days, ?) AS quota_days,
           COALESCE(b.used_days, 0) AS used_days,
           COALESCE(b.adjusted_days, 0) AS adjusted_days
      FROM employees e
      LEFT JOIN departments d ON d.id = e.department_id
      LEFT JOIN leave_balances b
        ON b.employee_id = e.id AND b.balance_year = ?
     ${employeeScoped ? 'WHERE e.legacy_id = ?' : ''}
     ORDER BY CASE WHEN e.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
              CASE WHEN e.legacy_row_ref GLOB 'row:[0-9]*'
                   THEN CAST(substr(e.legacy_row_ref, 5) AS INTEGER) END,
              e.full_name COLLATE NOCASE, e.legacy_id`;
}

function legacyBalance(row, year) {
  const quota = Number(row.quota_days || 0);
  const used = Number(row.used_days || 0);
  const adjusted = Number(row.adjusted_days || 0);
  return {
    employeeId: String(row.legacy_id || ''),
    employeeName: String(row.full_name || row.legacy_id || ''),
    department: String(row.department_legacy_name || row.department_name || ''),
    year,
    quota,
    used,
    adjusted,
    remaining: quota + adjusted - used,
  };
}

/** Reads an existing balance or projects the legacy default without lazy D1 writes. */
export async function listLeaveBalanceRows(env, { year, employeeLegacyId = null } = {}) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  if (!Number.isInteger(Number(year)) || Number(year) < 2000 || Number(year) > 2999) {
    throw new Error('invalid_balance_year');
  }
  if (employeeLegacyId !== null && !employeeLegacyId) return [];

  const setting = await first(env,
    "SELECT value_text FROM app_settings WHERE setting_key = 'leave_default_quota'");
  const defaultQuota = setting ? configuredLeaveQuota(setting.value_text) : DEFAULT_LEAVE_QUOTA;
  const employeeScoped = employeeLegacyId !== null;
  const params = employeeScoped
    ? [defaultQuota, Number(year), String(employeeLegacyId)]
    : [defaultQuota, Number(year)];
  const rows = await all(env, balanceSql(employeeScoped), params);
  return rows.map((row) => legacyBalance(row, Number(year)));
}
