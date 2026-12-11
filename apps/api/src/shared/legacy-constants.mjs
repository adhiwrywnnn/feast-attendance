/**
 * Business constants derived from the legacy Apps Script backend.
 *
 * Source of truth for the values: Config.gs (SHEET, CONFIG, ROLES,
 * ROLE_PERMISSIONS, OFF_SHIFT_CODES, OVERNIGHT_SHIFT_CODES) and Code.gs
 * (RPC_WHITELIST, session error strings).
 *
 * These are read-only copies of business rules. Nothing here imports from
 * or writes to Apps Script.
 */

/** Business timezone. All date arithmetic and "today" boundaries use it. */
export const BUSINESS_TIMEZONE = 'Asia/Makassar';

/**
 * Asia/Makassar has had a constant UTC+8 offset with no DST since
 * 1943-01-01. Storing the offset explicitly keeps date math deterministic
 * without pulling a timezone database into the Worker or the tools.
 * Time-only sheet values use the 1899-12-30 Sheets epoch, which predates
 * that; those are handled as pure clock values, never as instants.
 */
export const BUSINESS_UTC_OFFSET_MINUTES = 480;

/** Roles, in the legacy order. */
export const ROLES = ['Administrator', 'Manager', 'Payroll', 'Employee'];

/**
 * Permission matrix, copied verbatim from Config.gs:85-90.
 * Phase 3 replaces this with a single reviewed policy source; until then
 * this is the parity baseline so module work cannot silently diverge.
 */
export const ROLE_PERMISSIONS = {
  Administrator: [
    'dashboard', 'attendance', 'employees', 'roster', 'requests', 'approvals',
    'payroll', 'reports', 'analytics', 'administration', 'audit-log', 'announcement',
  ],
  Manager: [
    'dashboard', 'attendance', 'employees', 'roster', 'requests', 'approvals',
    'payroll', 'reports', 'analytics', 'announcement',
  ],
  Payroll: [
    'dashboard', 'attendance', 'employees', 'roster', 'requests',
    'payroll', 'reports', 'announcement',
  ],
  Employee: ['dashboard', 'attendance', 'employees', 'roster', 'requests', 'payroll', 'announcement'],
};

/** Codes that mean "not working". Kept for parity; not a foreign key. */
export const OFF_SHIFT_CODES = ['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH'];

/** Leave default quota from Config.gs (used only when no setting is imported). */
export const DEFAULT_LEAVE_QUOTA = 12;

/** Codes whose hours cross midnight. The authoritative rule is end<=start. */
export const OVERNIGHT_SHIFT_CODES = ['E', 'E1', 'E2', 'E3'];

/** Default codes treated as auto-fill placeholders by AutoAttendanceService.gs. */
export const AUTO_FILL_DEFAULT_CODES = 'OFF,EXOFF,DC,PH,AL,UPL,ON';

/** Legacy request types, from RequestService.gs:35. */
export const REQUEST_TYPES = [
  'Leave', 'Overtime', 'Correction', 'PH',
  'ChangeShift', 'SickLeave', 'ShiftSwap', 'EarlyLeave',
];

/** Request types that actually apply an effect on approval. */
export const REQUEST_TYPES_WITH_EFFECT = [
  'Leave', 'Correction', 'ChangeShift', 'EarlyLeave', 'SickLeave', 'ShiftSwap',
];

/** Attendance status vocabulary, from AttendanceService.gs:138-142. */
export const ATTENDANCE_STATUSES = [
  'On Time', 'Late', 'Early Leave', 'Incomplete', 'Libur', 'On Call',
];

/** Legacy Apps Script sheets, for the import tool's source mapping. */
export const LEGACY_SHEETS = {
  USERS: 'Users',
  EMPLOYEES: 'Employees',
  DEPARTMENTS: 'Departments',
  POSITIONS: 'Positions',
  SHIFTS: 'ShiftMaster',
  ROSTER: 'Roster',
  ROSTER_META: 'RosterMeta',
  ROSTER_ARCHIVE: 'ROSTER_ARCHIVE',
  ATTENDANCE: 'Attendance',
  REQUESTS: 'Requests',
  PAYROLL: 'PayrollHistory',
  PAYSLIPS: 'Payslips',
  AUDIT: 'AuditLog',
  SETTINGS: 'Settings',
  LEAVE_BALANCE: 'LeaveBalance',
  PUSH_SUBS: 'PushSubscriptions',
  ANNOUNCEMENTS: 'Announcements',
  ANNOUNCEMENT_READS: 'AnnouncementReads',
};

/**
 * The 88 RPC names the legacy frontend may call through POST /api/rpc.
 * Copied from Code.gs RPC_WHITELIST (Code.gs:328-345).
 *
 * This list exists so the compatibility adapter in Phase 3 can be verified
 * against the same surface. It is NOT a routing decision here: no GAS
 * function is executed by this Worker during the foundation phases.
 */
export const LEGACY_RPC_FUNCTIONS = [
  'login', 'edgeLogin', 'exportEdgeAuthUsers', 'logout', 'changePassword', 'changeUsername',
  'updateProfilePhoto', 'getProfilePhoto',
  'myAttendanceHistory', 'teamAttendanceHistory', 'checkIn', 'checkOut', 'getAttendancePhoto',
  'updateAttendancePhoto', 'getLocationConfig', 'recomputeAttendanceStatus',
  'runAutoFillAttendance', 'syncAutoFillTrigger',
  'listEmployees', 'addEmployee', 'updateEmployee', 'deactivateEmployee', 'bulkImportEmployees',
  'getRoster', 'setShift', 'importRoster', 'publishRoster', 'getTodayRosterMap',
  'listRequests', 'createRequest', 'pendingApprovals', 'approveRequest', 'rejectRequest',
  'getRequestAttachment', 'previewShiftSwap',
  'listPayrollHistory', 'importPayroll', 'publishPayroll', 'myPayslips', 'downloadPayslipPdf',
  'exportPayslipData', 'uploadPayslipAsset', 'payslipPdfData', 'payslipPdfAssets',
  'getPayrollComponents',
  'listUsers', 'addUser', 'resetPassword', 'listDepartments', 'listPositions', 'listShifts',
  'addShift', 'toggleShift',
  'getSettings', 'updateSettings', 'cleanupSelfies', 'repairIsoDates', 'auditAttendanceConsistency',
  'listAuditLog',
  'getLeaveBalances', 'setLeaveQuota',
  'reportData', 'attendanceAnalytics',
  'getDashboardData', 'getDashboardCore', 'getNotifications', 'getMyTodayShift',
  'loginWithDashboard',
  'backfillAttendanceFromRequests',
  'listAnnouncements', 'listAdminAnnouncements', 'createAnnouncement', 'updateAnnouncement',
  'publishAnnouncement', 'archiveAnnouncement', 'deleteAnnouncement', 'getAnnouncement',
  'resendAnnouncementPush', 'markAnnouncementRead', 'getUnreadAnnouncementCount',
  'savePushSubscription', 'deletePushSubscription', 'sendTestPush', 'listPushSubscriptions',
  'listPushTriggers', 'setupPushTriggersRpc', 'pushHealthCheck', 'uploadCheckInSelfie',
];

/** Worker-only additions. GAS does not know these names during the transition. */
export const WORKER_ONLY_RPC_FUNCTIONS = [
  'reverseGeocode', 'listLegalHolds', 'placeLegalHold', 'releaseLegalHold',
];

/**
 * Error strings the current frontend matches to detect an expired session
 * (js-core.html:267). The compatibility layer must keep emitting one of
 * these, otherwise users are silently logged out mid-shift.
 */
export const SESSION_EXPIRED_MARKERS = ['Sesi tidak valid', 'Sesi kedaluwarsa'];
