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
  return cachedGetAll_(SHEET.AUDIT).map(function (row) {
    return { row: row, timestamp: new Date(row.Timestamp).getTime() };
  }).sort(function (a, b) {
    return b.timestamp - a.timestamp;
  }).map(function (item) {
    return item.row;
  });
}
