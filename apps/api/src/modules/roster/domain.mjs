/** Pure helpers for the legacy 26th-to-25th roster period. */

const MIN_ROSTER_YEAR = 1900;
const MAX_ROSTER_YEAR = 9999;
const DAY_MS = 86_400_000;
const SAFE_SHIFT_CODE = /^[A-Z0-9._-]{1,10}$/;

function formatBusinessDate(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Build a roster period from JSON number arguments without local-time or
 * Date.parse timezone conversions. The label month ends on its 25th; the
 * period starts on the 26th of the preceding month.
 */
export function rosterPeriod(month, year) {
  if (!Number.isInteger(month) || month < 1 || month > 12
      || !Number.isInteger(year) || year < MIN_ROSTER_YEAR || year > MAX_ROSTER_YEAR) {
    return null;
  }

  const start = new Date(Date.UTC(year, month - 2, 26));
  const end = new Date(Date.UTC(year, month - 1, 25));
  const dates = [];
  for (let cursor = start.getTime(); cursor <= end.getTime(); cursor += DAY_MS) {
    dates.push(formatBusinessDate(new Date(cursor)));
  }

  return {
    periodStart: formatBusinessDate(start),
    periodEnd: formatBusinessDate(end),
    dates,
  };
}

/** Strict ISO business date validation (real Gregorian date, not Date.parse prefix matching). */
export function isRosterBusinessDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Normalize the legacy shift code contract without allowing arbitrary text. */
export function normalizeRosterShiftCode(value) {
  const code = String(value ?? '').trim().toUpperCase();
  return SAFE_SHIFT_CODE.test(code) ? code : null;
}

/** Build the legacy 26th-to-25th period from a YYYY-MM label. */
export function rosterPeriodFromKey(periodKey) {
  if (typeof periodKey !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodKey)) return null;
  const [year, month] = periodKey.split('-').map(Number);
  return rosterPeriod(month, year);
}

/** Resolve the label month for a business date in the 26th-to-25th calendar. */
export function rosterPeriodKeyForDate(dateStr) {
  if (!isRosterBusinessDate(dateStr)) return null;
  const [year, month, day] = dateStr.split('-').map(Number);
  const labelDate = new Date(Date.UTC(year, month - 1 + (day >= 26 ? 1 : 0), 1));
  const labelYear = labelDate.getUTCFullYear();
  const labelMonth = String(labelDate.getUTCMonth() + 1).padStart(2, '0');
  return `${String(labelYear).padStart(4, '0')}-${labelMonth}`;
}
