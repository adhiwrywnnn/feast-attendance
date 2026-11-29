/** ===========================================================
 *  RequestService — Leave / Overtime / Correction + Approval
 *  =========================================================== */
function listRequests(token) {
  var s = requirePermission(token, 'requests');
  perfStampAuth_();
  var rows = cachedGetAll_(SHEET.REQUESTS);
  perfStampSheets_();
  if (s.role === 'Employee') rows = rows.filter(function (r) { return r.EmployeeID === s.employeeId; });
  perfStampSheets_();
  var _out = rows.map(normalizeRequestRow_).sort(function (a, b) { return new Date(b.DateSubmitted) - new Date(a.DateSubmitted); });
  perfStampCompute_();
  return _out;
}

/** Normalize date/time fields read from the sheet (stored as ISO strings via rowsToObjects_)
 *  back to friendly formats before sending to the frontend or writing to Attendance.
 *  DateStart/DateEnd -> "yyyy-MM-dd", TimeStart/TimeEnd -> "HH:mm" (both JS-parseable and
 *  spreadsheet-friendly). DateSubmitted/ApprovedAt stay ISO so the frontend's fmtDate/
 *  fmtDateTime can parse them. */
function normalizeRequestRow_(r) {
  var out = {};
  Object.keys(r).forEach(function (k) { out[k] = r[k]; });
  if (out.DateStart) out.DateStart = fmtDateOnly(out.DateStart);
  if (out.DateEnd) out.DateEnd = fmtDateOnly(out.DateEnd);
  if (out.TimeStart) out.TimeStart = fmtTimeHHmm_(out.TimeStart);
  if (out.TimeEnd) out.TimeEnd = fmtTimeHHmm_(out.TimeEnd);
  return out;
}

function createRequest(token, payload) {
  var s = requireSession(token);
  if (!s.employeeId) throw new Error('Akun Anda belum tertaut ke data karyawan. Hubungi administrator.');
  payload = payload || {};
  var type = requireEnum_(payload.type, ['Leave', 'Overtime', 'Correction', 'PH', 'ChangeShift', 'SickLeave', 'ShiftSwap', 'EarlyLeave'], 'Jenis request');
  var reason = requireString_(payload.reason, 'Alasan', 500);
  if (!isValidDateStr_(payload.dateStart)) throw new Error('Tanggal mulai tidak valid.');
  if (!isValidDateStr_(payload.dateEnd)) throw new Error('Tanggal selesai tidak valid.');
  var timeStart = '', timeEnd = '', shiftCode = '', shiftCode2 = '', attachment = '', colleagueId = '', colleagueName = '';
  if (type === 'Correction') {
    var hasCheckInCorrection = String(payload.timeStart || '').trim() !== '';
    var hasCheckOutCorrection = String(payload.timeEnd || '').trim() !== '';
    if (hasCheckInCorrection === hasCheckOutCorrection) {
      throw new Error('Pilih tepat satu: koreksi jam masuk atau jam pulang.');
    }
    if (hasCheckInCorrection) timeStart = requireTime_(payload.timeStart, 'Jam masuk yang benar');
    if (hasCheckOutCorrection) timeEnd = requireTime_(payload.timeEnd, 'Jam pulang yang benar');
  } else if (type === 'Overtime' || type === 'EarlyLeave') {
    timeStart = requireTime_(payload.timeStart, type === 'EarlyLeave' ? 'Jam pulang seharusnya' : 'Jam mulai');
    timeEnd = requireTime_(payload.timeEnd, type === 'EarlyLeave' ? 'Jam pulang yang diminta' : 'Jam selesai');
  }
  if (type === 'Overtime' && timeStart === timeEnd) {
    throw new Error('Durasi overtime tidak boleh 0 menit.');
  }
  if (type === 'EarlyLeave') {
    if (timeEnd >= timeStart) throw new Error('Jam pulang yang diminta harus sebelum jam pulang seharusnya.');
    var elDate = fmtDateOnly(payload.dateStart);
    var elRec = readRowsByField_(SHEET.ATTENDANCE, 'EmployeeID', s.employeeId).filter(function (r) {
      return fmtDateOnly(r.Date) === elDate;
    })[0];
    if (!elRec) throw new Error('Tidak ada catatan absensi di tanggal ' + elDate + '.');
    if (!elRec.CheckInTime) throw new Error('Anda belum clock-in di tanggal tersebut, tidak bisa mengajukan pulang awal.');
    if (elRec.CheckOutTime) throw new Error('Anda sudah clock-out di tanggal tersebut.');
    if (elRec.Status === 'On Call' || elRec.Status === 'Libur') throw new Error('Tidak bisa mengajukan pulang awal di hari libur/off.');
  }
  if (type === 'ChangeShift') {
    if (!isValidDateStr_(payload.dateStart)) throw new Error('Tanggal tidak valid.');
    shiftCode = requireString_(payload.shiftCode, 'Shift Awal', 10).toUpperCase();
    shiftCode2 = requireString_(payload.shiftCode2, 'Shift Tujuan', 10).toUpperCase();
    if (shiftCode === shiftCode2) throw new Error('Shift awal dan shift tujuan tidak boleh sama.');
    if (!isValidShiftTarget_(shiftCode)) throw new Error('Shift ' + shiftCode + ' tidak valid.');
    if (!isValidShiftTarget_(shiftCode2)) throw new Error('Shift ' + shiftCode2 + ' tidak valid.');
  }
  if (type === 'ShiftSwap') {
    if (!isValidDateStr_(payload.dateStart)) throw new Error('Tanggal tukar tidak valid.');
    var swapDate = fmtDateOnly(payload.dateStart);
    colleagueId = requireString_(payload.colleague, 'Rekan', 40);
    if (String(colleagueId).toUpperCase() === String(s.employeeId).toUpperCase()) {
      throw new Error('Rekan tidak boleh diri sendiri.');
    }
    var colEmp = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', colleagueId);
    if (!colEmp || !colEmp.Active) throw new Error('Karyawan rekan tidak ditemukan.');
    colleagueName = colEmp.FullName;
    var myShift = getShiftCodeForDate_(s.employeeId, new Date(payload.dateStart));
    var colShift = getShiftCodeForDate_(colleagueId, new Date(payload.dateStart));
    if (!myShift) throw new Error('Anda belum punya shift di tanggal ' + swapDate + '.');
    if (!colShift) throw new Error(colleagueName + ' belum punya shift di tanggal ' + swapDate + '.');
    if (String(myShift).toUpperCase() === String(colShift).toUpperCase()) {
      throw new Error('Shift sudah sama, tidak perlu tukar.');
    }
    shiftCode = String(colShift).toUpperCase();
    shiftCode2 = String(myShift).toUpperCase();
  }
  if (type === 'SickLeave') {
    attachment = String(payload.attachment || '').trim();
    if (!attachment) throw new Error('Surat dokter wajib diupload.');
    if (attachment.length > 3100000) throw new Error('Ukuran surat dokter terlalu besar (maks 2MB file).');
    var parsedAtt = parseDataUri_(attachment);
    if (!parsedAtt) throw new Error('Format file tidak valid (hanya gambar atau PDF).');
    var attMime = String(parsedAtt.mime).toLowerCase();
    var attBytes = Utilities.base64Decode(parsedAtt.base64);
    if (/^image\//.test(attMime)) {
      assertImageDataUri_(attachment, 'Surat dokter'); // MIME whitelist + magic bytes
    } else if (attMime === 'application/pdf') {
      if (attBytes.length < 8 || !(attBytes[0] === 0x25 && attBytes[1] === 0x50 && attBytes[2] === 0x44 && attBytes[3] === 0x46)) {
        throw new Error('File bukan PDF valid.');
      }
    } else {
      throw new Error('Format file tidak valid (hanya gambar atau PDF).');
    }
    var folder = getDriveFolder_(CONFIG.DRIVE_SICKLEAVE_FOLDER_KEY, 'Feast Sick Leave');
    attachment = saveBase64ToDrive_(attachment, folder, 'sickleave_' + genId('F'));
  }
  var req = {
    RequestID: genId('REQ'),
    EmployeeID: s.employeeId,
    Type: type,
    DateSubmitted: nowIso(),
    DateStart: optionalString_(payload.dateStart, 20),
    DateEnd: optionalString_(payload.dateEnd, 20) || optionalString_(payload.dateStart, 20),
    TimeStart: timeStart,
    TimeEnd: timeEnd,
    ShiftCode: shiftCode,
    ShiftCode2: shiftCode2,
    ColleagueID: colleagueId,
    ColleagueName: colleagueName,
    Attachment: attachment,
    Reason: reason,
    Status: 'Pending',
    ApprovedBy: '', ApprovedAt: '', Notes: '', RejectionReason: ''
  };
  if (type === 'Leave') {
    var days = leaveDaysBetween_(req.DateStart, req.DateEnd);
    if (days < 1) throw new Error('Rentang tanggal cuti tidak valid.');
    var bal = balanceObject_(s.employeeId, s.fullName, s.department, currentYear_());
    if (bal.remaining < days) {
      throw new Error('Saldo cuti tidak cukup (sisa ' + bal.remaining + ' hari, diajukan ' + days + ' hari).');
    }
  }
  var dup = findDuplicatePendingRequest_(req, s);
  if (dup) {
    logAudit_(s, 'SUBMIT_' + type.toUpperCase() + '_DUPLICATE', req.RequestID);
    return dup;
  }
  if (type === 'ShiftSwap') {
    var pendingSwap = cachedGetAll_(SHEET.REQUESTS).filter(function (r) {
      return r.Type === 'ShiftSwap' && r.Status === 'Pending'
        && fmtDateOnly(r.DateStart) === fmtDateOnly(req.DateStart)
        && (String(r.EmployeeID) === String(s.employeeId) || String(r.EmployeeID) === String(colleagueId)
            || String(r.ColleagueID) === String(s.employeeId) || String(r.ColleagueID) === String(colleagueId));
    });
    if (pendingSwap.length) {
      throw new Error('Sudah ada pengajuan tukar shift yang menunggu untuk tanggal ' + fmtDateOnly(req.DateStart) + '.');
    }
  }
  ensureHeaders_(SHEET.REQUESTS, SHEET_HEADERS.Requests);
  appendRow(SHEET.REQUESTS, req);
  logAudit_(s, 'SUBMIT_' + type.toUpperCase(), req.RequestID);
  try {
    notifyManagers_(
      'Pengajuan Baru',
      'Ada pengajuan ' + requestTypeLabel_(req.Type) + ' baru yang menunggu persetujuan.',
      'requests',
      { tag: 'req-new-' + req.RequestID }
    );
  } catch (pushErr) {
    // A push failure must not make an already-saved request look unsuccessful.
  }
  return req;
}

/** Return a recently-submitted Pending request matching the new submission
 *  (same employee/type/dates/times) within the last 5 minutes, so a double-click,
 *  slow-network retry, or Worker retry-after-5xx can never create duplicate rows. */
function findDuplicatePendingRequest_(req, s) {
  var now = new Date().getTime();
  var myStart = fmtDateOnly(req.DateStart), myEnd = fmtDateOnly(req.DateEnd);
  var myTimeStart = fmtTimeHHmm_(req.TimeStart), myTimeEnd = fmtTimeHHmm_(req.TimeEnd);
  return cachedGetAll_(SHEET.REQUESTS).filter(function (r) {
    if (r.Status !== 'Pending') return false;
    if (String(r.EmployeeID) !== String(s.employeeId)) return false;
    if (String(r.Type) !== String(req.Type)) return false;
    if (fmtDateOnly(r.DateStart) !== myStart) return false;
    if (fmtDateOnly(r.DateEnd) !== myEnd) return false;
    if (fmtTimeHHmm_(r.TimeStart) !== myTimeStart) return false;
    if (fmtTimeHHmm_(r.TimeEnd) !== myTimeEnd) return false;
    if (String(r.ShiftCode || '') !== String(req.ShiftCode || '')) return false;
    if (String(r.ShiftCode2 || '') !== String(req.ShiftCode2 || '')) return false;
    if (String(r.ColleagueID || '') !== String(req.ColleagueID || '')) return false;
    var t = new Date(r.DateSubmitted).getTime();
    return !isNaN(t) && (now - t) < 300000;
  })[0] || null;
}

function requireTime_(value, field) {
  var v = String(value || '').trim();
  if (!v || !isValidTimeStr_(v)) throw new Error(field + ' tidak valid (format HH:MM).');
  return v;
}

function pendingApprovals(token) {
  requireRole(token, ['Administrator', 'Manager']);
  perfStampAuth_();
  var rows = cachedGetAll_(SHEET.REQUESTS).filter(function (r) { return r.Status === 'Pending'; });
  perfStampSheets_();
  var _out = rows.map(normalizeRequestRow_);
  perfStampCompute_();
  return _out;
}

function approveRequest(token, requestId) {
  var s = requireRole(token, ['Administrator', 'Manager']);
  return withScriptLock_(function() {
    ensureHeaders_(SHEET.REQUESTS, SHEET_HEADERS.Requests);
    var req = findOneByField(SHEET.REQUESTS, 'RequestID', requestId);
    if (!req) throw new Error('Pengajuan tidak ditemukan.');
    // Idempotent: already approved or rejected — do not re-apply effects.
    if (req.Status === 'Approved') return { ok: true };
    if (req.Status === 'Rejected') throw new Error('Pengajuan sudah ditolak.');
    var owner = findOneByField(SHEET.USERS, 'EmployeeID', req.EmployeeID);
    if (owner && String(owner.Username).toLowerCase() === String(s.username).toLowerCase()) {
      throw new Error('Anda tidak dapat menyetujui pengajuan Anda sendiri.');
    }
    // Mark as Processing before applying side effects.
    updateRowByField(SHEET.REQUESTS, 'RequestID', requestId, {
      Status: 'Approved', ApprovedBy: s.fullName, ApprovedAt: nowIso(),
      EffectStatus: 'Processing'
    });
    try {
      if (req.Type === 'Correction') applyCorrection_(s, req);
      if (req.Type === 'Leave') applyLeaveDeduction_(s, req);
      if (req.Type === 'ChangeShift') applyShiftChange_(s, req);
      if (req.Type === 'EarlyLeave') applyEarlyLeave_(s, req);
      if (req.Type === 'SickLeave') applySickLeave_(s, req);
      if (req.Type === 'ShiftSwap') {
        applyShiftSwap_(s, req);
        notifyEmployees_([req.EmployeeID, req.ColleagueID].filter(Boolean), 'Tukar Shift Disetujui',
          'Tukar shift ' + fmtDateOnly(req.DateStart) + ' antara Anda dan ' + (req.ColleagueName || 'rekan') + ' disetujui.', 'requests', { tag: 'req-' + req.RequestID });
      } else {
        notifyEmployees_([req.EmployeeID], 'Request Disetujui', 'Pengajuan ' + requestTypeLabel_(req.Type) + ' Anda disetujui.', 'requests', { tag: 'req-' + req.RequestID });
      }
      // All effects succeeded.
      updateRowByField(SHEET.REQUESTS, 'RequestID', requestId, {
        EffectStatus: 'Applied', EffectAppliedAt: nowIso()
      });
    } catch (effectErr) {
      // Mark effect as failed so admin can retry; do not silently swallow.
      updateRowByField(SHEET.REQUESTS, 'RequestID', requestId, {
        EffectStatus: 'Failed',
        Notes: (req.Notes || '') + '\n[Effect] ' + (effectErr.message || String(effectErr))
      });
      throw effectErr;
    }
    logAudit_(s, 'APPROVE_REQUEST', requestId);
    return { ok: true };
  });
}

/** Deduct the calendar days of an approved Leave request from the employee's
 *  annual balance. Uses composite EmployeeID+Year match to avoid updating
 *  the wrong year's row when multiple years exist. Days already counted via a
 *  roster AL cell (applyRosterLeaveDeductions_) are skipped so a request never
 *  deducts twice for the same date. */
function applyLeaveDeduction_(s, req) {
  var totalDays = leaveDaysBetween_(req.DateStart, req.DateEnd);
  if (totalDays < 1) return;

  var start = new Date(String(req.DateStart) + 'T00:00:00');
  var end = new Date(String(req.DateEnd) + 'T00:00:00');
  var empId = String(req.EmployeeID || '');
  var toDeduct = 0;
  for (var d = new Date(start); d.getTime() <= end.getTime(); d.setDate(d.getDate() + 1)) {
    var ds = fmtDateOnly(d);
    if (rosterAlCoversDate_(empId, ds)) continue;
    toDeduct++;
  }
  if (toDeduct < 1) return;

  var sh = sheet_(SHEET.LEAVE_BALANCE);
  var head = headers_(sh);
  var empIdx = head.indexOf('EmployeeID');
  var yearIdx = head.indexOf('Year');
  var usedIdx = head.indexOf('Used');
  if (empIdx === -1 || yearIdx === -1 || usedIdx === -1) return;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  var vals = sh.getRange(2, 1, lastRow - 1, head.length).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][empIdx]) === empId && String(vals[i][yearIdx]) === String(currentYear_())) {
      var rowNum = i + 2;
      var currentUsed = Number(vals[i][usedIdx] || 0);
      sh.getRange(rowNum, usedIdx + 1).setValue(currentUsed + toDeduct);
      invalidateSheetCache_(SHEET.LEAVE_BALANCE);
      logAudit_(s, 'APPLY_LEAVE', req.RequestID + ' -' + toDeduct + ' hari (dari ' + totalDays + ')');
      return;
    }
  }
}

/** A ChangeShift target code is valid if it is an active ShiftMaster row OR an OFF code. */
function isValidShiftTarget_(code) {
  var c = String(code || '').toUpperCase();
  if (OFF_SHIFT_CODES.indexOf(c) !== -1) return true;
  var shift = cachedGetAll_(SHEET.SHIFTS).filter(function (r) { return r.Code === c; })[0];
  return !!shift && !!shift.Active;
}

/** Preview for the Swap-with-Colleague form: current shifts of requester and colleague on a date. */
function previewShiftSwap(token, dateStr, colleagueId) {
  var s = requireSession(token);
  if (!s.employeeId) throw new Error('Akun Anda belum tertaut ke data karyawan. Hubungi administrator.');
  if (!isValidDateStr_(dateStr)) throw new Error('Tanggal tidak valid.');
  var colEmp = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', colleagueId);
  if (!colEmp || !colEmp.Active) throw new Error('Karyawan rekan tidak ditemukan.');
  return {
    requesterId: s.employeeId,
    requesterName: s.fullName,
    requesterShift: String(getShiftCodeForDate_(s.employeeId, new Date(dateStr)) || ''),
    colleagueId: colEmp.EmployeeID,
    colleagueName: colEmp.FullName,
    colleagueShift: String(getShiftCodeForDate_(colEmp.EmployeeID, new Date(dateStr)) || '')
  };
}

/** Apply an approved Swap-with-Colleague request: exchange both roster cells on the swap date. */
function applyShiftSwap_(s, req) {
  var date = new Date(req.DateStart);
  var col = ensureDateColumns_([date])[fmtDateOnly(date)];
  if (!col) throw new Error('Kolom tanggal roster tidak ditemukan.');
  var empA = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', req.EmployeeID);
  if (!empA) throw new Error('Karyawan tidak ditemukan.');
  var empB = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', req.ColleagueID);
  if (!empB) throw new Error('Karyawan rekan tidak ditemukan.');
  var sh = sheet_(SHEET.ROSTER);
  sh.getRange(ensureEmployeeRow_(req.EmployeeID, empA.FullName), col).setValue(String(req.ShiftCode || '').toUpperCase());
  sh.getRange(ensureEmployeeRow_(req.ColleagueID, empB.FullName), col).setValue(String(req.ShiftCode2 || '').toUpperCase());
  invalidateRosterGridCache_();
  logAudit_(s, 'APPLY_SHIFT_SWAP', req.RequestID + ' @ ' + fmtDateOnly(date) + ' ' + req.EmployeeID + ':' + req.ShiftCode + ' <-> ' + req.ColleagueID + ':' + req.ShiftCode2);
}

/** Apply an approved ChangeShift request onto the Roster grid: set Shift Tujuan (ShiftCode2) on DateStart. */
function applyShiftChange_(s, req) {
  var emp = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', req.EmployeeID);
  if (!emp) throw new Error('Karyawan tidak ditemukan.');
  var code = String(req.ShiftCode2 || '').toUpperCase();
  if (!code) throw new Error('Shift tujuan tidak ditemukan.');
  var d = new Date(req.DateStart);
  var col = ensureDateColumns_([d])[fmtDateOnly(d)];
  var rowNum = ensureEmployeeRow_(req.EmployeeID, emp.FullName);
  sheet_(SHEET.ROSTER).getRange(rowNum, col).setValue(code);
  invalidateRosterGridCache_();
  logAudit_(s, 'APPLY_SHIFT_CHANGE', req.RequestID + ' @ ' + fmtDateOnly(d) + ' ' + req.ShiftCode + ' -> ' + code);
}

/** Apply an approved EarlyLeave request: set CheckOutTime to jam yang diminta,
 *  hitung EarlyMin = jam pulang seharusnya (TimeStart) - jam pulang diminta (TimeEnd),
 *  dan paksa Status = 'Early Leave' (bukan On Time). LateMin tetap dihitung dari CheckIn. */
function applyEarlyLeave_(s, req) {
  var date = fmtDateOnly(req.DateStart);
  var scheduled = fmtTimeHHmm_(req.TimeStart);
  var requested = fmtTimeHHmm_(req.TimeEnd);
  if (!scheduled || !requested) throw new Error('Jam pulang tidak valid.');
  var rec = readRowsByField_(SHEET.ATTENDANCE, 'EmployeeID', req.EmployeeID).filter(function (r) {
    return fmtDateOnly(r.Date) === date;
  })[0];
  if (!rec) throw new Error('Catatan absensi tidak ditemukan untuk tanggal ' + date + '.');
  var shift = rec.ShiftCode ? findOneByField(SHEET.SHIFTS, 'Code', rec.ShiftCode) : null;
  var m = attendanceMetrics_(shift, rec.CheckInTime || '', requested);
  var stMin = minutesOf_(scheduled);
  var rqMin = minutesOf_(requested);
  var reqEarly = 0;
  if (stMin !== null && rqMin !== null) {
    reqEarly = stMin - rqMin;
    if (reqEarly < 0) reqEarly += 1440;
    if (reqEarly < 0 || reqEarly > 720) reqEarly = 0;
  }
  var earlyMin = reqEarly > 0 ? reqEarly : m.earlyMin;
  if (earlyMin < 0) earlyMin = 0;
  var lateMin = m.lateMin || 0;
  var status = earlyMin > 0 ? 'Early Leave' : m.status;
  if (earlyMin > 0 && status !== 'Early Leave') status = 'Early Leave';
  var sh = sheet_(SHEET.ATTENDANCE);
  var head = headers_(sh);
  var patch = { CheckOutTime: requested, CheckOutGps: 'Valid', Status: status, LateMin: lateMin, EarlyMin: earlyMin };
  head.forEach(function (h, c) {
    if (patch[h] !== undefined) {
      if (h === 'CheckOutTime') writeTextSafe_(sh, rec._row, c + 1, patch[h]);
      else sh.getRange(rec._row, c + 1).setValue(patch[h]);
    }
  });
  invalidateSheetCache_(SHEET.ATTENDANCE);
  logAudit_(s, 'APPLY_EARLY_LEAVE', req.RequestID + ' @ ' + date + ' ' + scheduled + ' -> ' + requested + ' (' + earlyMin + 'm)');
}

/** Apply an approved SickLeave request: set roster to DC for each date in the range
 *  and immediately write the Attendance placeholder rows (idempotent; never overwrites
 *  a real clock-in). Called inside approveRequest's script lock, so it uses the
 *  lock-free fillDesignatedDateCore_. */
function applySickLeave_(s, req) {
  var emp = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', req.EmployeeID);
  if (!emp) throw new Error('Karyawan tidak ditemukan.');
  var start = new Date(String(req.DateStart) + 'T00:00:00');
  var end = new Date(String(req.DateEnd) + 'T00:00:00');
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || end < start) return;
  var dates = [];
  for (var d = new Date(start); d.getTime() <= end.getTime(); d.setDate(d.getDate() + 1)) {
    dates.push(new Date(d));
  }
  var colMap = ensureDateColumns_(dates);
  var rowNum = ensureEmployeeRow_(req.EmployeeID, emp.FullName);
  var sh = sheet_(SHEET.ROSTER);
  var count = 0;
  dates.forEach(function (dt) {
    var key = fmtDateOnly(dt);
    var col = colMap[key];
    if (col) { sh.getRange(rowNum, col).setValue('DC'); count++; }
  });
  invalidateRosterGridCache_();
  var attCreated = 0;
  dates.forEach(function (dt) {
    try { attCreated += fillDesignatedDateCore_(fmtDateOnly(dt)).created || 0; } catch (e) {}
  });
  logAudit_(s, 'APPLY_SICK_LEAVE', req.RequestID + ' @ ' + fmtDateOnly(start) + ' - ' + fmtDateOnly(end) + ' (roster ' + count + ' hari, attendance ' + attCreated + ' baris)');
}

/** Apply an approved Correction request onto the Attendance sheet.
 *  TimeStart corrects clock-in; TimeEnd corrects clock-out. Either side may be empty. */
function applyCorrection_(s, req) {
  var date = fmtDateOnly(req.DateStart);
  var tStart = fmtTimeHHmm_(req.TimeStart);
  var tEnd = fmtTimeHHmm_(req.TimeEnd);
  if (!tStart && !tEnd) throw new Error('Jam koreksi tidak valid.');
  var rec = readRowsByField_(SHEET.ATTENDANCE, 'EmployeeID', req.EmployeeID).filter(function (r) {
    return fmtDateOnly(r.Date) === date;
  })[0];

  if (rec) {
    var shift = rec.ShiftCode ? findOneByField(SHEET.SHIFTS, 'Code', rec.ShiftCode) : null;
    var patch = { Status: rec.Status };
    if (tStart) { patch.CheckInTime = tStart; patch.CheckInGps = 'Valid'; }
    if (tEnd) { patch.CheckOutTime = tEnd; patch.CheckOutGps = 'Valid'; }
    var m = attendanceMetrics_(shift, patch.CheckInTime || rec.CheckInTime || '', patch.CheckOutTime || rec.CheckOutTime || '');
    patch.Status = m.status; patch.LateMin = m.lateMin; patch.EarlyMin = m.earlyMin;
    var sh = sheet_(SHEET.ATTENDANCE);
    var head = headers_(sh);
    head.forEach(function (h, c) {
      if (patch[h] !== undefined) {
        if (h === 'CheckInTime' || h === 'CheckOutTime') {
          writeTextSafe_(sh, rec._row, c + 1, patch[h]);
        } else {
          sh.getRange(rec._row, c + 1).setValue(patch[h]);
        }
      }
    });
  } else {
    var shiftCode = getShiftCodeForDate_(req.EmployeeID, new Date(date)) || '';
    var shift = shiftCode ? findOneByField(SHEET.SHIFTS, 'Code', shiftCode) : null;
    var m = attendanceMetrics_(shift, tStart, tEnd);
    var rec2 = appendRow(SHEET.ATTENDANCE, {
      AttendanceID: genId('ATT'),
      EmployeeID: req.EmployeeID,
      Date: date,
      ShiftCode: shiftCode,
      CheckInTime: tStart,
      CheckInLat: '', CheckInLng: '', CheckInGps: tStart ? 'Valid' : '',
      CheckOutTime: tEnd,
      CheckOutLat: '', CheckOutLng: '', CheckOutGps: tEnd ? 'Valid' : '',
      Status: m.status,
      LateMin: m.lateMin,
      EarlyMin: m.earlyMin
    });
    var sh2 = sheet_(SHEET.ATTENDANCE);
    var head2 = headers_(sh2);
    var newRow = sh2.getLastRow();
    var ciIdx = head2.indexOf('CheckInTime'), coIdx = head2.indexOf('CheckOutTime');
    if (tStart && ciIdx !== -1) writeTextSafe_(sh2, newRow, ciIdx + 1, tStart);
    if (tEnd && coIdx !== -1) writeTextSafe_(sh2, newRow, coIdx + 1, tEnd);
  }
  logAudit_(s, 'APPLY_CORRECTION', req.RequestID + ' @ ' + date);
}

function backfillAttendanceFromRequests(token, opts) {
  var s = requireRole(token, ['Administrator']);
  opts = opts || {};
  var dryRun = !!opts.dryRun;
  var force = !!opts.force;
  var limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 100);
  var fromDate = opts.fromDate ? fmtDateOnly(opts.fromDate) : '';
  var toDate = opts.toDate ? fmtDateOnly(opts.toDate) : fmtDateOnly(new Date());
  var types = (opts.types && Array.isArray(opts.types) && opts.types.length) ? opts.types : ['Correction', 'EarlyLeave', 'SickLeave', 'ChangeShift', 'ShiftSwap'];
  var onlyPast = opts.onlyPast !== false;
  var today = fmtDateOnly(new Date());
  var allReqs = getAll(SHEET.REQUESTS);
  var candidates = allReqs.filter(function(r) {
    if (r.Status !== 'Approved') return false;
    if (types.indexOf(r.Type) === -1) return false;
    var ds = fmtDateOnly(r.DateStart);
    var de = fmtDateOnly(r.DateEnd || r.DateStart);
    if (fromDate && de < fromDate) return false;
    if (toDate && ds > toDate) return false;
    if (onlyPast && ds > today) return false;
    var dateOk = ds && ds <= today;
    if (onlyPast && !dateOk) return false;
    return true;
  });
  candidates.sort(function(a, b) { return fmtDateOnly(a.DateStart).localeCompare(fmtDateOnly(b.DateStart)); });
  var toProcess = candidates.slice(0, limit);
  var details = [];
  var succeeded = 0, failed = 0, skipped = 0;
  function needsBackfill_(req) {
    try {
      var date = fmtDateOnly(req.DateStart);
      if (!date) return true;
      if (req.Type === 'EarlyLeave') {
        var rec = readRowsByField_(SHEET.ATTENDANCE, 'EmployeeID', req.EmployeeID).filter(function(x) { return fmtDateOnly(x.Date) === date; })[0];
        if (!rec) return true;
        var scheduled = fmtTimeHHmm_(req.TimeStart);
        var requested = fmtTimeHHmm_(req.TimeEnd);
        if (!rec.CheckOutTime) return true;
        if (fmtTimeHHmm_(rec.CheckOutTime) !== requested) return true;
        if (rec.Status !== 'Early Leave') return true;
        var stMin = minutesOf_(scheduled), rqMin = minutesOf_(requested);
        var expectEarly = (stMin !== null && rqMin !== null) ? stMin - rqMin : 0;
        if (expectEarly < 0) expectEarly += 1440;
        if (Number(rec.EarlyMin) !== expectEarly) return true;
        return false;
      }
      if (req.Type === 'Correction') {
        var rec2 = readRowsByField_(SHEET.ATTENDANCE, 'EmployeeID', req.EmployeeID).filter(function(x) { return fmtDateOnly(x.Date) === date; })[0];
        if (!rec2) return true;
        var tS = fmtTimeHHmm_(req.TimeStart), tE = fmtTimeHHmm_(req.TimeEnd);
        if (tS && fmtTimeHHmm_(rec2.CheckInTime) !== tS) return true;
        if (tE && fmtTimeHHmm_(rec2.CheckOutTime) !== tE) return true;
        return false;
      }
      if (req.Type === 'SickLeave') {
        var sh = sheet_(SHEET.ROSTER);
        var start = new Date(String(req.DateStart) + 'T00:00:00');
        var end = new Date(String(req.DateEnd) + 'T00:00:00');
        if (isNaN(start.getTime())) return true;
        for (var d = new Date(start); d.getTime() <= end.getTime(); d.setDate(d.getDate() + 1)) {
          var code = getShiftCodeForDate_(req.EmployeeID, new Date(d));
          if (code !== 'DC') return true;
        }
        return false;
      }
      return true;
    } catch (e) { return true; }
  }
  for (var i = 0; i < toProcess.length; i++) {
    var req = toProcess[i];
    var recId = req.RequestID;
    try {
      if (dryRun) {
        var need = needsBackfill_(req);
        if (!need) {
          skipped++;
          details.push({ RequestID: recId, Type: req.Type, Date: fmtDateOnly(req.DateStart), EmployeeID: req.EmployeeID, Status: req.Status, EffectStatus: req.EffectStatus || '', needsBackfill: false, wouldApply: false });
        } else {
          succeeded++;
          details.push({ RequestID: recId, Type: req.Type, Date: fmtDateOnly(req.DateStart), EmployeeID: req.EmployeeID, Status: req.Status, EffectStatus: req.EffectStatus || '', needsBackfill: true, wouldApply: true, TimeStart: fmtTimeHHmm_(req.TimeStart), TimeEnd: fmtTimeHHmm_(req.TimeEnd) });
        }
        continue;
      }
      var res = withScriptLock_(function() {
        var fresh = findOneByField(SHEET.REQUESTS, 'RequestID', recId);
        if (!fresh) throw new Error('Request hilang');
        if (fresh.Status !== 'Approved') throw new Error('Status bukan Approved');
        var eff2 = String(fresh.EffectStatus || '').trim();
        if (!force && eff2 === 'Applied') {
          if (!needsBackfill_(fresh)) return { skipped: true, reason: 'Already correct' };
        }
        updateRowByField(SHEET.REQUESTS, 'RequestID', recId, { EffectStatus: 'Processing' });
        try {
          if (fresh.Type === 'Correction') applyCorrection_(s, fresh);
          else if (fresh.Type === 'EarlyLeave') applyEarlyLeave_(s, fresh);
          else if (fresh.Type === 'SickLeave') applySickLeave_(s, fresh);
          else if (fresh.Type === 'ChangeShift') applyShiftChange_(s, fresh);
          else if (fresh.Type === 'ShiftSwap') applyShiftSwap_(s, fresh);
          else throw new Error('Tipe ' + fresh.Type + ' tidak perlu backfill attendance');
          updateRowByField(SHEET.REQUESTS, 'RequestID', recId, { EffectStatus: 'Applied', EffectAppliedAt: nowIso() });
          return { ok: true };
        } catch (e2) {
          updateRowByField(SHEET.REQUESTS, 'RequestID', recId, { EffectStatus: 'Failed', Notes: String(fresh.Notes || '') + '\n[Backfill] ' + (e2.message || String(e2)) });
          throw e2;
        }
      });
      if (res && res.skipped) {
        skipped++;
        details.push({ RequestID: recId, Type: req.Type, Date: fmtDateOnly(req.DateStart), Status: 'Skipped', reason: res.reason });
      } else {
        succeeded++;
        details.push({ RequestID: recId, Type: req.Type, Date: fmtDateOnly(req.DateStart), Status: 'Applied' });
      }
    } catch (e) {
      failed++;
      details.push({ RequestID: recId, Type: req.Type, Date: fmtDateOnly(req.DateStart), Status: 'Failed', error: e.message || String(e) });
    }
  }
  logAudit_(s, 'BACKFILL_REQUESTS', 'dryRun=' + dryRun + ' types=' + types.join(',') + ' from=' + fromDate + ' to=' + toDate + ' limit=' + limit + ' found=' + candidates.length + ' processed=' + toProcess.length + ' ok=' + succeeded + ' fail=' + failed + ' skip=' + skipped);
  if (!dryRun) {
    invalidateSheetCache_(SHEET.REQUESTS);
    invalidateSheetCache_(SHEET.ATTENDANCE);
    try { invalidateRosterGridCache_(); } catch (e) {}
  }
  return { ok: true, dryRun: dryRun, totalFound: candidates.length, toProcess: toProcess.length, succeeded: succeeded, failed: failed, skipped: skipped, details: details };
}

function rejectRequest(token, requestId, rejectionReason) {
  var s = requireRole(token, ['Administrator', 'Manager']);
  rejectionReason = requireString_(rejectionReason, 'Alasan penolakan', 500);
  return withScriptLock_(function() {
    ensureHeaders_(SHEET.REQUESTS, SHEET_HEADERS.Requests);
    var req = findOneByField(SHEET.REQUESTS, 'RequestID', requestId);
    if (!req) throw new Error('Pengajuan tidak ditemukan.');
    if (req.Status !== 'Pending') return { ok: true }; // idempotent
    var ok = updateRowByField(SHEET.REQUESTS, 'RequestID', requestId, {
      Status: 'Rejected', ApprovedBy: s.fullName, ApprovedAt: nowIso(), RejectionReason: rejectionReason
    });
    if (!ok) throw new Error('Pengajuan tidak ditemukan.');
    if (req) {
      notifyEmployees_([req.EmployeeID], 'Request Ditolak', 'Pengajuan ' + requestTypeLabel_(req.Type) + ' Anda ditolak. (' + rejectionReason.substring(0, 120) + ')', 'requests', { tag: 'req-' + req.RequestID });
    }
    logAudit_(s, 'REJECT_REQUEST', requestId);
    return { ok: true };
  });
}

/** Return the sick-leave doctor letter (or any request attachment) as a data URI.
 *  Admins/Managers can read any; employees only their own. */
function getRequestAttachment(token, requestId) {
  var s = requireSession(token);
  var req = findOneByField(SHEET.REQUESTS, 'RequestID', requestId);
  if (!req || !String(req.Attachment || '').trim()) throw new Error('Surat tidak ditemukan.');
  if (s.role === 'Employee' && String(req.EmployeeID) !== String(s.employeeId)) throw new Error('Tidak ada akses ke file ini.');
  var val = String(req.Attachment).trim();
  if (/^data:/.test(val)) return { dataUri: val };
  return { dataUri: readDriveFileDataUri_(val) };
}
