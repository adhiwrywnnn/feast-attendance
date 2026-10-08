/** ===========================================================
 *  AutoAttendanceService — daily auto-fill of designated roster days
 *  (OFF/EXOFF/DC/PH/AL/UPL/ON-call) into the Attendance sheet so reports
 *  and history are complete without a manual clock-in.
 *
 *  Runs on a daily time-driven trigger (hour configurable via Settings,
 *  default 10:00). Rows are idempotent: never created twice per employee+date,
 *  and a real clock-in upgrades a placeholder row in place (see checkIn).
 *  =========================================================== */

function getAutoFillSetting_(key, fallback) {
  var row = cachedGetAll_(SHEET.SETTINGS).filter(function (r) { return r.Key === key; })[0];
  var v = row ? String(row.Value).trim() : '';
  return v === '' ? fallback : v;
}

function autoFillEnabled_() {
  return getAutoFillSetting_(CONFIG.AUTO_FILL_ENABLED_KEY, 'true') === 'true';
}

function autoFillHour_() {
  var h = Number(getAutoFillSetting_(CONFIG.AUTO_FILL_HOUR_KEY, CONFIG.AUTO_FILL_DEFAULT_HOUR));
  return (isNaN(h) || h < 0 || h > 23) ? CONFIG.AUTO_FILL_DEFAULT_HOUR : h;
}

/** Configured comma/space separated list of roster codes to auto-fill. */
function autoFillCodes_() {
  return getAutoFillSetting_(CONFIG.AUTO_FILL_CODES_KEY, CONFIG.AUTO_FILL_DEFAULT_CODES)
    .split(/[,\s;]+/)
    .map(function (c) { return String(c).trim().toUpperCase(); })
    .filter(function (c) { return c; });
}

/** True when a roster/attendance code is a configured auto-fill (designated) code. */
function isAutoFillCode_(code) {
  return autoFillCodes_().indexOf(String(code || '').trim().toUpperCase()) !== -1;
}

/** True when a stored attendance Status is an auto-filled designated day. */
function isDesignatedStatus_(status) {
  var s = String(status || '').trim().toUpperCase();
  return s === 'LIBUR' || s === 'ON CALL';
}

/** Status label stored on auto-filled rows: 'On Call' for ON, else 'Libur'. */
function designatedStatusLabel_(code) {
  return String(code || '').trim().toUpperCase() === 'ON' ? 'On Call' : 'Libur';
}

/** Core fill for a single date. Reads the roster once, dedupes against existing
 *  Attendance rows, and appends a placeholder row per matching employee.
 *  Returns { created, skipped }. Idempotent. */
function fillDesignatedDate_(dateStr) {
  return withScriptLock_(function() {
    return fillDesignatedDateCore_(dateStr);
  });
}

/** Lock-free core so callers already holding the script lock (e.g. approveRequest
 *  applying SickLeave) can reuse the logic without a nested-lock timeout. */
function fillDesignatedDateCore_(dateStr) {
    var date = new Date(String(dateStr) + 'T00:00:00');
    if (isNaN(date.getTime())) throw new Error('Tanggal tidak valid.');
    var dayStr = fmtDateOnly(date);

    var codes = autoFillCodes_();
    if (!codes.length) return { created: 0, skipped: 0 };

    var emps = cachedGetAll_(SHEET.EMPLOYEES).filter(function (e) { return e.Active; });
    if (!emps.length) return { created: 0, skipped: 0 };

    var existing = {};
    getAll(SHEET.ATTENDANCE)
      .filter(function (r) { return fmtDateOnly(r.Date) === dayStr && r.EmployeeID; })
      .forEach(function (r) { existing[String(r.EmployeeID)] = true; });

    ensureHeaders_(SHEET.ATTENDANCE, SHEET_HEADERS.Attendance);
    var created = 0;
    emps.forEach(function (emp) {
      var id = String(emp.EmployeeID);
      if (existing[id]) return;
      var code = getShiftCodeForDate_(id, date);
      if (!code || codes.indexOf(String(code).toUpperCase()) === -1) return;
      appendRow(SHEET.ATTENDANCE, {
        AttendanceID: genId('ATT'),
        EmployeeID: id,
        Date: dayStr,
        ShiftCode: String(code).toUpperCase(),
        CheckInTime: '', CheckInLat: '', CheckInLng: '', CheckInGps: '', CheckInPhoto: '', CheckInNote: '',
        CheckOutTime: '', CheckOutLat: '', CheckOutLng: '', CheckOutGps: '', CheckOutPhoto: '', CheckOutNote: '',
        Status: designatedStatusLabel_(code),
        LateMin: 0,
        EarlyMin: 0
      });
      existing[id] = true;
      created++;
    });
    invalidateSheetCache_(SHEET.ATTENDANCE);
    return { created: created, skipped: emps.length - created };
}

/** Daily time-driven entry point (no auth). Fills today, self-heals the trigger. */
function autoFillAttendance_() {
  try {
    if (!autoFillEnabled_()) return { ok: true, created: 0, reason: 'disabled' };
    syncAutoFillTrigger_();
    var res = fillDesignatedDate_(fmtDateOnly(new Date()));
    return { ok: true, created: res.created, skipped: res.skipped };
  } catch (err) {
    Logger.log('autoFillAttendance_ ERROR: ' + (err && err.stack ? err.stack : String(err)));
    return { ok: false, error: err && err.message ? err.message : 'Terjadi kesalahan sistem.' };
  }
}

/** Admin: run the auto-fill for a date range (manual run / backfill). */
function runAutoFillAttendance(token, dateFrom, dateTo) {
  var s = requireRole(token, ['Administrator']);
  var from = new Date(dateFrom), to = new Date(dateTo);
  if (isNaN(from.getTime()) || isNaN(to.getTime())) throw new Error('Rentang tanggal tidak valid.');
  if (from.getTime() > to.getTime()) throw new Error('Tanggal awal setelah tanggal akhir.');
  var created = 0;
  for (var d = new Date(from); d.getTime() <= to.getTime(); d.setDate(d.getDate() + 1)) {
    created += fillDesignatedDate_(fmtDateOnly(d)).created;
  }
  logAudit_(s, 'RUN_AUTO_FILL', fmtDateOnly(from) + '..' + fmtDateOnly(to) + ' (' + created + ' baris)');
  return { ok: true, created: created };
}

/** (Re)create the daily trigger at the configured hour; removes it when disabled. */
function syncAutoFillTrigger_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'autoFillAttendance_') ScriptApp.deleteTrigger(t);
  });
  if (!autoFillEnabled_()) return;
  ScriptApp.newTrigger('autoFillAttendance_').timeBased().atHour(autoFillHour_()).nearMinute(0).everyDays(1).create();
}

/** Admin RPC: re-sync the daily trigger from the app itself. */
function syncAutoFillTrigger(token) {
  requireRole(token, ['Administrator']);
  syncAutoFillTrigger_();
  return { ok: true, enabled: autoFillEnabled_(), hour: autoFillHour_() };
}
