/** Read-only D1 repository for the legacy employee directory RPC. */

import { all, hasDatabase } from '../../platform/db.mjs';

const LIST_EMPLOYEES_SQL = `
  SELECT e.legacy_id, e.employee_number, e.full_name, e.nickname,
         e.department_legacy_name, d.name AS department_name,
         e.position_legacy_name, p.name AS position_name,
         e.hire_date, e.phone, e.email, e.is_active
    FROM employees e
    LEFT JOIN departments d ON d.id = e.department_id
    LEFT JOIN positions p ON p.id = e.position_id
   ORDER BY CASE WHEN e.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
            CASE WHEN e.legacy_row_ref GLOB 'row:[0-9]*'
                 THEN CAST(substr(e.legacy_row_ref, 5) AS INTEGER) END,
            e.full_name COLLATE NOCASE, e.legacy_id`;

function legacyEmployee(row) {
  return {
    EmployeeID: String(row.legacy_id || ''),
    EmployeeNumber: String(row.employee_number || ''),
    FullName: String(row.full_name || ''),
    Nickname: String(row.nickname || ''),
    Department: String(row.department_legacy_name || row.department_name || ''),
    Position: String(row.position_legacy_name || row.position_name || ''),
    HireDate: String(row.hire_date || ''),
    Phone: String(row.phone || ''),
    Email: String(row.email || ''),
    Active: Number(row.is_active) === 1,
  };
}

/** Return active and inactive employees in legacy sheet order. */
export async function listEmployeeRows(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const rows = await all(env, LIST_EMPLOYEES_SQL);
  return rows.map(legacyEmployee);
}
