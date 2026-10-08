/** ===========================================================
 *  AttendanceService — GPS check-in/out, history
 *  =========================================================== */
function haversineMeters_(lat1, lng1, lat2, lng2) {
  var R = 6371000;
  var toRad = function (d) { return d * Math.PI / 180; };
  var dLat = toRad(lat2 - lat1);
  var dLng = toRad(lng2 - lng1);
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function getRestaurantCoordinates_() {
  var rows = cachedGetAll_(SHEET.SETTINGS);
  var latRow = rows.filter(function (r) { return r.Key === 'restaurant_lat'; })[0];
  var lngRow = rows.filter(function (r) { return r.Key === 'restaurant_lng'; })[0];
  var lat = latRow ? Number(latRow.Value) : NaN;
  var lng = lngRow ? Number(lngRow.Value) : NaN;
  if (!isFinite(lat) || lat < -90 || lat > 90) lat = CONFIG.RESTAURANT_LAT;
  if (!isFinite(lng) || lng < -180 || lng > 180) lng = CONFIG.RESTAURANT_LNG;
  return { lat: lat, lng: lng };
}

function getGpsRadius_() {
  var row = cachedGetAll_(SHEET.SETTINGS).filter(function (r) { return r.Key === 'gps_radius_m'; })[0];
  return row ? Number(row.Value) : CONFIG.DEFAULT_GPS_RADIUS_M;
}
function getLateToleranceMin_() {
  var row = cachedGetAll_(SHEET.SETTINGS).filter(function (r) { return r.Key === 'late_tolerance_min'; })[0];
  return row ? Number(row.Value) : CONFIG.DEFAULT_LATE_TOLERANCE_MIN;
}

/** Validate & save a check-in/check-out selfie to Drive; returns the Drive file ID. */
function saveSelfieToDrive_(employeeId, photoDataUri, prefix, today) {
  if (!photoDataUri || !parseDataUri_(photoDataUri)) {
    throw new Error('Selfie wajib diambil sebelum check-in/out.');
  }
  var bytes = assertImageDataUri_(photoDataUri, 'Selfie');
  if (bytes.length > CONFIG.SELFIE_MAX_BYTES) {
    throw new Error('Foto selfie terlalu besar (maks 1,5MB). Ambil ulang foto Anda.');
  }
  var folder = getDriveFolder_(CONFIG.DRIVE_SELFIE_FOLDER_KEY, CONFIG.DRIVE_SELFIE_FOLDER_NAME);
  return saveBase64ToDrive_(photoDataUri, folder, prefix + '_' + employeeId + '_' + today);
}

/** Anti-spoof: the edge function (Cloudflare) appends the caller's IP geolocation
 *  (request.cf.latitude/longitude) to checkIn/checkOut calls. If provided, the
 *  claimed GPS must be within a sane distance of the IP location — otherwise the
 *  coordinates were almost certainly forged. Skipped when the edge gave no coords
 *  (e.g. VPN/hidden network) so legit users are never falsely rejected. */
function assertIpPlausible_(lat, lng, ipLat, ipLng) {
  if (ipLat === undefined || ipLat === null || ipLat === '' || ipLng === undefined || ipLng === null || ipLng === '') return;
  var ilat = Number(ipLat), ilng = Number(ipLng);
  if (isNaN(ilat) || isNaN(ilng)) return;
  var d = haversineMeters_(lat, lng, ilat, ilng);
  if (d > 300000) {
    throw new Error('Lokasi tidak konsisten dengan jaringan Anda (jarak ' + Math.round(d / 1000) + 'km). Nyalakan GPS & data seluler lalu coba lagi.');
  }
}

function getLocationConfig(token) {
  requireSession(token);
  var office = getRestaurantCoordinates_();
  return {
    officeLat: office.lat,
    officeLng: office.lng,
    radiusM: getGpsRadius_()
  };
}

function shiftByCode_(code) {
  if (!code) return null;
  var shift = cachedGetAll_(SHEET.SHIFTS).filter(function (r) { return r.Code === code; })[0];
  if (shift) {
    shift.StartTime = fmtTimeHHmm_(shift.StartTime);
    shift.EndTime = fmtTimeHHmm_(shift.EndTime);
  }
  return shift;
}

/** True for shifts whose working hours end on the next calendar day (cross midnight). */
function isOvernightShiftCode_(code) {
  return OVERNIGHT_SHIFT_CODES.indexOf(String(code || '').trim().toUpperCase()) !== -1;
}

function todaysShiftFor_(employeeId) {
  var code = getShiftCodeForDate_(employeeId, new Date());
  return shiftByCode_(code);
}

/** Minutes late past the tolerance window (0 when on time / no shift). */
function lateMinutesForCheckin_(shift, timeStr) {
  var t = fmtTimeHHmm_(timeStr);
  if (!t || !shift) return 0;
  var st = fmtTimeHHmm_(shift.StartTime);
  if (!st) return 0;
  var tol = getLateToleranceMin_();
  var startMin = Number(st.split(':')[0]) * 60 + Number(st.split(':')[1]);
  var checkMin = Number(t.split(':')[0]) * 60 + Number(t.split(':')[1]);
  var late = checkMin - (startMin + tol);
  return late > 0 ? late : 0;
}

function minutesOf_(timeStr) {
  var p = String(timeStr || '').split(':');
  if (p.length < 2) return null;
  var h = Number(p[0]), m = Number(p[1]);
  if (isNaN(h) || isNaN(m)) return null;
  return h * 60 + m;
}

/** Minutes the employee clocked out before the scheduled shift end. Uses elapsed
 *  minutes since shift start so overnight shifts (E/E1/E2/E3, end on the next day)
 *  are correct: checkout 23:50 on a 16:00–00:00 shift is 10 min early, while
 *  checkout 00:30 the next morning is not. Exact — no tolerance window. */
function earlyMinutesForCheckout_(shift, checkOutStr) {
  if (!shift || !checkOutStr) return 0;
  var st = minutesOf_(shift.StartTime), en = minutesOf_(shift.EndTime), co = minutesOf_(checkOutStr);
  if (st === null || en === null || co === null || st === en) return 0;
  var expectedElapsed = (en - st + 1440) % 1440;
  if (expectedElapsed === 0) expectedElapsed = 1440;
  var actualElapsed = (co - st + 1440) % 1440;
  var early = expectedElapsed - actualElapsed;
  return early > 0 ? early : 0;
}

/** Combined attendance metrics. Status precedence: Late > Early Leave > On Time.
 *  LateMin and EarlyMin are always stored; on a late + early day the status stays
 *  'Late' and the early minutes remain visible in the EarlyMin column. */
function attendanceMetrics_(shift, checkInStr, checkOutStr) {
  var lateMin = 0, earlyMin = 0;
  if (checkInStr) {
    lateMin = lateMinutesForCheckin_(shift, checkInStr);
    earlyMin = earlyMinutesForCheckout_(shift, checkOutStr);
  }
  var status;
  if (!checkInStr) status = 'Incomplete';
  else if (lateMin > 0) status = 'Late';
  else if (earlyMin > 0) status = 'Early Leave';
  else status = 'On Time';
  return { status: status, lateMin: lateMin, earlyMin: earlyMin };
}

function myAttendanceHistory(token) {
  var s = requireSession(token);
  perfStampAuth_();
  var _r = readRowsByField_(SHEET.ATTENDANCE, 'EmployeeID', s.employeeId)
    .map(function (r) { return withLateMin_(r); })
    .sort(function (a, b) { return new Date(b.Date) - new Date(a.Date); });
  perfStampSheets_(); perfStampCompute_();
  return _r;
}

function teamAttendanceHistory(token) {
  requireRole(token, ['Administrator', 'Manager', 'Payroll']);
  perfStampAuth_();
  var _r = getRecentRows_(SHEET.ATTENDANCE, 1000)
    .map(function (r) { return withLateMin_(r); })
    .sort(function (a, b) { return new Date(b.Date) - new Date(a.Date); });
  perfStampSheets_(); perfStampCompute_();
  return _r;
}

/** Attach LateMin/EarlyMin to a row; fall back to recompute for records stored before the column existed. */
function withLateMin_(r) {
  r.CheckInTime = fmtTimeHHmm_(r.CheckInTime);
  r.CheckOutTime = fmtTimeHHmm_(r.CheckOutTime);
  var stored = Number(r.LateMin);
  if (stored > 0) {
    r.LateMin = stored;
  } else if (r.Status === 'Late') {
    r.LateMin = lateMinutesForCheckin_(shiftByCode_(r.ShiftCode), r.CheckInTime);
  } else {
    r.LateMin = 0;
  }
  var earlyStored = Number(r.EarlyMin);
  if (earlyStored > 0) {
    r.EarlyMin = earlyStored;
  } else if (r.Status === 'Early Leave') {
    r.EarlyMin = earlyMinutesForCheckout_(shiftByCode_(r.ShiftCode), r.CheckOutTime);
  } else {
    r.EarlyMin = 0;
  }
  return r;
}

function checkIn(token, lat, lng, photoDataUri, note, ipLat, ipLng) {
  var result;
  var photoNote = '';
  perfStampAuth_();
  // Lock covers read-validate-write; Drive upload stays outside (can be slow).
  withScriptLock_(function() {
    var s = requireSession(token);
    if (!s.employeeId) throw new Error('Akun ini tidak terhubung ke data karyawan.');
    var coords = requireLatLng_(lat, lng);
    var office = getRestaurantCoordinates_();
    var dist = haversineMeters_(coords.lat, coords.lng, office.lat, office.lng);
    var gpsOk = dist <= getGpsRadius_();
    if (!gpsOk) throw new Error('Di luar radius lokasi (' + Math.round(dist) + 'm). Check-in ditolak.');
    assertIpPlausible_(coords.lat, coords.lng, ipLat, ipLng);

    var today = fmtDateOnly(new Date());
    var existing = findByFieldCols_(SHEET.ATTENDANCE, 'EmployeeID', s.employeeId, ['AttendanceID', 'Date', 'CheckInTime'])
      .filter(function (r) { return fmtDateOnly(r.Date) === today; })[0];
    if (existing && existing.CheckInTime) throw new Error('Anda sudah check-in hari ini.');

    var yest = new Date();
    yest.setDate(yest.getDate() - 1);
    var yestStr = fmtDateOnly(yest);
    var openOvernight = findByFieldCols_(SHEET.ATTENDANCE, 'EmployeeID', s.employeeId, ['Date', 'ShiftCode', 'CheckOutTime'])
      .filter(function (r) { return fmtDateOnly(r.Date) === yestStr && !r.CheckOutTime && isOvernightShiftCode_(r.ShiftCode); })[0];
    if (openOvernight) throw new Error('Selesaikan clock-out shift kemarin (shift overnight) terlebih dahulu.');

    ensureHeaders_(SHEET.ATTENDANCE, SHEET_HEADERS.Attendance);
    var cleanNote = cleanNote_(note);

    var shift = todaysShiftFor_(s.employeeId);
    var now = new Date();
    var nowStr = Utilities.formatDate(now, Session.getScriptTimeZone() || 'Asia/Makassar', 'HH:mm');
    var m = attendanceMetrics_(shift, nowStr, '');

    // Guard: write the sheet row FIRST, then attach the Drive selfie. If the sheet
    // write fails we never leave an orphan photo in Drive; if the Drive upload fails
    // the check-in is still recorded (photo column empty) so attendance is never lost.
    var selfieId = '';
    var attId = '';
    if (existing) {
      // Upgrade an auto-filled placeholder row (designated day that turned into a
      // real shift) in place — keeps the AttendanceID stable, no duplicate row.
      var patch = {
        ShiftCode: shift ? shift.Code : '',
        CheckInTime: nowStr, CheckInLat: lat, CheckInLng: lng, CheckInGps: 'Valid',
        CheckInPhoto: selfieId, CheckInNote: cleanNote,
        Status: m.status, LateMin: m.lateMin, EarlyMin: m.earlyMin
      };
      var upSh = sheet_(SHEET.ATTENDANCE);
      var upHead = headers_(upSh);
      upHead.forEach(function (h, c) {
        if (patch[h] !== undefined) {
          if (h === 'CheckInTime') writeTextSafe_(upSh, existing._row, c + 1, patch[h]);
          else upSh.getRange(existing._row, c + 1).setValue(patch[h]);
        }
      });
      invalidateSheetCache_(SHEET.ATTENDANCE);
      attId = existing.AttendanceID;
    } else {
      var rec = {
        AttendanceID: genId('ATT'),
        EmployeeID: s.employeeId,
        Date: today,
        ShiftCode: shift ? shift.Code : '',
        CheckInTime: nowStr,
        CheckInLat: lat, CheckInLng: lng, CheckInGps: 'Valid',
        CheckInPhoto: selfieId,
        CheckInNote: cleanNote,
        CheckOutTime: '', CheckOutLat: '', CheckOutLng: '', CheckOutGps: '', CheckOutPhoto: '', CheckOutNote: '',
        Status: m.status,
        LateMin: m.lateMin,
        EarlyMin: m.earlyMin
      };
      appendRow(SHEET.ATTENDANCE, rec);
      attId = rec.AttendanceID;
    }

    result = { s: s, today: today, m: m, attId: attId, existing: existing };
  });

  perfStampSheets_(); perfStampCompute_();
  // Return immediately; the selfie is uploaded by uploadCheckInSelfie().
  return { ok: true, time: result.m ? Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Makassar', 'HH:mm') : '', status: result.m.status, lateMin: result.m.lateMin, earlyMin: result.m.earlyMin, attendanceId: result.attId, photoQueued: true };
}

/** Upload selfie check-in to Drive (called as a separate fire-and-forget RPC from the frontend). */
function uploadCheckInSelfie(token, attendanceId, photoDataUri) {
  var s = requireSession(token);
  var rec = readRowsByField_(SHEET.ATTENDANCE, 'AttendanceID', attendanceId)[0];
  if (!rec) throw new Error('Data absensi tidak ditemukan.');
  if (s.role === 'Employee' && rec.EmployeeID !== s.employeeId) throw new Error('Tidak memiliki akses ke data ini.');
  var today = fmtDateOnly(new Date());
  var selfieId = '';
  try {
    selfieId = saveSelfieToDrive_(rec.EmployeeID || s.employeeId, photoDataUri, 'checkin', today);
    if (selfieId) {
      var attSh = sheet_(SHEET.ATTENDANCE);
      var attHead = headers_(attSh);
      var photoCol = attHead.indexOf('CheckInPhoto');
      if (photoCol !== -1) attSh.getRange(rec._row, photoCol + 1).setValue(selfieId);
      invalidateSheetCache_(SHEET.ATTENDANCE);
    }
  } catch (e) { /* photo upload is non-critical */ }
  return { ok: true, photoId: selfieId };
}

function checkOut(token, lat, lng, photoDataUri, note, ipLat, ipLng) {
  return withScriptLock_(function() {
    var s = requireSession(token);
    perfStampAuth_();
  var coords = requireLatLng_(lat, lng);
  var office = getRestaurantCoordinates_();
  var dist = haversineMeters_(coords.lat, coords.lng, office.lat, office.lng);
  var gpsOk = dist <= getGpsRadius_();
  if (!gpsOk) throw new Error('Di luar radius lokasi (' + Math.round(dist) + 'm). Check-out ditolak.');
  assertIpPlausible_(coords.lat, coords.lng, ipLat, ipLng);

  var today = fmtDateOnly(new Date());
  var yest = new Date();
  yest.setDate(yest.getDate() - 1);
  var yestStr = fmtDateOnly(yest);
  var mine = findByFieldCols_(SHEET.ATTENDANCE, 'EmployeeID', s.employeeId, ['AttendanceID', 'Date', 'ShiftCode', 'CheckInTime', 'CheckOutTime', 'Status']);
  // Priority: close an overnight shift from yesterday first (it ends today),
  // then fall back to today's record.
  var rec = mine.filter(function (r) {
    return fmtDateOnly(r.Date) === yestStr && !r.CheckOutTime && isOvernightShiftCode_(r.ShiftCode);
  })[0];
  if (!rec) {
    var todayRec = mine.filter(function (r) { return fmtDateOnly(r.Date) === today; })[0];
    if (!todayRec) throw new Error('Anda belum check-in hari ini.');
    if (todayRec.CheckOutTime) throw new Error('Anda sudah check-out hari ini.');
    rec = todayRec;
  }
  if (!rec.CheckInTime) throw new Error('Anda belum clock-in, tidak bisa clock-out.');

  ensureHeaders_(SHEET.ATTENDANCE, SHEET_HEADERS.Attendance);
  var cleanNote = cleanNote_(note);

  var now = new Date();
  var nowStr = Utilities.formatDate(now, Session.getScriptTimeZone() || 'Asia/Makassar', 'HH:mm');
  var m = attendanceMetrics_(shiftByCode_(rec.ShiftCode), rec.CheckInTime, nowStr);
  var sh = sheet_(SHEET.ATTENDANCE);
  var head = headers_(sh);
  var patch = {
    CheckOutTime: nowStr, CheckOutLat: lat, CheckOutLng: lng, CheckOutGps: 'Valid', CheckOutNote: cleanNote,
    Status: m.status, LateMin: m.lateMin, EarlyMin: m.earlyMin
  };
  head.forEach(function (h, c) {
    if (patch[h] !== undefined) {
      if (h === 'CheckOutTime') writeTextSafe_(sh, rec._row, c + 1, patch[h]);
      else sh.getRange(rec._row, c + 1).setValue(patch[h]);
    }
  });
  invalidateSheetCache_(SHEET.ATTENDANCE);

  // Attach the checkout selfie best-effort AFTER the sheet row is written, so a
  // Drive failure never loses the checkout itself. If the photo fails, the row
  // still records the checkout (photo column empty) and we report photoSkipped.
  var selfieId = '';
  var photoErr = '';
  try {
    selfieId = saveSelfieToDrive_(s.employeeId, photoDataUri, 'checkout', today);
  } catch (e) {
    selfieId = '';
    photoErr = e && e.message ? e.message : 'Foto gagal diupload';
  }
  if (selfieId) {
    try {
      var sh2 = sheet_(SHEET.ATTENDANCE);
      var head2 = headers_(sh2);
      var photoCol = head2.indexOf('CheckOutPhoto');
      if (photoCol !== -1) sh2.getRange(rec._row, photoCol + 1).setValue(selfieId);
      invalidateSheetCache_(SHEET.ATTENDANCE);
    } catch (e) {
      deleteDriveFile_(selfieId);
      photoErr = 'Foto gagal disimpan';
    }
  }

  logAudit_(s, 'CHECK_OUT', s.employeeId);
  if (m.earlyMin > 0) {
    var outEmp = cachedGetAll_(SHEET.EMPLOYEES).filter(function (e) { return e.EmployeeID === s.employeeId; })[0];
    var outName = outEmp ? outEmp.FullName : s.fullName;
    notifyManagers_('Pulang Awal', outName + ' pulang ' + m.earlyMin + ' menit lebih awal (clock-out ' + nowStr + ').', 'attendance', { tag: 'early-' + s.employeeId + '-' + fmtDateOnly(new Date()) });
  }
  perfStampSheets_(); perfStampCompute_();
  return { ok: true, time: nowStr, status: m.status, earlyMin: m.earlyMin, attendanceId: rec.AttendanceID, photoId: selfieId, photoSkipped: !!photoErr, photoError: photoErr };
  });
}

/** Trim & cap free-text notes stored with check-in/out. */
function cleanNote_(note) {
  var n = String(note || '').trim();
  return n.length > 500 ? n.substring(0, 500) : n;
}

/** Overwrite an existing attendance selfie in place (same Drive file ID) with a
 *  re-rendered version — used to burn the Drive file ID into a QR code after the
 *  first upload, since the ID only exists post-upload. */
function updateAttendancePhoto(token, attendanceId, photoDataUri, kind) {
  var s = requireSession(token);
  if (kind !== 'in' && kind !== 'out') throw new Error('Jenis foto tidak valid.');
  var photoKey = kind === 'in' ? 'CheckInPhoto' : 'CheckOutPhoto';
  var rec = readRowsByField_(SHEET.ATTENDANCE, 'AttendanceID', attendanceId)[0];
  if (!rec) throw new Error('Data absensi tidak ditemukan.');
  if (s.role === 'Employee') {
    if (rec.EmployeeID !== s.employeeId) throw new Error('Tidak memiliki akses ke foto ini.');
  } else {
    requireRole(token, ['Administrator', 'Manager', 'Payroll']);
  }
  var oldId = String(rec[photoKey] || '');
  if (!oldId) throw new Error('Foto belum tersimpan — tidak bisa diperbarui.');
  var bytes = assertImageDataUri_(photoDataUri, 'Selfie');
  if (bytes.length > CONFIG.SELFIE_MAX_BYTES) {
    throw new Error('Foto selfie terlalu besar (maks 1,5MB). Ambil ulang foto Anda.');
  }
  var parsed = parseDataUri_(photoDataUri);
  Drive.Files.update({}, oldId, Utilities.newBlob(bytes, parsed.mime, 'selfie'));
  invalidateSheetCache_(SHEET.ATTENDANCE);
  logAudit_(s, 'UPDATE_' + (kind === 'in' ? 'CHECK_IN' : 'CHECK_OUT') + '_PHOTO', attendanceId);
  return { ok: true, photoId: oldId };
}

function getAttendancePhoto(token, attendanceId) {
  var s = requireSession(token);
  var rec = readRowsByField_(SHEET.ATTENDANCE, 'AttendanceID', attendanceId)[0];
  if (!rec) throw new Error('Data absensi tidak ditemukan.');
  if (s.role === 'Employee') {
    if (rec.EmployeeID !== s.employeeId) throw new Error('Tidak memiliki akses ke foto ini.');
  } else {
    requireRole(token, ['Administrator', 'Manager', 'Payroll']);
  }
  return {
    checkIn: readDriveFileDataUri_(rec.CheckInPhoto),
    checkOut: readDriveFileDataUri_(rec.CheckOutPhoto),
    checkInNote: rec.CheckInNote || '',
    checkOutNote: rec.CheckOutNote || ''
  };
}

/** Admin: re-derive Status, LateMin and EarlyMin for attendance rows in a date
 *  range using the current ShiftMaster + tolerance. Fixes records captured while
 *  a shift start time or tolerance was misconfigured. Rows without a shift or
 *  check-in are skipped. */
function recomputeAttendanceStatus(token, dateFrom, dateTo) {
  var s = requireRole(token, ['Administrator']);
  var from = new Date(dateFrom), to = new Date(dateTo);
  if (isNaN(from.getTime()) || isNaN(to.getTime())) throw new Error('Rentang tanggal tidak valid.');
  if (from.getTime() > to.getTime()) throw new Error('Tanggal awal setelah tanggal akhir.');
  var fStr = fmtDateOnly(from), tStr = fmtDateOnly(to);
  var shiftByCode = {};
  cachedGetAll_(SHEET.SHIFTS).forEach(function (sh) { shiftByCode[sh.Code] = sh; });

  var rows = getAll(SHEET.ATTENDANCE).filter(function (r) {
    var d = fmtDateOnly(r.Date);
    return d >= fStr && d <= tStr && r.CheckInTime && r.ShiftCode;
  });

  var updated = 0;
  rows.forEach(function (r) {
    var sh = shiftByCode[r.ShiftCode];
    if (!sh) return;
    var m = attendanceMetrics_(sh, r.CheckInTime, r.CheckOutTime);
    var patch = { Status: m.status, LateMin: m.lateMin, EarlyMin: m.earlyMin };
    var shRef = sheet_(SHEET.ATTENDANCE);
    var head = headers_(shRef);
    head.forEach(function (h, c) {
      if (patch[h] !== undefined) shRef.getRange(r._row, c + 1).setValue(patch[h]);
    });
    updated++;
  });
  invalidateSheetCache_(SHEET.ATTENDANCE);
  logAudit_(s, 'RECOMPUTE_ATTENDANCE_STATUS', fStr + '..' + tStr + ' (' + updated + ' record)');
  return { ok: true, updated: updated };
}