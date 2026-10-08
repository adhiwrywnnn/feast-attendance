/** ===========================================================
 *  DriveService — Google Drive storage for profile photos and
 *  sick-leave attachments. The sheet only stores a short Drive
 *  file ID, so it never hits the 50k-char-per-cell limit.
 *  =========================================================== */

function parseDataUri_(dataUri) {
  var m = /^data:([^;,]+);base64,(.*)$/.exec(String(dataUri || ''));
  return m ? { mime: m[1], base64: m[2] } : null;
}

function extFromMime_(mime) {
  var map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/heic': 'heic',
    'image/heif': 'heif',
    'image/avif': 'avif',
    'application/pdf': 'pdf'
  };
  return map[mime] || 'bin';
}

function saveSetting_(key, value) {
  var existing = findOneByField(SHEET.SETTINGS, 'Key', key);
  if (existing) updateRowByField(SHEET.SETTINGS, 'Key', key, { Value: value });
  else appendRow(SHEET.SETTINGS, { Key: key, Value: value });
}

/** Resolve the Drive folder for a setting key. Order: configured ID in Settings
 *  sheet -> existing folder by name -> create new folder (and save its ID). */
function getDriveFolder_(settingKey, fallbackName) {
  var row = findOneByField(SHEET.SETTINGS, 'Key', settingKey);
  var id = row ? String(row.Value || '').trim() : '';
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (e) {}
  }
  var it = DriveApp.getFoldersByName(fallbackName);
  if (it.hasNext()) {
    var found = it.next();
    saveSetting_(settingKey, found.getId());
    return found;
  }
  var created = DriveApp.createFolder(fallbackName);
  saveSetting_(settingKey, created.getId());
  return created;
}

/** Decode a data URI and save it as a file in the folder; returns the file ID. */
function saveBase64ToDrive_(dataUri, folder, baseName) {
  var parsed = parseDataUri_(dataUri);
  if (!parsed) throw new Error('Format data tidak valid.');
  var bytes = Utilities.base64Decode(parsed.base64);
  var blob = Utilities.newBlob(bytes, parsed.mime, baseName + '.' + extFromMime_(parsed.mime));
  return folder.createFile(blob).getId();
}

/** Read a Drive file back as a data URI; returns '' if the file cannot be read. */
function readDriveFileDataUri_(fileId) {
  if (!fileId) return '';
  try {
    var blob = DriveApp.getFileById(fileId).getBlob();
    return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
  } catch (e) { return ''; }
}

/** Move a Drive file to the trash (best-effort). */
function deleteDriveFile_(fileId) {
  if (!fileId) return;
  try { DriveApp.getFileById(fileId).setTrashed(true); } catch (e) {}
}

/** Permanently delete a Drive file (frees storage immediately). Best-effort. */
function permanentlyDeleteDriveFile_(fileId) {
  if (!fileId) return;
  try { Drive.Files.remove(fileId); } catch (e) {}
}

var SELFIE_CLEANUP_KEY = 'last_selfie_cleanup_period';
var SELFIE_CLEANUP_MAX_FILES = 500;

/** Triggered on first check-in of a new period — deletes selfies from completed
 *  periods once per period so Drive storage doesn't grow forever. */
function maybeCleanupSelfies_() {
  try {
    var current = periodStr_(new Date());
    var row = findOneByField(SHEET.SETTINGS, 'Key', SELFIE_CLEANUP_KEY);
    if (row && String(row.Value || '').trim() === current) return;
    cleanupAttendanceSelfies_();
    saveSetting_(SELFIE_CLEANUP_KEY, current);
  } catch (e) {}
}

/** Delete (permanently) the selfie files referenced by attendance rows from any
 *  period before the current one, then blank their photo cells. Returns deleted count. */
function cleanupAttendanceSelfies_() {
  var current = periodStr_(new Date());
  var sh = sheet_(SHEET.ATTENDANCE);
  var rows = rowsToObjects_(sh);
  var head = headers_(sh);
  var ciIdx = head.indexOf('CheckInPhoto'), coIdx = head.indexOf('CheckOutPhoto');
  if (ciIdx < 0 && coIdx < 0) return 0;

  var deleteIds = [], updates = [], deleted = 0;
  rows.forEach(function (r) {
    if (periodStr_(r.Date) === current) return;
    var patched = false;
    [['CheckInPhoto', ciIdx], ['CheckOutPhoto', coIdx]].forEach(function (pair) {
      var id = r[pair[0]], col = pair[1];
      if (id && col >= 0) {
        deleteIds.push(id);
        updates.push([r._row, col]);
        patched = true;
      }
    });
    if (patched) deleted++;
  });

  if (deleteIds.length > SELFIE_CLEANUP_MAX_FILES) deleteIds = deleteIds.slice(0, SELFIE_CLEANUP_MAX_FILES);
  deleteIds.forEach(function (id) { permanentlyDeleteDriveFile_(id); });

  if (updates.length) {
    var rowsToClear = {};
    updates.forEach(function (u) { (rowsToClear[u[0]] = rowsToClear[u[0]] || []).push(u[1]); });
    Object.keys(rowsToClear).forEach(function (rn) {
      var rowNum = Number(rn);
      var cols = rowsToClear[rn];
      for (var i = 0; i < cols.length; i++) sh.getRange(rowNum, cols[i] + 1).setValue('');
    });
  }
  return deleteIds.length;
}

/** Detect & report attendance rows that are internally inconsistent — most often the
 *  symptom of a prior partial failure where the sheet write was skipped but the Drive
 *  selfie was still uploaded (or vice versa):
 *    1. Rows with a Drive photo but NO CheckInTime  -> clocked a photo but no check-in (orphan photo).
 *    2. Rows with CheckInTime but the row was created with both times empty.
 *  Returns a report; does NOT modify data. Run from admin to audit the sheet. */
function auditAttendanceConsistency(token) {
  requireRole(token, ['Administrator']);
  var rows = getAll(SHEET.ATTENDANCE);
  var cutRow = findOneByField(SHEET.SETTINGS, 'Key', 'audit_legacy_cutoff');
  var cutoff = fmtDateOnly(cutRow ? cutRow.Value : '');
  var afRow = findOneByField(SHEET.SETTINGS, 'Key', 'auto_fill_codes');
  var offCodes = String(afRow ? afRow.Value : 'OFF,EXOFF,DC,PH,AL,UPL,ON').toUpperCase().split(/[,\s;]+/).filter(function (c) { return String(c).trim(); });
  var legacyRows = 0, placeholderRows = 0;
  var orphanPhoto = [], noCheckIn = [], bothTimes = [];
  rows.forEach(function (r) {
    var d = fmtDateOnly(r.Date);
    var isLegacy = !!cutoff && d <= cutoff;
    if (isLegacy) { legacyRows++; return; }
    var hasCi = !!String(r.CheckInTime || '').trim();
    var code = String(r.ShiftCode || '').trim().toUpperCase();
    if (!hasCi && offCodes.indexOf(code) !== -1) { placeholderRows++; return; }
    var hasCo = !!String(r.CheckOutTime || '').trim();
    var hasCiPhoto = !!String(r.CheckInPhoto || '').trim();
    var hasCoPhoto = !!String(r.CheckOutPhoto || '').trim();
    if ((hasCiPhoto || hasCoPhoto) && !hasCi) orphanPhoto.push({ row: r._row, employee: String(r.EmployeeID || ''), date: d, photo: hasCiPhoto ? 'checkin' : 'checkout' });
    if (!hasCi) noCheckIn.push({ row: r._row, employee: String(r.EmployeeID || ''), date: d });
    if (hasCi && hasCo && !hasCiPhoto && !hasCoPhoto) bothTimes.push({ row: r._row, employee: String(r.EmployeeID || ''), date: d });
  });
  return {
    orphanPhotoRows: orphanPhoto,          // Drive photo exists but sheet has no check-in
    noCheckInRows: noCheckIn,              // sheet rows without any check-in time
    bothTimesNoPhoto: bothTimes,           // completed times but no photos attached
    legacyRows: legacyRows,                // rows skipped because they fall at/before the cutoff
    placeholderRows: placeholderRows,      // rows auto-filled for off/leave/PH codes (normal, skipped)
    cutoff: cutoff
  };
}
