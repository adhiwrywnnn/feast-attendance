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
function rosterGridCacheKey_() { return 'roster_grid'; }

/** Drop the cached roster grid copy (called after any cell/column mutation). */
function invalidateRosterGridCache_() {
  try { CacheService.getScriptCache().remove(rosterGridCacheKey_()); } catch (e) {}
}

function readRosterGridCache_() {
  try {
    var hit = CacheService.getScriptCache().get(rosterGridCacheKey_());
    if (hit) return { found: true, rows: JSON.parse(hit) };
  } catch (e) {}
  return { found: false };
}

/** getEmployeeRows_() with a short TTL — the wide grid is read for dashboard, per-employee
 *  lookups and the roster page, so caching it across calls in the same window is a big win. */
function cachedEmployeeRows_(cacheState) {
  var cached = cacheState || readRosterGridCache_();
  if (cached.found) return cached.rows;
  var rows = getEmployeeRows_().map(function (r) {
    return { name: r.name, employeeId: r.employeeId, rowNum: r.rowNum, cells: r.cells.map(function (v) { return toJsonSafe_(v); }) };
  });
  try { CacheService.getScriptCache().put(rosterGridCacheKey_(), JSON.stringify(rows), ROSTER_GRID_CACHE_TTL_SEC); } catch (e) {}
  return rows;
}

/** Cold Employee roster reads use only the matching row and this period's date columns. */
function employeePeriodRosterRow_(employeeId, dateList, colMap, sh, lastRow) {
  var cols = [];
  dateList.forEach(function (date) {
    var col = colMap[fmtDateOnly(date)];
    if (col) cols.push(col);
  });
  if (!cols.length || lastRow < 3 || !employeeId) return null;

  var ids = sh.getRange(3, 2, lastRow - 2, 1).getValues();
  var rowNum = 0;
  for (var i = 0; i < ids.length; i++) {
    if (ids[i][0] && String(ids[i][0]) === String(employeeId)) rowNum = i + 3;
  }
  if (!rowNum) return null;

  cols.sort(function (a, b) { return a - b; });
  var groups = [];
  cols.forEach(function (col) {
    var last = groups[groups.length - 1];
    if (last && col === last.end + 1) last.end = col;
    else groups.push({ start: col, end: col });
  });

  var cells = [];
  // Bound range calls for unusual, non-chronological date columns; still read one row only.
  if (groups.length > 4) {
    cells = sh.getRange(rowNum, 1, 1, sh.getLastColumn()).getValues()[0].map(function (value) { return toJsonSafe_(value); });
  } else {
    groups.forEach(function (group) {
      var values = sh.getRange(rowNum, group.start, 1, group.end - group.start + 1).getValues()[0];
      values.forEach(function (value, i) { cells[group.start + i - 1] = toJsonSafe_(value); });
    });
  }
  return { employeeId: employeeId, rowNum: rowNum, cells: cells };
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
function getShiftCodeForDate_(employeeId, date) {
  var dateKey = fmtDateOnly(date);
  var col = findDateColumns_([date])[dateKey];
  if (!col) {
    var archived = archivedRosterShifts_([date]);
    return (archived[dateKey] && archived[dateKey][String(employeeId)]) || null;
  }
  var row = cachedEmployeeRows_().filter(function (r) { return r.employeeId === employeeId; })[0];
  if (!row) return null;
  return row.cells[col - 1] || null;
}

/** Read archived shifts only for requested dates; active Roster cells remain authoritative. */
function archivedRosterShifts_(dateList) {
  var wanted = Object.create(null);
  dateList.forEach(function (date) { wanted[fmtDateOnly(date)] = true; });
  var result = Object.create(null);
  try {
    cachedGetAll_('ROSTER_ARCHIVE').forEach(function (row) {
      var date = fmtDateOnly(row.Date);
      var employeeId = String(row.EmployeeID || '').trim();
      if (!wanted[date] || !employeeId || row.ShiftCode === '' || row.ShiftCode === null || row.ShiftCode === undefined) return;
      if (!result[date]) result[date] = Object.create(null);
      if (result[date][employeeId] === undefined) result[date][employeeId] = row.ShiftCode;
    });
  } catch (e) {}
  return result;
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

  var rowByEmpId = {};
  var rosterRows;
  if (s.role === 'Employee' && employees.length) {
    var cacheState = readRosterGridCache_();
    if (cacheState.found) {
      rosterRows = cacheState.rows;
    } else {
      var rosterSheet = sheet_(SHEET.ROSTER);
      var rosterLastRow = rosterSheet.getLastRow();
      if (rosterLastRow > 3) {
        var employeeId = employees[0].EmployeeID;
        var employeeRow = employeePeriodRosterRow_(employeeId, dateList, colMap, rosterSheet, rosterLastRow);
        if (employeeRow) rowByEmpId[employeeId] = employeeRow;
      } else {
        rosterRows = cachedEmployeeRows_(cacheState);
      }
    }
  } else {
    rosterRows = cachedEmployeeRows_();
  }
  if (rosterRows !== undefined) rosterRows.forEach(function (r) { rowByEmpId[r.employeeId] = r; });

  var archived = {};
  var missingDates = dateList.filter(function (date) { return !colMap[fmtDateOnly(date)]; });
  if (missingDates.length) archived = archivedRosterShifts_(missingDates);

  var daysInPeriod = dateList.length;
  perfStampSheets_();
  var rows = employees.map(function (emp) {
    var days = {};
    var rrow = rowByEmpId[emp.EmployeeID];
    for (var i = 0; i < daysInPeriod; i++) {
      var key = fmtDateOnly(dateList[i]);
      var col = colMap[key];
      var val = col
        ? ((rrow && rrow.cells[col - 1]) || '')
        : ((archived[key] && archived[key][String(emp.EmployeeID)]) || '');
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
  return withScriptLock_(function () {
    var s = requireRole(token, ['Administrator', 'Manager']);
    var pm = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
    if (!pm) throw new Error('Periode tidak valid.');
    var year = Number(pm[1]), month = Number(pm[2]);
    if (month < 1 || month > 12) throw new Error('Periode tidak valid.');
    if (!rows || !rows.length) throw new Error('Tidak ada baris untuk diimport.');

    var dateList = [];
    var inRange = {};
    for (var dt = new Date(year, month - 2, 26); dt.getTime() <= new Date(year, month - 1, 25).getTime(); dt.setDate(dt.getDate() + 1)) {
      var date = new Date(dt);
      var dateKey = fmtDateOnly(date);
      dateList.push(date);
      inRange[dateKey] = true;
    }

    var employeesById = Object.create(null);
    var employeesByNumber = Object.create(null);
    getAll(SHEET.EMPLOYEES).forEach(function (emp) {
      var idKey = '$' + String(emp.EmployeeID || '').trim();
      var numberKey = '$' + String(emp.EmployeeNumber || '').trim();
      if (idKey !== '$' && !employeesById[idKey]) employeesById[idKey] = emp;
      if (numberKey !== '$' && !employeesByNumber[numberKey]) employeesByNumber[numberKey] = emp;
    });

    var cells = 0, employees = 0, skipped = [];
    var importedByEmployee = Object.create(null);
    rows.forEach(function (row) {
      var empNum = String((row && row.empNum) || '').trim();
      if (!empNum) return;
      var emp = employeesById['$' + empNum] || employeesByNumber['$' + empNum];
      if (!emp) { skipped.push(empNum); return; }

      var employeeKey = '$' + String(emp.EmployeeID);
      if (!importedByEmployee[employeeKey]) importedByEmployee[employeeKey] = { employee: emp, shifts: Object.create(null) };
      var shifts = row.shifts || {};
      Object.keys(shifts).forEach(function (dateStr) {
        if (!inRange[dateStr]) return;
        var code = String(shifts[dateStr]).trim().toUpperCase();
        if (!code) return;
        if (!isSafeShiftCode_(code)) { skipped.push(empNum + '@' + dateStr + ' (kode tidak valid)'); return; }
        importedByEmployee[employeeKey].shifts[dateStr] = code;
        cells++;
      });
      employees++;
    });
    if (!employees) throw new Error('Tidak ada karyawan valid untuk diimport.');
    if (!cells) throw new Error('Tidak ada sel shift valid untuk periode ini; roster lama tidak diubah.');

    var sh = sheet_(SHEET.ROSTER);
    var lastRow = sh.getLastRow();
    var lastCol = sh.getLastColumn();
    var headerRow = lastCol >= 3 ? sh.getRange(1, 3, 1, lastCol - 2).getValues()[0] : [];
    var rosterRows = getEmployeeRows_();
    archiveRosterGrid_(headerRow, rosterRows);

    var rowByEmployee = Object.create(null);
    rosterRows.forEach(function (rosterRow) {
      var key = '$' + String(rosterRow.employeeId);
      if (!rowByEmployee[key]) rowByEmployee[key] = rosterRow.rowNum;
    });

    var newRosterRows = [];
    var nextRow = Math.max(lastRow + 1, 3);
    Object.keys(importedByEmployee).forEach(function (key) {
      if (rowByEmployee[key]) return;
      var emp = importedByEmployee[key].employee;
      rowByEmployee[key] = nextRow++;
      newRosterRows.push([emp.FullName || '', emp.EmployeeID]);
      rosterRows.push({ employeeId: emp.EmployeeID, rowNum: rowByEmployee[key] });
    });
    if (newRosterRows.length) {
      sh.getRange(nextRow - newRosterRows.length, 1, newRosterRows.length, 2).setValues(newRosterRows);
    }

    if (lastRow >= 1 && lastCol >= 3) sh.getRange(1, 3, lastRow, lastCol - 2).clearContent();
    var requiredLastCol = 2 + dateList.length;
    var maxColumns = sh.getMaxColumns();
    if (maxColumns < requiredLastCol) sh.insertColumnsAfter(maxColumns, requiredLastCol - maxColumns);

    var weekdays = dateList.map(function (date) { return Utilities.formatDate(date, tz_(), 'EEE'); });
    sh.getRange(1, 3, 2, dateList.length).setValues([dateList, weekdays]);
    sh.getRange(1, 3, 1, dateList.length).setNumberFormat('dd-mmm-yy');

    var finalRow = Math.max(lastRow, nextRow - 1, 2);
    var grid = [];
    for (var rowNum = 3; rowNum <= finalRow; rowNum++) grid.push(Array(dateList.length).fill(''));
    rosterRows.forEach(function (rosterRow) {
      var imported = importedByEmployee['$' + String(rosterRow.employeeId)];
      if (!imported) return;
      var target = grid[rosterRow.rowNum - 3];
      if (!target) return;
      dateList.forEach(function (date, i) {
        target[i] = imported.shifts[fmtDateOnly(date)] || '';
      });
    });
    if (grid.length) sh.getRange(3, 3, grid.length, dateList.length).setValues(grid);

    invalidateRosterGridCache_();
    archiveOldRosterColumns_();
    logAudit_(s, 'IMPORT_ROSTER', period + ' (' + cells + ' sel, ' + employees + ' karyawan)');
    return { ok: true, cells: cells, employees: employees, skipped: skipped };
  });
}

/** Preserve the previous schedule before a full-period import reuses columns C onward. */
function archiveRosterGrid_(headerRow, rosterRows) {
  var entries = [];
  headerRow.forEach(function (header, i) {
    if (!header) return;
    var date = fmtDateOnly(header);
    rosterRows.forEach(function (rosterRow) {
      var value = rosterRow.cells[i + 2];
      if (value === '' || value === null || value === undefined) return;
      entries.push([date, String(rosterRow.employeeId), (value instanceof Date) ? fmtDateOnly(value) : String(value)]);
    });
  });
  if (!entries.length) return 0;

  var ss = ss_();
  var archive = ss.getSheetByName('ROSTER_ARCHIVE');
  if (!archive) archive = ss.insertSheet('ROSTER_ARCHIVE');
  var lastRow = archive.getLastRow();
  if (!lastRow) {
    archive.getRange(1, 1, 1, 3).setValues([['Date', 'EmployeeID', 'ShiftCode']]);
    lastRow = 1;
  }

  var seen = Object.create(null);
  if (lastRow > 1) {
    archive.getRange(2, 1, lastRow - 1, 3).getValues().forEach(function (row) {
      seen['$' + fmtDateOnly(row[0]) + '|' + String(row[1])] = true;
    });
  }
  var pending = entries.filter(function (row) {
    var key = '$' + row[0] + '|' + row[1];
    if (seen[key]) return false;
    seen[key] = true;
    return true;
  });
  if (pending.length) {
    archive.getRange(lastRow + 1, 1, pending.length, 3).setValues(pending);
    try { invalidateSheetCache_('ROSTER_ARCHIVE'); } catch (e) {}
  }
  return pending.length;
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
  var todayKey = fmtDateOnly(today);
  var col = findDateColumns_([today])[todayKey];
  var map = {};
  if (!col) {
    var archived = archivedRosterShifts_([today])[todayKey] || {};
    Object.keys(archived).forEach(function (employeeId) { map[employeeId] = String(archived[employeeId]); });
    return map;
  }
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
    try { invalidateSheetCache_('ROSTER_ARCHIVE'); } catch (e) {}
  }

  // Date columns are appended in order, so the oldest form one contiguous block (3..maxOldCol).
  var maxOldCol = Math.max.apply(null, oldCols);
  if (maxOldCol >= 3) sh.deleteColumns(3, maxOldCol - 2);
  invalidateRosterGridCache_();
  return oldCols.length;
}
