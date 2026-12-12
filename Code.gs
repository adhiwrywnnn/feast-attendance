/** ===========================================================
 *  Code.gs — Web App entry point
 *  Rename feast-attendance-frontend.html to Index.html and upload
 *  it into this Apps Script project (Files > + > HTML), then
 *  wire its mock AuthService/AttendanceService/etc calls to
 *  google.script.run.<functionName>(...) instead of the local
 *  mock functions.
 *  =========================================================== */

/* =========================================================
   PERF TRACE (Phase 1.1) — opt-in, best effort, off by default.

   Enabled by adding a Settings sheet key:
       perf_trace = true
   Disabled again by setting it to false (or removing the row).

   Emits ONE structured JSON line per RPC into the Apps Script
   Executions log so GAS-internal time can be separated from
   Worker->GAS network/platform time:

       {"type":"gas_perf","rid":"...","fn":"getDashboardCore",
        "ms_auth":4,"ms_sheets":220,"ms_compute":18,"ms_total":248}

   rid is carried in the Worker->GAS JSON body as `rid` (set by
   functions/api/rpc.js), because an Apps Script web-app event object does NOT
   expose request headers. So a GAS span can be joined to its Worker line.
   A direct /exec call has no rid and logs "".

   SAFETY: every helper is wrapped so tracing can never throw and can
   never change a return value. No rpc arguments, tokens, usernames,
   employee ids, GPS, salary or file data are ever recorded.
   ========================================================= */

/* Only these functions are traced. Keeps the Executions log readable and
   avoids adding noise to rarely-used or already-fast endpoints. */
var PERF_TRACE_FNS_ = {
  getDashboardCore: 1, getDashboardData: 1, getNotifications: 1,
  getRoster: 1, myAttendanceHistory: 1, teamAttendanceHistory: 1,
  getLeaveBalances: 1, listRequests: 1, pendingApprovals: 1,
  checkIn: 1, checkOut: 1, reportData: 1, attendanceAnalytics: 1
};

var PERF_TRACE_CACHE_ = { on: null, at: 0 };

/* Points at the active trace context for the current execution, or null when
   tracing is off. Set by doPost and cleared on exit. Traced service functions
   read it directly so no argument plumbing is needed in business code. */
var PERF_CURRENT_ = null;

function perfStampAuth_() { try { if (PERF_CURRENT_) PERF_CURRENT_.tAuth = Date.now(); } catch (e) {} }
function perfStampSheets_() { try { if (PERF_CURRENT_) PERF_CURRENT_.tSheets = Date.now(); } catch (e) {} }
function perfStampCompute_() { try { if (PERF_CURRENT_) PERF_CURRENT_.tCompute = Date.now(); } catch (e) {} }

function perfTraceOn_() {
  var now = Date.now();
  if (PERF_TRACE_CACHE_.on !== null && now - PERF_TRACE_CACHE_.at < 60000) {
    return PERF_TRACE_CACHE_.on;
  }
  var on = false;
  try {
    var row = cachedGetAll_(SHEET.SETTINGS).filter(function (r) { return r.Key === 'perf_trace'; })[0];
    on = !!(row && String(row.Value).trim() === 'true');
  } catch (e) { on = false; }
  PERF_TRACE_CACHE_.on = on;
  PERF_TRACE_CACHE_.at = now;
  return on;
}

function perfCtx_(fn, rid) {
  try {
    return {
      fn: String(fn || '').slice(0, 60),
      rid: String(rid || '').slice(0, 32),
      t0: Date.now(), tAuth: 0, tSheets: 0, tCompute: 0
    };
  } catch (e2) { return null; }
}

function perfEmit_(p, status) {
  try {
    if (!p) return;
    var msTotal = Date.now() - p.t0;
    var line = {
      type: 'gas_perf',
      rid: p.rid,
      fn: p.fn,
      ms_auth: Math.max(0, (p.tAuth || p.t0) - p.t0),
      ms_sheets: Math.max(0, (p.tSheets || p.t0) - (p.tAuth || p.t0)),
      ms_compute: Math.max(0, (p.tCompute || p.t0) - (p.tSheets || p.t0)),
      ms_total: msTotal,
      status: status || 0
    };
    Logger.log(JSON.stringify(line));
  } catch (e) { /* tracing must never throw */ }
}

function doGet(e) {
  if (e && e.parameter && e.parameter.ping === '1') return warmAuthPing_();
  // Maintenance page is intentionally hard: no public bypass parameter. To recover
  // from a stuck maintenance flag, edit the Settings sheet directly (maintenance_mode).
  if (isMaintenanceOn()) {
    return HtmlService.createHtmlOutputFromFile('maintenance')
      .setTitle('Feast Attendance System')
      .setFaviconUrl('https://i.imgur.com/vTvWUdQ.png')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.SAMEORIGIN);
  }
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('Feast Attendance System')
    .setFaviconUrl('https://i.imgur.com/vTvWUdQ.png')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.SAMEORIGIN);
}

/** Public: used by maintenance.html to auto-reload when maintenance ends. */
function isMaintenanceOn() {
  try {
    var row = findOneByField(SHEET.SETTINGS, 'Key', 'maintenance_mode');
    return !!row && String(row.Value).toLowerCase() === 'true';
  } catch (err) {
    return false;
  }
}

/** helper for splitting the frontend into partials later, e.g. <?!= include('CSS'); ?> */
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/** Dashboard data aggregator — single round-trip for the frontend */
function getDashboardData(token) {
  var s = requireSession(token);
  PERF_CURRENT_ && (PERF_CURRENT_.tAuth = Date.now());
  return getDashboardDataForSession_(s);
}

function getDashboardDataForSession_(s) {
  var core = getDashboardCoreForSession_(s);
  core.notifications = buildNotifications_(s);
  return core;
}

function getDashboardCoreForSession_(s) {
  PERF_CURRENT_ && (PERF_CURRENT_.tAuth = Date.now());
  var t0 = Date.now();
  var isEmployee = s.role === 'Employee';
  var empId = s.employeeId || '';
  var today = fmtDateOnly(new Date());

  var allEmps = cachedGetAll_(SHEET.EMPLOYEES);
  PERF_CURRENT_ && (PERF_CURRENT_.tSheets = Date.now());
  var empMap = {};
  allEmps.forEach(function(e) { empMap[e.EmployeeID] = e; });

  var allReqs = cachedGetAll_(SHEET.REQUESTS);
  var pendingReqs;
  if (isEmployee) {
    pendingReqs = allReqs.filter(function(r) { return r.EmployeeID === empId && r.Status === 'Pending'; });
  } else {
    pendingReqs = allReqs.filter(function(r) { return r.Status === 'Pending'; });
  }

  var pendingItems = pendingReqs.slice(0, 4).map(function(r) {
    var emp = empMap[r.EmployeeID];
    return {
      RequestID: r.RequestID, Type: r.Type, Reason: r.Reason,
      DateSubmitted: r.DateSubmitted, Status: r.Status,
      EmployeeName: emp ? emp.FullName : r.EmployeeID
    };
  });

  var todayRecord = null;
  if (empId) {
    todayRecord = getTodayAttendanceRecord_(empId, today);
  }

  var todayShiftCode = null;
  var todayShift = null;
  if (empId) {
    todayShiftCode = getShiftCodeForDate_(empId, new Date());
    if (todayShiftCode) {
      var sh = cachedGetAll_(SHEET.SHIFTS).filter(function(x) { return x.Code === todayShiftCode; })[0];
      if (sh) todayShift = { Code: sh.Code, Name: sh.Name, StartTime: fmtTimeHHmm_(sh.StartTime), EndTime: fmtTimeHHmm_(sh.EndTime) };
    }
  }

  var activeCount = 0;
  if (!isEmployee) {
    activeCount = allEmps.filter(function(e) { return e.Active; }).length;
  }

  // P2: trim payload — only Active employees for dashboard + directory prewarm (saves ~30% JSON)
  var activeEmps = allEmps.filter(function(e) { return e.Active; });
  PERF_CURRENT_ && (PERF_CURRENT_.tCompute = Date.now());
  var elapsed = Date.now() - t0;
  return {
    isEmployee: isEmployee,
    pendingCount: pendingReqs.length,
    pendingItems: pendingItems,
    todayRecord: todayRecord,
    todayShiftCode: todayShiftCode,
    todayShift: todayShift,
    activeEmployeeCount: activeCount,
    employees: activeEmps,
    _t: elapsed
  };
}

function getTodayAttendanceRecord_(empId, today) {
  var recent = getRecentRows_(SHEET.ATTENDANCE, 800);
  for (var i = 0; i < recent.length; i++) {
    var r = recent[i];
    if (String(r.EmployeeID) === String(empId) && fmtDateOnly(r.Date) === today) {
      return { Status: r.Status, CheckInTime: fmtTimeHHmm_(r.CheckInTime) };
    }
  }
  var rec = findByFieldCols_(SHEET.ATTENDANCE, 'EmployeeID', empId, ['Date', 'Status', 'CheckInTime'])
    .filter(function(r) { return fmtDateOnly(r.Date) === today; })[0];
  if (rec) return { Status: rec.Status, CheckInTime: fmtTimeHHmm_(rec.CheckInTime) };
  return null;
}

function getDashboardCore(token) {
  var s = requireSession(token);
  return getDashboardCoreForSession_(s);
}

/** Today's shift for current user — used by Attendance page */
function getMyTodayShift(token) {
  var s = requireSession(token);
  if (!s.employeeId) return null;
  var shift = todaysShiftFor_(s.employeeId);
  if (!shift) return null;
  return { Code: shift.Code, Name: shift.Name, StartTime: shift.StartTime, EndTime: shift.EndTime };
}

function isAnnouncementAudienceMatch_(annAudience, userDept) {
  var aud = String(annAudience || 'ALL').trim();
  if (!aud || aud === 'ALL') return true;
  try { var arr = JSON.parse(aud); if (Array.isArray(arr)) return arr.indexOf(userDept) !== -1; } catch(e) {}
  return aud === userDept;
}

/** Dashboard "Notifikasi Terbaru" — derived from real data (roster publish, payslip/payroll, attendance, announcements).
 *  Shared by getNotifications() and getDashboardData() so the landing page needs only one round-trip. */
function buildNotifications_(s) {
  var isEmployee = s.role === 'Employee';
  var empId = s.employeeId || '';
  var now = nowIso();
  var notifications = [];

  try {
    var anns = cachedGetAll_(SHEET.ANNOUNCEMENTS).filter(function(a){
      if (String(a.Status) !== 'Published') return false;
      if (a.ExpiresAt) { var exp = new Date(String(a.ExpiresAt)+'T23:59:59'); if (!isNaN(exp.getTime()) && exp.getTime() < new Date().getTime()) return false; }
      return isAnnouncementAudienceMatch_(a.Audience, s.department);
    });
    anns.sort(function(a,b){ return new Date(b.PublishedAt||b.CreatedAt) - new Date(a.PublishedAt||a.CreatedAt); });
    anns.slice(0,5).forEach(function(a){
      notifications.push({ text: a.Title, body: String(a.BodyHtml||'').replace(/<[^>]*>/g,' ').substring(0,120), time: a.PublishedAt || a.CreatedAt || now, icon: 'announcement', route: 'announcement', announcementId: a.AnnouncementID });
    });
  } catch(e) {}

  var rosterMeta = cachedGetAll_(SHEET.ROSTER_META).filter(function (m) { return m.Status === 'Published'; });
  if (rosterMeta.length) {
    rosterMeta.sort(function (a, b) { return new Date(b.PublishedAt) - new Date(a.PublishedAt); });
    var rosterPeriod = periodStr_(rosterMeta[0].Period);
    var rp = /^(\d{4})-(\d{2})/.exec(rosterPeriod);
    notifications.push({ text: 'Roster ' + monthLabel_(rosterMeta[0].Period) + ' dipublikasikan', time: rosterMeta[0].PublishedAt || now, icon: 'roster', route: 'roster', month: rp ? Number(rp[2]) - 1 : undefined, year: rp ? Number(rp[1]) : undefined });
  }

  if (isEmployee) {
    var slips = readRowsByField_(SHEET.PAYSLIPS, 'EmployeeID', empId).filter(function (p) { return p.Status === 'Published'; });
    if (slips.length) {
      slips.sort(function (a, b) { return periodStr_(b.Period).localeCompare(periodStr_(a.Period)); });
      var slip = slips[0];
      var payroll = findByFieldCols_(SHEET.PAYROLL, 'PayrollID', slip.PayrollID, ['ImportedAt'])[0];
      notifications.push({ text: 'Payslip ' + monthLabel_(slip.Period) + ' tersedia untuk diunduh', time: (payroll && payroll.ImportedAt) ? payroll.ImportedAt : now, icon: 'payroll', route: 'payroll' });
    }
    var attDates = {};
    findByFieldCols_(SHEET.ATTENDANCE, 'EmployeeID', empId, ['Date']).forEach(function (a) { attDates[fmtDateOnly(a.Date)] = true; });
    var dow = new Date().getDay();
    var missing = 0;
    for (var wd = 1; wd <= 5; wd++) {
      if (wd > dow) break;
      var d = new Date(); d.setDate(d.getDate() - (dow - wd));
      if (!attDates[fmtDateOnly(d)]) missing++;
    }
    if (missing > 0) notifications.push({ text: 'Pengingat: lengkapi absensi minggu ini' + (missing > 1 ? ' (' + missing + ' hari belum absen)' : ''), time: now, icon: 'info', route: 'attendance' });
  } else {
    var pubPayroll = cachedGetAll_(SHEET.PAYROLL).filter(function (p) { return p.Status === 'Published'; });
    if (pubPayroll.length) {
      pubPayroll.sort(function (a, b) { return new Date(b.ImportedAt) - new Date(a.ImportedAt); });
      notifications.push({ text: 'Payroll ' + monthLabel_(pubPayroll[0].Period) + ' dipublikasikan', time: pubPayroll[0].ImportedAt || now, icon: 'payroll', route: 'payroll' });
    }
  }

  notifications.sort(function (a, b) { return new Date(b.time) - new Date(a.time); });
  return notifications;
}

function getNotifications(token) {
  var s = requireSession(token);
  perfStampAuth_();
  var _n = buildNotifications_(s);
  perfStampSheets_(); perfStampCompute_();
  return _n;
}

function monthLabel_(periodStr) {
  var m = periodStr_(periodStr || '');
  var mm = /^(\d{4})-(\d{2})/.exec(m);
  if (!mm) return String(periodStr || '');
  var names = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
  return names[parseInt(mm[2], 10) - 1] + ' ' + mm[1];
}

/** Function names the frontend may invoke via POST /api/rpc (see Fase 2).
 *  `args` are forwarded verbatim — every function except login() takes the
 *  session token as its first argument, matching the google.script.run contract. */
var RPC_WHITELIST = [
  'login', 'edgeLogin', 'exportEdgeAuthUsers', 'logout', 'sessionInfo', 'changePassword', 'changeUsername', 'updateProfilePhoto', 'getProfilePhoto',
  'myAttendanceHistory', 'teamAttendanceHistory', 'checkIn', 'checkOut', 'getAttendancePhoto', 'updateAttendancePhoto', 'getLocationConfig', 'recomputeAttendanceStatus', 'runAutoFillAttendance', 'syncAutoFillTrigger',
  'listEmployees', 'addEmployee', 'updateEmployee', 'deactivateEmployee', 'bulkImportEmployees',
  'getRoster', 'setShift', 'importRoster', 'publishRoster', 'getTodayRosterMap',
  'listRequests', 'createRequest', 'pendingApprovals', 'approveRequest', 'rejectRequest', 'getRequestAttachment', 'previewShiftSwap',
   'listPayrollHistory', 'importPayroll', 'publishPayroll', 'myPayslips', 'downloadPayslipPdf', 'exportPayslipData', 'uploadPayslipAsset', 'payslipPdfData', 'payslipPdfAssets', 'getPayrollComponents',
   'listUsers', 'addUser', 'resetPassword', 'listDepartments', 'listPositions', 'listShifts', 'addShift', 'toggleShift',
  'getSettings', 'updateSettings', 'cleanupSelfies', 'repairIsoDates', 'auditAttendanceConsistency',
  'listAuditLog',
  'getLeaveBalances', 'setLeaveQuota',
  'reportData', 'attendanceAnalytics',
  'getDashboardData', 'getDashboardCore', 'getNotifications', 'getMyTodayShift', 'loginWithDashboard',
  'backfillAttendanceFromRequests',
  'listAnnouncements', 'listAdminAnnouncements', 'createAnnouncement', 'updateAnnouncement', 'publishAnnouncement', 'archiveAnnouncement', 'deleteAnnouncement', 'getAnnouncement', 'resendAnnouncementPush', 'markAnnouncementRead', 'getUnreadAnnouncementCount',
  'savePushSubscription', 'deletePushSubscription', 'sendTestPush', 'listPushSubscriptions',
  'listPushTriggers', 'setupPushTriggersRpc', 'pushHealthCheck', 'uploadCheckInSelfie',
];

/** JSON bridge used by the Cloudflare Pages /api/rpc proxy.
 *  Body: { fn: string, args: any[] }. Returns { ok: true, result } | { ok: false, error }.
 *  Session errors keep their original message so the frontend's session-expiry
 *  detection (Sesi tidak valid|Sesi kedaluwarsa) keeps working unchanged. */
function doPost(e) {
  var body = {};
  try { body = JSON.parse(e && e.postData && e.postData.contents || '{}'); } catch (err) { body = {}; }
  var fn = String(body.fn || '').trim();
  if (fn === 'ping') return warmAuthPing_();
  var args = (body.args && Array.isArray(body.args)) ? body.args : [];
  if (!fn || RPC_WHITELIST.indexOf(fn) === -1) {
    return jsonOut_({ ok: false, error: 'Endpoint tidak dikenal: ' + fn });
  }

  /* Perf trace (Phase 1.1). Off unless Settings.perf_trace === 'true'.
     pCtx is null when tracing is off, and every perf helper is a no-op then. */
  var pCtx = null;
  try { if (PERF_TRACE_FNS_[fn] && perfTraceOn_()) pCtx = perfCtx_(fn, body.rid); } catch (pe) { pCtx = null; }
  PERF_CURRENT_ = pCtx;

  var result = null;
  try {
    var target = (typeof globalThis !== 'undefined' ? globalThis : this)[fn];
    if (typeof target !== 'function') {
      perfStampAuth_(); perfStampSheets_(); perfStampCompute_();
      perfEmit_(pCtx, 404);
      PERF_CURRENT_ = null;
      return jsonOut_({ ok: false, error: 'Endpoint tidak dikenal: ' + fn });
    }
    result = target.apply(null, args);
  } catch (err) {
    perfStampAuth_(); perfStampSheets_(); perfStampCompute_();
    perfEmit_(pCtx, 500);
    PERF_CURRENT_ = null;
    return jsonOut_({ ok: false, error: err && err.message ? err.message : 'Terjadi kesalahan sistem.' });
  }
  perfStampAuth_(); perfStampSheets_(); perfStampCompute_();
  perfEmit_(pCtx, 200);
  PERF_CURRENT_ = null;
  return jsonOut_({ ok: true, result: result });
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Warm the advisory Users projection without returning account fields. */
function warmAuthPing_() {
  try {
    cachedAuthUsers_();
    if (!CacheService.getScriptCache().get('auth_users_v1')) throw new Error('cache unavailable');
    return jsonOut_({ ok: true, pong: Date.now() });
  } catch (e) {
    return jsonOut_({ ok: false, pong: Date.now() });
  }
}

/** Optional, manually installed; Apps Script does not guarantee a shared warm container. */
function warmupKeepAlive_() {
  var hour = Number(Utilities.formatDate(new Date(), 'Asia/Makassar', 'HH'));
  if (hour < 8) return;
  return Date.now();
}

function setupWarmupTrigger_() {
  var exists = ScriptApp.getProjectTriggers().some(function (trigger) {
    return trigger.getHandlerFunction() === 'warmupKeepAlive_' && trigger.getEventType() === ScriptApp.EventType.CLOCK;
  });
  if (!exists) ScriptApp.newTrigger('warmupKeepAlive_').timeBased().everyMinutes(5).create();
  return { created: !exists };
}

function removeWarmupTrigger_() {
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'warmupKeepAlive_' && trigger.getEventType() === ScriptApp.EventType.CLOCK) {
      ScriptApp.deleteTrigger(trigger);
      removed++;
    }
  });
  return { removed: removed };
}

/** Login + dashboard bundle — mengembalikan session, pending count, dan data dashboard
 *  dalam satu RPC untuk mempersingkat waktu tunggu login. Memakai getDashboardData()
 *  sehingga tidak ada logika dashboard yang terduplikasi. */
function loginWithDashboard(username, password) {
  var previousActive = BOOTSTRAP_SS_ACTIVE_;
  var previousSpreadsheet = BOOTSTRAP_SS_;
  BOOTSTRAP_SS_ACTIVE_ = true;
  BOOTSTRAP_SS_ = null;
  try {
    var session = login(username, password);
    session = requireSession(session.token);
    var dashboard = null;
    try { dashboard = getDashboardDataForSession_(session); } catch (e) {}
    return {
      session: session,
      pendingCount: dashboard ? dashboard.pendingCount : 0,
      dashboard: dashboard
    };
  } finally {
    BOOTSTRAP_SS_ACTIVE_ = previousActive;
    BOOTSTRAP_SS_ = previousSpreadsheet;
  }
}
