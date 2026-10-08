/** ===========================================================
 *  Validate — shared server-side input validation helpers.
 *  Every mutating endpoint should validate its own input here —
 *  never trust values coming from the client.
 *  =========================================================== */
function requireString_(value, field, maxLen) {
  var v = (value === undefined || value === null) ? '' : String(value).trim();
  if (!v) throw new Error(field + ' wajib diisi.');
  if (maxLen && v.length > maxLen) throw new Error(field + ' maksimal ' + maxLen + ' karakter.');
  return v;
}

function optionalString_(value, maxLen) {
  var v = (value === undefined || value === null) ? '' : String(value).trim();
  if (maxLen && v.length > maxLen) v = v.slice(0, maxLen);
  return v;
}

function requireEnum_(value, allowed, field) {
  if (allowed.indexOf(value) === -1) throw new Error(field + ' tidak valid. Pilihan: ' + allowed.join(', ') + '.');
  return value;
}

function requireNumberInRange_(value, min, max, field) {
  var n = Number(value);
  if (isNaN(n) || n < min || n > max) throw new Error(field + ' harus berupa angka antara ' + min + ' dan ' + max + '.');
  return n;
}

function isValidEmail_(value) {
  if (!value) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value));
}

function isValidDateStr_(value) {
  if (!value) return true;
  return /^\d{4}-\d{2}-\d{2}/.test(String(value));
}

function isValidTimeStr_(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value));
}

function isValidUsername_(value) {
  return /^[a-z0-9._-]{3,40}$/.test(String(value || '').toLowerCase());
}

function requireLatLng_(lat, lng) {
  var la = Number(lat), lo = Number(lng);
  if (isNaN(la) || la < -90 || la > 90) throw new Error('Koordinat GPS (latitude) tidak valid.');
  if (isNaN(lo) || lo < -180 || lo > 180) throw new Error('Koordinat GPS (longitude) tidak valid.');
  return { lat: la, lng: lo };
}