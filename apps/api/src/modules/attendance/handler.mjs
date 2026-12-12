/** Attendance-history reads and local/test-only check-in/out compatibility handlers. */

import { randomId, rpcFail, rpcOk } from '../../platform/http.mjs';
import {
  addBusinessDays,
  businessDate,
  toBusinessTime,
  utcNowIso,
} from '../../platform/clock.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { securityFailure } from '../auth/security.mjs';
import { getSession } from '../auth/session.mjs';
import {
  bytesToBase64,
  isSupportedCheckInSelfieMime,
  MAX_CHECKIN_SELFIE_BYTES,
  attendanceMetrics,
  cleanAttendanceNote,
  haversineMeters,
  legacyAttendanceArgs,
  legacyAttendanceMutationArgs,
  normalizeGpsCoordinates,
  normalizeAttendanceTime,
  parseCheckInSelfieDataUri,
  UNSUPPORTED_SELFIE_MESSAGE,
} from './domain.mjs';
import {
  attendancePhotoRecord,
  attendanceEmployee,
  attendanceForDate,
  attendanceLateTolerance,
  attendanceLocationConfig,
  attendanceShiftByCode,
  attendanceShiftForDate,
  failAttendancePhoto,
  myAttendanceHistory,
  openOvernightAttendance,
  persistAttendancePhoto,
  persistCheckIn,
  persistCheckOut,
  teamAttendanceHistory,
} from './repository.mjs';
import { reverseGeocodeGoogle } from './geocoder.mjs';
import {
  deleteFileObject,
  filesBucketName,
  getFileObject,
  hasFilesBucket,
  putFileObject,
} from '../../platform/r2.mjs';
import { attendanceRetentionExpiry } from '../../../../../packages/policy/retention.mjs';

const TEAM_HISTORY_ROLES = ['Administrator', 'Manager', 'Payroll'];
const MUTATION_ENVIRONMENTS = new Set(['local', 'test']);
const MAX_IP_GEO_DISTANCE_METERS = 300_000;
const INVALID_CHECKOUT_PHOTO_MESSAGE = 'Foto check-out tidak valid dan dilewati.';

function responseHeaders(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function forbiddenOrUnauthenticated(session, message, ctx) {
  return rpcFail(message, {
    status: session ? 403 : 401,
    headers: responseHeaders(ctx),
  });
}

function invalidArguments(ctx) {
  return rpcFail('Parameter attendance tidak valid.', {
    status: 400,
    headers: responseHeaders(ctx),
  });
}

function unavailable(ctx) {
  return rpcFail('Layanan attendance belum tersedia.', {
    status: 503,
    headers: responseHeaders(ctx),
  });
}

function attendanceUnavailable(ctx) {
  return rpcFail('Layanan attendance belum tersedia.', {
    status: 503,
    headers: responseHeaders(ctx),
  });
}

function fileUnavailable(ctx) {
  return rpcFail('Layanan penyimpanan foto belum tersedia.', {
    status: 503,
    headers: responseHeaders(ctx),
  });
}

function invalidMutationArguments(ctx) {
  return rpcFail('Parameter attendance tidak valid.', {
    status: 400,
    headers: responseHeaders(ctx),
  });
}

function attendanceFailure(error, ctx) {
  return rpcFail(error, { status: 400, headers: responseHeaders(ctx) });
}

function conflict(error, ctx) {
  return rpcFail(error, { status: 409, headers: responseHeaders(ctx) });
}

function environmentAllowsSyntheticAttendance(env) {
  return MUTATION_ENVIRONMENTS.has(String(env?.ENVIRONMENT || '').toLowerCase());
}

function preciseGpsPolicy(env) {
  const value = String(env?.ALLOW_PRECISE_GPS ?? '').toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function requestNow(ctx) {
  const value = typeof ctx?.now === 'function' ? ctx.now() : new Date();
  const now = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isFinite(now.getTime()) ? now : null;
}

function photoIdError(attendanceId, ctx) {
  if (typeof attendanceId !== 'string' && typeof attendanceId !== 'number') {
    return invalidMutationArguments(ctx);
  }
  const id = String(attendanceId).trim();
  if (!id || id.length > 128) return invalidMutationArguments(ctx);
  return null;
}

function safeKeySegment(value) {
  const segment = String(value || '');
  return /^[A-Za-z0-9_-]{1,128}$/.test(segment) ? segment : '';
}

function attendancePhotoResult(attendance, checkIn = '') {
  return {
    checkIn,
    checkOut: '',
    checkInNote: String(attendance.checkin_note || ''),
    checkOutNote: String(attendance.checkout_note || ''),
  };
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function storeAttendancePhoto(env, ctx, fileContext, bytes, photoDirection) {
  const photoLabel = photoDirection === 'checkout' ? 'check-out' : 'check-in';
  const markFailed = async () => {
    try {
      await failAttendancePhoto(env, { ...fileContext, photoDirection });
    } catch {
      // Keep the response safe if D1 cannot record the failed upload.
    }
    await deleteFileObject(env, fileContext.objectKey).catch(() => {});
  };

  try {
    const stored = await putFileObject(
      env,
      fileContext.objectKey,
      bytes,
      fileContext.contentType,
    );
    if (!stored || (Number.isFinite(stored.size) && stored.size !== fileContext.byteSize)) {
      throw new Error('r2_put_failed');
    }
  } catch {
    await markFailed();
    return { error: `Foto ${photoLabel} gagal disimpan.`, status: 503 };
  }

  try {
    const linked = await persistAttendancePhoto(env, {
      ...fileContext,
      photoDirection,
      requestId: String(ctx?.requestId || randomId(16)),
    });
    if (!linked) {
      await deleteFileObject(env, fileContext.objectKey).catch(() => {});
      return {
        error: `Foto ${photoLabel} tidak dapat ditautkan ke absensi.`,
        status: 409,
      };
    }
    return { photoId: fileContext.fileId };
  } catch {
    await markFailed();
    return { error: `Foto ${photoLabel} gagal disimpan.`, status: 503 };
  }
}

function mutationSessionError(request, env, ctx, { needsEmployee = false } = {}) {
  return getSession(env, request).then((session) => {
    if (!session) {
      return {
        response: forbiddenOrUnauthenticated(
          null,
          'Sesi tidak valid atau kedaluwarsa.',
          ctx,
        ),
      };
    }

    // GAS checkIn/checkOut require a session and a linked employee; they do
    // not accept an employee ID from the caller. Keep that self-only model.
    const denied = authorizationError(session, { permission: 'attendance' });
    if (denied) return { response: forbiddenOrUnauthenticated(session, denied, ctx) };
    const securityError = securityFailure(request, { csrf: true });
    if (securityError) {
      return {
        response: rpcFail(securityError, {
          status: 403,
          headers: responseHeaders(ctx),
        }),
      };
    }
    if (needsEmployee && !session.employeeId) {
      return {
        response: rpcFail('Akun ini tidak terhubung ke data karyawan.', {
          status: 400,
          headers: responseHeaders(ctx),
        }),
      };
    }
    return { session };
  });
}

function locationReadSession(request, env, ctx) {
  return getSession(env, request).then((session) => {
    if (!session) {
      return {
        response: forbiddenOrUnauthenticated(
          null,
          'Sesi tidak valid atau kedaluwarsa.',
          ctx,
        ),
      };
    }
    const securityError = securityFailure(request);
    if (securityError) {
      return {
        response: rpcFail(securityError, {
          status: 403,
          headers: responseHeaders(ctx),
        }),
      };
    }
    return { session };
  });
}

function ipGeolocation(request) {
  const cf = request?.cf || {};
  const latitude = cf.latitude;
  const longitude = cf.longitude;
  if (latitude === undefined || latitude === null || latitude === ''
      || longitude === undefined || longitude === null || longitude === '') return null;
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90
      || !Number.isFinite(lng) || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

function ipPlausibilityError(request, coords) {
  const ip = ipGeolocation(request);
  if (!ip) return null;
  const distance = haversineMeters(coords.lat, coords.lng, ip.lat, ip.lng);
  if (distance <= MAX_IP_GEO_DISTANCE_METERS) return null;
  return 'Lokasi tidak konsisten dengan jaringan Anda (jarak '
    + `${Math.round(distance / 1_000)}km). Nyalakan GPS & data seluler lalu coba lagi.`;
}

async function validateGps(request, env, ctx, latitude, longitude, action) {
  const coords = normalizeGpsCoordinates(latitude, longitude);
  if (coords.error) return { response: attendanceFailure(coords.error, ctx) };
  const location = await attendanceLocationConfig(env);
  const distance = haversineMeters(coords.lat, coords.lng, location.officeLat, location.officeLng);
  if (distance > location.radiusM) {
    return {
      response: attendanceFailure(
        `Di luar radius lokasi (${Math.round(distance)}m). ${action} ditolak.`,
        ctx,
      ),
    };
  }
  const ipError = ipPlausibilityError(request, coords);
  if (ipError) return { response: attendanceFailure(ipError, ctx) };
  return { coords, location };
}

function operationUnavailable(env, ctx) {
  if (!environmentAllowsSyntheticAttendance(env)) return attendanceUnavailable(ctx);
  if (preciseGpsPolicy(env) === null) return attendanceUnavailable(ctx);
  return null;
}

async function historySession(request, env, ctx, roles = null) {
  const session = await getSession(env, request);
  if (!session) {
    return {
      response: forbiddenOrUnauthenticated(
        null,
        'Sesi tidak valid atau kedaluwarsa.',
        ctx,
      ),
    };
  }
  if (roles) {
    const denied = authorizationError(session, { roles });
    if (denied) return { response: forbiddenOrUnauthenticated(session, denied, ctx) };
  }
  return { session };
}

/** Implements legacy myAttendanceHistory(token), scoped to the session employee. */
export async function handleMyAttendanceHistory(request, env, ctx, args) {
  try {
    const { session, response } = await historySession(request, env, ctx);
    if (response) return response;
    if (!legacyAttendanceArgs(args)) return invalidArguments(ctx);
    return rpcOk(await myAttendanceHistory(env, session.employeeId), responseHeaders(ctx));
  } catch {
    return unavailable(ctx);
  }
}

/** Implements legacy teamAttendanceHistory(token), limited to its three allowed roles. */
export async function handleTeamAttendanceHistory(request, env, ctx, args) {
  try {
    const { session, response } = await historySession(request, env, ctx, TEAM_HISTORY_ROLES);
    if (response) return response;
    if (!legacyAttendanceArgs(args)) return invalidArguments(ctx);
    return rpcOk(await teamAttendanceHistory(env), responseHeaders(ctx));
  } catch {
    return unavailable(ctx);
  }
}

/** Read only synthetic D1 GPS settings for local/test UI validation. */
export async function handleGetLocationConfig(request, env, ctx, args) {
  const { response } = await locationReadSession(request, env, ctx);
  if (response) return response;
  if (!legacyAttendanceArgs(args)) return invalidArguments(ctx);
  if (!environmentAllowsSyntheticAttendance(env)) return attendanceUnavailable(ctx);

  try {
    return rpcOk(await attendanceLocationConfig(env), responseHeaders(ctx));
  } catch {
    return attendanceUnavailable(ctx);
  }
}

/** Return a short Google Maps location label without exposing coordinates or provider payload. */
export async function handleReverseGeocode(request, env, ctx, args) {
  const { response } = await locationReadSession(request, env, ctx);
  if (response) return response;
  const values = legacyAttendanceMutationArgs(args, 2);
  if (!values) return invalidArguments(ctx);
  const result = await reverseGeocodeGoogle({
    latitude: values[0],
    longitude: values[1],
    apiKey: env?.GOOGLE_MAPS_API_KEY,
  });
  if (!result.ok) return rpcOk({ label: 'Luar Area', available: false }, responseHeaders(ctx));
  return rpcOk({ label: result.label, available: true }, responseHeaders(ctx));
}

/** Implements legacy checkIn(token, lat, lng, photoDataUri, note) in test/local D1 only. */
export async function handleCheckIn(request, env, ctx, args) {
  const { session, response } = await mutationSessionError(request, env, ctx, { needsEmployee: true });
  if (response) return response;
  const values = legacyAttendanceMutationArgs(args, 4);
  if (!values) return invalidMutationArguments(ctx);
  const [latitude, longitude, _photoDataUri, noteValue] = values;
  const gate = operationUnavailable(env, ctx);
  if (gate) return gate;
  const now = requestNow(ctx);
  if (!now) return attendanceUnavailable(ctx);

  try {
    const employee = await attendanceEmployee(env, session.employeeId);
    if (!employee) {
      return attendanceFailure('Akun ini tidak terhubung ke data karyawan.', ctx);
    }

    const gps = await validateGps(request, env, ctx, latitude, longitude, 'Check-in');
    if (gps.response) return gps.response;

    const workDate = businessDate(now);
    const existing = await attendanceForDate(env, employee.id, workDate);
    if (existing?.checkin_at) return conflict('Anda sudah check-in hari ini.', ctx);

    const yesterday = addBusinessDays(workDate, -1);
    const openOvernight = await openOvernightAttendance(env, employee.id, yesterday);
    if (openOvernight) {
      return conflict('Selesaikan clock-out shift kemarin (shift overnight) terlebih dahulu.', ctx);
    }

    const shift = await attendanceShiftForDate(env, employee.id, workDate);
    const tolerance = await attendanceLateTolerance(env);
    const time = toBusinessTime(now);
    const metrics = attendanceMetrics(shift, time, '', tolerance);
    const timestamp = utcNowIso(now);
    const result = await persistCheckIn(env, {
      employeeId: employee.id,
      workDate,
      shift,
      now: timestamp,
      latitude: gps.coords.lat,
      longitude: gps.coords.lng,
      storePreciseGps: preciseGpsPolicy(env),
      note: cleanAttendanceNote(noteValue),
      metrics,
      actorUserId: session.userId,
      actorLabel: session.fullName,
      actorRole: session.role,
      requestId: String(ctx?.requestId || randomId(16)),
      existing,
    });
    if (!result.changed) return conflict('Anda sudah check-in hari ini.', ctx);

    return rpcOk({
      ok: true,
      time,
      status: metrics.status,
      lateMin: metrics.lateMin,
      earlyMin: metrics.earlyMin,
      attendanceId: result.legacyAttendanceId,
      photoQueued: false,
      photoSkipped: true,
      photoError: UNSUPPORTED_SELFIE_MESSAGE,
    }, responseHeaders(ctx));
  } catch {
    return attendanceUnavailable(ctx);
  }
}

/** Implements legacy checkOut(token, lat, lng, photoDataUri, note) in test/local D1 only. */
export async function handleCheckOut(request, env, ctx, args) {
  const { session, response } = await mutationSessionError(request, env, ctx, { needsEmployee: true });
  if (response) return response;
  const values = legacyAttendanceMutationArgs(args, 4);
  if (!values) return invalidMutationArguments(ctx);
  const [latitude, longitude, photoDataUri, noteValue] = values;
  const gate = operationUnavailable(env, ctx);
  if (gate) return gate;
  let parsedPhoto = null;
  let photoValidationError = '';
  if (photoDataUri !== '' && photoDataUri !== null && photoDataUri !== undefined) {
    const parsed = parseCheckInSelfieDataUri(photoDataUri);
    if (parsed.error) photoValidationError = INVALID_CHECKOUT_PHOTO_MESSAGE;
    else parsedPhoto = parsed;
  }
  const now = requestNow(ctx);
  if (!now) return attendanceUnavailable(ctx);

  try {
    const employee = await attendanceEmployee(env, session.employeeId);
    if (!employee) {
      return attendanceFailure('Akun ini tidak terhubung ke data karyawan.', ctx);
    }

    const gps = await validateGps(request, env, ctx, latitude, longitude, 'Check-out');
    if (gps.response) return gps.response;

    const workDate = businessDate(now);
    const yesterday = addBusinessDays(workDate, -1);
    let attendance = await openOvernightAttendance(env, employee.id, yesterday);
    if (!attendance) {
      attendance = await attendanceForDate(env, employee.id, workDate);
      if (!attendance) return attendanceFailure('Anda belum check-in hari ini.', ctx);
      if (attendance.checkout_at) return conflict('Anda sudah check-out hari ini.', ctx);
    }
    if (!attendance.checkin_at) {
      return attendanceFailure('Anda belum clock-in, tidak bisa clock-out.', ctx);
    }

    const shift = await attendanceShiftByCode(env, attendance.shift_code);
    const tolerance = await attendanceLateTolerance(env);
    const time = toBusinessTime(now);
    const checkInTime = normalizeAttendanceTime(attendance.checkin_at);
    const metrics = attendanceMetrics(shift, checkInTime, time, tolerance);
    const timestamp = utcNowIso(now);
    const changed = await persistCheckOut(env, {
      attendance,
      now: timestamp,
      latitude: gps.coords.lat,
      longitude: gps.coords.lng,
      storePreciseGps: preciseGpsPolicy(env),
      note: cleanAttendanceNote(noteValue),
      metrics,
      actorUserId: session.userId,
      actorLabel: session.fullName,
      actorRole: session.role,
      requestId: String(ctx?.requestId || randomId(16)),
    });
    if (!changed) return conflict('Anda sudah check-out hari ini.', ctx);

    let photoSkipped = true;
    let photoError = photoValidationError
      || (parsedPhoto ? 'Layanan penyimpanan foto belum tersedia.' : UNSUPPORTED_SELFIE_MESSAGE);
    if (parsedPhoto) {
      const bucketName = filesBucketName(env);
      const employeeSegment = safeKeySegment(attendance.employee_id);
      const attendanceSegment = safeKeySegment(attendance.id);
      if (hasFilesBucket(env) && bucketName && employeeSegment && attendanceSegment
          && /^\d{4}-\d{2}-\d{2}$/.test(attendance.work_date)) {
        const fileId = `attendance_checkout_${attendance.id}`;
        const objectKey = `attendance/${attendance.work_date.slice(0, 4)}`
          + `/${attendance.work_date.slice(5, 7)}/${employeeSegment}`
          + `/${attendanceSegment}/checkout.${parsedPhoto.extension}`;
        const photoResult = await storeAttendancePhoto(env, ctx, {
          attendance,
          fileId,
          bucketName,
          objectKey,
          ownerUserId: session.userId,
          actorRole: session.role,
          contentType: parsedPhoto.contentType,
          byteSize: parsedPhoto.bytes.byteLength,
          checksum: await sha256Hex(parsedPhoto.bytes),
          now: now.toISOString(),
          expiresAt: attendanceRetentionExpiry(attendance.work_date),
        }, parsedPhoto.bytes, 'checkout');
        photoSkipped = Boolean(photoResult.error);
        photoError = photoResult.error || '';
      }
    }

    return rpcOk({
      ok: true,
      time,
      status: metrics.status,
      earlyMin: metrics.earlyMin,
      attendanceId: String(attendance.legacy_id || attendance.id),
      photoId: '',
      photoSkipped,
      photoError,
    }, responseHeaders(ctx));
  } catch {
    return attendanceUnavailable(ctx);
  }
}

/** Uploads a private check-in selfie for an existing attendance record. */
export async function handleUploadCheckInSelfie(request, env, ctx, args) {
  const { session, response } = await mutationSessionError(
    request,
    env,
    ctx,
    { needsEmployee: true },
  );
  if (response) return response;

  const values = legacyAttendanceMutationArgs(args, 2);
  if (!values) return invalidMutationArguments(ctx);
  const [attendanceId, dataUri] = values;
  const idError = photoIdError(attendanceId, ctx);
  if (idError) return idError;
  const parsed = parseCheckInSelfieDataUri(dataUri);
  if (parsed.error) {
    return rpcFail(parsed.error, { status: parsed.status, headers: responseHeaders(ctx) });
  }
  if (!environmentAllowsSyntheticAttendance(env)) return attendanceUnavailable(ctx);
  if (!hasFilesBucket(env)) return fileUnavailable(ctx);

  const now = requestNow(ctx);
  if (!now) return fileUnavailable(ctx);

  try {
    const attendance = await attendancePhotoRecord(env, attendanceId);
    if (!attendance) {
      return rpcFail('Absensi tidak ditemukan.', { status: 404, headers: responseHeaders(ctx) });
    }
    const denied = authorizationError(session, {
      permission: 'attendance',
      targetEmployeeId: attendance.employee_legacy_id,
    });
    if (denied) return forbiddenOrUnauthenticated(session, denied, ctx);
    if (!attendance.checkin_at) {
      return rpcFail('Check-in belum tercatat.', { status: 409, headers: responseHeaders(ctx) });
    }

    if (attendance.checkin_file_id) {
      if (attendance.photo_state === 'active') {
        return rpcOk({ photoId: attendance.checkin_file_id }, responseHeaders(ctx));
      }
      return conflict('Foto check-in sudah memiliki status penyimpanan.', ctx);
    }

    const employeeSegment = safeKeySegment(attendance.employee_id);
    const attendanceSegment = safeKeySegment(attendance.id);
    if (!employeeSegment || !attendanceSegment || !/^\d{4}-\d{2}-\d{2}$/.test(attendance.work_date)) {
      return fileUnavailable(ctx);
    }

    const bucketName = filesBucketName(env);
    if (!bucketName) return fileUnavailable(ctx);
    const fileId = `attendance_checkin_${attendance.id}`;
    const objectKey = `attendance/${attendance.work_date.slice(0, 4)}`
      + `/${attendance.work_date.slice(5, 7)}/${employeeSegment}`
      + `/${attendanceSegment}/checkin.${parsed.extension}`;
    const checksum = await sha256Hex(parsed.bytes);
    const expiresAt = attendanceRetentionExpiry(attendance.work_date);
    const photoResult = await storeAttendancePhoto(env, ctx, {
      attendance,
      fileId,
      bucketName,
      objectKey,
      ownerUserId: session.userId,
      actorRole: session.role,
      contentType: parsed.contentType,
      byteSize: parsed.bytes.byteLength,
      checksum,
      now: now.toISOString(),
      expiresAt,
    }, parsed.bytes, 'checkin');
    if (photoResult.error) {
      return rpcFail(photoResult.error, {
        status: photoResult.status,
        headers: responseHeaders(ctx),
      });
    }
    return rpcOk({ photoId: fileId }, responseHeaders(ctx));
  } catch {
    return attendanceUnavailable(ctx);
  }
}

/** Read an active private R2 check-in selfie as the legacy frontend data URI. */
export async function handleGetAttendancePhoto(request, env, ctx, args) {
  const { session, response } = await locationReadSession(request, env, ctx);
  if (response) return response;
  const values = legacyAttendanceMutationArgs(args, 1);
  if (!values) return invalidArguments(ctx);
  const [attendanceId] = values;
  const idError = photoIdError(attendanceId, ctx);
  if (idError) return idError;
  if (!environmentAllowsSyntheticAttendance(env)) return attendanceUnavailable(ctx);
  if (!hasFilesBucket(env)) return fileUnavailable(ctx);

  try {
    const attendance = await attendancePhotoRecord(env, attendanceId);
    if (!attendance) {
      return rpcFail('Data absensi tidak ditemukan.', {
        status: 404,
        headers: responseHeaders(ctx),
      });
    }
    const denied = authorizationError(session, {
      permission: 'attendance',
      targetEmployeeId: attendance.employee_legacy_id,
    });
    if (denied) return forbiddenOrUnauthenticated(session, denied, ctx);
    if (!attendance.checkin_file_id || attendance.photo_state !== 'active'
        || attendance.photo_purpose !== 'attendance_checkin'
        || !isSupportedCheckInSelfieMime(attendance.photo_content_type)
        || Number(attendance.photo_byte_size) > MAX_CHECKIN_SELFIE_BYTES
        || !attendance.photo_object_key
        || attendance.photo_bucket_name !== filesBucketName(env)) {
      return rpcOk(attendancePhotoResult(attendance), responseHeaders(ctx));
    }

    const object = await getFileObject(env, attendance.photo_object_key);
    if (!object) return rpcOk(attendancePhotoResult(attendance), responseHeaders(ctx));
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.byteLength !== Number(attendance.photo_byte_size)
        || !attendance.photo_checksum_sha256
        || await sha256Hex(bytes) !== attendance.photo_checksum_sha256) {
      return rpcOk(attendancePhotoResult(attendance), responseHeaders(ctx));
    }
    return rpcOk(
      attendancePhotoResult(
        attendance,
        `data:${attendance.photo_content_type};base64,${bytesToBase64(bytes)}`,
      ),
      responseHeaders(ctx),
    );
  } catch {
    // Preserve empty photo values when the stored object cannot be read.
    return rpcOk({
      checkIn: '',
      checkOut: '',
      checkInNote: '',
      checkOutNote: '',
    }, responseHeaders(ctx));
  }
}
