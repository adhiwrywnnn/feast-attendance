/** Read-only compatibility handlers for the legacy roster RPCs. */

import { randomId, rpcFail, rpcOk } from '../../platform/http.mjs';
import { authorizationError } from '../auth/guards.mjs';
import { securityFailure } from '../auth/security.mjs';
import { getSession } from '../auth/session.mjs';
import { OFF_SHIFT_CODES } from '../../shared/legacy-constants.mjs';
import {
  isRosterBusinessDate,
  normalizeRosterShiftCode,
  rosterPeriod,
  rosterPeriodFromKey,
  rosterPeriodKeyForDate,
} from './domain.mjs';
import {
  persistRosterMutation,
  rosterEmployeeLookups,
  rosterEmployees,
  rosterEntries,
  rosterShiftLookups,
  todayRosterMap,
} from './repository.mjs';

const MAX_IMPORT_ROWS = 250;
const MAX_IMPORT_CELLS = 7_750;
const MAX_EMPLOYEE_REFERENCE_LENGTH = 40;

function responseHeaders(ctx) {
  return { 'x-request-id': ctx?.requestId };
}

function legacyArgs(args, expectedCount) {
  if (!Array.isArray(args)) return null;
  if (args.length === expectedCount) return args;
  // Frontend compatibility slot used to contain the GAS token. Worker auth
  // uses HttpOnly sessions, so only the empty legacy slot may be ignored.
  if (args.length === expectedCount + 1 && (args[0] === null || args[0] === '')) {
    return args.slice(1);
  }
  return null;
}

function invalidArguments(ctx) {
  return rpcFail('Parameter roster tidak valid.', {
    status: 400,
    headers: responseHeaders(ctx),
  });
}

function unavailable(ctx) {
  return rpcFail('Layanan roster belum tersedia.', {
    status: 503,
    headers: responseHeaders(ctx),
  });
}

function mutationArgsError(ctx) {
  return rpcFail('Parameter roster tidak valid.', {
    status: 400,
    headers: responseHeaders(ctx),
  });
}

function forbiddenOrUnauthenticated(session, message, ctx) {
  return rpcFail(message, {
    status: session ? 403 : 401,
    headers: responseHeaders(ctx),
  });
}

async function rosterMutationSession(request, env, ctx) {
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

  const denied = authorizationError(session, { roles: ['Administrator', 'Manager'] });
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
  return { session };
}

function normalizedText(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function skippedLabel(value) {
  return String(value || '').slice(0, MAX_EMPLOYEE_REFERENCE_LENGTH)
    .replace(/[<>\u0000-\u001f]/g, '?');
}

function shiftLookup(rows) {
  const byCode = new Map();
  for (const row of rows) {
    const code = normalizeRosterShiftCode(row.code);
    if (code) byCode.set(code, String(row.id));
  }
  return byCode;
}

function resolveShift(code, shiftsByCode) {
  if (OFF_SHIFT_CODES.includes(code)) return { shiftId: null, isOffDay: 1 };
  const shiftId = shiftsByCode.get(code);
  return shiftId ? { shiftId, isOffDay: 0 } : null;
}

function auditEvent(session, ctx, {
  action,
  periodKey,
  targetType,
  targetId,
  summary,
  metadata,
  occurredAt,
}) {
  const requestId = String(ctx?.requestId || randomId(16));
  return {
    id: `roster_${action.toLowerCase()}_${requestId}`,
    occurredAt,
    createdAt: occurredAt,
    actorUserId: session.userId,
    actorLabel: session.fullName,
    actorRole: session.role,
    action,
    targetType,
    targetId,
    requestId,
    summary,
    metadata,
    periodKey,
  };
}

function mutationFailed(error, ctx) {
  return unavailable(ctx);
}

function countImportCells(rows) {
  return rows.reduce((count, row) => {
    const shifts = row && typeof row === 'object' && !Array.isArray(row)
      ? row.shifts
      : null;
    if (!shifts || typeof shifts !== 'object' || Array.isArray(shifts)) return count;
    return count + Object.keys(shifts).length;
  }, 0);
}

function importPayloadError(rows, ctx) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return rpcFail('Tidak ada baris untuk diimport.', {
      status: 400,
      headers: responseHeaders(ctx),
    });
  }
  if (rows.length > MAX_IMPORT_ROWS || countImportCells(rows) > MAX_IMPORT_CELLS) {
    return rpcFail('Import roster melebihi batas 250 baris atau 7.750 sel.', {
      status: 413,
      headers: responseHeaders(ctx),
    });
  }
  return null;
}

function matchEmployee(lookupRows, empNum) {
  const byLegacyId = lookupRows.find((row) => String(row.legacy_id || '') === empNum);
  if (byLegacyId) return byLegacyId;
  return lookupRows.find((row) => String(row.employee_number || '') === empNum) || null;
}

function makeRosterEntry({
  employeeId,
  workDate,
  periodKey,
  shift,
  shiftCode,
  source,
  actorUserId,
  now,
}) {
  return {
    id: randomId(16),
    employeeId,
    workDate,
    periodKey,
    shiftId: shift.shiftId,
    shiftCode,
    isOffDay: shift.isOffDay,
    source,
    changedByUserId: actorUserId,
    createdAt: now,
    updatedAt: now,
  };
}

/** Implements legacy setShift(token, employeeId, dateStr, shiftCode). */
export async function handleSetShift(request, env, ctx, args) {
  const { session, response } = await rosterMutationSession(request, env, ctx);
  if (response) return response;

  const values = legacyArgs(args, 3);
  if (!values) return mutationArgsError(ctx);
  const [employeeIdValue, dateValue, shiftCodeValue] = values;
  const employeeId = normalizedText(employeeIdValue);
  if (!employeeId || employeeId.length > MAX_EMPLOYEE_REFERENCE_LENGTH) {
    return rpcFail('EmployeeID tidak valid.', { status: 400, headers: responseHeaders(ctx) });
  }
  if (!isRosterBusinessDate(dateValue)) {
    return rpcFail('Tanggal tidak valid.', { status: 400, headers: responseHeaders(ctx) });
  }
  const shiftCode = normalizeRosterShiftCode(shiftCodeValue);
  if (!shiftCode) {
    return rpcFail('Kode shift tidak valid.', { status: 400, headers: responseHeaders(ctx) });
  }

  const periodKey = rosterPeriodKeyForDate(dateValue);
  const nowValue = typeof ctx?.now === 'function' ? ctx.now() : new Date();
  const now = (nowValue instanceof Date ? nowValue : new Date(nowValue)).toISOString();

  try {
    const [employees, shifts] = await Promise.all([
      rosterEmployeeLookups(env),
      rosterShiftLookups(env),
    ]);
    const employee = employees.find((row) => String(row.legacy_id || '') === employeeId);
    if (!employee) {
      return rpcFail('Karyawan tidak ditemukan.', { status: 400, headers: responseHeaders(ctx) });
    }
    const shift = resolveShift(shiftCode, shiftLookup(shifts));
    if (!shift) {
      return rpcFail('Kode shift tidak terdaftar.', {
        status: 400,
        headers: responseHeaders(ctx),
      });
    }
    await persistRosterMutation(env, [makeRosterEntry({
      employeeId: employee.id,
      workDate: dateValue,
      periodKey,
      shift,
      shiftCode,
      source: 'manual',
      actorUserId: session.userId,
      now,
    })], auditEvent(session, ctx, {
      action: 'SET_ROSTER_SHIFT',
      periodKey,
      targetType: 'roster_entry',
      targetId: `${employeeId}@${dateValue}`,
      summary: 'Jadwal roster diperbarui.',
      metadata: { work_date: dateValue, shift_code: shiftCode, source: 'manual' },
      occurredAt: now,
    }));
    return rpcOk({ ok: true }, responseHeaders(ctx));
  } catch (error) {
    return mutationFailed(error, ctx);
  }
}

/** Implements legacy importRoster(token, period, rows) with bounded input and atomic D1 writes. */
export async function handleImportRoster(request, env, ctx, args) {
  const { session, response } = await rosterMutationSession(request, env, ctx);
  if (response) return response;

  const values = legacyArgs(args, 2);
  if (!values) return mutationArgsError(ctx);
  const [periodKey, rows] = values;
  const period = rosterPeriodFromKey(periodKey);
  if (!period) {
    return rpcFail('Periode tidak valid.', { status: 400, headers: responseHeaders(ctx) });
  }
  const payloadError = importPayloadError(rows, ctx);
  if (payloadError) return payloadError;

  const periodDates = new Set(period.dates);
  const skipped = [];
  const writes = [];
  let employeesMatched = 0;
  const nowValue = typeof ctx?.now === 'function' ? ctx.now() : new Date();
  const now = (nowValue instanceof Date ? nowValue : new Date(nowValue)).toISOString();

  try {
    const [employeeRows, shiftRows] = await Promise.all([
      rosterEmployeeLookups(env),
      rosterShiftLookups(env),
    ]);
    const shiftsByCode = shiftLookup(shiftRows);

    rows.forEach((row, rowIndex) => {
      const empNum = row && typeof row === 'object' && !Array.isArray(row)
        ? normalizedText(row.empNum)
        : '';
      if (!empNum) {
        skipped.push(`baris ${rowIndex + 1} (baris kosong)`);
        return;
      }
      if (empNum.length > MAX_EMPLOYEE_REFERENCE_LENGTH) {
        skipped.push(`${skippedLabel(empNum)} (EmployeeID/EmployeeNumber terlalu panjang)`);
        return;
      }

      const employee = matchEmployee(employeeRows, empNum);
      if (!employee) {
        skipped.push(skippedLabel(empNum));
        return;
      }
      employeesMatched += 1;

      const shifts = row.shifts;
      if (shifts === undefined || shifts === null) return;
      if (typeof shifts !== 'object' || Array.isArray(shifts)) {
        skipped.push(`${skippedLabel(empNum)} (format shift tidak valid)`);
        return;
      }

      for (const [dateStr, value] of Object.entries(shifts)) {
        // GAS ignores dates outside the 26th-to-25th period.
        if (!periodDates.has(dateStr)) continue;
        const rawCode = value === undefined ? '' : String(value).trim();
        if (!rawCode) continue;
        const shiftCode = normalizeRosterShiftCode(rawCode);
        const shift = shiftCode ? resolveShift(shiftCode, shiftsByCode) : null;
        if (!shift) {
          skipped.push(`${skippedLabel(empNum)}@${dateStr} (kode tidak valid)`);
          continue;
        }
        writes.push(makeRosterEntry({
          employeeId: employee.id,
          workDate: dateStr,
          periodKey,
          shift,
          shiftCode,
          source: 'import',
          actorUserId: session.userId,
          now,
        }));
      }
    });

    await persistRosterMutation(env, writes, auditEvent(session, ctx, {
      action: 'IMPORT_ROSTER',
      periodKey,
      targetType: 'roster_period',
      targetId: periodKey,
      summary: `Import roster: ${writes.length} sel untuk ${employeesMatched} baris karyawan.`,
      metadata: {
        period: periodKey,
        cells: writes.length,
        employees: employeesMatched,
        skipped_count: skipped.length,
      },
      occurredAt: now,
    }));

    return rpcOk({
      ok: true,
      cells: writes.length,
      employees: employeesMatched,
      skipped,
    }, responseHeaders(ctx));
  } catch (error) {
    return mutationFailed(error, ctx);
  }
}

/** Implements getRoster(token, month, year) with the original result shape. */
export async function handleGetRoster(request, env, ctx, args) {
  const session = await getSession(env, request);
  const denied = authorizationError(session, { permission: 'roster' });
  if (denied) {
    return rpcFail(denied, {
      status: session ? 403 : 401,
      headers: responseHeaders(ctx),
    });
  }

  const values = legacyArgs(args, 2);
  if (!values) return invalidArguments(ctx);
  const [monthIndex, year] = values;
  // Legacy AppState stores months as JavaScript indexes (0 = January). Keep
  // that RPC contract at the boundary while the domain helper uses 1–12.
  const period = Number.isInteger(monthIndex) && monthIndex >= 0 && monthIndex <= 11
    ? rosterPeriod(monthIndex + 1, year)
    : null;
  if (!period) return invalidArguments(ctx);

  const employeeId = session.role === 'Employee' ? session.employeeId : null;
  try {
    const [employees, entries] = await Promise.all([
      rosterEmployees(env, employeeId),
      rosterEntries(env, period, employeeId),
    ]);
    const dayIndex = new Map(period.dates.map((date, index) => [date, String(index + 1)]));
    const rowByEmployee = new Map(employees.map((employee) => [employee.EmployeeID, employee]));
    const daysByEmployee = new Map(employees.map((employee) => {
      const days = {};
      for (let index = 1; index <= period.dates.length; index += 1) days[index] = '';
      return [employee.EmployeeID, days];
    }));

    for (const entry of entries) {
      const key = dayIndex.get(entry.workDate);
      const days = daysByEmployee.get(entry.employeeId);
      if (key && days) days[key] = entry.shiftCode;
    }

    return rpcOk({
      daysInPeriod: period.dates.length,
      periodStart: period.periodStart,
      rows: employees.map((employee) => ({
        employee: rowByEmployee.get(employee.EmployeeID),
        days: daysByEmployee.get(employee.EmployeeID),
      })),
    }, responseHeaders(ctx));
  } catch {
    return unavailable(ctx);
  }
}

/** Implements getTodayRosterMap(token) for any authenticated legacy role. */
export async function handleGetTodayRosterMap(request, env, ctx, args) {
  const session = await getSession(env, request);
  if (!session) {
    return rpcFail('Sesi tidak valid atau kedaluwarsa.', {
      status: 401,
      headers: responseHeaders(ctx),
    });
  }

  if (!legacyArgs(args, 0)) return invalidArguments(ctx);

  try {
    const now = typeof ctx?.now === 'function' ? ctx.now() : new Date();
    return rpcOk(await todayRosterMap(env, { now }), responseHeaders(ctx));
  } catch {
    return unavailable(ctx);
  }
}
