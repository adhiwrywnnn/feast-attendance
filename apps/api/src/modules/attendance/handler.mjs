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
  attendanceMetrics,
  cleanAttendanceNote,
  haversineMeters,
  legacyAttendanceArgs,
  legacyAttendanceMutationArgs,
  normalizeGpsCoordinates,
  normalizeAttendanceTime,
  UNSUPPORTED_SELFIE_MESSAGE,
} from './domain.mjs';
import {
  attendanceEmployee,
  attendanceForDate,
  attendanceLateTolerance,
  attendanceLocationConfig,
  attendanceShiftByCode,
  attendanceShiftForDate,
  myAttendanceHistory,
  openOvernightAttendance,
  persistCheckIn,
  persistCheckOut,
  teamAttendanceHistory,
} from './repository.mjs';
import { reverseGeocodeGoogle } from './geocoder.mjs';

const TEAM_HISTORY_ROLES = ['Administrator', 'Manager', 'Payroll'];
const MUTATION_ENVIRONMENTS = new Set(['local', 'test']);
const MAX_IP_GEO_DISTANCE_METERS = 300_000;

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
  // The legacy UI still sends a data URI here. It is intentionally ignored:
  // this slice records attendance only and never claims to persist a selfie.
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

    return rpcOk({
      ok: true,
      time,
      status: metrics.status,
      earlyMin: metrics.earlyMin,
      attendanceId: String(attendance.legacy_id || attendance.id),
      photoId: '',
      photoSkipped: true,
      photoError: UNSUPPORTED_SELFIE_MESSAGE,
    }, responseHeaders(ctx));
  } catch {
    return attendanceUnavailable(ctx);
  }
}
