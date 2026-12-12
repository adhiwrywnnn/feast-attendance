/** Compatibility projection for the two legacy attendance-history RPCs. */

import { toBusinessTime } from '../../platform/clock.mjs';

export const DEFAULT_LATE_TOLERANCE_MINUTES = 5;
export const MAX_CHECKIN_SELFIE_BYTES = 1_500_000;

const CHECKIN_SELFIE_EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
});

export const UNSUPPORTED_SELFIE_MESSAGE =
  'Selfie belum didukung pada API Worker; kehadiran tetap tercatat.';

/** Decode only supported legacy data URIs, with an encoded-size precheck. */
export function parseCheckInSelfieDataUri(value) {
  if (typeof value !== 'string') return { error: 'Format foto tidak valid.', status: 400 };
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(value);
  if (!match) return { error: 'Format foto tidak valid.', status: 400 };

  const contentType = match[1].toLowerCase();
  const extension = CHECKIN_SELFIE_EXTENSIONS[contentType];
  if (!extension) return { error: 'Jenis foto tidak didukung.', status: 415 };

  const encoded = match[2];
  if (!encoded || encoded.length > Math.ceil(MAX_CHECKIN_SELFIE_BYTES / 3) * 4) {
    return { error: 'Ukuran foto melebihi batas.', status: 413 };
  }

  let binary;
  try {
    binary = atob(encoded);
  } catch {
    return { error: 'Format foto tidak valid.', status: 400 };
  }
  if (binary.length > MAX_CHECKIN_SELFIE_BYTES) {
    return { error: 'Ukuran foto melebihi batas.', status: 413 };
  }

  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (!hasImageSignature(bytes, contentType)) {
    return { error: 'Isi foto tidak sesuai dengan jenisnya.', status: 400 };
  }
  return { bytes, contentType, extension };
}

function hasImageSignature(bytes, contentType) {
  const startsWith = (...signature) => signature.every((value, index) => bytes[index] === value);
  const brand = String.fromCharCode(...bytes.subarray(8, 12));
  const isIsoBmff = bytes.length >= 12
    && String.fromCharCode(...bytes.subarray(4, 8)) === 'ftyp';
  switch (contentType) {
    case 'image/png':
      return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'image/jpeg':
      return startsWith(0xff, 0xd8, 0xff);
    case 'image/webp':
      return bytes.length >= 12
        && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
        && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
    case 'image/gif': {
      const signature = String.fromCharCode(...bytes.subarray(0, 6));
      return signature === 'GIF87a' || signature === 'GIF89a';
    }
    case 'image/avif':
      return isIsoBmff && (brand === 'avif' || brand === 'avis');
    case 'image/heic':
      return isIsoBmff && ['heic', 'heix', 'hevc', 'hevx'].includes(brand);
    case 'image/heif':
      return isIsoBmff && ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand);
    default:
      return false;
  }
}

export function isSupportedCheckInSelfieMime(contentType) {
  return Object.prototype.hasOwnProperty.call(
    CHECKIN_SELFIE_EXTENSIONS,
    String(contentType || '').toLowerCase(),
  );
}

/** Encode bytes in bounded chunks so large-but-valid photos avoid argument limits. */
export function bytesToBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

/** Accept the optional empty GAS-token slot, but never treat it as auth. */
export function legacyAttendanceArgs(args) {
  if (!Array.isArray(args)) return null;
  if (args.length === 0) return [];
  if (args.length === 1 && (args[0] === null || args[0] === '')) return [];
  return null;
}

/** Accept the legacy token slot only when empty; Worker auth is cookie-based. */
export function legacyAttendanceMutationArgs(args, expectedCount) {
  if (!Array.isArray(args)) return null;
  if (args.length === expectedCount) return args;
  if (args.length === expectedCount + 1 && (args[0] === null || args[0] === '')) {
    return args.slice(1);
  }
  return null;
}

/** Mirrors `Number()`-based legacy coordinate parsing, including numeric strings. */
export function normalizeGpsCoordinates(latitude, longitude) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    return { error: 'Koordinat GPS (latitude) tidak valid.' };
  }
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    return { error: 'Koordinat GPS (longitude) tidak valid.' };
  }
  return { lat, lng };
}

export function cleanAttendanceNote(value) {
  return String(value ?? '').trim().slice(0, 500);
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Legacy status precedence is Late > Early Leave > On Time. */
export function attendanceMetrics(shift, checkInTime, checkOutTime, tolerance) {
  const lateMin = checkInTime
    ? lateMinutesForHistory(shift, checkInTime, tolerance)
    : 0;
  const earlyMin = checkInTime
    ? earlyMinutesForHistory(shift, checkOutTime)
    : 0;
  const status = !checkInTime ? 'Incomplete'
    : lateMin > 0 ? 'Late'
      : earlyMin > 0 ? 'Early Leave' : 'On Time';
  return { status, lateMin, earlyMin };
}

/** `work_date` is already a business-zone date; validate without timezone shifting. */
export function normalizeAttendanceDate(value) {
  const date = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
    ? date
    : '';
}

function normalizeClock(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) return '';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] || 0);
  if (hour > 23 || minute > 59 || second > 59) return '';
  let rounded = hour * 60 + minute + (second >= 30 ? 1 : 0);
  rounded %= 1_440;
  return `${String(Math.floor(rounded / 60)).padStart(2, '0')}:${String(rounded % 60).padStart(2, '0')}`;
}

/** D1 timestamps are UTC instants; render them as an Asia/Makassar HH:mm clock. */
export function normalizeAttendanceTime(value) {
  if (value === null || value === undefined || value === '') return '';
  const raw = String(value).trim();
  const clock = normalizeClock(raw);
  if (clock) return clock;
  const instant = new Date(raw);
  return Number.isFinite(instant.getTime()) ? toBusinessTime(instant) : '';
}

function minuteOfDay(value) {
  const clock = normalizeClock(value);
  if (!clock) return null;
  const [hour, minute] = clock.split(':').map(Number);
  return hour * 60 + minute;
}

function gpsVerdict(value) {
  if (value === 'Valid') return 'Valid';
  return value === null || value === undefined || value === '' ? '' : 'Rejected';
}

function photoPresence(fileId) {
  // The legacy table only checks truthiness; do not expose a Drive/D1 file ID.
  return fileId ? 'present' : '';
}

/** Mirrors AttendanceService.gs: late is measured past the configured tolerance. */
export function lateMinutesForHistory(shift, checkInTime, tolerance = DEFAULT_LATE_TOLERANCE_MINUTES) {
  const start = minuteOfDay(shift?.start_time);
  const checkIn = minuteOfDay(checkInTime);
  if (start === null || checkIn === null) return 0;
  const allowed = Number(tolerance);
  if (!Number.isFinite(allowed)) return 0;
  const late = checkIn - (start + allowed);
  return late > 0 ? late : 0;
}

/** Mirrors AttendanceService.gs elapsed-time calculation, including overnight shifts. */
export function earlyMinutesForHistory(shift, checkOutTime) {
  const start = minuteOfDay(shift?.start_time);
  const end = minuteOfDay(shift?.end_time);
  const checkOut = minuteOfDay(checkOutTime);
  if (start === null || end === null || checkOut === null || start === end) return 0;
  let expectedElapsed = (end - start + 1_440) % 1_440;
  if (expectedElapsed === 0) expectedElapsed = 1_440;
  const actualElapsed = (checkOut - start + 1_440) % 1_440;
  const early = expectedElapsed - actualElapsed;
  return early > 0 ? early : 0;
}

/** Return only legacy fields consumed by adaptAttendanceRow and Attendance UI. */
export function toLegacyAttendanceHistoryRow(row, lateTolerance = DEFAULT_LATE_TOLERANCE_MINUTES) {
  const checkInTime = normalizeAttendanceTime(row.checkin_at);
  const checkOutTime = normalizeAttendanceTime(row.checkout_at);
  const status = String(row.status || '');
  const shift = { start_time: row.shift_start_time, end_time: row.shift_end_time };
  const storedLate = Number(row.late_minutes);
  const storedEarly = Number(row.early_minutes);

  const lateMin = storedLate > 0
    ? storedLate
    : status === 'Late' ? lateMinutesForHistory(shift, checkInTime, lateTolerance) : 0;
  const earlyMin = storedEarly > 0
    ? storedEarly
    : status === 'Early Leave' ? earlyMinutesForHistory(shift, checkOutTime) : 0;

  return {
    AttendanceID: String(row.attendance_legacy_id || row.attendance_id || ''),
    EmployeeID: String(row.employee_legacy_id || ''),
    Date: normalizeAttendanceDate(row.work_date),
    ShiftCode: String(row.shift_code || ''),
    CheckInTime: checkInTime,
    CheckInPhoto: photoPresence(row.checkin_file_id),
    CheckInGps: gpsVerdict(row.checkin_gps_status),
    CheckOutTime: checkOutTime,
    CheckOutPhoto: photoPresence(row.checkout_file_id),
    CheckOutGps: gpsVerdict(row.checkout_gps_status),
    Status: status,
    LateMin: lateMin,
    EarlyMin: earlyMin,
  };
}
