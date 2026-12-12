/** ===========================================================
 *  CONFIG — Feast Attendance System backend
 *  =========================================================== */
var SHEET = {
  USERS:       'Users',
  EMPLOYEES:   'Employees',
  DEPARTMENTS: 'Departments',
  POSITIONS:   'Positions',
  SHIFTS:      'ShiftMaster',
  ROSTER:      'Roster',
  ROSTER_META: 'RosterMeta',
  ATTENDANCE:  'Attendance',
  REQUESTS:    'Requests',
  PAYROLL:     'PayrollHistory',
  PAYSLIPS:    'Payslips',
  AUDIT:       'AuditLog',
  SETTINGS:    'Settings',
  LEAVE_BALANCE: 'LeaveBalance',
  PUSH_SUBS:   'PushSubscriptions',
  ANNOUNCEMENTS: 'Announcements',
  ANNOUNCEMENT_READS: 'AnnouncementReads'
};

// Roster is a WIDE grid, not a plain header row like the others — see Setup.gs setupRosterSheet_().
// Row 1: NAME | EMP ID | <date> | <date> | ...   Row 2: (blank) | (blank) | <day-of-week> | ...
// Row 3+: one row per employee, one shift-code cell per date column. Matches the external
// schedule spreadsheet layout so shift codes can be copy-pasted straight across.
var ROSTER_FIXED_COLS = ['NAME', 'EMP ID'];

/** Shift codes that mean "not working" — allowed as ChangeShift targets even though
 *  they are not all rows in ShiftMaster. Keep in sync with the frontend OFF_SHIFT_CODES. */
var OFF_SHIFT_CODES = ['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH'];

/** Shift codes whose working hours cross midnight (end on the next calendar day).
 *  Check-in/out and duration logic treat these as overnight — a check-out on the
 *  morning after the shift's start date is still valid. */
var OVERNIGHT_SHIFT_CODES = ['E', 'E1', 'E2', 'E3'];

var SHEET_HEADERS = {
  Users:       ['Username','FullName','PasswordHash','Salt','Role','Department','EmployeeID','ProfilePhoto','Active'],
  Employees:   ['EmployeeID','EmployeeNumber','FullName','Nickname','Department','Position','HireDate','Phone','Email','Active'],
  Departments: ['DepartmentID','Name','Active'],
  Positions:   ['PositionID','Name','Department','Active'],
  ShiftMaster: ['Code','Name','StartTime','EndTime','Active'],
  RosterMeta:  ['Period','PublishedBy','PublishedAt','Status'],
  Attendance:  ['AttendanceID','EmployeeID','Date','ShiftCode','CheckInTime','CheckInLat','CheckInLng','CheckInGps','CheckInPhoto','CheckInNote','CheckOutTime','CheckOutLat','CheckOutLng','CheckOutGps','CheckOutPhoto','CheckOutNote','Status','LateMin','EarlyMin'],
  Requests:    ['RequestID','EmployeeID','Type','DateSubmitted','DateStart','DateEnd','TimeStart','TimeEnd','ShiftCode','ShiftCode2','ColleagueID','ColleagueName','Attachment','Reason','Status','ApprovedBy','ApprovedAt','Notes','RejectionReason','EffectStatus','EffectAppliedAt'],
  PayrollHistory: ['PayrollID','Period','ImportedBy','ImportedAt','EmployeeCount','TotalAmount','Status'],
  Payslips:    ['PayslipID','PayrollID','EmployeeID','Period','Gross','Deductions','Net','Status','JmlHariKerja','BankTransfer','Gaji','UangMakan','ServiceCharge','Overtime','TunjanganJKN','TunjanganJKK','TunjanganJKM','TunjanganJHT','TunjanganJKP','PremiJKN','PremiJKK','PremiJKM','PremiJHT','PremiJKP','PPH21','Kasbon','Terlambat','PremiJKNKaryawan','PremiJHTKaryawan','OverPaymentSC'],
  AuditLog:    ['LogID','Timestamp','Actor','Role','Action','Target'],
  Settings:    ['Key','Value'],
  LeaveBalance: ['EmployeeID','Year','Quota','Used','Adjusted'],
  PushSubscriptions: ['EmployeeID','Username','Endpoint','KeysP256dh','KeysAuth','CreatedAt','LastUsedAt'],
  Announcements: ['AnnouncementID','Title','BodyHtml','Author','AuthorName','Audience','ExpiresAt','Status','CreatedAt','PublishedAt'],
  AnnouncementReads: ['ReadID','AnnouncementID','EmployeeID','ReadAt']
  // Roster intentionally excluded — built by setupRosterSheet_() in Setup.gs, not the generic loop.
};

var CONFIG = {
  RESTAURANT_LAT: -8.8188761,
  RESTAURANT_LNG: 115.1156128,
  DEFAULT_GPS_RADIUS_M: 100,
  DEFAULT_LATE_TOLERANCE_MIN: 5,
  DEFAULT_LEAVE_QUOTA: 12,
  SESSION_TTL_SEC: 21600, // 6h, CacheService hard max
  MAX_LOGIN_ATTEMPTS: 5,
  LOGIN_LOCKOUT_THRESHOLD: 20, // hard lock after this many failures (high = anti-DoS)
  LOGIN_LOCKOUT_SEC: 900, // 15 min
  DRIVE_PROFILE_FOLDER_KEY: 'drive_profile_folder_id',
  DRIVE_SICKLEAVE_FOLDER_KEY: 'drive_sickleave_folder_id',
  DRIVE_SELFIE_FOLDER_KEY: 'attendance_selfie_folder_id',
  DRIVE_SELFIE_FOLDER_NAME: 'Feast Attendance Selfies',
  SELFIE_MAX_BYTES: 1500000,
  PUSH_REMINDER_ADVANCE_MIN: 15,
  PUSH_SETTINGS_KEYS: ['push_enabled','push_worker_url','push_shared_secret','push_vapid_public_key','push_reminder_advance_min'],
  EDGE_AUTH_SECRET_KEY: 'edge_auth_secret',
  AUTO_FILL_ENABLED_KEY: 'auto_fill_enabled',
  AUTO_FILL_HOUR_KEY: 'auto_fill_hour',
  AUTO_FILL_CODES_KEY: 'auto_fill_codes',
  AUTO_FILL_DEFAULT_HOUR: 10,
  AUTO_FILL_DEFAULT_CODES: 'OFF,EXOFF,DC,PH,AL,UPL,ON',
  ROLES: ['Administrator','Manager','Payroll','Employee']
};

var ROLE_PERMISSIONS = {
  Administrator: ['dashboard','attendance','employees','roster','requests','approvals','payroll','reports','analytics','administration','audit-log','announcement'],
  Manager:       ['dashboard','attendance','employees','roster','requests','approvals','payroll','reports','analytics','announcement'],
  Payroll:       ['dashboard','attendance','employees','roster','requests','payroll','reports','announcement'],
  Employee:      ['dashboard','attendance','employees','roster','requests','payroll','announcement']
};
