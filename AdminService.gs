/** ===========================================================
 *  AdminService — Users, Departments, Positions, Shifts, Settings
 *  =========================================================== */
function listUsers(token) {
  requireRole(token, ['Administrator']);
  return getAll(SHEET.USERS).map(function (u) { delete u.PasswordHash; delete u.Salt; return u; });
}

function addUser(token, data) {
  var s = requireRole(token, ['Administrator']);
  data = data || {};
  var username = requireString_(data.username, 'Username', 40).toLowerCase();
  if (!isValidUsername_(username)) throw new Error('Username hanya boleh huruf kecil, angka, titik, underscore, atau strip (3-40 karakter).');
  if (findOneByField(SHEET.USERS, 'Username', username)) throw new Error('Username sudah digunakan.');
  var fullName = requireString_(data.fullName, 'Nama Lengkap', 100);
  var role = requireEnum_(data.role, CONFIG.ROLES, 'Role');
  var password;
  if (data.password) {
    password = String(data.password);
    var policyErr = validatePasswordPolicy_(password);
    if (policyErr) throw new Error(policyErr);
  } else {
    password = generateTempPassword_();
  }
  var salt = Utilities.getUuid();
  var user = {
    Username: username,
    FullName: fullName,
    PasswordHash: hashPassword_(password, salt),
    Salt: salt,
    Role: role,
    Department: optionalString_(data.department, 60),
    EmployeeID: optionalString_(data.employeeId, 40),
    Active: true
  };
  appendRow(SHEET.USERS, user);
  logAudit_(s, 'CREATE_USER', user.Username);
  return { ok: true, username: user.Username, tempPassword: password };
}

function resetPassword(token, username) {
  var s = requireRole(token, ['Administrator']);
  var user = findOneByField(SHEET.USERS, 'Username', username);
  if (!user) throw new Error('User tidak ditemukan.');
  var salt = Utilities.getUuid();
  var tempPassword = generateTempPassword_();
  updateRowByField(SHEET.USERS, 'Username', username, { PasswordHash: hashPassword_(tempPassword, salt), Salt: salt });
  invalidateSheetCache_(SHEET.USERS);
  bumpSessionVersion_(username); // revoke all of that user's existing sessions
  logAudit_(s, 'RESET_PASSWORD', username);
  return { ok: true, tempPassword: tempPassword };
}

function listDepartments(token) { requirePermission(token, 'administration'); return cachedGetAll_(SHEET.DEPARTMENTS); }
function listPositions(token) { requirePermission(token, 'administration'); return cachedGetAll_(SHEET.POSITIONS); }

function listShifts(token) {
  requirePermission(token, 'roster');
  return cachedGetAll_(SHEET.SHIFTS).map(function (r) {
    r.StartTime = fmtTimeHHmm_(r.StartTime);
    r.EndTime = fmtTimeHHmm_(r.EndTime);
    return r;
  });
}

function addShift(token, data) {
  var s = requireRole(token, ['Administrator']);
  data = data || {};
  var code = requireString_(data.code, 'Kode Shift', 10).toUpperCase();
  var name = requireString_(data.name, 'Nama Shift', 40);
  if (!isValidTimeStr_(data.start)) throw new Error('Jam mulai harus format HH:mm.');
  if (!isValidTimeStr_(data.end)) throw new Error('Jam selesai harus format HH:mm.');
  if (findOneByField(SHEET.SHIFTS, 'Code', code)) throw new Error('Kode shift sudah digunakan.');
  appendRow(SHEET.SHIFTS, { Code: code, Name: name, StartTime: data.start, EndTime: data.end, Active: true });
  logAudit_(s, 'CREATE_SHIFT', code);
  return { ok: true };
}

function toggleShift(token, code, active) {
  var s = requireRole(token, ['Administrator']);
  updateRowByField(SHEET.SHIFTS, 'Code', code, { Active: active });
  logAudit_(s, 'TOGGLE_SHIFT', code);
  return { ok: true };
}

function getSettings(token) {
  requireRole(token, ['Administrator']);
  var out = {};
  cachedGetAll_(SHEET.SETTINGS).forEach(function (r) { out[r.Key] = r.Value; });
  return out;
}

function updateSettings(token, patch) {
  var s = requireRole(token, ['Administrator']);
  patch = patch || {};
  if (patch.gps_radius_m !== undefined) requireNumberInRange_(patch.gps_radius_m, 10, 1000, 'Radius GPS');
  if (patch.restaurant_lat !== undefined) requireNumberInRange_(patch.restaurant_lat, -90, 90, 'Latitude Kantor');
  if (patch.restaurant_lng !== undefined) requireNumberInRange_(patch.restaurant_lng, -180, 180, 'Longitude Kantor');
  if (patch.late_tolerance_min !== undefined) requireNumberInRange_(patch.late_tolerance_min, 0, 120, 'Toleransi keterlambatan');
  if (patch[CONFIG.AUTO_FILL_HOUR_KEY] !== undefined) {
    var autoHour = Number(patch[CONFIG.AUTO_FILL_HOUR_KEY]);
    if (isNaN(autoHour) || autoHour < 0 || autoHour > 23) throw new Error('Jam isi otomatis harus 0–23.');
    patch[CONFIG.AUTO_FILL_HOUR_KEY] = autoHour;
  }
  if (patch[CONFIG.AUTO_FILL_ENABLED_KEY] !== undefined) {
    patch[CONFIG.AUTO_FILL_ENABLED_KEY] = String(patch[CONFIG.AUTO_FILL_ENABLED_KEY]) === 'true';
  }
  if (patch[CONFIG.AUTO_FILL_CODES_KEY] !== undefined) {
    var codes = String(patch[CONFIG.AUTO_FILL_CODES_KEY]).split(/[,\s;]+/).filter(function (c) { return String(c).trim(); });
    if (!codes.length) throw new Error('Daftar kode isi otomatis tidak boleh kosong.');
    patch[CONFIG.AUTO_FILL_CODES_KEY] = codes.join(',');
  }
  if (patch.attendance_selfie_folder_id !== undefined) {
    var folderId = String(patch.attendance_selfie_folder_id || '').trim();
    if (folderId) {
      try { DriveApp.getFolderById(folderId); } catch (e) { throw new Error('Folder Drive selfie tidak ditemukan.'); }
    }
  }
   if (patch.payslip_logo_file_id !== undefined) {
     var logoId = String(patch.payslip_logo_file_id || '').trim();
     if (logoId) {
       try {
         var logoFile = DriveApp.getFileById(logoId);
         if (String(logoFile.getMimeType()).indexOf('image/') !== 0) throw new Error('not image');
       } catch (e) { throw new Error('File logo payslip tidak ditemukan (pastikan berupa file gambar di Drive dan berbagi ke script ini).'); }
     }
   }
   if (patch.payslip_signature_file_id !== undefined) {
     var sigId = String(patch.payslip_signature_file_id || '').trim();
     if (sigId) {
       try {
         var sigFile = DriveApp.getFileById(sigId);
         if (String(sigFile.getMimeType()).indexOf('image/') !== 0) throw new Error('not image');
       } catch (e) { throw new Error('File tanda tangan tidak ditemukan (pastikan berupa file gambar PNG/JPG di Drive dan berbagi ke script ini).'); }
     }
   }
   ['payslip_font_regular_file_id','payslip_font_medium_file_id','payslip_font_semibold_file_id','payslip_font_bold_file_id'].forEach(function (fk) {
     if (patch[fk] !== undefined) {
       var fid = String(patch[fk] || '').trim();
       if (fid) {
         try {
           var ff = DriveApp.getFileById(fid);
           if (!String(ff.getName()).match(/\.(ttf|woff2?)$/i)) throw new Error('not font');
         } catch (e) { throw new Error('File font ' + fk + ' tidak ditemukan di Drive.'); }
       }
     }
   });
  if (patch['payroll_components'] !== undefined) {
    var pc = null;
    try { pc = JSON.parse(String(patch['payroll_components'])); } catch (e) { throw new Error('payroll_components harus berupa JSON valid.'); }
    if (!Array.isArray(pc) || !pc.length) throw new Error('Daftar komponen payroll tidak boleh kosong.');
    var compOk = pc.every(function (c) {
      return c && (c.type === 'income' || c.type === 'deduct') && String(c.label || '').trim() && String(c.key || '').trim();
    });
    if (!compOk) throw new Error('Setiap komponen harus punya type (income/deduct), label, dan key.');
    patch['payroll_components'] = JSON.stringify(pc);
  }
  Object.keys(patch).forEach(function (key) {
    var existing = findOneByField(SHEET.SETTINGS, 'Key', key);
    if (existing) updateRowByField(SHEET.SETTINGS, 'Key', key, { Value: patch[key] });
    else appendRow(SHEET.SETTINGS, { Key: key, Value: patch[key] });
  });
  invalidateSheetCache_(SHEET.SETTINGS);
  var autoKeys = [CONFIG.AUTO_FILL_ENABLED_KEY, CONFIG.AUTO_FILL_HOUR_KEY, CONFIG.AUTO_FILL_CODES_KEY];
  if (autoKeys.some(function (k) { return patch[k] !== undefined; })) syncAutoFillTrigger_();
  logAudit_(s, 'UPDATE_SETTINGS', Object.keys(patch).join(','));
  return { ok: true };
}

/** Admin action: run selfie cleanup immediately; returns how many files were deleted. */
function cleanupSelfies(token) {
  var s = requireRole(token, ['Administrator']);
  var deleted = cleanupAttendanceSelfies_();
  saveSetting_(SELFIE_CLEANUP_KEY, periodStr_(new Date()));
  logAudit_(s, 'CLEANUP_SELFIES', deleted + ' file');
  return { ok: true, deleted: deleted };
}