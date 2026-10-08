/** ===========================================================
 *  AuditService
 *  =========================================================== */
function logAudit_(session, action, target) {
  appendRow(SHEET.AUDIT, {
    LogID: genId('LOG'),
    Timestamp: nowIso(),
    Actor: session.fullName,
    Role: session.role,
    Action: action,
    Target: target
  });
}

function listAuditLog(token) {
  requirePermission(token, 'audit-log');
  return cachedGetAll_(SHEET.AUDIT).sort(function (a, b) { return new Date(b.Timestamp) - new Date(a.Timestamp); });
}
