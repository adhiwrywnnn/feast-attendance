/** ===========================================================
 *  PayrollService — import, publish, payslips
 *  =========================================================== */
function numCell_(v) { return pdfNumLike_(v); }

function listPayrollHistory(token) {
  requireRole(token, ['Administrator', 'Payroll']);
  return cachedGetAll_(SHEET.PAYROLL).sort(function (a, b) { return new Date(b.ImportedAt) - new Date(a.ImportedAt); });
}

/** rows: [{employeeId, gross, deductions, components}] parsed from an uploaded Excel by the client (SheetJS)
 *  components (optional): { gaji, uangMakan, serviceCharge, overtime, tunjanganJKN..JKP,
 *    premiJKN..JKP, pph21, kasbon, terlambat, workDays, bankTransfer } for detailed payslip PDF. */
function importPayroll(token, period, rows) {
  var s = requireRole(token, ['Administrator', 'Payroll']);
  ensurePayslipHeaders_();
  var payrollId = genId('PR');
  var total = 0;
  var comps = getPayrollComponents_();
  rows.forEach(function (r) {
    var net = Number(r.gross) - Number(r.deductions || 0);
    total += net;
    var c = r.components || {};
    var rec = {
      PayslipID: genId('PS'), PayrollID: payrollId, EmployeeID: r.employeeId, Period: period,
      Gross: r.gross, Deductions: r.deductions || 0, Net: net, Status: 'Draft',
      JmlHariKerja: numCell_(c.workDays), BankTransfer: String(c.bankTransfer || '')
    };
    comps.forEach(function (comp) { rec[comp.key] = numCell_(c[comp.key]); });
    appendRow(SHEET.PAYSLIPS, rec);
  });
  appendRow(SHEET.PAYROLL, {
    PayrollID: payrollId, Period: period, ImportedBy: s.fullName, ImportedAt: nowIso(),
    EmployeeCount: rows.length, TotalAmount: total, Status: 'Draft'
  });
  logAudit_(s, 'IMPORT_PAYROLL', payrollId);
  return { ok: true, payrollId: payrollId };
}

function publishPayroll(token, payrollId) {
  var s = requireRole(token, ['Administrator', 'Payroll']);
  updateRowByField(SHEET.PAYROLL, 'PayrollID', payrollId, { Status: 'Published' });
  var slips = [];
  cachedGetAll_(SHEET.PAYSLIPS).filter(function (p) { return p.PayrollID === payrollId; }).forEach(function (p) {
    updateRowByField(SHEET.PAYSLIPS, 'PayslipID', p.PayslipID, { Status: 'Published' });
    slips.push(p);
  });
  var period = slips.length ? slips[0].Period : '';
  notifyEmployees_(
    slips.map(function (p) { return p.EmployeeID; }),
    'Payslip Tersedia',
    'Payslip ' + monthLabel_(period) + ' sudah bisa diunduh.',
    'payroll',
    { tag: 'payslip-' + payrollId }
  );
  logAudit_(s, 'PUBLISH_PAYROLL', payrollId);
  return { ok: true };
}

function myPayslips(token) {
  var s = requireSession(token);
  return cachedGetAll_(SHEET.PAYSLIPS)
    .filter(function (p) { return String(p.EmployeeID) === String(s.employeeId); })
    .sort(function (a, b) { return periodStr_(b.Period).localeCompare(periodStr_(a.Period)); });
}

function escHtml_(v) { return String(v === undefined || v === null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function fmtRp_(v) { return 'Rp ' + ((Number(v) || 0).toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })); }
function fmtNum_(v) { return pdfNumLike_(v).toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function pdfNumLike_(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number') return isNaN(v) ? 0 : v;
  var s = String(v).trim().replace(/\s/g, '');
  if (!s) return 0;
  var hasDot = s.indexOf('.') > -1, hasComma = s.indexOf(',') > -1;
  var t;
  if (hasDot && hasComma) t = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (hasComma) t = s.split(',').length > 2 ? s.replace(/,/g, '') : s.replace(',', '.');
  else t = s;
  return Number(t) || 0;
}
function fmtRate_(v) {
  var s = (Number(v) || 0).toLocaleString('id-ID', { maximumFractionDigits: 2 });
  if (s.indexOf(',') > -1) s = s.replace(/0+$/, '').replace(/,$/, '');
  return s;
}
function tenureString_(from, to) {
  var y = to.getFullYear() - from.getFullYear();
  var m = to.getMonth() - from.getMonth();
  var d = to.getDate() - from.getDate();
  if (d < 0) { m -= 1; d += new Date(to.getFullYear(), to.getMonth(), 0).getDate(); }
  if (m < 0) { y -= 1; m += 12; }
  return y + ' Years ' + m + ' Months ' + d + ' Days';
}

/** Settings keys — seeded once by seedPayrollSettings_(). */
var PAYSLIP_SETTING_KEYS = ['payslip_logo_file_id','payslip_signature_file_id','payslip_font_regular_file_id','payslip_font_medium_file_id','payslip_font_semibold_file_id','payslip_font_bold_file_id','payslip_penandatangan','payslip_perusahaan','payslip_lokasi'];
var PAYSLIP_DEFAULTS = { 'payslip_logo_file_id':'', 'payslip_signature_file_id':'', 'payslip_font_regular_file_id':'', 'payslip_font_medium_file_id':'', 'payslip_font_semibold_file_id':'', 'payslip_font_bold_file_id':'', 'payslip_penandatangan':'', 'payslip_perusahaan':'Feast Uluwatu', 'payslip_lokasi':'Badung' };
var BULAN_ID = { 1:'Januari',2:'Februari',3:'Maret',4:'April',5:'Mei',6:'Juni',7:'Juli',8:'Agustus',9:'September',10:'Oktober',11:'November',12:'Desember' };
var BULAN_EN = { 1:'January',2:'February',3:'March',4:'April',5:'May',6:'June',7:'July',8:'August',9:'September',10:'October',11:'November',12:'December' };

function getPayslipSetting_(key) {
  var rec = findOneByField(SHEET.SETTINGS, 'Key', key);
  if (rec && rec.Value !== undefined && rec.Value !== null && rec.Value !== '') return rec.Value;
  return PAYSLIP_DEFAULTS[key] !== undefined ? PAYSLIP_DEFAULTS[key] : '';
}

function seedPayrollSettings_() {
  var keys = PAYSLIP_SETTING_KEYS.concat(['payslip_penandatangan','payslip_perusahaan','payslip_lokasi']);
  keys.forEach(function (k) {
    var rec = findOneByField(SHEET.SETTINGS, 'Key', k);
    if (!rec) appendRow(SHEET.SETTINGS, { Key: k, Value: PAYSLIP_DEFAULTS.hasOwnProperty(k) ? PAYSLIP_DEFAULTS[k] : '' });
  });
}

/** Tanggal terbit slip = tanggal upload payroll (ImportedAt dari PayrollHistory).
 *  Fallback: akhir bulan periode jika tidak ditemukan. */
function payslipIssueDate_(slip, periodEnd) {
  var tz = Session.getScriptTimeZone() || 'Asia/Makassar';
  var issue = periodEnd || new Date();
  if (slip && slip.PayrollID) {
    try {
      var pr = findOneByField(SHEET.PAYROLL, 'PayrollID', slip.PayrollID);
      if (pr && pr.ImportedAt) issue = new Date(pr.ImportedAt);
    } catch (e) {}
  }
  if (!issue || isNaN(issue.getTime())) issue = periodEnd || new Date();
  return issue.getDate() + ' ' + (BULAN_EN[issue.getMonth() + 1] || '') + ' ' + issue.getFullYear();
}

/** ISO date key (yyyy-mm-dd) of the payslip issue date (upload date). */
function payslipIssueDateKey_(slip, periodEnd) {
  var tz = Session.getScriptTimeZone() || 'Asia/Makassar';
  var issue = periodEnd || new Date();
  if (slip && slip.PayrollID) {
    try {
      var pr = findOneByField(SHEET.PAYROLL, 'PayrollID', slip.PayrollID);
      if (pr && pr.ImportedAt) issue = new Date(pr.ImportedAt);
    } catch (e) {}
  }
  if (!issue || isNaN(issue.getTime())) issue = periodEnd || new Date();
  return Utilities.formatDate(issue, tz, 'yyyy-MM-dd');
}

function assetImgBase64_(fileId) {
  if (!fileId) return '';
  try {
    var blob = DriveApp.getFileById(String(fileId).trim()).getBlob();
    return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
  } catch (e) { return ''; }
}

/** Build @font-face CSS for Montserrat from Drive file IDs (optional). Falls back to Arial. */
function fontFaceCss_() {
  var fontFile = function (id) { return assetImgBase64_(id); };
  var faces = [['400', 'normal', getPayslipSetting_('payslip_font_regular_file_id')],
               ['500', 'normal', getPayslipSetting_('payslip_font_medium_file_id')],
               ['600', 'normal', getPayslipSetting_('payslip_font_semibold_file_id')],
               ['700', 'normal', getPayslipSetting_('payslip_font_bold_file_id')]];
  var hasFont = faces.some(function (f) { return f[2]; });
  if (!hasFont) return "font-family: 'Arial', 'Liberation Sans', sans-serif;";
  var css = "@font-face { font-family: 'Montserrat'; src: url('" + fontFile(faces[0][2]) + "'); font-weight: 400; font-style: normal; }";
  css += "@font-face { font-family: 'Montserrat'; src: url('" + fontFile(faces[1][2]) + "'); font-weight: 500; font-style: normal; }";
  css += "@font-face { font-family: 'Montserrat'; src: url('" + fontFile(faces[2][2]) + "'); font-weight: 600; font-style: normal; }";
  css += "@font-face { font-family: 'Montserrat'; src: url('" + fontFile(faces[3][2]) + "'); font-weight: 700; font-style: normal; }";
  css += "font-family: 'Montserrat', 'Arial', sans-serif;";
  return css;
}

/** Configurable payroll component registry. Stored in Settings as JSON under
 *  'payroll_components' (see getPayrollComponents_); DEFAULT_* is the fallback
 *  used when the setting is missing/corrupt. Each entry:
 *    type      'income' | 'deduct'
 *    label     display label (template headers, PDF grid)
 *    key       column name in the Payslips sheet + object key
 *    exportKey column name in data_karyawan.xlsx export (Python generator)
 *    aliases   normalized header names accepted when parsing the import Excel
 *    marker    optional { base, contains } prefix+contains match for shared bases
 */
var PAYROLL_COMPONENTS_KEY = 'payroll_components';

var DEFAULT_PAYROLL_COMPONENTS = [
  { type: 'income', label: 'Gaji', key: 'Gaji', exportKey: 'gaji', aliases: ['gaji'] },
  { type: 'income', label: 'Uang Makan', key: 'UangMakan', exportKey: 'uang_makan_per_hari', aliases: ['uangmakan'] },
  { type: 'income', label: 'Service Charge', key: 'ServiceCharge', exportKey: 'service_charge', aliases: ['servicecharge', 'servicecharge'] },
  { type: 'income', label: 'Overtime', key: 'Overtime', exportKey: 'overtime', aliases: ['overtime', 'lembur'] },
  { type: 'income', label: 'Tunjangan JKN (4% Perusahaan)', key: 'TunjanganJKN', exportKey: 'tunjangan_jkn', aliases: ['tunjanganjkn'], marker: { base: 'tunjanganjkn' } },
  { type: 'income', label: 'Tunjangan JKK (0.54% Perusahaan)', key: 'TunjanganJKK', exportKey: 'tunjangan_jkk', aliases: ['tunjanganjkk'], marker: { base: 'tunjanganjkk' } },
  { type: 'income', label: 'Tunjangan JKM (0.3% Perusahaan)', key: 'TunjanganJKM', exportKey: 'tunjangan_jkm', aliases: ['tunjanganjkm'], marker: { base: 'tunjanganjkm' } },
  { type: 'income', label: 'Tunjangan JHT (3.7% Perusahaan)', key: 'TunjanganJHT', exportKey: 'tunjangan_jht', aliases: ['tunjanganjht'], marker: { base: 'tunjanganjht' } },
  { type: 'income', label: 'Tunjangan JKP (0.07% Perusahaan)', key: 'TunjanganJKP', exportKey: 'tunjangan_jkp', aliases: ['tunjanganjkp'], marker: { base: 'tunjanganjkp' } },
  { type: 'deduct', label: 'Premi JKN (4% Perusahaan)', key: 'PremiJKN', exportKey: 'premi_jkn_perusahaan', aliases: ['premijkn'], marker: { base: 'premijkn', contains: 'perusahaan' } },
  { type: 'deduct', label: 'Premi JKN (1% Karyawan)', key: 'PremiJKNKaryawan', exportKey: 'premi_jkn_karyawan', aliases: ['premijknkaryawan'], marker: { base: 'premijkn', contains: 'karyawan' } },
  { type: 'deduct', label: 'Premi JKK (0.54% Perusahaan)', key: 'PremiJKK', exportKey: 'premi_jkk', aliases: ['premijkk'], marker: { base: 'premijkk', contains: 'perusahaan' } },
  { type: 'deduct', label: 'Premi JKM (0.3% Perusahaan)', key: 'PremiJKM', exportKey: 'premi_jkm', aliases: ['premijkm'], marker: { base: 'premijkm', contains: 'perusahaan' } },
  { type: 'deduct', label: 'Premi JHT (3.7% Perusahaan)', key: 'PremiJHT', exportKey: 'premi_jht_perusahaan', aliases: ['premijht'], marker: { base: 'premijht', contains: 'perusahaan' } },
  { type: 'deduct', label: 'Premi JHT (2% Karyawan)', key: 'PremiJHTKaryawan', exportKey: 'premi_jht_karyawan', aliases: ['premijhtkaryawan'], marker: { base: 'premijht', contains: 'karyawan' } },
  { type: 'deduct', label: 'Premi JKP (0.07% Perusahaan)', key: 'PremiJKP', exportKey: 'premi_jkp', aliases: ['premijkp'], marker: { base: 'premijkp', contains: 'perusahaan' } },
  { type: 'deduct', label: 'PPH 21', key: 'PPH21', exportKey: 'pph21', aliases: ['pph21', 'pph'] },
  { type: 'deduct', label: 'Kasbon', key: 'Kasbon', exportKey: 'kasbon', aliases: ['kasbon'] },
  { type: 'deduct', label: 'Terlambat', key: 'Terlambat', exportKey: 'terlambat', aliases: ['terlambat'] },
  { type: 'deduct', label: 'Over Payment SC', key: 'OverPaymentSC', exportKey: 'over_payment_sc', aliases: ['overpaymentsc', 'overpayment'] }
];

/** Read the payroll component registry from Settings; fall back to defaults if
 *  missing, not JSON, or malformed. Never throws. */
function getPayrollComponents_() {
  var rec = findOneByField(SHEET.SETTINGS, 'Key', PAYROLL_COMPONENTS_KEY);
  if (rec && rec.Value) {
    try {
      var parsed = JSON.parse(String(rec.Value));
      if (parsed && parsed.length) {
        var ok = parsed.every(function (c) {
          return c && (c.type === 'income' || c.type === 'deduct') && c.label && c.key;
        });
        if (ok) return parsed;
      }
    } catch (e) {}
  }
  return DEFAULT_PAYROLL_COMPONENTS;
}

/** Payslip sheet headers = fixed meta columns + every configured component key.
 *  Ensures new components (e.g. a newly added deduction) get their column. */
function ensurePayslipHeaders_() {
  var headers = SHEET_HEADERS.Payslips.slice();
  getPayrollComponents_().forEach(function (c) {
    if (headers.indexOf(c.key) === -1) headers.push(c.key);
  });
  ensureHeaders_(SHEET.PAYSLIPS, headers);
}

/** RPC: current + default component registry (used by the Payroll Settings editor). */
function getPayrollComponents(token) {
  requireRole(token, ['Administrator', 'Payroll']);
  return { ok: true, components: getPayrollComponents_(), defaults: DEFAULT_PAYROLL_COMPONENTS };
}

/** Build the payslip HTML (template.html layout). Pure function of slip + employee display fields. */
function payslipHtml_(slip, name, jabatan, divisi, status, tanggalBergabung, lamaBekerja) {
  seedPayrollSettings_();
  var tz = Session.getScriptTimeZone() || 'Asia/Makassar';

  var period = periodStr_(slip.Period);
  var periodLabel = monthLabel_(period);

  var joinDate = null;
  var pm = /^(\d{4})-(\d{2})/.exec(slip.Period || '');
  var periodEnd = pm ? new Date(Number(pm[1]), Number(pm[2]), 0) : new Date();

  var comps = getPayrollComponents_();
  var incomeComps = comps.filter(function (c) { return c.type === 'income'; });
  var deductComps = comps.filter(function (c) { return c.type === 'deduct'; });
  var hasDetail = comps.some(function (c) { return slip[c.key] !== undefined && slip[c.key] !== ''; });
  var incomeTotal = incomeComps.reduce(function (s, c) { return s + numCell_(slip[c.key]); }, 0);
  var deductTotal = deductComps.reduce(function (s, c) { return s + numCell_(slip[c.key]); }, 0);
  var takeHome = incomeTotal - deductTotal;

  /* ---- Assets (logo, signature, fonts) via Drive file IDs ---- */
  var logoUrl = assetImgBase64_(getPayslipSetting_('payslip_logo_file_id'));
  var sigUrl = assetImgBase64_(getPayslipSetting_('payslip_signature_file_id'));
  var penandatangan = getPayslipSetting_('payslip_penandatangan');
  var perusahaan = getPayslipSetting_('payslip_perusahaan');
  var lokasi = getPayslipSetting_('payslip_lokasi');
   var tanggalSlip = payslipIssueDate_(slip, periodEnd);

  var fontSetup = fontFaceCss_();

  var logoHtml = logoUrl ? '<img src="' + logoUrl + '" style="height:13.9mm;width:122.2mm;">' : '<span style="font-family:' + fontSetup + ';font-weight:700;font-size:14pt;color:#ffffff;letter-spacing:3px;vertical-align:middle;">FEAST.</span>';

  var css = '*{-webkit-print-color-adjust:exact;print-color-adjust:exact;}' +
    '@page{size:297mm 210mm;margin:0;}' +
    '.sheet{width:297mm;height:210mm;padding:18.9mm 50.7mm 18.8mm 50.7mm;box-sizing:border-box;}' +
    '.title-bar{background:#E8D3AB;height:12.3mm;display:flex;align-items:center;justify-content:center;font-family:Arial,\'Liberation Sans\',sans-serif;font-weight:700;font-size:9.2pt;color:#000;margin-bottom:0;}' +
    '.content-box{border:0.75pt solid #000;border-top:none;}' +
    '.logo-bar{background:#422F1E;height:14.4mm;display:flex;align-items:center;padding-left:2.5pt;overflow:hidden;}' +
    '.info-section{padding:4.5mm 3mm 3.6mm 3mm;}' +
    '.slip-title{text-align:center;font-weight:700;font-size:9.2pt;margin-bottom:3.6mm;}' +
    'table.info-table{width:100%;border-collapse:collapse;font-size:7.4pt;}' +
    'table.info-table td{padding:1.3mm 0;white-space:nowrap;}' +
    'table.info-table td.label{width:11%;color:#555;}' +
    'table.info-table td.value{width:27%;}' +
    'table.info-table td.label2{width:9%;color:#555;}' +
    'table.info-table td.value2{width:30%;}' +
    'table.pay-grid{width:100%;border-collapse:collapse;table-layout:fixed;font-size:7.4pt;border-top:0.75pt solid #000;}' +
    '.pay-grid col.c-lbl-l{width:27%;}.pay-grid col.c-amt-l{width:18%;}.pay-grid col.c-gap{width:3%;}.pay-grid col.c-lbl-r{width:30%;}.pay-grid col.c-amt-r{width:22%;}' +
    '.pay-grid td{padding:1.55mm 3mm;overflow:hidden;white-space:nowrap;}' +
    '.pay-grid td.amt{text-align:right;}' +
    '.pay-grid td.lbl{text-align:left;}' +
    '.pay-grid td.gap-cell{background:#fff !important;padding:1.55mm 0;}' +
    '.row-header td{background:#422F1E;color:#fff;font-weight:700;}' +
    '.row-header td.head{text-align:center;}' +
    '.row-odd td{background:#E8D3AB;}' +
    '.row-even td{background:#fff;}' +
    '.row-total td{background:#422F1E;color:#fff;font-weight:700;}' +
    '.row-spacer td{background:#fff;padding:0.9mm 3mm;}' +
    '.footer-section{display:flex;justify-content:space-between;padding:4.2mm 3mm 5mm 3mm;font-size:7.4pt;}' +
    '.footer-left{line-height:1.7;}' +
    '.footer-right{text-align:right;display:flex;flex-direction:column;align-items:flex-end;}' +
    '.footer-right .sign-date{margin-bottom:1mm;}' +
    '.footer-right img.signature{height:14.8mm;width:16.4mm;margin:0.5mm 0;}' +
    '.footer-right .sign-name{font-weight:400;}';
  var styleTag = '<style>' + css + '</style>';

  /* ---- Build pay grid ---- */
  var nCols = Math.max(incomeComps.length, deductComps.length, 11);
  var uangMakanPerHari = numCell_(slip.JmlHariKerja) > 0 ? (numCell_(slip.UangMakan) / numCell_(slip.JmlHariKerja)) : 0;
  var uangMakanLabel = 'Uang Makan (' + fmtRate_(uangMakanPerHari) + '/Day)';
  var gridRows = '';
  gridRows += '<tr class="row-header"><td class="lbl head">Income</td><td class="amt head">Amount</td><td class="gap-cell"></td><td class="lbl head">Deduction</td><td class="amt head">Amount</td></tr>';
  for (var i = 0; i < nCols; i++) {
    var inc = incomeComps[i];
    var ded = deductComps[i];
    var incLabel = inc ? (inc.key === 'UangMakan' ? uangMakanLabel : inc.label) : '';
    var bg = (i % 2 === 0) ? 'row-odd' : 'row-even';
    gridRows += '<tr class="' + bg + '">' +
      '<td class="lbl">' + (inc ? escHtml_(incLabel) : '') + '</td><td class="amt">' + (inc ? fmtNum_(slip[inc.key]) : '') + '</td>' +
      '<td class="gap-cell"></td>' +
      '<td class="lbl">' + (ded ? escHtml_(ded.label) : '') + '</td><td class="amt">' + (ded ? fmtNum_(slip[ded.key]) : '') + '</td>' +
      '</tr>';
  }
  gridRows += '<tr class="row-total"><td class="lbl">Total Income</td><td class="amt">' + fmtNum_(incomeTotal) + '</td><td class="gap-cell"></td><td class="lbl">Total Deduction</td><td class="amt">' + fmtNum_(deductTotal) + '</td></tr>';
  gridRows += '<tr class="row-spacer"><td></td><td></td><td class="gap-cell"></td><td></td><td></td></tr>';
  gridRows += '<tr class="row-total"><td class="lbl">Jumlah Hari Kerja</td><td class="amt">' + escHtml_(slip.JmlHariKerja !== undefined && slip.JmlHariKerja !== '' ? slip.JmlHariKerja : '-') + '</td><td class="gap-cell"></td><td class="lbl">Take Home Pay</td><td class="amt">' + fmtNum_(takeHome) + '</td></tr>';

  var infoRows = '';
  var infoArr = [['Nama', name], ['Jabatan', jabatan], ['Divisi', divisi], ['Status', status], ['Tanggal Bergabung', tanggalBergabung], ['Lama Bekerja', lamaBekerja]];
  for (var j = 0; j < infoArr.length; j += 2) {
    infoRows += '<tr>';
    for (var k = 0; k < 2; k++) {
      if (infoArr[j + k]) {
        infoRows += '<td class="label">' + escHtml_(infoArr[j + k][0]) + '</td><td class="value">' + escHtml_(infoArr[j + k][1]) + '</td>';
      }
    }
    infoRows += '</tr>';
  }

  var footerHtml = '';
  if (sigUrl) {
    footerHtml = '<div class="footer-right"><div class="sign-date">' + escHtml_(lokasi) + ', ' + tanggalSlip + '</div><img class="signature" src="' + sigUrl + '"><div class="sign-name">' + escHtml_(perusahaan) + '</div><div class="sign-name">' + escHtml_(penandatangan) + '</div></div>';
  } else {
    footerHtml = '<div class="footer-right"><div class="sign-date">' + escHtml_(lokasi) + ', ' + tanggalSlip + '</div><div class="sign-name">' + escHtml_(perusahaan) + '</div><div class="sign-name">' + escHtml_(penandatangan) + '</div></div>';
  }

  var monthUpper = pm ? String(BULAN_ID[Number(pm[2])] || '').toUpperCase() : '';
  var body =
    '<div class="sheet"><div class="title-bar">' + escHtml_(monthLabel_(slip.Period)) + '</div><div class="content-box"><div class="logo-bar">' + logoHtml + '</div><div class="info-section"><div class="slip-title">SLIP GAJI ' + escHtml_(monthUpper) + '</div>' +
    '<table class="info-table">' + infoRows + '</table></div>' +
    '<table class="pay-grid"><colgroup><col class="c-lbl-l"><col class="c-amt-l"><col class="c-gap"><col class="c-lbl-r"><col class="c-amt-r"></colgroup>' + gridRows + '</table>' +
    '<table class="footer-section"><tr><td class="footer-left">Di Transfer Ke :<br>' + escHtml_(slip.BankTransfer || '-') + '<br>' + escHtml_(name) + '</td><td>' + footerHtml + '</td></tr></table>' +
    '</div></div>';

  var html = '<!DOCTYPE html><html><head><meta charset="utf-8">' + styleTag + '</head><body style="margin:0;font-family:' + fontSetup + ';color:#000;font-size:12px;">' + body + '</body></html>';
  return html;
}

/** Full payslip PDF generation (used by both the employee download and the admin test RPC). */
function generatePayslipPdf_(slip, emp) {
  var tz = Session.getScriptTimeZone() || 'Asia/Makassar';
  var period = periodStr_(slip.Period);
  var name = emp ? emp.FullName : slip.EmployeeID;
  var joinDate = emp && emp.HireDate ? new Date(emp.HireDate) : null;
  var pm = /^(\d{4})-(\d{2})/.exec(slip.Period || '');
  var periodEnd = pm ? new Date(Number(pm[1]), Number(pm[2]), 0) : new Date();
  var tenure = (joinDate && !isNaN(joinDate.getTime())) ? tenureString_(joinDate, periodEnd) : '-';
  var joinDateStr = (joinDate && !isNaN(joinDate.getTime())) ? Utilities.formatDate(joinDate, tz, 'dd/MM/yyyy') : '-';
  var html = payslipHtml_(slip, emp ? emp.FullName : '', emp ? emp.Position : '', emp ? emp.Department : '', (emp && emp.Active) ? 'Aktif' : (emp ? 'Nonaktif' : ''), joinDateStr, tenure);
  var blob = HtmlService.createHtmlOutput(html).getAs(MimeType.PDF).setName('Payslip_' + period + '.pdf');
  return { fileName: blob.getName(), base64: Utilities.base64Encode(blob.getBytes()), mimeType: 'application/pdf' };
}

function downloadPayslipPdf(token, payslipId) {
  var s = requireSession(token);
  ensurePayslipHeaders_();
  var slip = findOneByField(SHEET.PAYSLIPS, 'PayslipID', payslipId);
  if (!slip || String(slip.EmployeeID) !== String(s.employeeId)) throw new Error('Payslip tidak ditemukan.');
  if (slip.Status !== 'Published') throw new Error('Payslip belum dipublikasikan.');
  seedPayrollSettings_();
  var emp = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', slip.EmployeeID);
  var out = generatePayslipPdf_(slip, emp);
  logAudit_(s, 'DOWNLOAD_PAYSLIP', payslipId);
  return out;
}

/** Payslip payload for client-side (browser) PDF rendering: slip + employee display
 *  fields + payslip settings. Assets (logo/signature/fonts) come via payslipPdfAssets_. */
function payslipPdfData(token, payslipId) {
  var s = requireSession(token);
  ensurePayslipHeaders_();
  var slip = findOneByField(SHEET.PAYSLIPS, 'PayslipID', payslipId);
  if (!slip || String(slip.EmployeeID) !== String(s.employeeId)) throw new Error('Payslip tidak ditemukan.');
  if (slip.Status !== 'Published') throw new Error('Payslip belum dipublikasikan.');
  seedPayrollSettings_();
  var emp = findOneByField(SHEET.EMPLOYEES, 'EmployeeID', slip.EmployeeID);
  var tz = Session.getScriptTimeZone() || 'Asia/Makassar';
  var period = periodStr_(slip.Period);
  var joinDate = emp && emp.HireDate ? new Date(emp.HireDate) : null;
  var pm = /^(\d{4})-(\d{2})/.exec(slip.Period || '');
  var periodEnd = pm ? new Date(Number(pm[1]), Number(pm[2]), 0) : new Date();
  var tenure = (joinDate && !isNaN(joinDate.getTime())) ? tenureString_(joinDate, periodEnd) : '-';
  var joinDateStr = (joinDate && !isNaN(joinDate.getTime())) ? Utilities.formatDate(joinDate, tz, 'dd/MM/yyyy') : '-';
  logAudit_(s, 'DOWNLOAD_PAYSLIP', payslipId);
  return {
    slip: slip,
    components: getPayrollComponents_(),
    emp: {
      name: emp ? emp.FullName : '',
      jabatan: emp ? emp.Position : '',
      divisi: emp ? emp.Department : '',
      status: (emp && emp.Active) ? 'Aktif' : (emp ? 'Nonaktif' : ''),
      tanggalBergabung: joinDateStr,
      lamaBekerja: tenure
    },
    settings: {
      perusahaan: getPayslipSetting_('payslip_perusahaan'),
      lokasi: getPayslipSetting_('payslip_lokasi'),
      penandatangan: getPayslipSetting_('payslip_penandatangan'),
      tanggalSlip: payslipIssueDate_(slip, periodEnd),
      periodLabel: monthLabel_(period),
      monthUpper: pm ? String(BULAN_ID[Number(pm[2])] || '').toUpperCase() : ''
    }
  };
}

/** Payslip assets (logo, signature, 4 Montserrat fonts) as {mime, base64} for
 *  client-side PDF rendering. Cached in the browser between downloads. */
function payslipPdfAssets(token) {
  requireSession(token);
  seedPayrollSettings_();
  var asBase64 = function (kind) {
    var id = getPayslipSetting_(kind);
    if (!id) return null;
    try {
      var blob = DriveApp.getFileById(String(id).trim()).getBlob();
      return { mime: blob.getContentType(), base64: Utilities.base64Encode(blob.getBytes()) };
    } catch (e) { return null; }
  };
  return {
    logo: asBase64('payslip_logo_file_id'),
    signature: asBase64('payslip_signature_file_id'),
    fontRegular: asBase64('payslip_font_regular_file_id'),
    fontMedium: asBase64('payslip_font_medium_file_id'),
    fontSemibold: asBase64('payslip_font_semibold_file_id'),
    fontBold: asBase64('payslip_font_bold_file_id')
  };
}

/** Export payslip rows for a period in the exact column order the Python generator expects.
 *  Caller (frontend) builds the xlsx via SheetJS; one row → one payslip PDF. */
function exportPayslipData(token, period) {
  var s = requireRole(token, ['Administrator', 'Payroll']);
  var slips = cachedGetAll_(SHEET.PAYSLIPS).filter(function (p) {
    return String(p.Period || '') === period || String(p.Period || '').substring(0, 7) === String(period || '').substring(0, 7);
  });
  var pm = /^(\d{4})-(\d{2})/.exec(period || '');
  var periodEnd = pm ? new Date(Number(pm[1]), Number(pm[2]), 0) : new Date();
  var lokasi = getPayslipSetting_('payslip_lokasi');
  var perusahaan = getPayslipSetting_('payslip_perusahaan');
  var penandatangan = getPayslipSetting_('payslip_penandatangan');
  var empCache = cachedGetAll_(SHEET.EMPLOYEES);

  var rows = slips.map(function (slip) {
    var emp = findOneByFieldArr(empCache, 'EmployeeID', slip.EmployeeID);
    var hariKerja = numCell_(slip.JmlHariKerja);
    var uangMakanPerHari = hariKerja > 0 ? (numCell_(slip.UangMakan) / hariKerja) : 0;
    var bankParts = String(slip.BankTransfer || '').split(' - ');
    var row = {
      nama: emp ? emp.FullName : (slip.EmployeeID || ''),
      jabatan: emp ? emp.Position : '',
      divisi: emp ? emp.Department : '',
      status: 'Aktif',
      tanggal_bergabung: emp && emp.HireDate ? formatDateKey_(emp.HireDate) : '',
      tanggal_slip: payslipIssueDateKey_(slip, periodEnd),
      periode: (pm ? pm[1] + '-' + pm[2] + '-01' : (period || '')),
      jumlah_hari_kerja: hariKerja
    };
    getPayrollComponents_().forEach(function (comp) {
      if (comp.key === 'UangMakan') row[comp.exportKey] = hariKerja > 0 ? Math.round(uangMakanPerHari * 100) / 100 : 0;
      else row[comp.exportKey] = numCell_(slip[comp.key]);
    });
    row.bank_nama = bankParts[0] || '';
    row.bank_rekening = bankParts[1] || bankParts[0] || '';
    row.lokasi = lokasi;
    row.perusahaan = perusahaan;
    row.penandatangan = penandatangan;
    return row;
  });
  logAudit_(s, 'EXPORT_PAYSLIP_DATA', period + ' (' + rows.length + ' rows)');
  return { ok: true, rows: rows, period: period };
}

/** Upload a payslip asset (logo/png/signature/png/montserrat ttf) to the script's Drive and store file ID in Settings.
 *  dataUri: full data URI (data:application/octet-stream;base64,...). kind: one of
 *  payslip_logo_file_id, payslip_signature_file_id, payslip_font_regular_file_id,
 *  payslip_font_medium_file_id, payslip_font_semibold_file_id, payslip_font_bold_file_id. */
function uploadPayslipAsset(token, kind, dataUri, fileName) {
  requireRole(token, ['Administrator']);
  if (PAYSLIP_SETTING_KEYS.indexOf(kind) === -1) throw new Error('Kind tidak valid.');
  var originalName = String(fileName || kind);
  var parsed = parseDataUri_(dataUri);
  if (!parsed) throw new Error('Format data tidak valid.');
  var safeName = /\.(ttf|woff2?|png|jpe?g|gif|webp)$/i.test(originalName) ? originalName : originalName + '.' + extFromMime_(parsed.mime);
  var blob = Utilities.newBlob(Utilities.base64Decode(parsed.base64), parsed.mime, safeName);
  var file = DriveApp.createFile(blob);
  seedPayrollSettings_();
  var oldId = getPayslipSetting_(kind);
  if (oldId && oldId !== file.getId()) deleteDriveFile_(oldId);
  saveSetting_(kind, file.getId());
  logAudit_(token, 'UPLOAD_PAYSLIP_ASSET', kind + ' -> ' + file.getId());
  return { ok: true, fileId: file.getId() };
}

function findOneByFieldArr(arr, field, val) {
  var v = String(val);
  for (var i = 0; i < arr.length; i++) { if (String(arr[i][field]) === v) return arr[i]; }
  return null;
}

function formatDateKey_(v) {
  if (!v) return '';
  if (v instanceof Date) { var d = v; } else { d = new Date(v); }
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
