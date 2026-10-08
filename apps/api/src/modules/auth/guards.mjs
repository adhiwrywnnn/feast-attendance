/** Central session-to-RBAC guard used by Worker route handlers. */

import { canAccessEmployee, requirePermission, requireRole } from '../../policies/rbac.mjs';

export function authorizationError(session, options = {}) {
  if (!session) return 'Sesi tidak valid atau kedaluwarsa.';

  const roleError = options.roles ? requireRole(session, options.roles) : null;
  if (roleError) return roleError;

  const permissionError = options.permission
    ? requirePermission(session, options.permission)
    : null;
  if (permissionError) return permissionError;

  if (Object.prototype.hasOwnProperty.call(options, 'targetEmployeeId')
      && !canAccessEmployee(session, options.targetEmployeeId)) {
    return 'Anda tidak memiliki izin untuk aksi ini.';
  }
  return null;
}
