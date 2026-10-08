/**
 * Legacy shape definitions, transcribed from the Apps Script source so the
 * importer never has to read a .gs file at runtime.
 *
 * Columns are the declared headers in Config.gs:39-57. Roster is excluded
 * because it is a wide grid built by setupRosterSheet_, and ROSTER_ARCHIVE
 * is not declared anywhere but exists at runtime.
 */

/** Sheet name -> declared header row. */
export const SHEET_HEADERS = {
  Users: ['Username', 'FullName', 'PasswordHash', 'Salt', 'Role', 'Department', 'EmployeeID', 'ProfilePhoto', 'Active'],
  Employees: ['EmployeeID', 'EmployeeNumber', 'FullName', 'Nickname', 'Department', 'Position', 'HireDate', 'Phone', 'Email', 'Active'],
  Departments: ['DepartmentID', 'Name', 'Active'],
  Positions: ['PositionID', 'Name', 'Department', 'Active'],
  ShiftMaster: ['Code', 'Name', 'StartTime', 'EndTime', 'Active'],
  RosterMeta: ['Period', 'PublishedBy', 'PublishedAt', 'Status'],
  Attendance: ['AttendanceID', 'EmployeeID', 'Date', 'ShiftCode', 'CheckInTime', 'CheckInLat', 'CheckInLng', 'CheckInGps', 'CheckInPhoto', 'CheckInNote', 'CheckOutTime', 'CheckOutLat', 'CheckOutLng', 'CheckOutGps', 'CheckOutPhoto', 'CheckOutNote', 'Status', 'LateMin', 'EarlyMin'],
  Requests: ['RequestID', 'EmployeeID', 'Type', 'DateSubmitted', 'DateStart', 'DateEnd', 'TimeStart', 'TimeEnd', 'ShiftCode', 'ShiftCode2', 'ColleagueID', 'ColleagueName', 'Attachment', 'Reason', 'Status', 'ApprovedBy', 'ApprovedAt', 'Notes', 'EffectStatus', 'EffectAppliedAt'],
  PayrollHistory: ['PayrollID', 'Period', 'ImportedBy', 'ImportedAt', 'EmployeeCount', 'TotalAmount', 'Status'],
  Payslips: ['PayslipID', 'PayrollID', 'EmployeeID', 'Period', 'Gross', 'Deductions', 'Net', 'Status', 'JmlHariKerja', 'BankTransfer', 'Gaji', 'UangMakan', 'ServiceCharge', 'Overtime', 'TunjanganJKN', 'TunjanganJKK', 'TunjanganJKM', 'TunjanganJHT', 'TunjanganJKP', 'PremiJKN', 'PremiJKK', 'PremiJKM', 'PremiJHT', 'PremiJKP', 'PPH21', 'Kasbon', 'Terlambat', 'PremiJKNKaryawan', 'PremiJHTKaryawan', 'OverPaymentSC'],
  AuditLog: ['LogID', 'Timestamp', 'Actor', 'Role', 'Action', 'Target'],
  Settings: ['Key', 'Value'],
  LeaveBalance: ['EmployeeID', 'Year', 'Quota', 'Used', 'Adjusted'],
  PushSubscriptions: ['EmployeeID', 'Username', 'Endpoint', 'KeysP256dh', 'KeysAuth', 'CreatedAt', 'LastUsedAt'],
  Announcements: ['AnnouncementID', 'Title', 'BodyHtml', 'Author', 'AuthorName', 'Audience', 'ExpiresAt', 'Status', 'CreatedAt', 'PublishedAt'],
  AnnouncementReads: ['ReadID', 'AnnouncementID', 'EmployeeID', 'ReadAt'],
};

/** Created at runtime by RosterService.gs:304-306, absent from Config.gs. */
export const ROSTER_ARCHIVE_HEADERS = ['Date', 'EmployeeID', 'ShiftCode'];

/** Default payroll component registry, PayrollService.gs:182-203. */
export const DEFAULT_PAYROLL_COMPONENTS = [
  { key: 'Gaji', label: 'Gaji', type: 'income', exportKey: 'gaji', sortOrder: 10 },
  { key: 'UangMakan', label: 'Uang Makan', type: 'income', exportKey: 'uang_makan_per_hari', sortOrder: 20 },
  { key: 'ServiceCharge', label: 'Service Charge', type: 'income', exportKey: 'service_charge', sortOrder: 30 },
  { key: 'Overtime', label: 'Overtime', type: 'income', exportKey: 'overtime', sortOrder: 40 },
  { key: 'TunjanganJKN', label: 'Tunjangan JKN (4% Perusahaan)', type: 'income', exportKey: 'tunjangan_jkn', sortOrder: 50 },
  { key: 'TunjanganJKK', label: 'Tunjangan JKK (0.54% Perusahaan)', type: 'income', exportKey: 'tunjangan_jkk', sortOrder: 51 },
  { key: 'TunjanganJKM', label: 'Tunjangan JKM (0.3% Perusahaan)', type: 'income', exportKey: 'tunjangan_jkm', sortOrder: 52 },
  { key: 'TunjanganJHT', label: 'Tunjangan JHT (3.7% Perusahaan)', type: 'income', exportKey: 'tunjangan_jht', sortOrder: 53 },
  { key: 'TunjanganJKP', label: 'Tunjangan JKP (0.07% Perusahaan)', type: 'income', exportKey: 'tunjangan_jkp', sortOrder: 54 },
  { key: 'PremiJKN', label: 'Premi JKN (Perusahaan)', type: 'deduction', exportKey: 'premi_jkn_perusahaan', sortOrder: 100 },
  { key: 'PremiJKK', label: 'Premi JKK', type: 'deduction', exportKey: 'premi_jkk', sortOrder: 101 },
  { key: 'PremiJKM', label: 'Premi JKM', type: 'deduction', exportKey: 'premi_jkm', sortOrder: 102 },
  { key: 'PremiJHT', label: 'Premi JHT (Perusahaan)', type: 'deduction', exportKey: 'premi_jht_perusahaan', sortOrder: 103 },
  { key: 'PremiJKP', label: 'Premi JKP', type: 'deduction', exportKey: 'premi_jkp', sortOrder: 104 },
  { key: 'PremiJKNKaryawan', label: 'Premi JKN (1% Karyawan)', type: 'deduction', exportKey: 'premi_jkn_karyawan', sortOrder: 105 },
  { key: 'PremiJHTKaryawan', label: 'Premi JHT (2% Karyawan)', type: 'deduction', exportKey: 'premi_jht_karyawan', sortOrder: 106 },
  { key: 'PPH21', label: 'PPH21', type: 'deduction', exportKey: 'pph21', sortOrder: 107 },
  { key: 'Kasbon', label: 'Kasbon', type: 'deduction', exportKey: 'kasbon', sortOrder: 108 },
  { key: 'Terlambat', label: 'Terlambat', type: 'deduction', exportKey: 'terlambat', sortOrder: 109 },
  { key: 'OverPaymentSC', label: 'Over Payment Service Charge', type: 'deduction', exportKey: 'over_payment_sc', sortOrder: 110 },
];

/** Columns of Payslips that are totals, not components. */
export const PAYSLIP_TOTAL_COLUMNS = ['Gross', 'Deductions', 'Net'];

/** Classified attendance status values, AttendanceService.gs:138-142. */
export const ATTENDANCE_STATUSES = ['On Time', 'Late', 'Early Leave', 'Incomplete', 'Libur', 'On Call'];

/** Request types, RequestService.gs:35. */
export const REQUEST_TYPES = ['Leave', 'Overtime', 'Correction', 'PH', 'ChangeShift', 'SickLeave', 'ShiftSwap', 'EarlyLeave'];

/** Legacy payload columns on Requests. */
export const REQUEST_EFFECT_BY_TYPE = {
  Leave: 'leave_debit',
  Correction: 'attendance_correction',
  ChangeShift: 'roster_change',
  EarlyLeave: 'early_leave',
  SickLeave: 'sick_leave_placeholders',
  ShiftSwap: 'shift_swap',
  PH: null,
  Overtime: null,
};

/** Roles, Config.gs:82. */
export const ROLES = ['Administrator', 'Manager', 'Payroll', 'Employee'];

/** Shift codes meaning "not working", Config.gs:32. */
export const OFF_SHIFT_CODES = ['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH'];

/** Codes whose hours cross midnight, Config.gs:37. */
export const OVERNIGHT_SHIFT_CODES = ['E', 'E1', 'E2', 'E3'];

/** Codes treated as auto-fill placeholders, Config.gs:81. */
export const AUTO_FILL_DEFAULT_CODES = 'OFF,EXOFF,DC,PH,AL,UPL,ON';

/** Legacy password hash shapes, AuthService.gs:37-53 and :160-166. */
export const LEGACY_HASH_ALGORITHMS = ['legacy_sha256', 'sha256i1000'];

/**
 * Settings keys that hold secrets or credentials.
 *
 * The importer refuses to copy these into app_settings and records an
 * exception instead. getSettings in the legacy backend already returns
 * push_shared_secret and edge_auth_secret in cleartext
 * (AdminService.gs:86-91), so a Settings export will contain them.
 */
export const SECRET_SETTING_KEYS = [
  'push_shared_secret',
  'edge_auth_secret',
  'push_vapid_private_key',
  'vapid_private_key',
  'api_key',
  'secret',
  'password',
  'token',
  'private_key',
];

/** Settings keys that reference a Drive file, mapped to a file purpose. */
export const DRIVE_FILE_SETTING_KEYS = {
  drive_profile_folder_id: null,
  drive_sickleave_folder_id: null,
  attendance_selfie_folder_id: null,
  payslip_logo_file_id: 'payroll_asset',
  payslip_signature_file_id: 'payroll_asset',
  payslip_font_regular_file_id: 'payroll_asset',
  payslip_font_medium_file_id: 'payroll_asset',
  payslip_font_semibold_file_id: 'payroll_asset',
  payslip_font_bold_file_id: 'payroll_asset',
};

/** Prefix -> entity, from genId (SheetService.gs:545-547). */
export const LEGACY_ID_PREFIXES = {
  EMP: 'employee',
  ATT: 'attendance',
  REQ: 'request',
  PR: 'payroll_run',
  PS: 'payslip',
  LOG: 'audit_event',
  ANN: 'announcement',
  RD: 'announcement_read',
  F: 'medical_file',
};

/** Does this settings key look like it holds a secret? */
export function isSecretSettingKey(key) {
  const text = String(key || '').toLowerCase();
  return SECRET_SETTING_KEYS.some((candidate) => text.includes(candidate));
}
