/** ===========================================================
 *  RosterService — wide-grid monthly shift roster
 *  Sheet layout (see Setup.gs setupRosterSheet_()):
 *    Row 1: NAME | EMP ID | <date> | <date> | ...
 *    Row 2: (blank) | (blank) | <day-of-week> | ...
 *    Row 3+: one row per employee, one shift-code cell per date column.
 *  This mirrors an external schedule spreadsheet so shift codes can be
 *  copy-pasted straight across instead of re-entered cell by cell.
 *  =========================================================== */
function tz_() { return Session.getScriptTimeZone() || 'Asia/Makassar'; }

/** date -> 1-indexed column number, only for dates that already have a column. */
function findDateColumns_(dateList) {
  var sh = sheet_(SHEET.ROSTER);
  var lastCol = sh.getLastColumn();
  var map = {};
  if (lastCol >= 3) {
    var headerRow = sh.getRange(1, 3, 1, lastCol - 2).getValues()[0];
    headerRow.forEach(function (v, i) { if (v) map[fmtDateOnly(v)] = i + 3; });
  }
  return map;
}

/** Same as findDateColumns_, but creates any missing date columns (appended to the right). */
function ensureDateColumns_(dateList) {
  var sh = sheet_(SHEET.ROSTER);
  var colMap = findDateColumns_(dateList);
  var nextCol = Math.max(sh.getLastColumn(), 2) + 1;
  dateList.forEach(function (d) {
    var key = fmtDateOnly(d);
    if (!colMap[key]) {
      sh.getRange(1, nextCol).setValue(new Date(d)).setNumberFormat('dd-mmm-yy');
      sh.getRange(2, nextCol).setValue(Utilities.formatDate(new Date(d), tz_(), 'EEE'));
      colMap[key] = nextCol;
      nextCol++;
    }
  });
  return colMap;
}

/** All employee rows currently on the sheet: { name, employeeId, rowNum, cells } */
function getEmployeeRows_() {
  var sh = sheet_(SHEET.ROSTER);
  var lastRow = sh.getLastRow();
  if (lastRow < 3) return [];
  var lastCol = Math.max(sh.getLastColumn(), 2);
  var data = sh.getRange(3, 1, lastRow - 2, lastCol).getValues();
  return data
    .map(function (row, i) { return { name: row[0], employeeId: row[1], rowNum: i + 3, cells: row }; })
    .filter(function (r) { return r.employeeId; });
}

var ROSTER_GRID_CACHE_TTL_SEC = 120;
var ROSTER_GRID_CACHE_TIER2_KEY = 'roster_grid_tier2';
function rosterGridCacheKey_() { return 'roster_grid'; }

/** Drop the cached roster grid copy (called after any cell/column mutation). */
function invalidateRosterGridCache_() {
  try { CacheService.getScriptCache().remove(rosterGridCacheKey_()); } catch (e) {}
  try { PropertiesService.getScriptProperties().deleteProperty(ROSTER_GRID_CACHE_TIER2_KEY); } catch (e) {}
}

/** getEmployeeRows_() with a short TTL — the wide grid is read for dashboard, per-employee
 *  lookups and the roster page, so caching it across calls in the same window is a big win. */
function cachedEmployeeRows_() {
  var cache = CacheService.getScriptCache();
  var key = rosterGridCacheKey_();
  var hit = cache.get(key);
  if (hit) {
    try { return JSON.parse(hit); } catch (e) {}
  }
  try {
    var tier2Raw = PropertiesService.getScriptProperties().getProperty(ROSTER_GRID_CACHE_TIER2_KEY);
    if (tier2Raw) {
      var tier2 = JSON.parse(tier2Raw);
      if (tier2 && tier2.exp && tier2.exp > Date.now() && Array.isArray(tier2.rows)) {
        try { cache.put(key, JSON.stringify(tier2.rows), ROSTER_GRID_CACHE_TTL_SEC); } catch (e) {}
        return tier2.rows;
      }
      try { PropertiesService.getScriptProperties().deleteProperty(ROSTER_GRID_CACHE_TIER2_KEY); } catch (e) {}
    }
  } catch (e) {}
  var rows = getEmployeeRows_().map(function (r) {
    return { name: r.name, employeeId: r.employeeId, rowNum: r.rowNum, cells: r.cells.map(function (v) { return toJsonSafe_(v); }) };
  });
  try { cache.put(key, JSON.stringify(rows), ROSTER_GRID_CACHE_TTL_SEC); } catch (e) {}
  var serialized = JSON.stringify(rows);
  if (serialized.length < 80000) {
    try {
      PropertiesService.getScriptProperties().setProperty(ROSTER_GRID_CACHE_TIER2_KEY, JSON.stringify({ rows: rows, exp: Date.now() + ROSTER_GRID_CACHE_TTL_SEC * 1000 }));
    } catch (e) {}
  }
  return rows;
}

/** Finds an employee's row, creating one at the bottom if it doesn't exist yet. */
function ensureEmployeeRow_(employeeId, fullName) {
  var sh = sheet_(SHEET.ROSTER);
  var existing = getEmployeeRows_().filter(function (r) { return r.employeeId === employeeId; })[0];
  if (existing) return existing.rowNum;
  var newRow = Math.max(sh.getLastRow() + 1, 3);
  sh.getRange(newRow, 1).setValue(fullName);
  sh.getRange(newRow, 2).setValue(employeeId);
  return newRow;
}

/** Single-cell lookup, used by AttendanceService/EmployeeService for "today's shift". */
function getShiftCodeForDate_(employeeId, date) {  var col = findDateColumns_([date])[fmtDateOnly(date)];
  if (!col) return null;
  var row = cachedEmployeeRows_().filter(function (r) { return r.employeeId === employeeId; })[0];
  if (!row) return null;
  return row.cells[col - 1] || null;
}

function getRoster(token, month, year) {
  var s = requirePermission(token, 'roster');
  perfStampAuth_();
  archiveOldRosterColumns_(); // once/day, keeps the wide grid from growing forever
  // Cut-off period: 26th of the previous month -> 25th of the labelled month.
  // e.g. label "August 2026" spans 26 Jul 2026 .. 25 Aug 2026.
  var periodStart = new Date(year, month - 1, 26);
  var periodEnd = new Date(year, month, 25);
  var dateList = [];
  for (var dt = new Date(periodStart); dt.getTime() <= periodEnd.getTime(); dt.setDate(dt.getDate() + 1)) {
    dateList.push(new Date(dt));
  }
  var colMap = findDateColumns_(dateList);

  var employees = cachedGetAll_(SHEET.EMPLOYEES).filter(function (e) { return e.Active; });
  if (s.role === 'Employee') employees = employees.filter(function (e) { return e.EmployeeID === s.employeeId; });

  var rosterRows = cachedEmployeeRows_();
  var rowByEmpId = {};
  rosterRows.forEach(function (r) { rowByEmpId[r.employeeId] = r; });

  var daysInPeriod = dateList.length;
  perfStampSheets_();
  var rows = employees.map(function (emp) {
    var days = {};
    var rrow = rowByEmpId[emp.EmployeeID];
    for (var i = 0; i < daysInPeriod; i++) {
      var key = fmtDateOnly(dateList[i]);
      var col = colMap[key];
      var val = (rrow && col) ? (rrow.cells[col - 1] || '') : '';
      days[i + 1] = (val instanceof Date) ? fmtDateOnly(val) : String(val);
    }
    return {
      employee: {
        EmployeeID: String(emp.EmployeeID || ''),
        EmployeeNumber: String(emp.EmployeeNumber || ''),
        FullName: String(emp.FullName || ''),
        Nickname: String(emp.Nickname || ''),
        Department: String(emp.Department || ''),
        Position: String(emp.Position || ''),
        HireDate: (emp.HireDate instanceof Date) ? fmtDateOnly(emp.HireDate) : String(emp.HireDate || ''),
        Phone: String(emp.Phone || ''),
        Email: String(emp.Email || ''),
        Active: !!emp.Active
      },
      days: days
    };
  });
  perfStampCompute_();
  return { daysInPeriod: daysInPeriod, periodStart: fmtDateOnly(periodStart), rows: rows };
}

/** Shift codes are stored raw in the wide grid and later rendered into the roster
 *  page HTML — restrict them to safe alphanumerics so a malicious code can never
 *  become stored XSS. */
function isSafeShiftCode_(code) {
  return /^[A-Z0-9._-]{1,10}$/.test(String(code || '').toUpperCase());
}

function setShift(token, employeeId, dateStr, shiftCode) {
  var s = requireRole(token, ['Administrator', 'Manager']);
  requireString_(employeeId, 'EmployeeID', 40);
  if (!isValidDateStr_(dateStr)) throw new Error('Tanggal tidak valid.');
  var code = requireString_(shiftCode, 'Kode Shift', 10).toUpperCase();
  if (!isSafeShiftCode_(code)) throw new Error('Kode shift tidak valid.');
  var emp = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', employeeId);
  if (!emp) throw new Error('Karyawan tidak ditemukan.');

  var d = new Date(dateStr);
  var col = ensureDateColumns_([d])[fmtDateOnly(d)];
  var rowNum = ensureEmployeeRow_(employeeId, emp.FullName);
  sheet_(SHEET.ROSTER).getRange(rowNum, col).setValue(code);
  invalidateRosterGridCache_();
  logAudit_(s, 'UPDATE_ROSTER_CELL', employeeId + '@' + fmtDateOnly(d));
  return { ok: true };
}

/** Bulk import shift codes for a period from an Excel grid (wide format, same layout as the Roster sheet).
 *  rows: [{ empNum, shifts: { 'yyyy-MM-dd': code } }] — dates outside the period are ignored.
 *  EmployeeID is matched first, then EmployeeNumber. Unknown employees are reported as skipped. */
function importRoster(token, period, rows) {
  var s = requireRole(token, ['Administrator', 'Manager']);
  var pm = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!pm) throw new Error('Periode tidak valid.');
  var year = Number(pm[1]), month = Number(pm[2]);
  var inRange = {};
  for (var dt = new Date(year, month - 2, 26); dt.getTime() <= new Date(year, month - 1, 25).getTime(); dt.setDate(dt.getDate() + 1)) {
    inRange[fmtDateOnly(dt)] = true;
  }
  if (!rows || !rows.length) throw new Error('Tidak ada baris untuk diimport.');

  var cells = 0, employees = 0, skipped = [];
  rows.forEach(function (row) {
    var empNum = String((row && row.empNum) || '').trim();
    if (!empNum) return;
    var emp = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', empNum) || findOneByField(SHEET.EMPLOYEES, 'EmployeeNumber', empNum);
    if (!emp) { skipped.push(empNum); return; }
    var rowNum = ensureEmployeeRow_(emp.EmployeeID, emp.FullName);
    var keys = (row.shifts) ? Object.keys(row.shifts) : [];
    keys.forEach(function (dateStr) {
      if (!inRange[dateStr]) return;
      var code = String(row.shifts[dateStr]).trim().toUpperCase();
      if (!code) return;
      if (!isSafeShiftCode_(code)) { skipped.push(empNum + '@' + dateStr + ' (kode tidak valid)'); return; }
      var col = ensureDateColumns_([new Date(dateStr)])[dateStr];
      sheet_(SHEET.ROSTER).getRange(rowNum, col).setValue(code);
      cells++;
    });
    employees++;
  });
  invalidateRosterGridCache_();
  archiveOldRosterColumns_();
  logAudit_(s, 'IMPORT_ROSTER', period + ' (' + cells + ' sel, ' + employees + ' karyawan)');
  return { ok: true, cells: cells, employees: employees, skipped: skipped };
}

/** Publish is informational only in the wide-grid model (no per-cell lock) — tracked in RosterMeta.
 *  Also reconciles AL roster cells against leave balances (deduct new AL, refund removed AL). */
function publishRoster(token, month, year) {
  return withScriptLock_(function() {
    var s = requireRole(token, ['Administrator', 'Manager']);
    var period = Utilities.formatDate(new Date(year, month, 1), tz_(), 'yyyy-MM');
    var existing = findOneByField(SHEET.ROSTER_META, 'Period', period);
    if (existing) {
      updateRowByField(SHEET.ROSTER_META, 'Period', period, { PublishedBy: s.fullName, PublishedAt: nowIso(), Status: 'Published' });
    } else {
      appendRow(SHEET.ROSTER_META, { Period: period, PublishedBy: s.fullName, PublishedAt: nowIso(), Status: 'Published' });
    }
    var empIds = cachedGetAll_(SHEET.EMPLOYEES).filter(function (e) { return e.Active; }).map(function (e) { return e.EmployeeID; });
    notifyEmployees_(empIds, 'Roster Dipublikasikan', 'Roster ' + monthLabel_(period) + ' sudah tersedia.', 'roster', { tag: 'roster-' + period });
    logAudit_(s, 'PUBLISH_ROSTER', period);
    var leaveSummary = applyRosterLeaveDeductions_(s, period);
    return { ok: true, leaveSummary: leaveSummary };
  });
}

/** Today's shift per employee — any authenticated role may read this (used by Dashboard + Employee Directory "who's working today") */
function getTodayRosterMap(token) {
  requireSession(token);
  var today = new Date();
  var col = findDateColumns_([today])[fmtDateOnly(today)];
  var map = {};
  if (!col) return map;
  var sh = sheet_(SHEET.ROSTER);
  var lastRow = sh.getLastRow();
  if (lastRow < 3) return map;
  var empIds = sh.getRange(3, 2, lastRow - 2, 1).getValues();
  var vals = sh.getRange(3, col, lastRow - 2, 1).getValues();
  for (var i = 0; i < vals.length; i++) {
    var empId = String(empIds[i][0] || '').trim();
    if (!empId) continue;
    var v = vals[i][0];
    if (v) map[empId] = (v instanceof Date) ? fmtDateOnly(v) : String(v);
  }
  return map;
}

/* =========================================================
   ROSTER ARCHIVAL — keep the wide grid bounded
   Date columns older than ROSTER_PRUNE_DAYS are moved (per cell) into a
   ROSTER_ARCHIVE sheet (Date | EmployeeID | ShiftCode) then removed from Roster.
   Runs at most once per calendar day (CacheService marker).
   ========================================================= */
var ROSTER_PRUNE_DAYS = 60;

function archiveOldRosterColumns_() {
  var markerKey = 'roster_prune_last';
  var todayKey = fmtDateOnly(new Date());
  if (kvGet_(markerKey) === todayKey) return 0;
  kvPut_(markerKey, todayKey);

  var sh = sheet_(SHEET.ROSTER);
  var lastCol = sh.getLastColumn();
  if (lastCol < 3) return 0;

  var cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - ROSTER_PRUNE_DAYS);
  var headerRow = sh.getRange(1, 3, 1, lastCol - 2).getValues()[0];
  var lastRow = sh.getLastRow();
  var empIds = lastRow >= 3 ? sh.getRange(3, 2, lastRow - 2, 1).getValues() : [];

  var oldCols = [];
  headerRow.forEach(function (v, i) {
    if (!v) return;
    var d = (v instanceof Date) ? v : new Date(v);
    if (!isNaN(d.getTime()) && d.getTime() < cutoff.getTime()) oldCols.push(i + 3);
  });
  if (!oldCols.length) return 0;

  var archive = ss_().getSheetByName('ROSTER_ARCHIVE');
  if (!archive) archive = ss_().insertSheet('ROSTER_ARCHIVE');
  if (archive.getLastRow() === 0) archive.appendRow(['Date', 'EmployeeID', 'ShiftCode']);

  var out = [];
  oldCols.forEach(function (col) {
    var vals = lastRow >= 3 ? sh.getRange(3, col, lastRow - 2, 1).getValues() : [];
    var dateStr = fmtDateOnly(headerRow[col - 3]);
    for (var i = 0; i < vals.length; i++) {
      var empId = String(empIds[i][0] || '').trim();
      var v = vals[i][0];
      if (!empId || v === '' || v === null || v === undefined) continue;
      out.push([dateStr, empId, (v instanceof Date) ? fmtDateOnly(v) : String(v)]);
    }
  });
  if (out.length) {
    var startRow = archive.getLastRow() + 1;
    archive.getRange(startRow, 1, out.length, 3).setValues(out);
  }

  // Date columns are appended in order, so the oldest form one contiguous block (3..maxOldCol).
  var maxOldCol = Math.max.apply(null, oldCols);
  if (maxOldCol >= 3) sh.deleteColumns(3, maxOldCol - 2);
  invalidateRosterGridCache_();
  return oldCols.length;
}