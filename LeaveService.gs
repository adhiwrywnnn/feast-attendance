/** ===========================================================
 *  LeaveService — annual leave quota & balance per employee
 *  =========================================================== */
function getLeaveDefaultQuota_() {
  var row = findOneByField(SHEET.SETTINGS, 'Key', 'leave_default_quota');
  return row ? Number(row.Value) : CONFIG.DEFAULT_LEAVE_QUOTA;
}

function currentYear_() {
  return Number(Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Makassar', 'yyyy'));
}

/** Fetch (or lazily create with the default quota) the balance row for a mutation path. */
function getLeaveBalanceRow_(employeeId, year) {
  ensureHeaders_(SHEET.LEAVE_BALANCE, SHEET_HEADERS.LeaveBalance);
  var rows = getAll(SHEET.LEAVE_BALANCE).filter(function (r) {
    return String(r.EmployeeID) === String(employeeId) && String(r.Year) === String(year);
  });
  if (rows.length) return rows[0];
  appendRow(SHEET.LEAVE_BALANCE, { EmployeeID: employeeId, Year: year, Quota: getLeaveDefaultQuota_(), Used: 0, Adjusted: 0 });
  return getAll(SHEET.LEAVE_BALANCE).filter(function (r) {
    return String(r.EmployeeID) === String(employeeId) && String(r.Year) === String(year);
  })[0];
}

/** Calendar-day count between two 'YYYY-MM-DD' strings, inclusive. */
function leaveDaysBetween_(dateStart, dateEnd) {
  var a = new Date(String(dateStart) + 'T00:00:00');
  var b = new Date(String(dateEnd) + 'T00:00:00');
  if (isNaN(a.getTime()) || isNaN(b.getTime()) || b < a) return 0;
  return Math.round((b - a) / 86400000) + 1;
}

function getLeaveBalances(token) {
  var s = requireSession(token);
  perfStampAuth_();
  var year = currentYear_();
  var emps = null;
  if (s.role === 'Employee') {
    if (!s.employeeId) return [];
  } else {
    requireRole(token, ['Administrator', 'Manager', 'Payroll']);
    emps = getAll(SHEET.EMPLOYEES);
  }

  var balanceRows = getAll(SHEET.LEAVE_BALANCE);
  var balanceByEmployee = {};
  balanceRows.forEach(function (row) {
    if (String(row.Year) !== String(year)) return;
    var key = '$' + String(row.EmployeeID);
    if (!balanceByEmployee[key]) balanceByEmployee[key] = row;
  });
  var defaultBalance = null;
  function balanceFor(employeeId) {
    var row = balanceByEmployee['$' + String(employeeId)];
    if (row) return row;
    if (!defaultBalance) defaultBalance = { Quota: getLeaveDefaultQuota_(), Used: 0, Adjusted: 0 };
    return defaultBalance;
  }

  perfStampSheets_();
  var _out = s.role === 'Employee'
    ? [balanceObject_(s.employeeId, s.fullName, s.department, year, balanceFor(s.employeeId))]
    : emps.map(function (e) {
      return balanceObject_(e.EmployeeID, e.FullName, e.Department, year, balanceFor(e.EmployeeID));
    });
  perfStampCompute_();
  return _out;
}

function balanceObject_(employeeId, name, dept, year, balanceRow) {
  var b = balanceRow || getLeaveBalanceRow_(employeeId, year);
  var quota = Number(b.Quota || 0), used = Number(b.Used || 0), adjusted = Number(b.Adjusted || 0);
  return { employeeId: employeeId, employeeName: name || employeeId, department: dept || '', year: year, quota: quota, used: used, adjusted: adjusted, remaining: quota + adjusted - used };
}

/** Admin only — set an employee's quota for the given year. */
function setLeaveQuota(token, employeeId, year, quota) {
  var s = requireRole(token, ['Administrator']);
  if (!employeeId) throw new Error('Karyawan wajib dipilih.');
  var y = year || currentYear_();
  var q = Number(quota);
  if (isNaN(q) || q < 0) throw new Error('Kuota harus berupa angka 0 atau lebih.');
  var row = getLeaveBalanceRow_(employeeId, y);
  updateRowByField(SHEET.LEAVE_BALANCE, 'EmployeeID', row.EmployeeID, { Quota: q });
  logAudit_(s, 'SET_LEAVE_QUOTA', employeeId + ' ' + y + ' -> ' + q);
  return { ok: true };
}

/* =========================================================
   ROSTER AL -> LEAVE BALANCE
   Kode 'AL' di grid roster dipotong dari saldo cuti saat
   roster di-publish. Snapshot per periode di PropertiesService
   membuat proses idempotent: publish ulang tidak potong 2x,
   dan sel yang berubah dari AL -> kode lain di-refund.
   Hanya berlaku untuk periode yang sedang di-publish.
   ========================================================= */

var ROSTER_AL_SNAPSHOT_PREFIX = 'roster_al_';
var ROSTER_AL_SNAPSHOT_TTL_SEC = 400 * 86400;

function rosterAlSnapshotKey_(period) { return ROSTER_AL_SNAPSHOT_PREFIX + period; }

/** Cells yang sudah dihitung untuk periode: array ['EmployeeID|yyyy-MM-dd', ...]. */
function rosterAlSnapshot_(period) {
  var obj = kvGetJson_(rosterAlSnapshotKey_(period));
  return (obj && Array.isArray(obj.cells)) ? obj.cells : [];
}

function saveRosterAlSnapshot_(period, cells) {
  kvPutJson_(rosterAlSnapshotKey_(period), { period: period, cells: cells }, ROSTER_AL_SNAPSHOT_TTL_SEC);
}

/** Tahun saldo untuk sebuah tanggal (tahun dari tanggal AL, bukan tahun publish —
 *  periode 26-25 bisa lintas tahun). */
function leaveYearForDate_(dateStr) {
  var y = Number(String(dateStr || '').slice(0, 4));
  return isNaN(y) ? currentYear_() : y;
}

/** Tambah/kurangi Used di LeaveBalance untuk karyawan+tahun. Clamp >= 0.
 *  Membuat baris quota default dulu kalau belum ada. Returns true jika berhasil. */
function adjustLeaveUsed_(employeeId, year, delta) {
  if (!employeeId || !year || !delta) return false;
  getLeaveBalanceRow_(employeeId, year);
  var sh = sheet_(SHEET.LEAVE_BALANCE);
  var head = headers_(sh);
  var empIdx = head.indexOf('EmployeeID');
  var yearIdx = head.indexOf('Year');
  var usedIdx = head.indexOf('Used');
  if (empIdx === -1 || yearIdx === -1 || usedIdx === -1) return false;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return false;
  var vals = sh.getRange(2, 1, lastRow - 1, head.length).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][empIdx]) === String(employeeId) && String(vals[i][yearIdx]) === String(year)) {
      var used = Number(vals[i][usedIdx] || 0) + delta;
      if (used < 0) used = 0;
      sh.getRange(i + 2, usedIdx + 1).setValue(used);
      invalidateSheetCache_(SHEET.LEAVE_BALANCE);
      return true;
    }
  }
  return false;
}

/** True jika tanggal sudah ter-cover request Leave yang disetujui (anti double-deduction). */
function leaveApprovedForDate_(empId, dateStr) {
  var rows = cachedGetAll_(SHEET.REQUESTS).filter(function (r) {
    if (r.Type !== 'Leave' || r.Status !== 'Approved') return false;
    if (String(r.EmployeeID) !== String(empId)) return false;
    var ds = fmtDateOnly(r.DateStart);
    var de = fmtDateOnly(r.DateEnd || r.DateStart);
    return dateStr >= ds && dateStr <= de;
  });
  return rows.length > 0;
}

/** True jika tanggal sudah dihitung sebagai AL roster di snapshot periode terkait. */
function rosterAlCoversDate_(empId, dateStr) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return false;
  var y = Number(m[1]), mon = Number(m[2]), d = Number(m[3]);
  var py = y, pmon = mon;
  if (d >= 26) { pmon = mon + 1; if (pmon > 12) { pmon = 1; py = y + 1; } }
  var period = py + '-' + String(pmon).padStart(2, '0');
  return rosterAlSnapshot_(period).indexOf(empId + '|' + dateStr) !== -1;
}

/** Rekonsiliasi sel AL grid roster dengan saldo cuti untuk satu periode publish.
 *  Idempotent terhadap publish ulang. Return { deducted, refunded, skippedByRequest }. */
function applyRosterLeaveDeductions_(s, period) {
  var pm = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!pm) throw new Error('Periode tidak valid.');
  var year = Number(pm[1]), month = Number(pm[2]);

  var prev = rosterAlSnapshot_(period);
  var prevSet = {};
  prev.forEach(function (k) { prevSet[k] = true; });

  var dateList = [];
  for (var dt = new Date(year, month - 2, 26); dt.getTime() <= new Date(year, month - 1, 25).getTime(); dt.setDate(dt.getDate() + 1)) {
    dateList.push(new Date(dt));
  }
  var colMap = findDateColumns_(dateList);
  var missingDates = dateList.filter(function (date) { return !colMap[fmtDateOnly(date)]; });
  var archived = missingDates.length ? archivedRosterShifts_(missingDates) : {};
  var rows = cachedEmployeeRows_();

  var nowCells = {};
  rows.forEach(function (r) {
    if (!r.employeeId) return;
    dateList.forEach(function (d) {
      var key = fmtDateOnly(d);
      var col = colMap[key];
      var val = col
        ? (r.cells[col - 1] || '')
        : ((archived[key] && archived[key][String(r.employeeId)]) || '');
      var code = (val instanceof Date) ? fmtDateOnly(val) : String(val || '').trim().toUpperCase();
      if (code === 'AL') nowCells[String(r.employeeId) + '|' + key] = true;
    });
  });

  var deducted = 0, refunded = 0, skippedByRequest = 0;

  prev.forEach(function (k) {
    if (nowCells[k]) return;
    var parts = String(k).split('|');
    if (parts.length === 2 && adjustLeaveUsed_(parts[0], leaveYearForDate_(parts[1]), -1)) {
      refunded++;
      logAudit_(s, 'ROSTER_LEAVE_REFUND', k);
    }
  });

  Object.keys(nowCells).forEach(function (k) {
    if (prevSet[k]) return;
    var parts = String(k).split('|');
    if (parts.length !== 2) return;
    if (leaveApprovedForDate_(parts[0], parts[1])) { skippedByRequest++; return; }
    if (adjustLeaveUsed_(parts[0], leaveYearForDate_(parts[1]), 1)) {
      deducted++;
      logAudit_(s, 'ROSTER_LEAVE_DEDUCT', k);
    }
  });

  saveRosterAlSnapshot_(period, Object.keys(nowCells));
  return { deducted: deducted, refunded: refunded, skippedByRequest: skippedByRequest };
}
