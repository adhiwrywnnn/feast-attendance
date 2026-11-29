/**
 * Shared retention calculations.
 *
 * Business dates use the Feast roster calendar: the period labelled YYYY-MM
 * starts on the 26th of the previous month and ends on the 25th of YYYY-MM.
 * Expiry timestamps are the start of a business day in Asia/Makassar (UTC+8),
 * represented as an ISO UTC instant so D1 comparisons remain deterministic.
 */

const MAKASSAR_OFFSET_HOURS = 8;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function dateParts(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.toISOString().slice(0, 10) !== value) return null;
  return { year, month, day };
}

function formatDate(date) {
  return date.toISOString().slice(0, 10);
}

export function isBusinessDate(value) {
  return Boolean(dateParts(value));
}

export function addCalendarDays(value, days) {
  const parts = dateParts(value);
  const amount = Number(days);
  if (!parts || !Number.isInteger(amount)) return null;
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + amount));
  return formatDate(date);
}

/** Return the YYYY-MM label used by the 26th-to-25th roster period. */
export function rosterPeriodKeyForDate(workDate) {
  const parts = dateParts(workDate);
  if (!parts) return null;
  const labelDate = new Date(Date.UTC(
    parts.year,
    parts.month - 1 + (parts.day >= 26 ? 1 : 0),
    1,
  ));
  return `${String(labelDate.getUTCFullYear()).padStart(4, '0')}-${String(labelDate.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Return the local-business date on which a roster period ends. */
export function rosterPeriodEndForDate(workDate) {
  const key = rosterPeriodKeyForDate(workDate);
  if (!key) return null;
  const [year, month] = key.split('-').map(Number);
  return formatDate(new Date(Date.UTC(year, month - 1, 25)));
}

/** Convert a Makassar local date at 00:00 into a UTC ISO timestamp. */
export function makassarMidnightIso(dateValue) {
  const parts = dateParts(dateValue);
  if (!parts) return null;
  return new Date(Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    -MAKASSAR_OFFSET_HOURS,
  )).toISOString();
}

/** Selfie and precise GPS expiry: period end plus 30 calendar days. */
export function attendanceRetentionExpiry(workDate, days = 30) {
  const periodEnd = rosterPeriodEndForDate(workDate);
  return periodEnd ? makassarMidnightIso(addCalendarDays(periodEnd, days)) : null;
}

/** Medical attachment expiry: one calendar year after approval. */
export function medicalRetentionExpiry(approvedAt) {
  const date = new Date(String(approvedAt || ''));
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getUTCFullYear() + 1;
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const result = new Date(date.getTime());
  result.setUTCFullYear(year, month, day);
  return result.toISOString();
}

/** Audit archive eligibility: five calendar years after the event. */
export function auditArchiveEligibleAt(occurredAt) {
  const date = new Date(String(occurredAt || ''));
  if (!Number.isFinite(date.getTime())) return null;
  const result = new Date(date.getTime());
  result.setUTCFullYear(result.getUTCFullYear() + 5);
  return result.toISOString();
}

export function isExpiredAt(expiresAt, now = new Date()) {
  const expiry = new Date(String(expiresAt || ''));
  const reference = now instanceof Date ? now : new Date(now);
  return Number.isFinite(expiry.getTime())
    && Number.isFinite(reference.getTime())
    && expiry.getTime() <= reference.getTime();
}
