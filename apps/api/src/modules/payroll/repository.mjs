/** Read-only D1 repositories for legacy payroll history and payslip RPCs. */

import { all, hasDatabase } from '../../platform/db.mjs';

const LIST_PAYROLL_RUNS_SQL = `
  SELECT r.id, r.legacy_id, r.period_key, r.imported_at, r.imported_by_label,
         u.full_name AS imported_by_user_name, r.employee_count,
         r.legacy_total_amount_cents, r.status, r.legacy_row_ref
    FROM payroll_runs r
    LEFT JOIN users u ON u.id = r.imported_by_user_id
   ORDER BY r.imported_at DESC,
            CASE WHEN r.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
            CASE WHEN r.legacy_row_ref GLOB 'row:[0-9]*'
                 THEN CAST(substr(r.legacy_row_ref, 5) AS INTEGER) END,
            r.id`;

const MY_PAYSLIPS_SQL = `
  SELECT p.id, p.legacy_id, p.period_key, p.gross_amount_cents,
         p.deductions_amount_cents, p.net_amount_cents, p.status,
         p.legacy_row_ref
    FROM payslips p
    JOIN employees e ON e.id = p.employee_id
   WHERE e.legacy_id = ?
   ORDER BY p.period_key DESC,
            CASE WHEN p.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
            CASE WHEN p.legacy_row_ref GLOB 'row:[0-9]*'
                 THEN CAST(substr(p.legacy_row_ref, 5) AS INTEGER) END,
            p.id`;

function amountFromCents(value) {
  return value === null || value === undefined ? null : Number(value) / 100;
}

/** Return payroll headers in the legacy PayrollHistory row shape. */
export async function listPayrollHistoryRows(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const rows = await all(env, LIST_PAYROLL_RUNS_SQL);
  return rows.map((row) => ({
    PayrollID: String(row.legacy_id || row.id || ''),
    Period: String(row.period_key || ''),
    ImportedBy: String(row.imported_by_label || row.imported_by_user_name || ''),
    ImportedAt: String(row.imported_at || ''),
    EmployeeCount: Number(row.employee_count || 0),
    TotalAmount: amountFromCents(row.legacy_total_amount_cents),
    Status: String(row.status || ''),
  }));
}

/** Return the linked employee's own slips, including Draft rows as the GAS RPC does. */
export async function listEmployeePayslips(env, employeeLegacyId) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  if (!employeeLegacyId) return [];
  const rows = await all(env, MY_PAYSLIPS_SQL, [String(employeeLegacyId)]);
  return rows.map((row) => ({
    PayslipID: String(row.legacy_id || row.id || ''),
    Period: String(row.period_key || ''),
    Gross: amountFromCents(row.gross_amount_cents),
    Deductions: amountFromCents(row.deductions_amount_cents),
    Net: amountFromCents(row.net_amount_cents),
    Status: String(row.status || ''),
  }));
}
