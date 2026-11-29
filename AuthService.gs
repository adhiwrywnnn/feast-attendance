/** ===========================================================
 *  AuthService — login, session cache, RBAC guards
 *  =========================================================== */

/* ---- Durable key-value store (session + lockout) ----
   CacheService has been unreliable for this project (writes return null even
   in the same execution), so sessions/lockout live in PropertiesService, which
   is persistent. Values carry their own expiry so stale entries get cleaned. */
function kvGet_(key) {
  try { return PropertiesService.getScriptProperties().getProperty(key); } catch (e) { return null; }
}
function kvPut_(key, value) {
  try { PropertiesService.getScriptProperties().setProperty(key, value); } catch (e) {}
}
function kvRemove_(key) {
  try { PropertiesService.getScriptProperties().deleteProperty(key); } catch (e) {}
}
function kvGetJson_(key) {
  var raw = kvGet_(key);
  if (!raw) return null;
  try {
    var obj = JSON.parse(raw);
    if (obj && obj.exp && Date.now() > obj.exp) { kvRemove_(key); return null; }
    return obj;
  } catch (e) { return null; }
}
function kvPutJson_(key, obj, ttlSec) {
  obj.exp = Date.now() + ttlSec * 1000;
  if (key.indexOf('sess_') === 0) {
    withScriptLock_(function () { kvPut_(key, JSON.stringify(obj)); });
  } else {
    kvPut_(key, JSON.stringify(obj));
  }
}

// Never report a successful login unless the durable session can be read back.
function storeLoginSession_(session) {
  var key = 'sess_' + session.token;
  var value = JSON.stringify({ session: session, exp: Date.now() + CONFIG.SESSION_TTL_SEC * 1000 });
  try {
    withScriptLock_(function () {
      var store = PropertiesService.getScriptProperties();
      store.setProperty(key, value);
      if (store.getProperty(key) !== value) throw new Error('Session write verification failed');
    });
  } catch (e) {
    throw new Error('Penyimpanan sesi tidak tersedia. Silakan coba lagi.');
  }
}

/** Run manually from the Apps Script editor; do not expose via browser RPC. */
function cleanupPropertiesQuota_() {
  var store = PropertiesService.getScriptProperties();
  var snapshot = store.getProperties();
  var result = { deletedCacheKeys: 0, deletedExpiredSessions: 0, estimatedBytesBefore: 0, estimatedBytesAfter: 0 };
  function bytes(properties) {
    return Object.keys(properties).reduce(function (sum, key) {
      return sum + Utilities.newBlob(key).getBytes().length + Utilities.newBlob(properties[key]).getBytes().length;
    }, 0);
  }
  result.estimatedBytesBefore = bytes(snapshot);
  Object.keys(snapshot).forEach(function (key) {
    if (key.indexOf('m:') === 0 || key === 'roster_grid_tier2') {
      store.deleteProperty(key);
      result.deletedCacheKeys++;
    } else if (key.indexOf('sess_') === 0) {
      withScriptLock_(function () {
        var raw = store.getProperty(key);
        if (!raw) return;
        var record;
        try { record = JSON.parse(raw); } catch (e) { return; }
        if (record && typeof record.exp === 'number' && isFinite(record.exp) && record.exp > 0 && record.exp <= Date.now()) {
          store.deleteProperty(key);
          result.deletedExpiredSessions++;
        }
      });
    }
  });
  result.estimatedBytesAfter = bytes(store.getProperties());
  result.estimatedBytesFreed = result.estimatedBytesBefore - result.estimatedBytesAfter;
  console.log(JSON.stringify(result));
  return result;
}

/** Iterated SHA-256 password hash (PBKDF2-like, GAS has no bcrypt).
 *  Stored format: 'sha256i$<iterations>$<hex>' — the iteration count is embedded
 *  so it can be raised later without breaking stored hashes.
 *  Legacy single-round SHA-256 hashes (64 hex chars, no prefix) are still
 *  accepted at login and transparently migrated to the iterated form. */
var PASSWORD_ITERATIONS = 1000;

function bytesToHex_(bytes) {
  return bytes.map(function (b) { return ('0' + (b & 0xFF).toString(16)).slice(-2); }).join('');
}

function hashPassword_(password, salt) {
  return hashPasswordWithIterations_(password, salt, PASSWORD_ITERATIONS);
}

function hashPasswordWithIterations_(password, salt, iterations) {
  var hash = bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(password) + '::' + salt));
  for (var i = 1; i < iterations; i++) {
    hash = bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, hash + '::' + salt));
  }
  return 'sha256i$' + iterations + '$' + hash;
}

/** Verify a password against a stored hash (iterated or legacy). */
function verifyPassword_(password, salt, storedHash) {
  var stored = String(storedHash || '');
  var m = /^sha256i\$(\d+)\$(.+)$/.exec(stored);
  if (m) {
    return hashPasswordWithIterations_(password, salt, Number(m[1])) === stored;
  }
  // Legacy single-round hash — verify, and flag for migration on success.
  return bytesToHex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(password) + '::' + salt)) === stored;
}

/** Enforce a strong password policy; returns an empty string when valid, else the error message. */
function validatePasswordPolicy_(password) {
  var p = String(password || '');
  if (p.length < 8) return 'Password minimal 8 karakter.';
  if (!/[a-z]/.test(p) || !/[A-Z]/.test(p) || !/\d/.test(p) || !/[^a-zA-Z0-9]/.test(p)) {
    return 'Password harus mengandung huruf besar, huruf kecil, angka, dan simbol.';
  }
  return '';
}

/** Cryptographically secure random integer in [0, max), via getUuid() (CSPRNG). */
function secureRand_(max) {
  var hex = '';
  while (hex.length < 16) hex += String(Utilities.getUuid()).replace(/-/g, '');
  return parseInt(hex.slice(0, 16), 16) % max;
}

/** Random 12-char password guaranteed to contain one upper, one lower, one digit, one symbol.
 *  Uses Utilities.getUuid() (CSPRNG) — never Math.random(). */
function generateTempPassword_() {
  var upper = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  var lower = 'abcdefghjkmnpqrstuvwxyz';
  var digits = '23456789';
  var symbols = '!@#$%^&*_-';
  var pool = upper + lower + digits + symbols;
  var out = [upper.charAt(secureRand_(upper.length)), lower.charAt(secureRand_(lower.length)),
    digits.charAt(secureRand_(digits.length)), symbols.charAt(secureRand_(symbols.length))];
  while (out.length < 12) out.push(pool.charAt(secureRand_(pool.length)));
  var shuffled = [];
  while (out.length) shuffled.push(out.splice(secureRand_(out.length), 1)[0]);
  return shuffled.join('');
}

function checkLoginLockout_(username) {
  var obj = kvGetJson_('loginfail_' + username);
  if (obj && Number(obj.count) >= CONFIG.LOGIN_LOCKOUT_THRESHOLD) {
    throw new Error('Terlalu banyak percobaan login gagal. Coba lagi dalam beberapa menit.');
  }
}

/** Register a failed login and apply an exponential backoff delay so automated
 *  brute-force slows down. Hard lockout only kicks in after a high threshold
 *  (20 fails) — a low threshold would let anyone DoS-lock a victim's account. */
function registerLoginFailure_(username) {
  var key = 'loginfail_' + username;
  var obj = kvGetJson_(key);
  var count = (obj && Number(obj.count) || 0) + 1;
  kvPutJson_(key, { count: count }, CONFIG.LOGIN_LOCKOUT_SEC);
  if (count >= 2) {
    var delayMs = Math.min(3000, 250 * Math.pow(2, count - 2));
    Utilities.sleep(delayMs);
  }
  checkLoginLockout_(username);
}

function clearLoginFailures_(username) {
  kvRemove_('loginfail_' + username);
}

/* ---- Session versioning: bump on password reset/change to revoke all other sessions ---- */
function sessionVersionKey_(username) {
  return 'sessver_' + String(username || '').toLowerCase();
}

function currentSessionVersion_(username) {
  var raw = PropertiesService.getScriptProperties().getProperty(sessionVersionKey_(username));
  if (!raw) return '0';
  var obj = JSON.parse(raw);
  var exp = Number(obj && obj.exp);
  if (!obj || !obj.v || !isFinite(exp) || exp <= 0) throw new Error('Status sesi tidak tersedia.');
  return Date.now() > exp ? '0' : String(obj.v);
}

function bumpSessionVersion_(username) {
  var v = Utilities.getUuid();
  // Revocation must not appear successful if the durable store is unavailable.
  PropertiesService.getScriptProperties().setProperty(sessionVersionKey_(username), JSON.stringify({
    v: v, exp: Date.now() + CONFIG.SESSION_TTL_SEC * 1000
  }));
  return v;
}

function isActiveUser_(user) {
  var value = user && user.Active;
  return value === true || value === 1 || String(value).trim().toLowerCase() === 'true';
}

/** Cache is non-authoritative and is invalidated on application-side user changes. */
function activeCachedUser_(username) {
  var uname = String(username || '').trim().toLowerCase();
  var matches = cachedAuthUsers_().filter(function (user) {
    return String(user.Username || '').trim().toLowerCase() === uname;
  });
  if (matches.length !== 1 || !isActiveUser_(matches[0]) ||
      CONFIG.ROLES.indexOf(String(matches[0].Role || '')) === -1) {
    throw new Error('Sesi tidak valid. Silakan login ulang.');
  }
  return matches[0];
}

/** Read current account status from the Sheet, not a potentially stale cache. */
function requireActiveUser_(username) {
  var sh = sheet_(SHEET.USERS);
  var head = headers_(sh);
  var usernameCol = head.indexOf('Username') + 1;
  var activeCol = head.indexOf('Active') + 1;
  if (!usernameCol || !activeCol) throw new Error('Status akun tidak tersedia.');
  var count = Math.max(0, sh.getLastRow() - 1);
  if (!count) throw new Error('Sesi tidak valid. Silakan login ulang.');
  var names = sh.getRange(2, usernameCol, count, 1).getValues();
  var active = sh.getRange(2, activeCol, count, 1).getValues();
  var uname = String(username || '').trim().toLowerCase();
  var matches = [];
  for (var i = 0; i < count; i++) {
    if (String(names[i][0] || '').trim().toLowerCase() === uname) matches.push(active[i][0]);
  }
  var value = matches[0];
  if (matches.length !== 1 || !(value === true || value === 1 || String(value).trim().toLowerCase() === 'true')) {
    throw new Error('Sesi tidak valid. Silakan login ulang.');
  }
  for (var j = 0; j < count; j++) {
    if (String(names[j][0] || '').trim().toLowerCase() === uname) return j + 2;
  }
}

function login(username, password) {
  var uname = requireString_(username, 'Username', 60).toLowerCase();
  if (!password) throw new Error('Password wajib diisi.');
  ensureHeaders_(SHEET.USERS, SHEET_HEADERS.Users);
  var user = cachedAuthUsers_().filter(function (u) { return String(u.Username || '').toLowerCase() === uname; })[0];
  if (!user) {
    // Equalize timing: run a dummy hash so "user not found" costs the same as a real verify.
    hashPassword_(Utilities.getUuid(), Utilities.getUuid());
    registerLoginFailure_(uname);
    checkLoginLockout_(uname);
    throw new Error('Username atau password salah.');
  }
  if (!verifyPassword_(password, user.Salt, user.PasswordHash)) {
    registerLoginFailure_(uname);
    checkLoginLockout_(uname);
    throw new Error('Username atau password salah.');
  }
  var userRow = requireActiveUser_(uname);
  var freshUser = readAuthUsers_(userRow, 1)[0];
  // A manually changed password or role must not be accepted from a stale cache.
  if (!isActiveUser_(freshUser) ||
      String(freshUser.Username || '').trim().toLowerCase() !== uname ||
      ((String(freshUser.PasswordHash) !== String(user.PasswordHash) || String(freshUser.Salt) !== String(user.Salt)) &&
       !verifyPassword_(password, freshUser.Salt, freshUser.PasswordHash))) {
    registerLoginFailure_(uname);
    throw new Error('Username atau password salah.');
  }
  user = freshUser;
  clearLoginFailures_(uname);
  // Migrate legacy single-round hash to iterated form on successful login.
  if (!/^sha256i\$/.test(String(user.PasswordHash || ''))) {
    var newSalt = Utilities.getUuid();
    updateRowByField(SHEET.USERS, 'Username', uname, {
      PasswordHash: hashPassword_(password, newSalt), Salt: newSalt
    });
    invalidateSheetCache_(SHEET.USERS);
  }

  var token = Utilities.getUuid();
  var session = {
    token: token,
    username: user.Username,
    fullName: user.FullName,
    role: user.Role,
    department: user.Department,
    employeeId: user.EmployeeID,
    pv: currentSessionVersion_(uname)
  };
  storeLoginSession_(session);
  logAudit_(session, 'LOGIN', user.Username);
  return session;
}

function edgeLogin(username, profile, edgeSecret, expectedPv) {
  var uname = requireString_(username, 'Username', 60).toLowerCase();
  requireEdgeAuthSecret_(edgeSecret);
  requireActiveUser_(uname);
  profile = profile || {};
  if (String(profile.username || '').toLowerCase() !== uname) {
    throw new Error('Edge auth profile tidak valid.');
  }
  var curPv = currentSessionVersion_(uname);
  if (String(expectedPv || '') !== curPv) {
    throw new Error('Edge auth cache kedaluwarsa.');
  }
  var role = String(profile.role || '');
  if (CONFIG.ROLES.indexOf(role) === -1) throw new Error('Edge auth role tidak valid.');
  var token = Utilities.getUuid();
  var session = {
    token: token,
    username: uname,
    fullName: String(profile.fullName || uname),
    role: role,
    department: String(profile.department || ''),
    employeeId: String(profile.employeeId || ''),
    pv: curPv
  };
  storeLoginSession_(session);
  logAudit_(session, 'LOGIN_EDGE', uname);
  return session;
}

function exportEdgeAuthUsers(edgeSecret) {
  requireEdgeAuthSecret_(edgeSecret);
  return cachedAuthUsers_().filter(function (u) {
    return isActiveUser_(u) && !!u.Username && !!u.PasswordHash && !!u.Salt;
  }).map(function (u) {
    var uname = String(u.Username || '').toLowerCase();
    return {
      username: uname,
      fullName: String(u.FullName || uname),
      role: String(u.Role || 'Employee'),
      department: String(u.Department || ''),
      employeeId: String(u.EmployeeID || ''),
      active: true,
      salt: String(u.Salt || ''),
      passwordHash: String(u.PasswordHash || ''),
      pv: currentSessionVersion_(uname)
    };
  });
}

function requireEdgeAuthSecret_(secret) {
  var expected = edgeAuthSecret_();
  if (!expected || expected.length < 24) throw new Error('Edge auth belum dikonfigurasi.');
  if (String(secret || '') !== expected) throw new Error('Edge auth tidak valid.');
}

function edgeAuthSecret_() {
  var expected = '';
  try {
    expected = String(PropertiesService.getScriptProperties().getProperty(CONFIG.EDGE_AUTH_SECRET_KEY) || '').trim();
  } catch (e) {}
  try {
    if (!expected) {
      var row = cachedGetAll_(SHEET.SETTINGS).filter(function (r) { return r.Key === CONFIG.EDGE_AUTH_SECRET_KEY; })[0];
      expected = row ? String(row.Value || '').trim() : '';
    }
  } catch (e) {}
  return expected;
}

function configureEdgeAuthSecret_(secret) {
  var value = String(secret || '').trim();
  if (value.length < 24) throw new Error('Secret terlalu pendek.');
  PropertiesService.getScriptProperties().setProperty(CONFIG.EDGE_AUTH_SECRET_KEY, value);
  ensureHeaders_(SHEET.SETTINGS, SHEET_HEADERS.Settings);
  var existing = findOneByField(SHEET.SETTINGS, 'Key', CONFIG.EDGE_AUTH_SECRET_KEY);
  if (existing) {
    updateRowByField(SHEET.SETTINGS, 'Key', CONFIG.EDGE_AUTH_SECRET_KEY, { Value: value });
  } else {
    appendRow(SHEET.SETTINGS, { Key: CONFIG.EDGE_AUTH_SECRET_KEY, Value: value });
  }
  invalidateSheetCache_(SHEET.SETTINGS);
  return { ok: true };
}

function logout(token) {
  if (String(token || '').indexOf('edge.') === 0) throw new Error('Sesi tidak valid. Silakan login ulang.');
  if (token) PropertiesService.getScriptProperties().deleteProperty('sess_' + token);
  return { ok: true };
}

function sessionInfo(token) {
  var s = requireSession(token);
  return { username: s.username, fullName: s.fullName, role: s.role, department: s.department, employeeId: s.employeeId };
}

function changePassword(token, currentPassword, newPassword) {
  var s = requireSession(token);
  var uname = String(s.username || '').toLowerCase();
  var user = findOneByField(SHEET.USERS, 'Username', uname);
  if (!user) throw new Error('Akun tidak ditemukan.');
  if (!currentPassword) throw new Error('Password saat ini wajib diisi.');
  if (!verifyPassword_(currentPassword, user.Salt, user.PasswordHash)) throw new Error('Password saat ini salah.');
  var npw = String(newPassword || '');
  var policyErr = validatePasswordPolicy_(npw);
  if (policyErr) throw new Error(policyErr);
  var salt = Utilities.getUuid();
  updateRowByField(SHEET.USERS, 'Username', uname, { PasswordHash: hashPassword_(npw, salt), Salt: salt });
  invalidateSheetCache_(SHEET.USERS);
  // Revoke every other session for this user; keep the current one valid with the new version.
  var newPv = bumpSessionVersion_(uname);
  var sessObj = kvGetJson_('sess_' + token);
  if (sessObj && sessObj.session) {
    sessObj.session.pv = newPv;
    kvPutJson_('sess_' + token, sessObj, CONFIG.SESSION_TTL_SEC);
  }
  logAudit_(s, 'CHANGE_PASSWORD', uname);
  return { ok: true };
}

function changeUsername(token, newUsername) {
  var s = requireSession(token);
  var uname = String(s.username || '').toLowerCase();
  var newUn = requireString_(newUsername, 'Username baru', 60).toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(newUn)) throw new Error('Username hanya boleh huruf kecil, angka, titik, strip, underscore (3-40 karakter).');
  var existing = findOneByField(SHEET.USERS, 'Username', newUn);
  if (existing && String(existing.Username).toLowerCase() !== uname) {
    throw new Error('Username "' + newUn + '" sudah digunakan.');
  }
  updateRowByField(SHEET.USERS, 'Username', uname, { Username: newUn });
  invalidateSheetCache_(SHEET.USERS);
  var sessObj = kvGetJson_('sess_' + token);
  if (sessObj && sessObj.session) {
    sessObj.session.username = newUn;
    sessObj.session.pv = currentSessionVersion_(newUn);
    kvPutJson_('sess_' + token, sessObj, CONFIG.SESSION_TTL_SEC);
  }
  logAudit_(s, 'CHANGE_USERNAME', uname + ' -> ' + newUn);
  return { ok: true, username: newUn };
}

/** Validate an image data URI (MIME whitelist + magic bytes) so non-image payloads
 *  (e.g. SVG with scripts, HTML, arbitrary blobs) are rejected before being stored.
 *  Accepted: PNG, JPEG, WEBP, GIF, HEIC/HEIF, AVIF — formats cameras produce.
 *  HEIC/HEIF/AVIF/GIF use an ISO BMFF container whose brand lives at bytes 8-11
 *  (after the 4-byte box length + "ftyp" at 4-7). */
function assertImageDataUri_(dataUri, label) {
  var parsed = parseDataUri_(dataUri);
  if (!parsed) throw new Error(label + ' tidak valid.');
  var mime = String(parsed.mime).toLowerCase();
  var allowed = { 'image/png': true, 'image/jpeg': true, 'image/jpg': true, 'image/webp': true, 'image/gif': true, 'image/heic': true, 'image/heif': true, 'image/avif': true };
  if (!allowed[mime]) throw new Error(label + ' harus berupa gambar PNG/JPG/WEBP/GIF/HEIC/AVIF.');
  var bytes = Utilities.base64Decode(parsed.base64);
  if (bytes.length < 16) throw new Error(label + ' terlalu kecil / bukan gambar valid.');
  // NOTE: Apps Script returns SIGNED bytes (Java byte[]): 0xFF == -1, 0xD8 == -40.
  // Always mask with & 0xFF before comparing, or JPEG detection silently fails.
  var ok = false;
  if (mime === 'image/png') {
    ok = (bytes[0] & 0xFF) === 0x89 && (bytes[1] & 0xFF) === 0x50 && (bytes[2] & 0xFF) === 0x4E && (bytes[3] & 0xFF) === 0x47;
  } else if (mime === 'image/jpeg' || mime === 'image/jpg') {
    ok = (bytes[0] & 0xFF) === 0xFF && (bytes[1] & 0xFF) === 0xD8 && (bytes[2] & 0xFF) === 0xFF;
  } else if (mime === 'image/webp') {
    ok = (bytes[0] & 0xFF) === 0x52 && (bytes[1] & 0xFF) === 0x49 && (bytes[2] & 0xFF) === 0x46 && (bytes[3] & 0xFF) === 0x46;
  } else if (mime === 'image/gif') {
    ok = (bytes[0] & 0xFF) === 0x47 && (bytes[1] & 0xFF) === 0x49 && (bytes[2] & 0xFF) === 0x46 && (bytes[3] & 0xFF) === 0x38;
  } else if (mime === 'image/heic' || mime === 'image/heif' || mime === 'image/avif') {
    ok = isBmffImage_(bytes);
  }
  if (!ok) throw new Error(label + ' (' + mime + ') bukan file gambar valid.');
  return bytes;
}

/** ISO BMFF image check: "....ftyp<brand>" — brand is one of the known photo brands. */
function isBmffImage_(bytes) {
  if (bytes.length < 12) return false;
  if (bytes[4] !== 0x66 || bytes[5] !== 0x74 || bytes[6] !== 0x79 || bytes[7] !== 0x70) return false; // "ftyp"
  var brands = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis', 'avifx', 'avix'];
  for (var i = 0; i < brands.length; i++) {
    var b = brands[i];
    if (bytes[8] === b.charCodeAt(0) && bytes[9] === b.charCodeAt(1) && bytes[10] === b.charCodeAt(2) && bytes[11] === b.charCodeAt(3)) return true;
  }
  return false;
}

function updateProfilePhoto(token, photoDataUri) {
  var s = requireSession(token);
  var uname = String(s.username || '').toLowerCase();
  var photo = String(photoDataUri || '').trim();
  if (photo) {
    if (photo.length > 2100000) throw new Error('Ukuran foto terlalu besar (maks 1,5MB file).');
    assertImageDataUri_(photo, 'Foto profil');
  }
  ensureHeaders_(SHEET.USERS, SHEET_HEADERS.Users);
  var user = findOneByField(SHEET.USERS, 'Username', uname);
  var fileId = '';
  if (photo) {
    var folder = getDriveFolder_(CONFIG.DRIVE_PROFILE_FOLDER_KEY, 'Feast Photos');
    fileId = saveBase64ToDrive_(photo, folder, 'profile_' + uname + '_' + new Date().getTime());
  }
  var old = user ? String(user.ProfilePhoto || '') : '';
  if (old && !/^data:/.test(old) && old !== fileId) deleteDriveFile_(old);
  updateRowByField(SHEET.USERS, 'Username', uname, { ProfilePhoto: fileId });
  logAudit_(s, 'UPDATE_PROFILE_PHOTO', uname + (photo ? ' (updated)' : ' (removed)'));
  return { ok: true };
}

function getProfilePhoto(token) {
  var s = requireSession(token);
  var uname = String(s.username || '').toLowerCase();
  ensureHeaders_(SHEET.USERS, SHEET_HEADERS.Users);
  var user = findOneByField(SHEET.USERS, 'Username', uname);
  var val = user ? String(user.ProfilePhoto || '') : '';
  if (!val) return { photo: '' };
  if (/^data:/.test(val)) return { photo: val };
  return { photo: readDriveFileDataUri_(val) };
}

function getSession_(token) {
  if (!token) throw new Error('Sesi tidak valid. Silakan login ulang.');
  var sess;
  if (String(token).indexOf('edge.') === 0) {
    sess = verifyEdgeSession_(token);
  } else {
    var obj = kvGetJson_('sess_' + token);
    if (!obj || !obj.session) throw new Error('Sesi kedaluwarsa. Silakan login ulang.');
    sess = obj.session;
    var cur = currentSessionVersion_(sess.username);
    if (String(sess.pv || '0') !== cur) {
      kvRemove_('sess_' + token);
      throw new Error('Sesi kedaluwarsa. Silakan login ulang.');
    }
  }
  var user = activeCachedUser_(sess.username);
  sess.role = user.Role;
  sess.fullName = user.FullName;
  sess.department = user.Department;
  sess.employeeId = user.EmployeeID;
  return sess;
}

function verifyEdgeSession_(token) {
  var parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'edge') throw new Error('Sesi tidak valid. Silakan login ulang.');
  var secret = edgeAuthSecret_();
  if (!secret || secret.length < 24) throw new Error('Sesi tidak valid. Silakan login ulang.');
  var expected = base64UrlEncodeBytes_(Utilities.computeHmacSha256Signature(parts[1], secret));
  if (!timingSafeEqual_(expected, parts[2])) throw new Error('Sesi tidak valid. Silakan login ulang.');
  var payload = {};
  try {
    payload = JSON.parse(Utilities.newBlob(base64UrlDecodeBytes_(parts[1])).getDataAsString('UTF-8'));
  } catch (e) {
    throw new Error('Sesi tidak valid. Silakan login ulang.');
  }
  if (payload.iss !== 'feast-edge-auth') throw new Error('Sesi tidak valid. Silakan login ulang.');
  var nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || Number(payload.exp) < nowSec) throw new Error('Sesi kedaluwarsa. Silakan login ulang.');
  var uname = String(payload.username || '').toLowerCase();
  if (!uname) throw new Error('Sesi tidak valid. Silakan login ulang.');
  var role = String(payload.role || '');
  if (CONFIG.ROLES.indexOf(role) === -1) throw new Error('Sesi tidak valid. Silakan login ulang.');
  var cur = currentSessionVersion_(uname);
  if (String(payload.pv || '0') !== cur) throw new Error('Sesi kedaluwarsa. Silakan login ulang.');
  return {
    token: token,
    username: uname,
    fullName: String(payload.fullName || uname),
    role: role,
    department: String(payload.department || ''),
    employeeId: String(payload.employeeId || ''),
    pv: String(payload.pv || '0')
  };
}

function base64UrlEncodeBytes_(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/g, '');
}

function base64UrlDecodeBytes_(value) {
  var s = String(value || '');
  while (s.length % 4) s += '=';
  return Utilities.base64DecodeWebSafe(s);
}

function timingSafeEqual_(a, b) {
  var aa = String(a || '');
  var bb = String(b || '');
  var diff = aa.length ^ bb.length;
  var max = Math.max(aa.length, bb.length);
  if (max === 0) return diff === 0;
  if (!aa.length || !bb.length) return false;
  for (var i = 0; i < max; i++) {
    diff |= aa.charCodeAt(i % aa.length) ^ bb.charCodeAt(i % bb.length);
  }
  return diff === 0;
}

function requireSession(token) {
  return getSession_(token);
}

function requireRole(token, allowedRoles) {
  var s = getSession_(token);
  if (allowedRoles.indexOf(s.role) === -1) throw new Error('Anda tidak memiliki akses untuk aksi ini.');
  return s;
}

function requirePermission(token, routeKey) {
  var s = getSession_(token);
  var perms = ROLE_PERMISSIONS[s.role] || [];
  if (perms.indexOf(routeKey) === -1) throw new Error('Anda tidak memiliki akses ke halaman ini.');
  return s;
}
