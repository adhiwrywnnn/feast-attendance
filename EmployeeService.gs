/** ===========================================================
 *  EmployeeService — Employee Directory
 *  =========================================================== */
function listEmployees(token) {
  requirePermission(token, 'employees');
  return cachedGetAll_(SHEET.EMPLOYEES);
}

function getEmployee(token, employeeId) {
  var s = requirePermission(token, 'employees');
  var row = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', employeeId);
  if (!row) throw new Error('Karyawan tidak ditemukan.');
  return row;
}

/** CSPRNG employee number: 'FU-' + 4 digits from getUuid() entropy. */
function genEmployeeNumber_() {
  var hex = String(Utilities.getUuid()).replace(/-/g, '');
  return 'FU-' + (1000 + (parseInt(hex.slice(0, 8), 16) % 9000));
}

function addEmployee(token, data) {
  var s = requireRole(token, ['Administrator']);
  data = data || {};
  var fullName = requireString_(data.fullName, 'Nama Lengkap', 100);
  var department = requireString_(data.department, 'Departemen', 60);
  var position = requireString_(data.position, 'Posisi', 60);
  var phone = optionalString_(data.phone, 20);
  var email = optionalString_(data.email, 100);
  if (!isValidEmail_(email)) throw new Error('Format email tidak valid.');
  var emp = {
    EmployeeID: genId('EMP'),
    EmployeeNumber: genEmployeeNumber_(),
    FullName: fullName,
    Nickname: fullName.split(' ')[0],
    Department: department,
    Position: position,
    HireDate: fmtDateOnly(new Date()),
    Phone: phone,
    Email: email,
    Active: true
  };
  appendRow(SHEET.EMPLOYEES, emp);
  logAudit_(s, 'CREATE_EMPLOYEE', emp.EmployeeID);
  return emp;
}

function updateEmployee(token, employeeId, patch) {
  var s = requireRole(token, ['Administrator']);
  requireString_(employeeId, 'EmployeeID', 40);
  patch = patch || {};
  var email = optionalString_(patch.email, 100);
  if (!isValidEmail_(email)) throw new Error('Format email tidak valid.');
  var ok = updateRowByField(SHEET.EMPLOYEES, 'EmployeeID', employeeId, {
    FullName: requireString_(patch.fullName, 'Nama Lengkap', 100),
    Department: requireString_(patch.department, 'Departemen', 60),
    Position: requireString_(patch.position, 'Posisi', 60),
    Phone: optionalString_(patch.phone, 20),
    Email: email
  });
  if (!ok) throw new Error('Karyawan tidak ditemukan.');
  logAudit_(s, 'UPDATE_EMPLOYEE', employeeId);
  return { ok: true };
}

function deactivateEmployee(token, employeeId) {
  var s = requireRole(token, ['Administrator']);
  employeeId = requireString_(employeeId, 'EmployeeID', 40);
  withScriptLock_(function () {
    if (!findOneByField(SHEET.EMPLOYEES, 'EmployeeID', employeeId)) throw new Error('Karyawan tidak ditemukan.');
    var sh = sheet_(SHEET.USERS);
    var activeCol = headers_(sh).indexOf('Active') + 1;
    if (!activeCol) throw new Error('Kolom status akun tidak ditemukan.');
    var users = readAuthUsers_(2, Math.max(0, sh.getLastRow() - 1));
    var linked = [];
    users.forEach(function (user, index) {
      if (String(user.EmployeeID || '') === employeeId) {
        var username = String(user.Username || '').trim().toLowerCase();
        if (!username) throw new Error('Username akun karyawan tidak valid.');
        linked.push({ row: index + 2, username: username });
      }
    });
    // Revoke first; partial failures must not leave existing sessions usable.
    linked.forEach(function (user) { bumpSessionVersion_(user.username); });
    try {
      linked.forEach(function (user) { sh.getRange(user.row, activeCol).setValue(false); });
      if (!updateRowByField(SHEET.EMPLOYEES, 'EmployeeID', employeeId, { Active: false })) {
        throw new Error('Karyawan tidak ditemukan.');
      }
      SpreadsheetApp.flush();
    } finally {
      invalidateSheetCache_(SHEET.USERS);
    }
  });
  logAudit_(s, 'DEACTIVATE_EMPLOYEE', employeeId);
  return { ok: true };
}

/** Today's roster shift-code lookup, used by directory "Status Hari Ini" column */
function getTodayStatusForEmployee(token, employeeId) {
  requirePermission(token, 'employees');
  return getShiftCodeForDate_(employeeId, new Date());
}

function slugifyUsername_(fullName, employeeId) {
  var base = String(fullName || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '');
  var candidate = base || employeeId.toLowerCase();
  var username = candidate, i = 0;
  while (findOneByField(SHEET.USERS, 'Username', username)) { i++; username = candidate + i; }
  return username;
}

/**
 * Bulk-onboard real staff data (e.g. parsed from the employee_import_template.xlsx).
 * rows: [{ fullName, department, position, hireDate, phone, email, createLogin, role }]
 * Returns one result per row: { fullName, employeeId, username, tempPassword } —
 * username/tempPassword are blank when createLogin is falsy.
 */
function bulkImportEmployees(token, rows) {
  var s = requireRole(token, ['Administrator']);
  var results = [];
  (rows || []).forEach(function (r) {
    var fullName = optionalString_(r.fullName, 100);
    if (!fullName) return; // skip invalid row, bulk import tolerates partial data
    var email = optionalString_(r.email, 100);
    if (!isValidEmail_(email)) return; // skip row with bad email rather than aborting the batch
    var employeeId = genId('EMP');
    appendRow(SHEET.EMPLOYEES, {
      EmployeeID: employeeId,
      EmployeeNumber: genEmployeeNumber_(),
      FullName: fullName,
      Nickname: fullName.split(' ')[0],
      Department: optionalString_(r.department, 60),
      Position: optionalString_(r.position, 60),
      HireDate: isValidDateStr_(r.hireDate) ? (r.hireDate || fmtDateOnly(new Date())) : fmtDateOnly(new Date()),
      Phone: optionalString_(r.phone, 20),
      Email: email,
      Active: true
    });
    var result = { fullName: fullName, employeeId: employeeId, username: '', tempPassword: '' };
    if (r.createLogin && CONFIG.ROLES.indexOf(r.role) !== -1) {
      var salt = Utilities.getUuid();
      var tempPassword = generateTempPassword_();
      var username = slugifyUsername_(fullName, employeeId);
      appendRow(SHEET.USERS, {
        Username: username, FullName: fullName, PasswordHash: hashPassword_(tempPassword, salt), Salt: salt,
        Role: r.role, Department: optionalString_(r.department, 60), EmployeeID: employeeId, Active: true
      });
      result.username = username; result.tempPassword = tempPassword;
    }
    results.push(result);
  });
  logAudit_(s, 'BULK_IMPORT_EMPLOYEES', results.length + ' rows');
  return results;
}
