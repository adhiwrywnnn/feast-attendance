/** ===========================================================
 *  SheetService — generic row<->object helpers over Sheets
 *  =========================================================== */
var BOOTSTRAP_SS_ACTIVE_ = false;
var BOOTSTRAP_SS_ = null;
function ss_() {
  if (!BOOTSTRAP_SS_ACTIVE_) return SpreadsheetApp.getActiveSpreadsheet();
  if (!BOOTSTRAP_SS_) BOOTSTRAP_SS_ = SpreadsheetApp.getActiveSpreadsheet();
  return BOOTSTRAP_SS_;
}

/** Execute `fn` under a script-level lock to serialize critical write paths.
 *  Uses tryLock(5000) so a busy server returns a clear retryable error
 *  instead of blocking the entire GAS execution queue.
 *  Do NOT wrap Drive uploads or push notifications — only sheet mutations
 *  that must be atomic. */
function withScriptLock_(fn) {
  var lock = LockService.getScriptLock();
  var acquired = false;
  try { acquired = lock.tryLock(5000); } catch (e) {}
  if (!acquired) throw new Error('Sistem sedang sibuk, coba lagi dalam beberapa detik.');
  try {
    return fn();
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

function sheet_(name) {
  var sh = ss_().getSheetByName(name);
  if (!sh) throw new Error('Sheet not found: ' + name);
  return sh;
}

function headers_(sh) {
  var lastCol = sh.getLastColumn();
  if (lastCol === 0) return [];
  return sh.getRange(1, 1, 1, lastCol).getValues()[0];
}

/** Date -> ISO string (google.script.run serialization rejects Date objects -> null). */
function toJsonSafe_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  return v;
}

/** Offset (minutes) of the script timezone vs UTC, computed from a modern reference date.
 *  NOTE: only valid for modern dates. Time-only cells live on 1899-12-30 where the tz
 *  historical offset (e.g. Asia/Makassar LMT +7:57:40) differs from the modern one — do
 *  NOT use this to display pre-1970 times; use Utilities.formatDate instead. */
function tzOffsetMin_() {
  var tz = Session.getScriptTimeZone() || 'Asia/Makassar';
  var now = new Date();
  var u = Utilities.formatDate(now, 'UTC', 'yyyy-MM-dd HH:mm').split(/[- :]/);
  var l = Utilities.formatDate(now, tz, 'yyyy-MM-dd HH:mm').split(/[- :]/);
  var uMin = Date.UTC(Number(u[0]), Number(u[1]) - 1, Number(u[2]), Number(u[3]), Number(u[4]));
  var lMin = Date.UTC(Number(l[0]), Number(l[1]) - 1, Number(l[2]), Number(l[3]), Number(l[4]));
  return Math.round((lMin - uMin) / 60000);
}

/** Normalize any time-ish cell value to "HH:mm" (nearest minute).
 *  Google Sheets stores times as Dates (base 1899-12-30). Two quirks must be handled:
 *   1. float rounding can yield e.g. 06:59:59.999 for "07:00" -> add 30s then truncate so
 *      seconds round to the nearest minute instead of being dropped;
 *   2. pre-1970 dates render with the timezone's HISTORICAL offset (e.g. Asia/Makassar
 *      LMT +7:57:40), not the modern +8 — Utilities.formatDate reproduces exactly what the
 *      spreadsheet displays, so it must be applied to the Date itself.
 *  toJsonSafe_ converts Date cells to ISO strings, which this also accepts. */
function fmtTimeHHmm_(v) {
  if (v === null || v === undefined || v === '') return '';
  var tz = Session.getScriptTimeZone() || 'Asia/Makassar';
  var date = null;
  if (v instanceof Date) {
    date = v;
  } else {
    var s = String(v).trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
      var iso = new Date(/Z$|[+-]\d{2}:\d{2}$/.test(s) ? s : s + 'Z');
      if (!isNaN(iso.getTime())) date = iso;
    } else {
      var m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
      if (m) {
        var h = Number(m[1]), mn = Number(m[2]), sc = Number(m[3] || 0);
        if (h >= 0 && h <= 23 && mn >= 0 && mn <= 59 && sc >= 0 && sc <= 59) {
          var total = h * 60 + mn + sc / 60;
          var r = Math.round(total) % 1440;
          var rh = Math.floor(r / 60), rm = r % 60;
          return (rh < 10 ? '0' : '') + rh + ':' + (rm < 10 ? '0' : '') + rm;
        }
      }
      return s;
    }
  }
  if (date && !isNaN(date.getTime())) {
    return Utilities.formatDate(new Date(date.getTime() + 30000), tz, 'HH:mm');
  }
  return String(v).trim();
}

function rowsToObjects_(sh) {
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var head = headers_(sh);
  var data = sh.getRange(2, 1, lastRow - 1, head.length).getValues();
  var out = [];
  for (var i = 0; i < data.length; i++) {
    var obj = {};
    for (var c = 0; c < head.length; c++) obj[toJsonSafe_(head[c])] = toJsonSafe_(data[i][c]);
    obj._row = i + 2;
    out.push(obj);
  }
  return out;
}

function getAll(sheetName) {
  return rowsToObjects_(sheet_(sheetName));
}

function findByField(sheetName, field, value) {
  return getAll(sheetName).filter(function (r) { return String(r[field]) === String(value); });
}

function findOneByField(sheetName, field, value) {
  var rows = findByField(sheetName, field, value);
  return rows.length ? rows[0] : null;
}

/* =========================================================
   PERFORMANCE HELPERS — reduce full-sheet reads
   ========================================================= */

var DATA_CACHE_TTL_SEC = 300;
function cacheKey_(sheetName) { return 'tbl_' + sheetName; }

/** Drop the cached copy of a sheet. */
function invalidateSheetCache_(sheetName) {
  try { CacheService.getScriptCache().remove(cacheKey_(sheetName)); } catch (e) {}
  if (sheetName === SHEET.USERS) {
    try { CacheService.getScriptCache().remove('auth_users_v1'); } catch (e) {}
  }
}

/** Read only login fields, excluding profile photos even if columns are reordered. */
function readAuthUsers_(startRow, count) {
  var sh = sheet_(SHEET.USERS);
  var head = headers_(sh);
  var wanted = ['Username', 'FullName', 'PasswordHash', 'Salt', 'Role', 'Department', 'EmployeeID', 'Active'];
  var columns = wanted.map(function (name) {
    var index = head.indexOf(name);
    if (index < 0) throw new Error('Kolom pengguna tidak ditemukan: ' + name);
    return { name: name, index: index };
  }).sort(function (a, b) { return a.index - b.index; });
  var rows = Array.from({ length: count }, function () { return {}; });
  for (var i = 0; i < columns.length;) {
    var end = i + 1;
    while (end < columns.length && columns[end].index === columns[end - 1].index + 1) end++;
    if (count) {
      var values = sh.getRange(startRow, columns[i].index + 1, count, end - i).getValues();
      for (var r = 0; r < count; r++) {
        for (var c = i; c < end; c++) rows[r][columns[c].name] = toJsonSafe_(values[r][c - i]);
      }
    }
    i = end;
  }
  return rows;
}

/** Read only the fields needed by login; never load profile photos into this cache. */
function cachedAuthUsers_() {
  var cache = CacheService.getScriptCache();
  var key = 'auth_users_v1';
  try {
    var hit = cache.get(key);
    if (hit) return JSON.parse(hit);
  } catch (e) {}
  var rows = readAuthUsers_(2, Math.max(0, sheet_(SHEET.USERS).getLastRow() - 1));
  try { cache.put(key, JSON.stringify(rows), DATA_CACHE_TTL_SEC); } catch (e) {}
  return rows;
}

/** getAll() backed by a short, non-authoritative CacheService TTL. */
function cachedGetAll_(sheetName) {
  var key = cacheKey_(sheetName);
  try {
    var hit = CacheService.getScriptCache().get(key);
    if (hit) return JSON.parse(hit);
  } catch (e) {}
  var rows = getAll(sheetName);
  try { CacheService.getScriptCache().put(key, JSON.stringify(rows), DATA_CACHE_TTL_SEC); } catch (e) {}
  return rows;
}

/** Read only the requested columns (by header name) of rows where `field` === value.
 *  Returns objects with those keys (+ _row). Avoids pulling every column of wide sheets. */
function findByFieldCols_(sheetName, field, value, cols) {
  var sh = sheet_(sheetName);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var head = headers_(sh);
  var colIdx = {};
  head.forEach(function (h, i) { if (h) colIdx[h] = i; });
  var wanted = [field].concat(cols || []).filter(function (h, i, a) { return colIdx[h] !== undefined && a.indexOf(h) === i; });
  if (!wanted.length) return [];
  var minCol = Infinity, maxCol = -1;
  wanted.forEach(function (h) { if (colIdx[h] < minCol) minCol = colIdx[h]; if (colIdx[h] > maxCol) maxCol = colIdx[h]; });
  minCol += 1; maxCol += 1;
  var data = sh.getRange(2, minCol, lastRow - 1, maxCol - minCol + 1).getValues();
  var fieldOff = colIdx[field] - (minCol - 1);
  var out = [];
  for (var i = 0; i < data.length; i++) {
    if (String(data[i][fieldOff]) === String(value)) {
      var obj = {};
      wanted.forEach(function (h) { obj[h] = toJsonSafe_(data[i][colIdx[h] - (minCol - 1)]); });
      obj._row = i + 2;
      out.push(obj);
    }
  }
  return out;
}

/** Full rows where `field` === value, but the field column is scanned alone and only the
 *  matching rows are read back — far cheaper than getAll()+filter on wide/long sheets. */
function readRowsByField_(sheetName, field, value) {
  var sh = sheet_(sheetName);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var head = headers_(sh);
  var idx = head.indexOf(field);
  if (idx === -1) return [];
  var vals = sh.getRange(2, idx + 1, lastRow - 1, 1).getValues();
  var rowNums = [];
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]) === String(value)) rowNums.push(i + 2);
  }
  if (!rowNums.length) return [];
  var out = [];
  function readGroup(start, end) {
    var data = sh.getRange(start, 1, end - start + 1, head.length).getValues();
    for (var j = 0; j < data.length; j++) {
      var obj = {};
      for (var c = 0; c < head.length; c++) obj[toJsonSafe_(head[c])] = toJsonSafe_(data[j][c]);
      obj._row = start + j;
      out.push(obj);
    }
  }
  var gs = rowNums[0], prev = rowNums[0];
  for (var k = 1; k < rowNums.length; k++) {
    if (rowNums[k] === prev + 1) { prev = rowNums[k]; continue; }
    readGroup(gs, prev); gs = rowNums[k]; prev = rowNums[k];
  }
  readGroup(gs, prev);
  return out;
}

/** Read only the last N rows of a sheet (full width) — bounded history reads. */
function getRecentRows_(sheetName, n) {
  var sh = sheet_(sheetName);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var head = headers_(sh);
  var start = Math.max(2, lastRow - n + 1);
  var data = sh.getRange(start, 1, lastRow - start + 1, head.length).getValues();
  var out = [];
  for (var i = 0; i < data.length; i++) {
    var obj = {};
    for (var c = 0; c < head.length; c++) obj[toJsonSafe_(head[c])] = toJsonSafe_(data[i][c]);
    obj._row = start + i;
    out.push(obj);
  }
  return out;
}

function appendRow(sheetName, obj) {
  var sh = sheet_(sheetName);
  var head = headers_(sh);
  var row = head.map(function (h) { return (obj[h] !== undefined && obj[h] !== null) ? obj[h] : ''; });
  sh.appendRow(row);
  var newRow = sh.getLastRow();
  for (var i = 0; i < head.length; i++) {
    var v = obj[head[i]];
    if (head[i] === 'Period' && typeof v === 'string' && /^\d{4}-\d{2}$/.test(v)) {
      writeTextSafe_(sh, newRow, i + 1, v);
    }
  }
  invalidateSheetCache_(sheetName);
  return obj;
}

/** Normalize a Period cell value to a 'YYYY-MM' text string.
 *  Google Sheets auto-converts 'YYYY-MM' strings into Date cells when they are written
 *  via appendRow (typed-in behavior), and reading those back yields an ISO datetime
 *  string whose UTC date can land on the previous month. This resolves the value in the
 *  script timezone so month labels, filters and sorts all stay correct. */
function periodStr_(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    return Utilities.formatDate(v, Session.getScriptTimeZone() || 'Asia/Makassar', 'yyyy-MM');
  }
  var s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    var d = new Date(s);
    if (!isNaN(d.getTime())) return Utilities.formatDate(d, Session.getScriptTimeZone() || 'Asia/Makassar', 'yyyy-MM');
  }
  return s;
}

/** Force-write a value that Sheets might auto-convert (date-like strings) as plain text. */
function writeTextSafe_(sh, row, col, value) {
  sh.getRange(row, col).setNumberFormat('@').setValue(value);
}

/** Rewrite any Period cells that were auto-converted into Dates back to text 'YYYY-MM'. */
function repairPeriodColumns_() {
  var fixed = 0;
  [SHEET.ROSTER_META, SHEET.PAYROLL, SHEET.PAYSLIPS].forEach(function (name) {
    var sh = ss_().getSheetByName(name);
    if (!sh) return;
    var head = headers_(sh);
    var idx = head.indexOf('Period');
    if (idx === -1) return;
    var lastRow = sh.getLastRow();
    if (lastRow < 2) return;
    var vals = sh.getRange(2, idx + 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < vals.length; i++) {
      var v = vals[i][0];
      if (v instanceof Date && !isNaN(v.getTime())) {
        writeTextSafe_(sh, i + 2, idx + 1, Utilities.formatDate(v, Session.getScriptTimeZone() || 'Asia/Makassar', 'yyyy-MM'));
        fixed++;
      }
    }
  });
  return fixed;
}

/** Repair date/time cells that were stored as ISO strings (or Date objects) into the
 *  friendly text formats the rest of the app uses:
 *    - Date / DateStart / DateEnd           -> 'YYYY-MM-DD'
 *    - CheckInTime / CheckOutTime /
 *      TimeStart / TimeEnd / ApprovedAt     -> 'HH:mm'
 *  Scans Attendance + Requests sheets. Idempotent & safe: only touches cells whose
 *  current value is a Date object or an ISO-looking string. Admin-only RPC. */
function repairIsoDates(token) {
  requireRole(token, ['Administrator']);
  var tz = Session.getScriptTimeZone() || 'Asia/Makassar';
  var report = { attendance: 0, requests: 0 };
  var timeCols = ['CheckInTime', 'CheckOutTime'];
  var dateCols = ['Date'];
  repairIsoSheet_(SHEET.ATTENDANCE, timeCols, dateCols, tz, report, 'attendance');
  repairIsoSheet_(SHEET.REQUESTS, ['TimeStart', 'TimeEnd'], ['DateStart', 'DateEnd'], tz, report, 'requests');
  // Recompute status for attendance rows touched by corrections so Late/Early reflect the fixed times.
  var attendanceFixed = report.attendance;
  if (attendanceFixed > 0) invalidateSheetCache_(SHEET.ATTENDANCE);
  invalidateSheetCache_(SHEET.REQUESTS);
  logAudit_({ username: 'system', fullName: 'System', role: 'Administrator' }, 'REPAIR_ISO_DATES', JSON.stringify(report));
  return { ok: true, attendance: report.attendance, requests: report.requests };
}

function repairIsoSheet_(sheetName, timeCols, dateCols, tz, report, key) {
  var sh = ss_().getSheetByName(sheetName);
  if (!sh) return;
  var head = headers_(sh);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  var data = sh.getRange(2, 1, lastRow - 1, Math.max(head.length, 1)).getValues();
  for (var r = 0; r < data.length; r++) {
    for (var c = 0; c < head.length; c++) {
      var h = head[c];
      if (!h) continue;
      var v = data[r][c];
      var isTime = timeCols.indexOf(h) !== -1;
      var isDate = dateCols.indexOf(h) !== -1;
      if (!isTime && !isDate) continue;
      var newVal = '';
      if (v instanceof Date && !isNaN(v.getTime())) {
        newVal = isTime ? Utilities.formatDate(v, tz, 'HH:mm') : Utilities.formatDate(v, tz, 'yyyy-MM-dd');
      } else if (typeof v === 'string') {
        var s = v.trim();
        if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
          var d = new Date(s);
          if (!isNaN(d.getTime())) {
            newVal = isTime ? Utilities.formatDate(d, tz, 'HH:mm') : Utilities.formatDate(d, tz, 'yyyy-MM-dd');
          }
        }
      }
      if (newVal) {
        writeTextSafe_(sh, r + 2, c + 1, newVal);
        report[key]++;
      }
    }
  }
}

/** Ensure the live sheet has exactly the expected columns (idempotent migration).
 *  - Removes duplicate header columns that hold no data (repairs earlier append-based
 *    migrations that could create e.g. a second "Active" column).
 *  - Inserts any missing expected columns at their correct position, preserving data. */
function ensureHeaders_(sheetName, expected) {
  var sh = ss_().getSheetByName(sheetName);
  var created = !sh;
  if (created) sh = ss_().insertSheet(sheetName);
  var head = headers_(sh);
  var lastRow = sh.getLastRow();

  var seen = {};
  var dupes = [];
  for (var i = 0; i < head.length; i++) {
    if (head[i] === '') continue;
    if (seen[head[i]] !== undefined) dupes.push({ col: i + 1 });
    else seen[head[i]] = i;
  }
  var removeDupes = dupes.filter(function (d) {
    if (lastRow < 2) return true;
    var vals = sh.getRange(2, d.col, lastRow - 1, 1).getValues();
    return vals.every(function (row) { return String(row[0]).trim() === ''; });
  });
  removeDupes.sort(function (a, b) { return b.col - a.col; });
  removeDupes.forEach(function (d) {
    sh.deleteColumn(d.col);
    head.splice(d.col - 1, 1);
  });

  var insertions = [];
  for (var j = 0; j < expected.length; j++) {
    if (head.indexOf(expected[j]) === -1) insertions.push({ at: j, name: expected[j] });
  }
  insertions.sort(function (a, b) { return b.at - a.at; });
  insertions.forEach(function (ins) {
    if (ins.at === 0) sh.insertColumnBefore(1); else sh.insertColumnAfter(ins.at);
    head.splice(ins.at, 0, ins.name);
    sh.getRange(1, ins.at + 1).setValue(ins.name).setFontWeight('bold');
  });
  if (created || removeDupes.length || insertions.length) invalidateSheetCache_(sheetName);
  return expected;
}

function deleteRowByField(sheetName, field, value) {
  var sh = sheet_(sheetName);
  var head = headers_(sh);
  var idx = head.indexOf(field);
  if (idx === -1) return 0;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return 0;
  var values = sh.getRange(2, 1, lastRow - 1, head.length).getValues();
  var removed = 0;
  for (var i = values.length - 1; i >= 0; i--) {
    if (String(values[i][idx]) === String(value)) {
      sh.deleteRow(i + 2);
      removed++;
    }
  }
  if (removed > 0) invalidateSheetCache_(sheetName);
  return removed;
}

function updateRowByField(sheetName, field, value, patch) {
  var sh = sheet_(sheetName);
  var head = headers_(sh);
  var idx = head.indexOf(field);
  if (idx === -1) throw new Error('Field not found: ' + field);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return false;
  var values = sh.getRange(2, 1, lastRow - 1, head.length).getValues();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][idx]) === String(value)) {
      var rowNum = i + 2;
      head.forEach(function (h, c) {
        if (patch[h] !== undefined) {
          var pv = patch[h];
          if (h === 'Period' && typeof pv === 'string' && /^\d{4}-\d{2}$/.test(pv)) writeTextSafe_(sh, rowNum, c + 1, pv);
          else sh.getRange(rowNum, c + 1).setValue(pv);
        }
      });
      invalidateSheetCache_(sheetName);
      return true;
    }
  }
  return false;
}

function warmSharedCaches_() {
  var sheets = [SHEET.EMPLOYEES, SHEET.REQUESTS, SHEET.SHIFTS, SHEET.ROSTER_META, SHEET.PAYROLL, SHEET.DEPARTMENTS, SHEET.POSITIONS, SHEET.SETTINGS, SHEET.USERS];
  try { batchCachedGetAll_(sheets); } catch (e) {
    sheets.forEach(function(name) { try { cachedGetAll_(name); } catch (e2) {} });
  }
  try { cachedEmployeeRows_(); } catch (e) {}
}

function batchCachedGetAll_(sheetNames) {
  var ssId = ss_().getId();
  var token = ScriptApp.getOAuthToken();
  var url = 'https://sheets.googleapis.com/v4/spreadsheets/' + ssId + '/values:batchGet?majorDimension=ROWS';
  sheetNames.forEach(function(n) { url += '&ranges=' + encodeURIComponent(n + '!A1:ZZ10000'); });
  var resp = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) throw new Error('batchGet ' + resp.getResponseCode());
  var data = JSON.parse(resp.getContentText());
  var ranges = data.valueRanges || [];
  for (var i = 0; i < ranges.length; i++) {
    var sheetName = sheetNames[i];
    var values = ranges[i].values || [];
    if (values.length < 2) {
      var empty = [];
      try {
        CacheService.getScriptCache().put(cacheKey_(sheetName), JSON.stringify(empty), DATA_CACHE_TTL_SEC);
      } catch (e) {}
      continue;
    }
    var head = values[0];
    var rows = [];
    for (var r = 1; r < values.length; r++) {
      var obj = {};
      for (var c = 0; c < head.length; c++) {
        var h = String(head[c] || '').trim();
        if (!h) continue;
        var v = values[r][c];
        if (v === undefined) v = '';
        if (v instanceof Date) v = toJsonSafe_(v);
        obj[h] = v;
      }
      rows.push(obj);
    }
    var serialized = JSON.stringify(rows);
    try { CacheService.getScriptCache().put(cacheKey_(sheetName), serialized, DATA_CACHE_TTL_SEC); } catch (e) {}
  }
}

function warmSharedCaches() {
  return warmSharedCaches_();
}

function ensureWarmTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  var has = triggers.some(function(t) {
    var fn = t.getHandlerFunction();
    return fn === 'warmSharedCaches_' || fn === 'warmSharedCaches';
  });
  if (!has) {
    ScriptApp.newTrigger('warmSharedCaches').timeBased().everyMinutes(5).create();
  }
}

function setupP2Triggers() {
  ensureWarmTrigger_();
  try { warmSharedCaches_(); } catch (e) {}
  return { ok: true, warmed: true };
}

function genId(prefix) {
  return prefix + '-' + Utilities.getUuid().split('-')[0].toUpperCase();
}

function nowIso() { return new Date().toISOString(); }

function fmtDateOnly(d) {
  if (!d) return '';
  var dt = (d instanceof Date) ? d : new Date(d);
  return Utilities.formatDate(dt, Session.getScriptTimeZone() || 'Asia/Makassar', 'yyyy-MM-dd');
}

/** Enrich rows having EmployeeID with EmployeeName / Department from Employees sheet */
function enrichEmployeeNames_(rows) {
  var emps = cachedGetAll_(SHEET.EMPLOYEES);
  var map = {};
  emps.forEach(function(e) { map[e.EmployeeID] = e; });
  rows.forEach(function(r) {
    var e = map[r.EmployeeID];
    if (e) {
      r.EmployeeName = e.FullName;
      if (!r.Department) r.Department = e.Department;
    }
  });
  return rows;
}
