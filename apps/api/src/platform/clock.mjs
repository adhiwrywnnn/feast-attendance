/**
 * Time helpers.
 *
 * Two representations, never mixed:
 *   - business dates  'YYYY-MM-DD', period keys 'YYYY-MM', times 'HH:MM'
 *   - operational timestamps, ISO 8601 UTC
 *
 * The business zone is a fixed +08:00 offset (see legacy-constants.mjs), so
 * every function here is pure and needs no timezone database.
 */

import { BUSINESS_UTC_OFFSET_MINUTES } from '../shared/legacy-constants.mjs';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** UTC now as an ISO 8601 instant with milliseconds. */
export function utcNowIso(now = new Date()) {
  return now.toISOString();
}

/** Today's business date in Asia/Makassar. */
export function businessDate(now = new Date()) {
  return toBusinessDate(now);
}

/** Current business period key 'YYYY-MM'. */
export function businessPeriodKey(now = new Date()) {
  return businessDate(now).slice(0, 7);
}

/** Shift a UTC instant into the business zone and format as 'YYYY-MM-DD'. */
export function toBusinessDate(instant) {
  const shifted = new Date(instant.getTime() + BUSINESS_UTC_OFFSET_MINUTES * MINUTE_MS);
  return shifted.toISOString().slice(0, 10);
}

/** Business-local clock time of a UTC instant, as 'HH:mm'. */
export function toBusinessTime(instant) {
  const shifted = new Date(instant.getTime() + BUSINESS_UTC_OFFSET_MINUTES * MINUTE_MS);
  return shifted.toISOString().slice(11, 16);
}

/**
 * Compose a business-local wall clock into a UTC instant.
 * `wall` is 'YYYY-MM-DD' plus an optional 'HH:mm[:ss]'.
 */
export function businessWallToUtc(dateStr, timeStr = '00:00') {
  const [h, m, s] = String(timeStr).split(':').map((p) => Number(p) || 0);
  const ms = Date.parse(`${dateStr}T00:00:00Z`) - BUSINESS_UTC_OFFSET_MINUTES * MINUTE_MS;
  return new Date(ms + (h * 3600 + m * 60 + s) * 1000);
}

/** Whole business days from a to b, inclusive. Returns 0 when b precedes a. */
export function businessDaysInclusive(dateA, dateB) {
  const a = Date.parse(`${dateA}T00:00:00Z`);
  const b = Date.parse(`${dateB}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0;
  return Math.round((b - a) / DAY_MS) + 1;
}

/** Add days to a business date string. */
export function addBusinessDays(dateStr, days) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Is 'HH:mm' a well-formed business clock value? */
export function isClockTime(value) {
  return typeof value === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
}

/** Is 'YYYY-MM-DD' a well-formed business date? */
export function isBusinessDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`));
}

/** Is 'YYYY-MM' a well-formed period key? */
export function isPeriodKey(value) {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/**
 * Does a shift cross midnight? The rule is derived from the times, not
 * from a hardcoded code list, because ShiftMaster is editable at runtime.
 */
export function isOvernightShift(startTime, endTime) {
  if (!isClockTime(startTime) || !isClockTime(endTime)) return false;
  return endTime <= startTime;
}
