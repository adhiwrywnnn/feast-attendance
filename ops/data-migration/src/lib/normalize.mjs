/**
 * Explicit value transforms.
 *
 * Every function returns { value, anomaly } instead of a bare value.
 * A transform that cannot produce a trustworthy value reports an anomaly
 * code; the caller routes that into the exception register. Nothing here
 * silently discards input, and nothing here guesses without saying so.
 *
 * The legacy semantics being reproduced come from:
 *   fmtDateOnly   SheetService.gs:551-555  (script tz 'Asia/Makassar')
 *   fmtTimeHHmm_  SheetService.gs:63-92    (+30s truncation, naive UTC ISO)
 *   periodStr_    SheetService.gs:288-299  ('YYYY-MM' from Date or text)
 *   pdfNumLike_   PayrollService.gs:70-81  (locale number heuristic)
 *   Active        bare truthiness          (Config.gs:40-55, consumers)
 *   Settings flags  String(...).toLowerCase() === 'true'
 */

/** Sheets' day zero for serial numbers. */
const SHEETS_EPOCH_MS = Date.UTC(1899, 11, 30);

export const BUSINESS_OFFSET_MINUTES = 480; // Asia/Makassar, UTC+8, no DST

const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function blank(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function anomalyResult(value, code, detail) {
  return { value, anomaly: code ? { code, detail: detail ?? null } : null };
}

/**
 * Sheets date cell -> 'YYYY-MM-DD' in the business zone.
 *
 * Accepts: real Date, ISO string (with or without offset), 'YYYY-MM-DD',
 * 'YYYY/MM/DD', 'DD-MM-YYYY', 'DD/MM/YYYY', 'D.M.YYYY', a Sheets serial
 * number, or 'YYYY-MM' (month precision only, flagged).
 *
 * Day/month order: the business locale is Indonesian, so DD/MM wins. When
 * both components are <= 12 the value is genuinely ambiguous, so it is
 * flagged for human review rather than resolved silently.
 */
export function parseSheetDate(input, { column = null } = {}) {
  if (blank(input)) return anomalyResult(null, null);

  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      return anomalyResult(null, 'invalid_date_object', { column, raw: String(input) });
    }
    return anomalyResult(toBusinessDate(input), null);
  }

  if (typeof input === 'number' && Number.isFinite(input)) {
    if (input > 0 && input < 1) {
      return anomalyResult(null, 'time_only_value_in_date_column', { column, raw: input });
    }
    const ms = SHEETS_EPOCH_MS + Math.round(input * 86_400_000);
    return anomalyResult(toBusinessDate(new Date(ms)), serialAnomaly(input, column));
  }

  const text = String(input).trim();

  // Bare month precision, e.g. a Period cell that Sheets auto-converted.
  const monthOnly = /^(\d{4})-(\d{2})$/.exec(text);
  if (monthOnly) {
    return anomalyResult(`${monthOnly[1]}-${monthOnly[2]}-01`, 'month_only_date', { column, raw: text });
  }

  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (iso) {
    const hasZone = Boolean(iso[7]);
    const instant = Date.parse(
      `${iso[1]}-${iso[2]}-${iso[3]}T${iso[4] || '00'}:${iso[5] || '00'}:${iso[6] || '00'}${hasZone ? (iso[7] === 'Z' ? 'Z' : normalizeOffset(iso[7])) : 'Z'}`,
    );
    if (!Number.isFinite(instant)) {
      return anomalyResult(null, 'unparsable_date', { column, raw: text });
    }
    return anomalyResult(
      toBusinessDate(new Date(instant)),
      hasZone || !iso[4] ? null : 'datetime_assumed_utc',
      hasZone || !iso[4] ? null : { column, raw: text },
    );
  }

  const separated = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  if (separated) {
    const first = Number(separated[1]);
    const second = Number(separated[2]);
    const year = Number(separated[3]);
    // Indonesian business locale: day first.
    const day = first;
    const month = second;
    const ambiguous = first <= 12 && second <= 12;
    const composed = `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      return anomalyResult(null, 'out_of_range_date', { column, raw: text });
    }
    return anomalyResult(composed, ambiguous ? 'ambiguous_day_month_assumed_dd_mm_yyyy' : null, { column, raw: text });
  }

  return anomalyResult(null, 'unparsable_date', { column, raw: text });
}

/**
 * Sheets time cell -> 'HH:mm' in the business zone.
 *
 * Reproduces fmtTimeHHmm_, including its deliberate +30s nudge that
 * rescues float rounding ("07:00" read back as 06:59:59.999).
 * An unparseable string is passed through verbatim with an anomaly, because
 * the legacy system also passes it through and a report that hides the
 * original text is worse than one that flags it.
 */
export function parseSheetTime(input, { column = null } = {}) {
  if (blank(input)) return anomalyResult(null, null);

  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      return anomalyResult(null, 'invalid_time_object', { column, raw: String(input) });
    }
    const shifted = new Date(input.getTime() + 30_000);
    return anomalyResult(toBusinessTime(shifted), null);
  }

  if (typeof input === 'number' && Number.isFinite(input)) {
    // Fraction of a day, e.g. 0.291666 -> 07:00.
    const seconds = Math.round(input * 86_400 + 30);
    const total = ((seconds % 86_400) + 86_400) % 86_400;
    const h = Math.floor(total / 3600) % 24;
    const m = Math.floor((total % 3600) / 60);
    const anomaly = input >= 1 ? 'time_from_date_serial_needs_review' : null;
    return anomalyResult(`${pad2(h)}:${pad2(m)}`, anomaly, anomaly ? { column, raw: input } : null);
  }

  const text = String(input).trim();

  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (clock) {
    const totalMinutes = Math.round(
      (Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3] || 0)) / 60,
    ) % 1440;
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return anomalyResult(`${pad2(h)}:${pad2(m)}`, null);
  }

  const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (iso) {
    const hasZone = Boolean(iso[5]);
    const instant = Date.parse(
      `${iso[1]}T${iso[2]}:${iso[3]}:${iso[4] || '00'}${hasZone ? (iso[5] === 'Z' ? 'Z' : normalizeOffset(iso[5])) : 'Z'}`,
    );
    if (!Number.isFinite(instant)) {
      return anomalyResult(text, 'unparsable_time_passthrough', { column, raw: text });
    }
    // Legacy assumes naive ISO is UTC; reproduced here, and flagged.
    return anomalyResult(
      toBusinessTime(new Date(instant)),
      hasZone ? null : 'naive_iso_assumed_utc',
      hasZone ? null : { column, raw: text },
    );
  }

  return anomalyResult(text, 'unparsable_time_passthrough', { column, raw: text });
}

/** Sheets period cell -> 'YYYY-MM'. */
export function parsePeriodKey(input, { column = null } = {}) {
  if (blank(input)) return anomalyResult(null, null);

  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      return anomalyResult(null, 'invalid_period_object', { column, raw: String(input) });
    }
    return anomalyResult(toBusinessDate(input).slice(0, 7), null);
  }

  if (typeof input === 'number' && Number.isFinite(input)) {
    const ms = SHEETS_EPOCH_MS + Math.round(input * 86_400_000);
    return anomalyResult(toBusinessDate(new Date(ms)).slice(0, 7), serialAnomaly(input, column));
  }

  const text = String(input).trim();
  const iso = /^(\d{4})-(\d{2})/.exec(text);
  if (iso) return anomalyResult(`${iso[1]}-${iso[2]}`, null);

  const parsed = parseSheetDate(text, { column });
  if (parsed.value) return { value: parsed.value.slice(0, 7), anomaly: parsed.anomaly };
  return anomalyResult(null, parsed.anomaly?.code || 'unparsable_period', { column, raw: text });
}

/**
 * Boolean handling for an `Active`-style column.
 *
 * The legacy code uses bare truthiness, which would read the string "FALSE"
 * as active. Recognised boolean literals are honoured here instead, because
 * reading "FALSE" as active is never what an operator meant and this column
 * gates directory listings and payroll visibility.
 *
 * A value that is not a recognised literal is read as active, matching the
 * legacy truthiness, but is flagged, because at that point the importer is
 * guessing.
 */
export function parseSheetBoolean(input, { column = null } = {}) {
  if (input === null || input === undefined || input === '') return anomalyResult(null, null);
  if (typeof input === 'boolean') return anomalyResult(input ? 1 : 0, null);
  if (typeof input === 'number') return anomalyResult(input === 0 ? 0 : 1, null);

  const text = String(input).trim().toLowerCase();
  if (text === 'true' || text === '1' || text === 'yes' || text === 'y' || text === 'active') {
    return anomalyResult(1, null);
  }
  if (text === 'false' || text === '0' || text === 'no' || text === 'n' || text === 'inactive') {
    return anomalyResult(0, null);
  }
  // Legacy truthiness says true; flag it because the value is ambiguous.
  return anomalyResult(1, 'ambiguous_boolean_read_as_active', { column, raw: String(input) });
}

/** Settings flags are compared as lowercased text, unlike Active columns. */
export function parseSettingBoolean(input) {
  if (input === null || input === undefined) return anomalyResult(null, null);
  if (typeof input === 'boolean') return anomalyResult(input ? 'true' : 'false', null);
  const text = String(input).trim().toLowerCase();
  if (text === '') return anomalyResult(null, null);
  return anomalyResult(text, null);
}

/**
 * Number parse, extending pdfNumLike_.
 *
 * One deliberate deviation from the legacy parser: a dot-only string whose
 * dots group digits in threes (`15.000`, `1.234.567`) is read as Indonesian
 * thousands grouping, not as a decimal. The legacy code path returns 15 for
 * '15.000' because `Number('15.000')` stops at the second dot; that is a
 * 10000x error and it lands in payroll totals.
 *
 * Reading it as grouping is the right call for this system: IDR amounts with
 * three decimal places do not occur, whereas an operator pasting a formatted
 * number does. Every such cell is still reported, so a reviewer can see the
 * interpretation and a payroll reconciliation drift would surface anything
 * genuinely wrong.
 *
 * Formats accepted:
 *   1234.5        plain decimal
 *   1.234,5       European grouping
 *   1,234,567     comma grouping
 *   15.000        Indonesian dot grouping (flagged)
 *   1,5           comma decimal
 *   Rp 3.000.000  currency prefix, stripped and flagged
 *   (500)         negative in parentheses
 */
export function parseSheetNumber(input, { column = null } = {}) {
  if (blank(input)) return anomalyResult(0, null);

  if (typeof input === 'number') {
    if (Number.isNaN(input)) return anomalyResult(null, 'nan_number', { column, raw: String(input) });
    if (!Number.isFinite(input)) return anomalyResult(null, 'non_finite_number', { column, raw: String(input) });
    return anomalyResult(input, null);
  }

  let text = String(input).trim().replace(/\s/g, '');
  let currencyStripped = false;
  if (/^(rp|idr)\.?\d/i.test(text)) {
    text = text.replace(/^(rp|idr)\.?/i, '');
    currencyStripped = true;
  }
  if (!text) return anomalyResult(0, currencyStripped ? 'currency_prefix_stripped' : null,
    currencyStripped ? { column, raw: String(input) } : null);

  let negative = false;
  if (text.startsWith('(') && text.endsWith(')')) {
    negative = true;
    text = text.slice(1, -1);
  }

  const hasDot = text.includes('.');
  const hasComma = text.includes(',');
  let normalized;
  let assumedGrouping = false;

  if (hasDot && hasComma) {
    normalized = text.lastIndexOf(',') > text.lastIndexOf('.')
      ? text.replace(/\./g, '').replace(',', '.')
      : text.replace(/,/g, '');
  } else if (hasComma) {
    normalized = text.split(',').length > 2 ? text.replace(/,/g, '') : text.replace(',', '.');
  } else if (hasDot && /^\d{1,3}(\.\d{3})+$/.test(text)) {
    // Indonesian dot grouping. See the deviation note above.
    normalized = text.replace(/\./g, '');
    assumedGrouping = true;
  } else {
    normalized = text;
  }

  const numeric = Number(negative ? `-${normalized}` : normalized);
  if (!Number.isFinite(numeric)) {
    return anomalyResult(null, 'unparsable_number', { column, raw: String(input) });
  }

  const anomaly = currencyStripped
    ? 'currency_prefix_stripped'
    : assumedGrouping
      ? 'indonesian_thousands_separator_assumed'
      : null;

  return anomalyResult(numeric, anomaly, anomaly ? { column, raw: String(input) } : null);
}

/** Integer minor units. All money columns in D1 are stored this way. */
export function toCents(amount) {
  if (!Number.isFinite(amount)) return null;
  return Math.round(amount * 100);
}

/** Days from a numeric cell, defaulting to 0 like the legacy writer does. */
export function parseSheetInteger(input, { column = null } = {}) {
  const parsed = parseSheetNumber(input, { column });
  if (parsed.value === null) return anomalyResult(null, parsed.anomaly?.code || 'unparsable_integer', parsed.anomaly?.detail || { column, raw: String(input) });
  return anomalyResult(Math.round(parsed.value), parsed.anomaly, parsed.anomaly?.detail);
}

/** Trim and collapse internal whitespace. */
export function normalizeText(value) {
  if (blank(value)) return null;
  return String(value).trim().replace(/\s+/g, ' ');
}

/** Usernames are compared lowercased and trimmed (AdminService.gs:12). */
export function normalizeUsername(value) {
  const text = normalizeText(value);
  return text ? text.toLowerCase() : null;
}

/** Case-insensitive, whitespace-collapsed name for unique-name indexes. */
export function normalizeName(value) {
  const text = normalizeText(value);
  return text ? text.toLowerCase() : null;
}

/** Shift codes are uppercased and length-limited by the legacy validator. */
export function normalizeShiftCode(value) {
  const text = normalizeText(value);
  return text ? text.toUpperCase() : null;
}

/** Is this string usable as a legacy/business identifier? */
export function isValidLegacyId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** Bank fields are stored as one legacy string 'bank - account'. */
export function parseBankTransfer(value) {
  const text = normalizeText(value);
  if (!text) return anomalyResult(null, null);
  return anomalyResult(text, null);
}

/** Audience is either the literal 'ALL' or a JSON array of departments. */
export function normalizeAudience(value) {
  const text = normalizeText(value);
  if (!text) return anomalyResult('"ALL"', null);
  if (text === 'ALL') return anomalyResult('"ALL"', null);
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return anomalyResult(JSON.stringify(parsed), null);
    } catch {
      return anomalyResult('"ALL"', 'unparsable_audience_json_defaulted_to_all', { raw: text });
    }
  }
  return anomalyResult(JSON.stringify([text]), 'audience_plain_text_wrapped_as_array', { raw: text });
}

// --- helpers -------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, '0');
}
function pad4(n) {
  return String(n).padStart(4, '0');
}
function normalizeOffset(offset) {
  return offset.includes(':') ? offset : `${offset.slice(0, 3)}:${offset.slice(3)}`;
}
function serialAnomaly(value, column) {
  const rounded = Math.round(value);
  if (Math.abs(value - rounded) > 1e-9) {
    return { code: 'date_serial_with_fraction', detail: { column, raw: value } };
  }
  return null;
}

/** Shift a UTC instant to the business zone and format as 'YYYY-MM-DD'. */
export function toBusinessDate(instant) {
  const shifted = new Date(instant.getTime() + BUSINESS_OFFSET_MINUTES * 60_000);
  return shifted.toISOString().slice(0, 10);
}

/** Business-zone clock time of a UTC instant, 'HH:mm'. */
export function toBusinessTime(instant) {
  const shifted = new Date(instant.getTime() + BUSINESS_OFFSET_MINUTES * 60_000);
  return shifted.toISOString().slice(11, 16);
}
