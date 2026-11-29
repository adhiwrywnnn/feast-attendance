/** ===========================================================
 *  ReportService — on-demand operational reports
 *  Period format: 'YYYY-MM' = periode berakhir 25 bulan tsb (26 → 25),
 *  konsisten dengan periode roster/payroll. Employees only ever see their own data.
 *  =========================================================== */
function reportData(token, reportKey, period) {
  var s = requirePermission(token, 'reports');
  perfStampAuth_();
  var isEmployee = s.role === 'Employee';
  var m = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (!m) throw new Error('Periode tidak valid. Gunakan format YYYY-MM.');
  var prefix = m[1] + '-' + m[2];
  var range = periodRange26_(m[1], m[2]);
  perfStampSheets_();

  var _out;
  switch (reportKey) {
    case 'attendance':     _out = attendanceReport_(s, isEmployee, range); break;
    case 'leave':          _out = requestReport_(s, isEmployee, range, 'Leave'); break;
    case 'overtime':       _out = requestReport_(s, isEmployee, range, 'Overtime'); break;
    case 'payroll':        _out = payrollReport_(s, isEmployee, prefix); break;
    case 'employee-summary': _out = employeeSummary_(s); break;
    case 'late-report':    _out = lateReport_(s, isEmployee, range); break;
    default:               throw new Error('Jenis laporan tidak dikenal: ' + reportKey);
  }
  perfStampCompute_();
  return _out;
}

/** Rentang tanggal untuk periode 'YYYY-MM': tgl 26 bulan sebelumnya s/d tgl 25 bulan periode. */
function periodRange26_(year, month) {
  var from = new Date(Number(year), Number(month) - 2, 26);
  var to = new Date(Number(year), Number(month) - 1, 25);
  return { from: fmtDateOnly(from), to: fmtDateOnly(to) };
}

function inPeriodRange_(dateStr, range) {
  var d = fmtDateOnly(dateStr);
  return d && d >= range.from && d <= range.to;
}

function attendanceReport_(s, isEmployee, range) {
  var rows = isEmployee
    ? readRowsByField_(SHEET.ATTENDANCE, 'EmployeeID', s.employeeId)
    : cachedGetAll_(SHEET.ATTENDANCE);
  rows = rows.filter(function (r) { return inPeriodRange_(r.Date, range); });
  enrichEmployeeNames_(rows);

  var out = rows.map(function (r) {
    var hasCheckIn = !!r.CheckInTime;
    var gpsOk = r.CheckInGps === 'Valid' && (!r.CheckOutTime || r.CheckOutGps === 'Valid');
    return {
      employeeId: r.EmployeeID, employeeName: r.EmployeeName || r.EmployeeID,
      department: r.Department || '', date: fmtDateOnly(r.Date), shift: r.ShiftCode,
      checkIn: fmtTimeHHmm_(r.CheckInTime), checkOut: fmtTimeHHmm_(r.CheckOutTime),
      status: r.Status, gps: !hasCheckIn ? '' : (gpsOk ? 'Valid' : 'Rejected'),
      lateMin: Number(r.LateMin) || 0, earlyMin: Number(r.EarlyMin) || 0
    };
  });

  return {
    summary: {
      total: out.length,
      present: out.filter(function (r) { return r.status !== 'Incomplete' && r.status !== 'Libur' && r.status !== 'On Call'; }).length,
      late: out.filter(function (r) { return r.status === 'Late'; }).length,
      early: out.filter(function (r) { return r.earlyMin > 0; }).length,
      incomplete: out.filter(function (r) { return r.status === 'Incomplete'; }).length,
      gpsRejected: out.filter(function (r) { return r.gps === 'Rejected'; }).length
    },
    rows: out
  };
}

function requestReport_(s, isEmployee, range, type) {
  var rows = isEmployee
    ? findByField(SHEET.REQUESTS, 'EmployeeID', s.employeeId)
    : cachedGetAll_(SHEET.REQUESTS);
  rows = rows.filter(function (r) { return r.Type === type && inPeriodRange_(r.DateStart, range); });
  enrichEmployeeNames_(rows);

  var out = rows.map(function (r) {
    var days = 1;
    if (r.DateStart && r.DateEnd) {
      var ds = new Date(r.DateStart), de = new Date(r.DateEnd);
      if (!isNaN(ds.getTime()) && !isNaN(de.getTime()) && de >= ds) days = Math.round((de - ds) / 86400000) + 1;
    }
    return {
      employeeId: r.EmployeeID, employeeName: r.EmployeeName || r.EmployeeID,
      department: r.Department || '', dateStart: fmtDateOnly(r.DateStart), dateEnd: fmtDateOnly(r.DateEnd || r.DateStart),
      days: days, reason: r.Reason, status: r.Status,
      timeStart: fmtTimeHHmm_(r.TimeStart), timeEnd: fmtTimeHHmm_(r.TimeEnd),
      durationMin: overtimeDurationMin_(r.TimeStart, r.TimeEnd, days)
    };
  });

  var approvedRows = out.filter(function (r) { return r.status === 'Approved'; });
  var totalMin = out.reduce(function (a, r) { return a + (r.durationMin || 0); }, 0);
  var approvedMin = approvedRows.reduce(function (a, r) { return a + (r.durationMin || 0); }, 0);

  var perEmployee = [];
  if (!isEmployee && type === 'Overtime') {
    var empAgg = {};
    out.forEach(function (r) {
      var id = String(r.employeeId || '');
      if (!empAgg[id]) empAgg[id] = { employeeId: id, employeeName: r.employeeName, department: r.department || '', requests: 0, durationMin: 0 };
      empAgg[id].requests++;
      empAgg[id].durationMin += r.durationMin || 0;
    });
    perEmployee = Object.keys(empAgg).map(function (k) { return empAgg[k]; })
      .sort(function (a, b) { return b.durationMin - a.durationMin; });
  }

  return {
    summary: {
      total: out.length,
      approved: approvedRows.length,
      pending: out.filter(function (r) { return r.status === 'Pending'; }).length,
      rejected: out.filter(function (r) { return r.status === 'Rejected'; }).length,
      totalMin: type === 'Overtime' ? totalMin : 0,
      approvedMin: type === 'Overtime' ? approvedMin : 0
    },
    rows: out,
    perEmployee: perEmployee
  };
}

/** Durasi lembur dalam menit dari jam mulai/selesai request.
 *  Lewat tengah malam (end < start) dihitung +1440; multi-hari dikali jumlah hari.
 *  Jam kosong (request lama) => null. */
function overtimeDurationMin_(timeStart, timeEnd, days) {
  if (!timeStart || !timeEnd) return null;
  var ms = /^(\d{1,2}):(\d{2})/.exec(fmtTimeHHmm_(timeStart));
  var me = /^(\d{1,2}):(\d{2})/.exec(fmtTimeHHmm_(timeEnd));
  if (!ms || !me) return null;
  var start = Number(ms[1]) * 60 + Number(ms[2]);
  var end = Number(me[1]) * 60 + Number(me[2]);
  var dur = end - start;
  if (dur < 0) dur += 1440;
  return dur * (Number(days) > 0 ? Number(days) : 1);
}

function lateReport_(s, isEmployee, range) {
  var rows = isEmployee
    ? readRowsByField_(SHEET.ATTENDANCE, 'EmployeeID', s.employeeId)
    : cachedGetAll_(SHEET.ATTENDANCE);
  rows = rows.filter(function (r) {
    return r.Status === 'Late' && inPeriodRange_(r.Date, range);
  });
  enrichEmployeeNames_(rows);

  var out = rows.map(function (r) {
    return {
      employeeId: r.EmployeeID, employeeName: r.EmployeeName || r.EmployeeID,
      department: r.Department || '', date: fmtDateOnly(r.Date), shift: r.ShiftCode,
      checkIn: fmtTimeHHmm_(r.CheckInTime), lateMin: Number(r.LateMin) || 0
    };
  }).sort(function (a, b) { return b.lateMin - a.lateMin; });

  return {
    summary: {
      total: out.length,
      totalMin: out.reduce(function (a, r) { return a + r.lateMin; }, 0),
      avgMin: out.length ? Math.round(out.reduce(function (a, r) { return a + r.lateMin; }, 0) / out.length) : 0
    },
    rows: out
  };
}

function payrollReport_(s, isEmployee, prefix) {
  if (isEmployee) {
    var slips = readRowsByField_(SHEET.PAYSLIPS, 'EmployeeID', s.employeeId)
      .filter(function (p) { return periodStr_(p.Period) === prefix; });
    var out = slips.map(function (p) {
      return { period: periodStr_(p.Period), gross: p.Gross, deductions: p.Deductions, net: p.Net, status: p.Status };
    });
    return {
      summary: {
        count: out.length,
        gross: out.reduce(function (a, r) { return a + Number(r.gross || 0); }, 0),
        deductions: out.reduce(function (a, r) { return a + Number(r.deductions || 0); }, 0),
        net: out.reduce(function (a, r) { return a + Number(r.net || 0); }, 0)
      },
      rows: out
    };
  }

  var rows = cachedGetAll_(SHEET.PAYROLL).filter(function (p) { return periodStr_(p.Period) === prefix; });
  var out = rows.map(function (p) {
    return { period: periodStr_(p.Period), importedBy: p.ImportedBy, importedAt: p.ImportedAt, employeeCount: p.EmployeeCount, totalAmount: p.TotalAmount, status: p.Status };
  });
  return {
    summary: {
      count: out.length,
      totalAmount: out.reduce(function (a, r) { return a + Number(r.totalAmount || 0); }, 0),
      employeeCount: out.reduce(function (a, r) { return a + Number(r.employeeCount || 0); }, 0)
    },
    rows: out
  };
}

function fmtMin_(min) {
  var h = Math.floor(min / 60), m = Math.round(min % 60);
  return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
}

/** Manager analytics — per-employee, per-department, and weekly trend for one calendar month.
 *  Returns a clean JSON-safe payload. Any aggregation failure is logged and a valid empty
 *  result is returned instead, so google.script.run never serializes null/NaN/undefined. */
function attendanceAnalytics(token, period) {
  var s = requireRole(token, ['Administrator', 'Manager']);
  perfStampAuth_();
  var m = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (!m) throw new Error('Periode tidak valid. Gunakan format YYYY-MM.');
  var prefix = m[1] + '-' + m[2];
  var year = Number(m[1]), month = Number(m[2]);
  var targetHrByEmp = scheduledWorkHoursByEmp_(year, month);
  perfStampSheets_();

  try {
    var autoFillCodeSet = null;
    var rows = cachedGetAll_(SHEET.ATTENDANCE).filter(function (r) {
      if (String(r.Date || '').indexOf(prefix) !== 0) return false;
      // Designated days (off/leave/on-call auto-filled rows) are excluded so the
      // analytics stay a pure measure of clock-in performance.
      if (!autoFillCodeSet) {
        autoFillCodeSet = Object.create(null);
        autoFillCodes_().forEach(function (code) { autoFillCodeSet[code] = true; });
      }
      var shiftCode = String(r.ShiftCode || '').trim().toUpperCase();
      return autoFillCodeSet[shiftCode] !== true;
    });
    enrichEmployeeNames_(rows);

    function toMin(t) {
      var p = String(t || '').split(':');
      if (p.length < 2) return null;
      var h = Number(p[0]), mn = Number(p[1]);
      if (isNaN(h) || isNaN(mn)) return null;
      return h * 60 + mn;
    }

    var empAgg = {}, deptAgg = {}, weekly = {};
    rows.forEach(function (r) {
      var empId = String(r.EmployeeID || '');
      if (!empAgg[empId]) {
        empAgg[empId] = { employeeId: empId, employeeName: String(r.EmployeeName || empId || '-'), department: String(r.Department || ''), records: 0, onTime: 0, late: 0, incomplete: 0, gpsRejected: 0, lateMinSum: 0, checkInSum: 0, checkInCount: 0, durationSum: 0, durationCount: 0 };
      }
      var a = empAgg[empId];
      var st = String(r.Status || '');
      a.records++;
      if (st === 'Late') a.late++;
      else if (st === 'Incomplete' || st === '') a.incomplete++;
      else a.onTime++;
      if (st === 'Late') a.lateMinSum += Number(r.LateMin) || 0;
      var gpsOk = r.CheckInGps === 'Valid' && (!r.CheckOutTime || r.CheckOutGps === 'Valid');
      if (r.CheckInTime && !gpsOk) a.gpsRejected++;
      var ci = toMin(fmtTimeHHmm_(r.CheckInTime));
      if (ci !== null && !isNaN(ci)) { a.checkInSum += ci; a.checkInCount++; }
      var co = toMin(fmtTimeHHmm_(r.CheckOutTime));
      if (ci !== null && !isNaN(ci) && co !== null && !isNaN(co)) {
        var dur = co - ci;
        if (dur < 0) dur += 1440;
        a.durationSum += dur; a.durationCount++;
      }
      var day = Number(String(r.Date || '').slice(-2));
      var week = isNaN(day) ? 1 : Math.min(Math.floor((day - 1) / 7), 4) + 1;
      if (!weekly[week]) weekly[week] = { week: week, records: 0, late: 0, onTime: 0, incomplete: 0, hoursSum: 0 };
      var w = weekly[week];
      w.records++;
      if (st === 'Late') w.late++;
      else if (st === 'Incomplete' || st === '') w.incomplete++;
      else w.onTime++;
      if (ci !== null && !isNaN(ci) && co !== null && !isNaN(co)) w.hoursSum += co - ci < 0 ? co - ci + 1440 : co - ci;
    });

    var byEmployee = Object.keys(empAgg).map(function (k) {
      var a = empAgg[k];
      return {
        employeeId: a.employeeId, employeeName: a.employeeName, department: a.department,
        records: a.records, onTime: a.onTime, late: a.late, incomplete: a.incomplete, gpsRejected: a.gpsRejected, lateMinTotal: a.lateMinSum,
        avgCheckIn: a.checkInCount ? fmtMin_(a.checkInSum / a.checkInCount) : '',
        avgDurationHr: a.durationCount ? Math.round((a.durationSum / a.durationCount / 60) * 10) / 10 : 0,
        totalHoursHr: Math.round((a.durationSum / 60) * 10) / 10,
        targetHoursHr: targetHrByEmp[a.employeeId] || 0
      };
    }).sort(function (x, y) { return y.late - x.late || y.records - x.records; });

    Object.keys(empAgg).forEach(function (k) {
      var a = empAgg[k];
      var dept = a.department || 'Tanpa Departemen';
      if (!deptAgg[dept]) deptAgg[dept] = { department: dept, employees: 0, records: 0, late: 0, onTime: 0, incomplete: 0, gpsRejected: 0, hoursSum: 0 };
      var d = deptAgg[dept];
      d.employees++; d.records += a.records; d.late += a.late; d.onTime += a.onTime; d.incomplete += a.incomplete; d.gpsRejected += a.gpsRejected; d.hoursSum += a.durationSum;
    });
    var byDepartment = Object.keys(deptAgg).map(function (k) { var d = deptAgg[k]; return { department: d.department, employees: d.employees, records: d.records, late: d.late, onTime: d.onTime, incomplete: d.incomplete, gpsRejected: d.gpsRejected, hours: Math.round((d.hoursSum / 60) * 10) / 10 }; });

    var totals = {
      employees: byEmployee.length,
      records: rows.length,
      late: byEmployee.reduce(function (a, e) { return a + e.late; }, 0),
      onTime: byEmployee.reduce(function (a, e) { return a + e.onTime; }, 0),
      incomplete: byEmployee.reduce(function (a, e) { return a + e.incomplete; }, 0),
      gpsRejected: byEmployee.reduce(function (a, e) { return a + e.gpsRejected; }, 0),
      totalHoursHr: Math.round((byEmployee.reduce(function (a, e) { return a + e.totalHoursHr; }, 0)) * 10) / 10
    };
    totals.lateRate = totals.records ? Math.round((totals.late / totals.records) * 100) : 0;

    var weeklyList = Object.keys(weekly).map(function (k) {
      var w = weekly[k];
      w.hours = Math.round((w.hoursSum / 60) * 10) / 10;
      delete w.hoursSum;
      return w;
    }).sort(function (a, b) { return a.week - b.week; });

    var _res = sanitizeAnalyticsPayload_({ summary: totals, byEmployee: byEmployee, byDepartment: byDepartment, weekly: weeklyList });
    perfStampCompute_();
    return _res;
  } catch (err) {
    Logger.log('attendanceAnalytics ERROR (' + prefix + '): ' + (err && err.stack ? err.stack : String(err)));
    return { summary: { employees: 0, records: 0, late: 0, onTime: 0, incomplete: 0, gpsRejected: 0, lateRate: 0 }, byEmployee: [], byDepartment: [], weekly: [] };
  }
}

/** Target jam kerja per karyawan untuk satu bulan kalender = jumlah hari terjadwal di Roster
 *  (sel dengan kode shift yang bukan hari libur/off) x 8 jam. Kembali: { EmployeeID: jam }.
 *  Kegagalan membaca Roster (mis. belum ada kolom tanggal) => target 0, tidak fatal. */
function scheduledWorkHoursByEmp_(year, month) {
  var result = {};
  try {
    var dateList = [];
    for (var dt = new Date(year, month - 1, 1); dt.getTime() <= new Date(year, month, 0).getTime(); dt.setDate(dt.getDate() + 1)) {
      dateList.push(new Date(dt));
    }
    var colMap = findDateColumns_(dateList);
    var missingDates = dateList.filter(function (date) { return !colMap[fmtDateOnly(date)]; });
    var archived = missingDates.length ? archivedRosterShifts_(missingDates) : {};
    var rosterRows = cachedEmployeeRows_();
    var offSet = {};
    OFF_SHIFT_CODES.forEach(function (c) { offSet[c] = true; });
    rosterRows.forEach(function (row) {
      var days = 0;
      dateList.forEach(function (d) {
        var key = fmtDateOnly(d);
        var col = colMap[key];
        var value = col
          ? row.cells[col - 1]
          : (archived[key] && archived[key][String(row.employeeId)]);
        var code = String((value instanceof Date) ? fmtDateOnly(value) : (value || '')).trim().toUpperCase();
        if (!code || offSet[code]) return;
        days++;
      });
      if (days > 0) result[String(row.employeeId || '')] = days * 8;
    });
  } catch (e) {
    Logger.log('scheduledWorkHoursByEmp_ ERROR (' + year + '-' + month + '): ' + (e && e.stack ? e.stack : String(e)));
  }
  return result;
}

/** Deep-clean an analytics payload so google.script.run never sees NaN/Infinity/undefined. */
function sanitizeAnalyticsPayload_(obj) {
  return JSON.parse(JSON.stringify(obj, function (key, value) {
    if (typeof value === 'number' && !isFinite(value)) return 0;
    if (value === undefined || value === null) return key === 'week' ? 0 : '';
    return value;
  }));
}

function employeeSummary_(s) {
  var emps = cachedGetAll_(SHEET.EMPLOYEES);
  var map = {};
  emps.forEach(function (e) {
    var d = e.Department || 'Tanpa Departemen';
    if (!map[d]) map[d] = { department: d, total: 0, active: 0, resigned: 0 };
    map[d].total++;
    if (e.Active) map[d].active++; else map[d].resigned++;
  });
  var rows = Object.keys(map).map(function (k) { return map[k]; });
  var active = emps.filter(function (e) { return e.Active; }).length;
  return {
    summary: {
      totalEmployees: emps.length,
      totalDepartments: rows.length,
      active: active,
      resigned: emps.length - active
    },
    rows: rows
  };
}
