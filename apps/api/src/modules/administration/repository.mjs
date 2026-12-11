/** Safe, read-only projections for the legacy Administration tabs. */

import { all, hasDatabase } from '../../platform/db.mjs';

function orderByLegacyRow(alias) {
  return `
    ORDER BY CASE WHEN ${alias}.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
             CASE WHEN ${alias}.legacy_row_ref GLOB 'row:[0-9]*'
                  THEN CAST(substr(${alias}.legacy_row_ref, 5) AS INTEGER) END`;
}

export async function listUserRows(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const rows = await all(env, `
    SELECT u.username_display, u.full_name, u.role,
           d.name AS department_name, e.legacy_id AS employee_legacy_id,
           u.is_active, u.legacy_row_ref
      FROM users u
      LEFT JOIN departments d ON d.id = u.department_id
      LEFT JOIN employees e ON e.id = u.employee_id
     ${orderByLegacyRow('u')}, u.username_normalized`);
  return rows.map((row) => ({
    Username: String(row.username_display || ''),
    FullName: String(row.full_name || ''),
    Role: String(row.role || ''),
    Department: String(row.department_name || ''),
    EmployeeID: String(row.employee_legacy_id || ''),
    Active: Number(row.is_active) === 1,
  }));
}

export async function listDepartmentRows(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const rows = await all(env, `
    SELECT legacy_id, id, name, is_active, legacy_row_ref
      FROM departments
     ${orderByLegacyRow('departments')}, name COLLATE NOCASE`);
  return rows.map((row) => ({
    DepartmentID: String(row.legacy_id || row.id || ''),
    Name: String(row.name || ''),
    Active: Number(row.is_active) === 1,
  }));
}

export async function listPositionRows(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const rows = await all(env, `
    SELECT p.legacy_id, p.id, p.name, p.is_active,
           d.name AS department_name, p.legacy_row_ref
      FROM positions p
      LEFT JOIN departments d ON d.id = p.department_id
     ${orderByLegacyRow('p')}, p.name COLLATE NOCASE`);
  return rows.map((row) => ({
    PositionID: String(row.legacy_id || row.id || ''),
    Name: String(row.name || ''),
    Department: String(row.department_name || ''),
    Active: Number(row.is_active) === 1,
  }));
}
