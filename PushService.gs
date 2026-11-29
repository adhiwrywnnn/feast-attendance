/** ===========================================================
 *  PushService â€” Web Push subscriptions + sending
 *  Push payloads are dispatched to the Cloudflare Worker endpoint
 *  `/api/send-push` (custom VAPID, RFC 8291 encryption â€” no 3rd party).
 *  Config lives in the Settings sheet:
 *    push_enabled          (true/false)
 *    push_worker_url       e.g. https://<project>.pages.dev
 *    push_shared_secret    shared secret the Worker checks (Authorization: Bearer)
 *    push_vapid_public_key VAPID public key (b64url) used by the frontend to subscribe
 *    push_reminder_advance_min  minutes before shift start to remind (default 15)
 *  =========================================================== */

var PUSH_OFF_SHIFT_CODES = ['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH'];
var PUSH_REMINDER_TRIGGER_VERSION_KEY_ = 'push_reminder_trigger_version';
var PUSH_REMINDER_TRIGGER_VERSION_ = '5m-v1';

function pushSetting_(key) {
  var row = cachedGetAll_(SHEET.SETTINGS).filter(function (r) { return r.Key === key; })[0];
  return row ? String(row.Value || '').trim() : '';
}

function pushEnabled_() {
  return String(pushSetting_('push_enabled') || '').toLowerCase() === 'true';
}

/** Idempotently create the Settings rows the push pipeline needs (safe on live spreadsheets). */
function ensurePushConfig_() {
  var defaults = {
    push_enabled: 'false',
    push_worker_url: '',
    push_shared_secret: '',
    push_vapid_public_key: '',
    push_reminder_advance_min: String(CONFIG.PUSH_REMINDER_ADVANCE_MIN)
  };
  CONFIG.PUSH_SETTINGS_KEYS.forEach(function (key) {
    if (!findOneByField(SHEET.SETTINGS, 'Key', key)) {
      appendRow(SHEET.SETTINGS, { Key: key, Value: defaults[key] !== undefined ? defaults[key] : '' });
    }
  });
}

function sheetExists_(name) {
  return !!ss_().getSheetByName(name);
}

/* =========================================================
   SUBSCRIPTION CRUD (called from the PWA via /api/rpc)
   ========================================================= */

/** Upsert a Web Push subscription for the current session.
 *  subscription: { endpoint, keys: { p256dh, auth } } as produced by pushManager.subscribe(). */
function savePushSubscription(token, subscription) {
  var s = requireSession(token);
  var sub = subscription || {};
  var endpoint = String(sub.endpoint || '').trim();
  if (!/^https:\/\//.test(endpoint)) throw new Error('Endpoint push tidak valid.');
  if (!sub.keys || !sub.keys.p256dh || !sub.keys.auth) throw new Error('Kunci push tidak lengkap.');
  ensureHeaders_(SHEET.PUSH_SUBS, SHEET_HEADERS.PushSubscriptions);
  ensurePushConfig_();
  var existing = getAll(SHEET.PUSH_SUBS).filter(function (r) {
    return String(r.Endpoint) === endpoint;
  })[0];
  if (existing) {
    updateRowByField(SHEET.PUSH_SUBS, 'Endpoint', endpoint, {
      EmployeeID: s.employeeId || '', Username: s.username || '',
      KeysP256dh: sub.keys.p256dh, KeysAuth: sub.keys.auth, LastUsedAt: nowIso()
    });
  } else {
    appendRow(SHEET.PUSH_SUBS, {
      EmployeeID: s.employeeId || '', Username: s.username || '', Endpoint: endpoint,
      KeysP256dh: sub.keys.p256dh, KeysAuth: sub.keys.auth, CreatedAt: nowIso(), LastUsedAt: nowIso()
    });
  }
  return { ok: true };
}

/** Remove a subscription (called when pushManager.subscriptionchange fires or on logout). */
function deletePushSubscription(token, endpoint) {
  var s = requireSession(token);
  var e = String(endpoint || '').trim();
  if (!e || !sheetExists_(SHEET.PUSH_SUBS)) return { ok: true };
  var row = getAll(SHEET.PUSH_SUBS).filter(function (r) { return String(r.Endpoint) === e; })[0];
  if (row) {
    var owned = (s.employeeId && String(row.EmployeeID || '') === String(s.employeeId)) ||
      (String(row.Username || '').toLowerCase() === String(s.username || '').toLowerCase());
    if (!owned) throw new Error('Tidak ada akses ke langganan ini.');
    removePushSubByEndpoint_(e);
  }
  return { ok: true };
}

function removePushSubByEndpoint_(endpoint) {
  var sh = sheet_(SHEET.PUSH_SUBS);
  var head = headers_(sh);
  var idx = head.indexOf('Endpoint');
  if (idx === -1) return;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  var vals = sh.getRange(2, idx + 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]) === String(endpoint)) {
      sh.deleteRow(i + 2);
      break;
    }
  }
  invalidateSheetCache_(SHEET.PUSH_SUBS);
}

/** Test push to the current user's own subscriptions (onboarding/testing helper). */
function sendTestPush(token) {
  var s = requireSession(token);
  var subs = s.employeeId ? pushSubsForEmployeeIds_([s.employeeId]) : [];
  if (!subs.length) subs = pushSubsForUsernames_([s.username]);
  if (!subs.length) throw new Error('Belum ada langganan push untuk akun ini.');
  return notify_(subs, 'Test Feast', 'Notifikasi push berhasil terkirim!', 'dashboard', {
    tag: 'test-' + Date.now(),
    icon: './icons/icon-192.png'
  });
}

/** Admin-only: diagnose push configuration health without sending a real push. */
function pushHealthCheck(token) {
  requireRole(token, ['Administrator']);
  var checks = [];

  // 1. push_enabled
  var enabled = pushEnabled_();
  checks.push({ name: 'push_enabled', ok: enabled, detail: enabled ? 'true' : 'false' });

  // 2. push_worker_url
  var workerUrl = pushSetting_('push_worker_url');
  checks.push({ name: 'push_worker_url', ok: !!workerUrl, detail: workerUrl || '(kosong)' });

  // 3. push_shared_secret (panjang saja, bukan value)
  var secret = pushSetting_('push_shared_secret');
  checks.push({ name: 'push_shared_secret', ok: !!secret, detail: secret ? '(' + secret.length + ' karakter)' : '(kosong)' });

  // 4. push_vapid_public_key
  var vapidKey = pushSetting_('push_vapid_public_key');
  checks.push({ name: 'push_vapid_public_key', ok: !!vapidKey, detail: vapidKey ? '(terkonfigurasi)' : '(kosong)' });

  // 5. Langganan push
  var subCount = 0;
  try { subCount = getAll(SHEET.PUSH_SUBS).length; } catch (e) {}
  checks.push({ name: 'subscriptions', ok: true, detail: subCount + ' langganan aktif' });

  // 6. Trigger reminder
  var triggers = ScriptApp.getProjectTriggers();
  var hasReminder = triggers.filter(function (t) { return t.getHandlerFunction() === 'sendCheckInReminders_'; }).length > 0;
  checks.push({ name: 'reminder_trigger', ok: hasReminder, detail: hasReminder ? 'aktif' : 'tidak ada' });

  // 7. Test koneksi ke Worker (zero-subscription push = hanya tes Bearer auth)
  var workerStatus = '';
  if (workerUrl && secret) {
    try {
      var testRes = UrlFetchApp.fetch(workerUrl.replace(/\/$/, '') + '/api/send-push', {
        method: 'post',
        contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + secret },
        payload: JSON.stringify({ subscriptions: [], title: 'Health', body: '', route: 'dashboard', tag: 'health-check', icon: '' }),
        muteHttpExceptions: true,
        timeoutSeconds: 10
      });
      var code = testRes.getResponseCode();
      workerStatus = code === 200 ? 'ok' : ('HTTP ' + code);
      checks.push({ name: 'worker_sync', ok: code === 200, detail: code === 200 ? 'Secret sinkron' : ('HTTP ' + code + (code === 401 ? ' — secret sheet ≠ env' : '')) });
    } catch (e) {
      workerStatus = 'error';
      checks.push({ name: 'worker_sync', ok: false, detail: 'Worker tidak terjangkau: ' + (e.message || String(e)) });
    }
  } else {
    workerStatus = 'not_configured';
    checks.push({ name: 'worker_sync', ok: false, detail: 'Worker URL atau secret belum dikonfigurasi' });
  }

  return {
    ok: checks.every(function (c) { return c.ok; }),
    checks: checks,
    workerStatus: workerStatus
  };
}

/** Admin: list every stored push subscription (endpoint origin + owner). */
function listPushSubscriptions(token) {
  requireRole(token, ['Administrator']);
  if (!sheetExists_(SHEET.PUSH_SUBS)) return [];
  return getAll(SHEET.PUSH_SUBS).map(function (r) {
    return {
      endpoint: r.Endpoint || '',
      origin: String(r.Endpoint || '').replace(/^https:\/\/([^/]+).*$/, '$1'),
      employeeId: r.EmployeeID || '',
      username: r.Username || '',
      lastUsed: r.LastUsedAt || ''
    };
  });
}

/* =========================================================
   RECIPIENT RESOLUTION
   ========================================================= */

function pushSubsForEmployeeIds_(employeeIds) {
  if (!employeeIds || !employeeIds.length) return [];
  var set = {};
  employeeIds.forEach(function (id) {
    if (id !== undefined && id !== null && id !== '') set[String(id)] = true;
  });
  if (!Object.keys(set).length) return [];
  if (!sheetExists_(SHEET.PUSH_SUBS)) return [];
  return getAll(SHEET.PUSH_SUBS)
    .filter(function (r) { return r.Endpoint && set[String(r.EmployeeID || '')]; })
    .map(function (r) { return { endpoint: r.Endpoint, keys: { p256dh: r.KeysP256dh, auth: r.KeysAuth } }; });
}

function pushSubsForUsernames_(usernames) {
  if (!usernames || !usernames.length) return [];
  var set = {};
  usernames.forEach(function (u) { if (u) set[String(u).toLowerCase()] = true; });
  if (!Object.keys(set).length) return [];
  if (!sheetExists_(SHEET.PUSH_SUBS)) return [];
  return getAll(SHEET.PUSH_SUBS)
    .filter(function (r) { return r.Endpoint && set[String(r.Username || '').toLowerCase()]; })
    .map(function (r) { return { endpoint: r.Endpoint, keys: { p256dh: r.KeysP256dh, auth: r.KeysAuth } }; });
}

/** Subscriptions matching an announcement audience ('ALL' or JSON dept array).
 *  Unlike pushSubsForEmployeeIds_, this includes accounts without EmployeeID
 *  (e.g. seed Administrator with EmployeeID '') by also matching Users.Department.
 *  'ALL' returns every stored subscription. */
function pushSubsForAnnouncementAudience_(audience) {
  if (!sheetExists_(SHEET.PUSH_SUBS)) return [];
  var allSubs = getAll(SHEET.PUSH_SUBS).filter(function (r) { return r.Endpoint && r.KeysP256dh && r.KeysAuth; });
  if (!allSubs.length) return [];
  var aud = String(audience || 'ALL').trim();
  if (!aud || aud === 'ALL') {
    return allSubs.map(function (r) { return { endpoint: r.Endpoint, keys: { p256dh: r.KeysP256dh, auth: r.KeysAuth } }; });
  }
  var arr = null;
  try { arr = JSON.parse(aud); } catch (e) { arr = [aud]; }
  if (!Array.isArray(arr) || !arr.length) return [];
  var empDept = {};
  try { cachedGetAll_(SHEET.EMPLOYEES).forEach(function (e) { empDept[String(e.EmployeeID)] = e.Department; }); } catch (e) {}
  var userDept = {};
  try { getAll(SHEET.USERS).forEach(function (u) { userDept[String(u.Username || '').toLowerCase()] = u.Department; }); } catch (e) {}
  return allSubs.filter(function (r) {
    var d1 = empDept[String(r.EmployeeID || '')];
    if (d1 && arr.indexOf(d1) !== -1) return true;
    var d2 = userDept[String(r.Username || '').toLowerCase()];
    if (d2 && arr.indexOf(d2) !== -1) return true;
    return false;
  }).map(function (r) { return { endpoint: r.Endpoint, keys: { p256dh: r.KeysP256dh, auth: r.KeysAuth } }; });
}

/** Usernames of every active Administrator/Manager account (late-notification audience). */
function managerUsernames_() {
  var roles = ['Administrator', 'Manager'];
  return getAll(SHEET.USERS)
    .filter(function (u) { return u.Active && roles.indexOf(u.Role) !== -1; })
    .map(function (u) { return u.Username; });
}

function isOffShiftCode_(code) {
  return PUSH_OFF_SHIFT_CODES.indexOf(String(code || '').toUpperCase()) !== -1;
}

function requestTypeLabel_(t) {
  var map = { Leave: 'Cuti', Overtime: 'Lembur', Correction: 'Koreksi Absensi', PH: 'PH', ChangeShift: 'Perubahan Shift', SickLeave: 'Sakit', ShiftSwap: 'Tukar Shift', EarlyLeave: 'Pulang Awal' };
  return map[t] || String(t || '');
}

/* =========================================================
   SENDING â€” never throws; a push failure must not roll back the
   business operation that triggered it.
   ========================================================= */

function notify_(subs, title, body, route, options) {
  try {
    if (!pushEnabled_()) return { ok: false, reason: 'push disabled' };
    if (!subs || !subs.length) return { ok: false, reason: 'no subscriptions' };
    var workerUrl = pushSetting_('push_worker_url');
    if (!workerUrl) return { ok: false, reason: 'no worker url' };
    var secret = pushSetting_('push_shared_secret');
    var res = UrlFetchApp.fetch(workerUrl.replace(/\/$/, '') + '/api/send-push', {
      method: 'post',
      contentType: 'application/json',
      headers: secret ? { Authorization: 'Bearer ' + secret } : {},
      payload: JSON.stringify({
        subscriptions: subs,
        title: String(title || 'Feast'),
        body: String(body || ''),
        route: String(route || 'dashboard'),
        tag: String((options && options.tag) || 'feast'),
        icon: String((options && options.icon) || 'https://i.imgur.com/vTvWUdQ.png')
      }),
      muteHttpExceptions: true,
      timeoutSeconds: 50
    });
    var resBody = res.getContentText();
    var parsed = null;
    try {
      parsed = JSON.parse(resBody);
      (parsed.expired || []).forEach(function (ep) {
        if (ep) removePushSubByEndpoint_(String(ep));
      });
    } catch (e) { /* non-JSON worker response â€” ignore */ }
    var code = res.getResponseCode();
    var hasCounts = parsed && parsed.sent !== undefined && !isNaN(Number(parsed.sent));
    var sent = hasCounts ? Number(parsed.sent) : undefined;
    var total = parsed && parsed.total !== undefined && !isNaN(Number(parsed.total))
      ? Number(parsed.total) : subs.length;
    var ok = code === 200 && (!hasCounts || sent > 0);
    var reason = '';
    if (!ok) {
      reason = parsed && (parsed.error || parsed.reason)
        ? String(parsed.error || parsed.reason)
        : (hasCounts ? 'Tidak ada perangkat yang menerima push (' + sent + '/' + total + ').' : 'HTTP ' + code);
    }
    // Keep delivery counts, not the raw response (which may contain expired endpoints).
    return { ok: ok, code: code, sent: sent, total: total, reason: reason };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'push failed' };
  }
}

function notifyEmployees_(employeeIds, title, body, route, options) {
  var subs = pushSubsForEmployeeIds_(employeeIds);
  if (!subs.length && employeeIds && employeeIds.length) {
    var usernames = [];
    employeeIds.forEach(function (id) {
      if (!id) return;
      var u = findOneByField(SHEET.USERS, 'EmployeeID', id);
      if (u && u.Username) usernames.push(u.Username);
    });
    if (usernames.length) subs = pushSubsForUsernames_(usernames);
  }
  return notify_(subs, title, body, route, options);
}

function notifyManagers_(title, body, route, options) {
  return notify_(pushSubsForUsernames_(managerUsernames_()), title, body, route, options);
}

/** Late check-in alert (only fires when status === 'Late'). */
function notifyLateToManager_(employeeId, fullName, lateMin, checkTime) {
  notifyManagers_(
    'Clock-in Telat',
    fullName + ' telat ' + lateMin + ' menit (clock-in ' + checkTime + ').',
    'attendance',
    { tag: 'late-' + employeeId + '-' + fmtDateOnly(new Date()) }
  );
}

/* =========================================================
   CHECK-IN REMINDER â€” time-driven trigger (every 15 min)
   ========================================================= */

/** EmployeeIDs that have already checked in today (Date column scanned + normalized). */
function checkedInToday_() {
  var map = {};
  var sh = sheet_(SHEET.ATTENDANCE);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return map;
  var head = headers_(sh);
  var eIdx = head.indexOf('EmployeeID');
  var dIdx = head.indexOf('Date');
  var cIdx = head.indexOf('CheckInTime');
  if (eIdx === -1 || dIdx === -1 || cIdx === -1) return map;
  var todayKey = fmtDateOnly(new Date());
  var data = sh.getRange(2, 1, lastRow - 1, head.length).getValues();
  for (var i = 0; i < data.length; i++) {
    var empId = String(data[i][eIdx] || '').trim();
    if (!empId) continue;
    if (fmtDateOnly(data[i][dIdx]) !== todayKey) continue;
    if (data[i][cIdx]) map[empId] = true;
  }
  return map;
}

/** Per-date check-in/check-out presence maps for one attendance date.
 *  Returns { in: {empId:true}, out: {empId:true} }. Used by clock-out reminders. */
function attendanceFlagsForDate_(dateStr) {
  var out = { in: {}, out: {} };
  var sh = sheet_(SHEET.ATTENDANCE);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return out;
  var head = headers_(sh);
  var eIdx = head.indexOf('EmployeeID');
  var dIdx = head.indexOf('Date');
  var ciIdx = head.indexOf('CheckInTime');
  var coIdx = head.indexOf('CheckOutTime');
  if (eIdx === -1 || dIdx === -1 || ciIdx === -1 || coIdx === -1) return out;
  var data = sh.getRange(2, 1, lastRow - 1, head.length).getValues();
  for (var i = 0; i < data.length; i++) {
    if (fmtDateOnly(data[i][dIdx]) !== dateStr) continue;
    var empId = String(data[i][eIdx] || '').trim();
    if (!empId) continue;
    if (data[i][ciIdx]) out.in[empId] = true;
    if (data[i][coIdx]) out.out[empId] = true;
  }
  return out;
}

/** Send "time to clock out" pushes:
 *  - BEFORE: X minutes before shift end (advance window) for anyone checked in but not yet out.
 *  - AFTER: for a grace window (60 min) after shift end for anyone still not clocked out.
 *  Overnight shifts (end time < start time, e.g. E2 17:00-01:00) end on the next calendar
 *  day, so they are evaluated against YESTERDAY's roster during the early-morning window.
 *  A per-(day,employee,kind) PropertiesService marker prevents duplicate sends. */
function sendCheckOutReminders_() {
  return sendCheckOutRemindersAt_(new Date());
}

function sendCheckOutRemindersAt_(now) {
  if (!pushEnabled_()) return { ok: false, reason: 'push disabled' };
  ensurePushConfig_();
  var advanceMin = Number(pushSetting_('push_reminder_advance_min')) || CONFIG.PUSH_REMINDER_ADVANCE_MIN;
  var plan = planCheckOutReminders_(now, advanceMin);
  var due = plan.due || [];

  var sent = 0;
  due.forEach(function (d) {
    var msg = d.kind === 'before'
      ? 'Shift ' + d.shiftName + ' (' + d.end + ') selesai ' + advanceMin + ' menit lagi. Jangan lupa clock-out.'
      : 'Shift ' + d.shiftName + ' (' + d.end + ') sudah selesai. Anda belum clock-out.';
    var res = notifyEmployees_(
      [d.id],
      d.kind === 'before' ? 'Waktunya Check-out' : 'Belum Check-out',
      msg,
      'attendance',
      { tag: 'remindout-' + plan.todayKey + '-' + d.id + '-' + d.kind, icon: './icons/icon-192.png' }
    );
    if (res && res.ok) {
      sent++;
      if (plan.sentMap.ids.indexOf(d.key) === -1) {
        plan.sentMap.ids.push(d.key);
        kvPutJson_('push_rem_out_done', plan.sentMap, 3600);
      }
    }
  });
  return { ok: sent > 0, due: due.length, sent: sent };
}

/** Pure planning (no side effects, no sends) â€” computes who is due for a clock-out
 *  reminder at `now` and updates the dedup marker map. Used by sendCheckOutRemindersAt_
 *  and by the admin debug RPC (dry run). */
function planCheckOutReminders_(now, advanceMin) {
  var graceMin = 60;
  var todayKey = fmtDateOnly(now);
  var hm = Utilities.formatDate(now, Session.getScriptTimeZone() || 'Asia/Makassar', 'HH:mm');
  var nowMin = Number(hm.split(':')[0]) * 60 + Number(hm.split(':')[1]);
  var sentMapKey = 'push_rem_out_done';
  var sentMap = kvGetJson_(sentMapKey) || { day: '', ids: [] };
  if (sentMap.day !== todayKey) sentMap = { day: todayKey, ids: [] };

  var yesterday = new Date(now.getTime() - 86400000);
  var yestKey = fmtDateOnly(yesterday);
  var columns = findDateColumns_([now, yesterday]);
  var missingDates = [];
  if (!columns[todayKey]) missingDates.push(now);
  if (!columns[yestKey]) missingDates.push(yesterday);
  var archivedShifts = missingDates.length ? archivedRosterShifts_(missingDates) : {};
  var rows = cachedEmployeeRows_();
  var allEmps = cachedGetAll_(SHEET.EMPLOYEES).filter(function (e) { return e.Active; });
  var empById = {};
  allEmps.forEach(function (e) { empById[String(e.EmployeeID)] = e; });

  var stateToday = attendanceFlagsForDate_(todayKey);
  var stateYest = attendanceFlagsForDate_(yestKey);

  var due = [];
  function pushDue(empId, name, shiftName, endTime, kind) {
    var key = 'co:' + todayKey + ':' + empId + ':' + kind;
    if (sentMap.ids.indexOf(key) !== -1) return;
    due.push({ key: key, id: empId, name: name, shiftName: shiftName, end: endTime, kind: kind });
  }
  function shiftCodeFor(row, dateKey) {
    var col = columns[dateKey];
    if (col) return row.cells[col - 1] || '';
    return (archivedShifts[dateKey] && archivedShifts[dateKey][String(row.employeeId)]) || '';
  }

  rows.forEach(function (r) {
    if (!r.employeeId) return;
    var emp = empById[String(r.employeeId)];
    if (!emp) return;
    var empId = String(r.employeeId);

    /* Pass 1 â€” shift hari ini. Normal shift ends today; overnight shift (end < start)
       ends on the NEXT calendar day, so its BEFORE window is evaluated here against
       endAbs = end + 1440 (e.g. E1 ends 00:00 -> remind 23:45-23:59 tonight), while its
       AFTER window is handled by Pass 2 tomorrow. Only remind after check-in. */
    var codeToday = String(shiftCodeFor(r, todayKey)).trim().toUpperCase();
    if (codeToday && !isOffShiftCode_(codeToday)) {
      var shift = shiftByCode_(codeToday);
      if (shift && shift.EndTime && shift.StartTime && stateToday.in[empId] && !stateToday.out[empId]) {
        var em = Number(shift.EndTime.split(':')[0]) * 60 + Number(shift.EndTime.split(':')[1]);
        var st = Number(shift.StartTime.split(':')[0]) * 60 + Number(shift.StartTime.split(':')[1]);
        var emAbs = em < st ? em + 1440 : em;
        if (nowMin >= emAbs - advanceMin && nowMin < emAbs) pushDue(empId, emp.FullName, shift.Name, shift.EndTime, 'before');
        if (emAbs <= 1439 && nowMin >= emAbs && nowMin < emAbs + graceMin) pushDue(empId, emp.FullName, shift.Name, shift.EndTime, 'after');
      }
    }

    /* Pass 2 â€” shift kemarin yang overnight (end < start), berakhir dini hari ini. */
    var codeYest = String(shiftCodeFor(r, yestKey)).trim().toUpperCase();
    if (codeYest && !isOffShiftCode_(codeYest)) {
      var shiftY = shiftByCode_(codeYest);
      if (shiftY && shiftY.EndTime && shiftY.StartTime && stateYest.in[empId] && !stateYest.out[empId]) {
        var emY = Number(shiftY.EndTime.split(':')[0]) * 60 + Number(shiftY.EndTime.split(':')[1]);
        var stY = Number(shiftY.StartTime.split(':')[0]) * 60 + Number(shiftY.StartTime.split(':')[1]);
        if (emY < stY) {
          if (nowMin >= emY - advanceMin && nowMin < emY) pushDue(empId, emp.FullName, shiftY.Name, shiftY.EndTime, 'before');
          if (nowMin >= emY && nowMin < emY + graceMin) pushDue(empId, emp.FullName, shiftY.Name, shiftY.EndTime, 'after');
        }
      }
    }
  });

  return { todayKey: todayKey, sentMap: sentMap, due: due };
}


/** Send "it's time to check in" pushes for shift starts within the advance window.
 *  Skips off-shift codes and anyone already checked in. The sent marker is written
 *  only after the push service accepts at least one delivery, allowing retries. */
function sendCheckInReminders_() {
  selfHealWarmupTrigger_();
  if (!pushEnabled_()) return { ok: false, reason: 'push disabled' };
  ensurePushConfig_();
  selfHealPushTrigger_();
  var advanceMin = Number(pushSetting_('push_reminder_advance_min')) || CONFIG.PUSH_REMINDER_ADVANCE_MIN;
  var today = new Date();
  var todayKey = fmtDateOnly(today);
  var hm = Utilities.formatDate(today, Session.getScriptTimeZone() || 'Asia/Makassar', 'HH:mm');
  var nowMin = Number(hm.split(':')[0]) * 60 + Number(hm.split(':')[1]);
  var sentMapKey = 'push_rem_done';
  var sentMap = kvGetJson_(sentMapKey) || { day: '', ids: [] };
  if (sentMap.day !== todayKey) { sentMap = { day: todayKey, ids: [] }; }

  var col = findDateColumns_([today])[todayKey];
  var archived = col ? {} : archivedRosterShifts_([today])[todayKey] || {};
  var rows = cachedEmployeeRows_();
  var allEmps = cachedGetAll_(SHEET.EMPLOYEES).filter(function (e) { return e.Active; });
  var empById = {};
  allEmps.forEach(function (e) { empById[String(e.EmployeeID)] = e; });

  var checkedIn = {};
  try { checkedIn = checkedInToday_(); } catch (e) {}

  var due = [];
  rows.forEach(function (r) {
    if (!r.employeeId) return;
    var emp = empById[String(r.employeeId)];
    if (!emp) return;
    var value = col ? r.cells[col - 1] : archived[String(r.employeeId)];
    var code = value ? String(value).trim().toUpperCase() : '';
    if (!code || isOffShiftCode_(code)) return;
    var shift = shiftByCode_(code);
    if (!shift || !shift.StartTime) return;
    var sm = Number(shift.StartTime.split(':')[0]) * 60 + Number(shift.StartTime.split(':')[1]);
    if (nowMin >= sm - advanceMin && nowMin < sm) {
      if (checkedIn[String(r.employeeId)]) return;
      if (sentMap.ids.indexOf(String(r.employeeId)) !== -1) return;
      due.push({ id: String(r.employeeId), name: emp.FullName, shiftName: shift.Name, start: shift.StartTime });
    }
  });

  var sent = 0;
  due.forEach(function (d) {
    var employeeId = String(d.id);
    if (sentMap.ids.indexOf(employeeId) !== -1) return;
    var res = notifyEmployees_(
      [d.id],
      'Waktunya Check-in',
      'Shift ' + d.shiftName + ' (' + d.start + ') dimulai ' + advanceMin + ' menit lagi. Jangan lupa check-in.',
      'attendance',
      { tag: 'reminder-' + todayKey + '-' + d.id }
    );
    if (res && res.ok) {
      sent++;
      sentMap.ids.push(employeeId);
      kvPutJson_(sentMapKey, sentMap, 3600);
    }
  });

  /* Clock-out reminders ride the same 15-minute trigger. */
  var checkOutResult = null;
  try { checkOutResult = sendCheckOutReminders_(); } catch (e) {
    Logger.log('sendCheckOutReminders_ ERROR: ' + (e && e.stack ? e.stack : String(e)));
  }
  return { ok: sent > 0, due: due.length, sent: sent, checkOut: checkOutResult };
}

/** Self-heal the reminder trigger to a five-minute cadence without duplicates.
 *  The version marker upgrades an existing 15-minute trigger after deployment. */
function selfHealPushTrigger_() {
  var needsRefresh = kvGet_(PUSH_REMINDER_TRIGGER_VERSION_KEY_) !== PUSH_REMINDER_TRIGGER_VERSION_;
  var triggers = ScriptApp.getProjectTriggers();
  var found = false;
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'sendCheckInReminders_') {
      if (needsRefresh || found) { ScriptApp.deleteTrigger(triggers[i]); }
      else found = true;
    }
  }
  if (needsRefresh || !found) {
    ScriptApp.newTrigger('sendCheckInReminders_').timeBased().everyMinutes(5).create();
  }
  kvPut_(PUSH_REMINDER_TRIGGER_VERSION_KEY_, PUSH_REMINDER_TRIGGER_VERSION_);
  selfHealWarmupTrigger_();
}

/** Keep the GAS instance warm so the first RPC of a session is fast, not a cold start. */
function warmup_() {
  try { cachedGetAll_(SHEET.EMPLOYEES); } catch (e) {}
  try { cachedGetAll_(SHEET.SHIFTS); } catch (e) {}
  try { cachedGetAll_(SHEET.USERS); } catch (e) {}   // Pre-warm untuk login cepat
  try { cachedGetAll_(SHEET.SETTINGS); } catch (e) {} // Pre-warm untuk GPS config
  try { CacheService.getScriptCache().get('warmup'); } catch (e) {}
  return { ok: true };
}

/** Self-heal: ensure a 5-minute warmup trigger exists without duplicates. */
function selfHealWarmupTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  var found = false;
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'warmup_') {
      if (found) { ScriptApp.deleteTrigger(triggers[i]); }
      else found = true;
    }
  }
  if (!found) ScriptApp.newTrigger('warmup_').timeBased().everyMinutes(5).create();
}

/** One-time setup: (re)create the five-minute reminder trigger. Run from the Apps Script editor. */
function setupPushTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sendCheckInReminders_' || t.getHandlerFunction() === 'warmup_') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendCheckInReminders_').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('warmup_').timeBased().everyMinutes(5).create();
  kvPut_(PUSH_REMINDER_TRIGGER_VERSION_KEY_, PUSH_REMINDER_TRIGGER_VERSION_);
  return 'OK: reminder trigger (5 min) + warmup trigger (5 min) active.';
}

/** Admin: inspect the project's time-driven triggers (reminder verification). */
function listPushTriggers(token) {
  requireRole(token, ['Administrator']);
  return ScriptApp.getProjectTriggers().map(function (t) {
    return {
      handler: t.getHandlerFunction(),
      type: String(t.getEventType()),
      interval: t.getIntervalMinutes ? t.getIntervalMinutes() : ''
    };
  });
}

/** Admin: (re)create the 15-minute check-in reminder trigger from the app itself. */
function setupPushTriggersRpc(token) {
  requireRole(token, ['Administrator']);
  return setupPushTriggers();
}
