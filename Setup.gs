/** ===========================================================
 *  Setup — run setupSpreadsheet() once from the Apps Script editor
 *  =========================================================== */
function setupSpreadsheet() {
  var ss = ss_();
  Object.keys(SHEET_HEADERS).forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    sh.clear();
    sh.getRange(1, 1, 1, SHEET_HEADERS[name].length).setValues([SHEET_HEADERS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
  });
  setupRosterSheet_();

  var def = ss.getSheetByName('Sheet1');
  if (def) ss.deleteSheet(def);

  seedDepartmentsAndPositions_();
  seedShiftMaster_();
  seedSettings_();
  seedAdminUser_();

  SpreadsheetApp.flush();
  Logger.log('Setup complete. Login: admin / (check tempPassword returned)');
}

/** Roster is a wide grid (NAME, EMP ID, then one column per date) so shift codes can be
 *  copy-pasted straight from an external schedule spreadsheet — see Config.gs ROSTER_FIXED_COLS. */
function setupRosterSheet_() {
  var ss = ss_();
  var sh = ss.getSheetByName(SHEET.ROSTER);
  if (!sh) sh = ss.insertSheet(SHEET.ROSTER);
  sh.clear();
  sh.getRange(1, 1, 1, ROSTER_FIXED_COLS.length).setValues([ROSTER_FIXED_COLS]).setFontWeight('bold');
  sh.setFrozenRows(2);
  sh.setFrozenColumns(2);
  sh.setColumnWidth(1, 160);
  sh.setColumnWidth(2, 90);
}

function seedDepartmentsAndPositions_() {
  var depts = ['Kitchen', 'Bar', 'Floor', 'Administration', 'General'];
  var positions = {
    Kitchen: ['Head Chef', 'Sous Chef', 'Line Cook', 'Steward'],
    Bar: ['Bar Supervisor', 'Bartender', 'Barback'],
    Floor: ['Floor Manager', 'Server', 'Host', 'Runner'],
    Administration: ['HR Admin', 'Finance Admin', 'Payroll Admin'],
    General: ['Security', 'Maintenance', 'Driver']
  };
  depts.forEach(function (d, i) { appendRow(SHEET.DEPARTMENTS, { DepartmentID: 'DEP' + i, Name: d, Active: true }); });
  Object.keys(positions).forEach(function (dept) {
    positions[dept].forEach(function (p, i) {
      appendRow(SHEET.POSITIONS, { PositionID: 'POS' + dept + i, Name: p, Department: dept, Active: true });
    });
  });
}

function seedShiftMaster_() {
  [
    ['ON', 'On Call/General', '08:00', '17:00'],
    ['M1', 'Morning 1', '07:00', '15:00'],
    ['M2', 'Morning 2', '08:00', '16:00'],
    ['M3', 'Morning 3', '09:00', '17:00'],
    ['MD1', 'Afternoon 1', '11:00', '19:00'],
    ['MD2', 'Afternoon 2', '12:00', '20:00'],
    ['MD3', 'Afternoon 3', '13:00', '21:00'],
    ['E', 'Evening', '15:00', '23:00'],
    ['E1', 'Evening 1', '16:00', '00:00'],
    ['AL', 'Annual Leave', '', ''],
    ['DC', 'Day Compensation', '', ''],
    ['EXOFF', 'Exchange Off', '', '']
  ].forEach(function (r) {
    appendRow(SHEET.SHIFTS, { Code: r[0], Name: r[1], StartTime: r[2], EndTime: r[3], Active: true });
  });
}

function seedSettings_() {
  appendRow(SHEET.SETTINGS, { Key: 'gps_radius_m', Value: CONFIG.DEFAULT_GPS_RADIUS_M });
  appendRow(SHEET.SETTINGS, { Key: 'restaurant_lat', Value: String(CONFIG.RESTAURANT_LAT) });
  appendRow(SHEET.SETTINGS, { Key: 'restaurant_lng', Value: String(CONFIG.RESTAURANT_LNG) });
  appendRow(SHEET.SETTINGS, { Key: 'late_tolerance_min', Value: CONFIG.DEFAULT_LATE_TOLERANCE_MIN });
  appendRow(SHEET.SETTINGS, { Key: 'leave_default_quota', Value: CONFIG.DEFAULT_LEAVE_QUOTA });
  appendRow(SHEET.SETTINGS, { Key: 'payslip_logo_file_id', Value: '' });
  appendRow(SHEET.SETTINGS, { Key: 'push_enabled', Value: 'false' });
  appendRow(SHEET.SETTINGS, { Key: 'push_worker_url', Value: '' });
  appendRow(SHEET.SETTINGS, { Key: 'push_shared_secret', Value: '' });
  appendRow(SHEET.SETTINGS, { Key: 'push_vapid_public_key', Value: '' });
  appendRow(SHEET.SETTINGS, { Key: 'push_reminder_advance_min', Value: CONFIG.PUSH_REMINDER_ADVANCE_MIN });
  appendRow(SHEET.SETTINGS, { Key: CONFIG.AUTO_FILL_ENABLED_KEY, Value: 'true' });
  appendRow(SHEET.SETTINGS, { Key: CONFIG.AUTO_FILL_HOUR_KEY, Value: CONFIG.AUTO_FILL_DEFAULT_HOUR });
  appendRow(SHEET.SETTINGS, { Key: CONFIG.AUTO_FILL_CODES_KEY, Value: CONFIG.AUTO_FILL_DEFAULT_CODES });
}

/** One-time migration: seed GPS coordinates to Settings if missing. */
function migrateGpsToSettings_() {
  if (!findOneByField(SHEET.SETTINGS, 'Key', 'restaurant_lat')) {
    appendRow(SHEET.SETTINGS, { Key: 'restaurant_lat', Value: String(CONFIG.RESTAURANT_LAT) });
  }
  if (!findOneByField(SHEET.SETTINGS, 'Key', 'restaurant_lng')) {
    appendRow(SHEET.SETTINGS, { Key: 'restaurant_lng', Value: String(CONFIG.RESTAURANT_LNG) });
  }
  return { ok: true };
}

function seedAdminUser_() {
  var salt = Utilities.getUuid();
  // Password awal di-random sekali jalan, bukan nilai tetap di source. Nilai
  // tetap berarti siapa pun yang punya repo ini bisa langsung login sebagai admin.
  var tempPassword = generateTempPassword_();
  appendRow(SHEET.USERS, {
    Username: 'admin', FullName: 'I Made Owner', PasswordHash: hashPassword_(tempPassword, salt),
    Salt: salt, Role: 'Administrator', Department: 'Administration', EmployeeID: '', Active: true
  });
  // Password sengaja TIDAK di-log. Setup.gs hanya bisa dijalankan sekali, jadi
  // satu-satunya cara admin tahu password awal adalah memakai Reset Password
  // dari UI, yang mengembalikan password acak ke layar admin.
  Logger.log('Admin user seeded. Password awal tidak ditampilkan di log — reset lewat Administration > Users.');
}