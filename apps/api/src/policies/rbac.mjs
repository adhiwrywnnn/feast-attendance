/**
 * RBAC policy, ported from Config.gs:85-90.
 *
 * This is the parity baseline for the transition. Phase 3 replaces it with
 * a single reviewed policy source plus endpoint-level coverage tests; the
 * matrix below must not be widened or narrowed implicitly.
 */

import { ROLES, ROLE_PERMISSIONS } from '../shared/legacy-constants.mjs';

export { ROLES };

/** Is this a known role? */
export function isRole(role) {
  return ROLES.includes(String(role));
}

/** Permissions granted to a role. Unknown roles get none. */
export function permissionsFor(role) {
  return ROLE_PERMISSIONS[String(role)] || [];
}

/** Does the role hold the named permission? */
export function hasPermission(role, permission) {
  return permissionsFor(role).includes(String(permission));
}

/**
 * Would this actor be allowed to act on `targetEmployeeId`?
 *
 * Mirrors the legacy rule in AttendanceService.gs / RequestService.gs:
 * an Employee may only touch their own records, while
 * Administrator/Manager/Payroll may act on anyone's.
 */
export function canAccessEmployee(session, targetEmployeeId) {
  if (!session) return false;
  if (session.role === 'Employee') {
    return Boolean(targetEmployeeId) && session.employeeId === targetEmployeeId;
  }
  return isRole(session.role);
}

/** Guard used by admin-only endpoints. Returns null when allowed. */
export function requireRole(session, allowed) {
  if (!session) return 'Sesi tidak valid atau kedaluwarsa.';
  const list = Array.isArray(allowed) ? allowed : [allowed];
  return list.includes(session.role) ? null : 'Anda tidak memiliki izin untuk aksi ini.';
}

/** Guard used by permission-gated endpoints. Returns null when allowed. */
export function requirePermission(session, permission) {
  if (!session) return 'Sesi tidak valid atau kedaluwarsa.';
  return hasPermission(session.role, permission)
    ? null
    : 'Anda tidak memiliki izin untuk aksi ini.';
}
