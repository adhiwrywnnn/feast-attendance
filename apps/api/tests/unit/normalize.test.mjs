/**
 * Transform tests.
 *
 * Each case reproduces a specific legacy behaviour from the Apps Script
 * source, so a future rewrite that "cleans up" one of these will fail here
 * rather than silently changing migrated data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSheetDate, parseSheetTime, parsePeriodKey, parseSheetBoolean,
  parseSettingBoolean, parseSheetNumber, parseSheetInteger, toCents,
  normalizeUsername, normalizeName, normalizeShiftCode, normalizeText,
  normalizeAudience, isValidLegacyId, toBusinessDate, toBusinessTime,
} from '../../../../ops/data-migration/src/lib/normalize.mjs';

test('parseSheetDate accepts the shapes a Sheets export produces', () => {
  // Repaired text form.
  assert.equal(parseSheetDate('2026-10-01').value, '2026-10-01');
  // ISO instant, which toJsonSafe_ emits for a Date cell.
  assert.equal(parseSheetDate('2026-09-30T16:00:00.000Z').value, '2026-10-01');
  // Real Date object.
  assert.equal(parseSheetDate(new Date('2026-10-01T00:00:00Z')).value, '2026-10-01');
  // Sheets serial number (day 0 = 1899-12-30).
  assert.equal(parseSheetDate(46294).value, '2026-09-29');
  // Slash and dot separated, day first.
  assert.equal(parseSheetDate('01/10/2026').value, '2026-10-01');
  assert.equal(parseSheetDate('01.10.2026').value, '2026-10-01');
  // Blank is null, not a fabricated date.
  assert.equal(parseSheetDate('').value, null);
  assert.equal(parseSheetDate(null).value, null);
});

test('parseSheetDate flags ambiguity instead of resolving it silently', () => {
  const ambiguous = parseSheetDate('05/10/2026');
  assert.equal(ambiguous.anomaly.code, 'ambiguous_day_month_assumed_dd_mm_yyyy');
  assert.equal(ambiguous.value, '2026-10-05', 'day first, matching the business locale');

  const unambiguous = parseSheetDate('25/10/2026');
  assert.equal(unambiguous.anomaly, null, 'day 25 cannot be a month');
  assert.equal(unambiguous.value, '2026-10-25');
});

test('parseSheetDate reports month-only and unparsable values', () => {
  const monthOnly = parseSheetDate('2026-10');
  assert.equal(monthOnly.value, '2026-10-01');
  assert.equal(monthOnly.anomaly.code, 'month_only_date');

  const garbage = parseSheetDate('not a date');
  assert.equal(garbage.value, null);
  assert.equal(garbage.anomaly.code, 'unparsable_date');
});

test('parseSheetDate refuses a time-only value in a date column', () => {
  const result = parseSheetDate(0.5);
  assert.equal(result.value, null);
  assert.equal(result.anomaly.code, 'time_only_value_in_date_column');
});

test('parseSheetTime reproduces fmtTimeHHmm_ including the +30s nudge', () => {
  assert.equal(parseSheetTime('07:00').value, '07:00');
  assert.equal(parseSheetTime('7:00').value, '07:00');
  assert.equal(parseSheetTime('07:00:30').value, '07:01', 'rounds to the nearest minute');
  // A fraction of a day is a wall clock, so it is read without any zone shift.
  assert.equal(parseSheetTime(7 / 24).value, '07:00');
  assert.equal(parseSheetTime('').value, null);

  // A Date is interpreted exactly as legacy did: shifted into the business
  // zone, after a +30s nudge that rescues float rounding. Apps Script
  // receives a 07:00 sheet cell as 1899-12-29T23:00Z under a +08:00 script
  // timezone, which formats back to 07:00.
  assert.equal(parseSheetTime(new Date('1899-12-29T23:00:00.000Z')).value, '07:00');
  assert.equal(parseSheetTime(new Date('1899-12-29T22:59:59.999Z')).value, '07:00');
});

test('parseSheetTime assumes naive ISO is UTC, and says so', () => {
  const naive = parseSheetTime('2026-10-01T00:00:00');
  assert.equal(naive.anomaly.code, 'naive_iso_assumed_utc');
  assert.equal(naive.value, '08:00', 'UTC midnight is 08:00 in Asia/Makassar');

  const zoned = parseSheetTime('2026-10-01T00:00:00Z');
  assert.equal(zoned.anomaly, null);
  assert.equal(zoned.value, '08:00');
});

test('parseSheetTime passes an unparseable string through but flags it', () => {
  const result = parseSheetTime('setelah tengah malam');
  assert.equal(result.value, 'setelah tengah malam');
  assert.equal(result.anomaly.code, 'unparsable_time_passthrough');
});

test('parsePeriodKey handles a Date cell and a text cell identically', () => {
  assert.equal(parsePeriodKey('2026-10').value, '2026-10');
  assert.equal(parsePeriodKey('2026-10-01T00:00:00.000Z').value, '2026-10');
  // Sheets auto-converts 'YYYY-MM' typed text into a Date cell, which is why
  // periodStr_ exists at all.
  assert.equal(parsePeriodKey(new Date('2026-09-30T16:00:00.000Z')).value, '2026-10');
  assert.equal(parsePeriodKey('').value, null);
});

test('parseSheetBoolean honours recognised literals instead of legacy truthiness', () => {
  assert.equal(parseSheetBoolean(true).value, 1);
  assert.equal(parseSheetBoolean(false).value, 0);
  assert.equal(parseSheetBoolean('TRUE').value, 1);
  assert.equal(parseSheetBoolean('false').value, 0);
  assert.equal(parseSheetBoolean('').value, null);

  // Deliberate deviation: legacy truthiness would read "FALSE" as active.
  // That would hide an employee from the directory and from payroll, so the
  // literal is honoured instead.
  assert.equal(parseSheetBoolean('FALSE').value, 0);
  assert.equal(parseSheetBoolean('FALSE').anomaly, null);

  // A value that is not a recognised literal is still read as active, to
  // match legacy, but is reported rather than trusted.
  const ambiguous = parseSheetBoolean('maybe');
  assert.equal(ambiguous.value, 1);
  assert.equal(ambiguous.anomaly.code, 'ambiguous_boolean_read_as_active');
});

test('parseSettingBoolean matches the lowercased string comparison used for flags', () => {
  assert.equal(parseSettingBoolean(true).value, 'true');
  assert.equal(parseSettingBoolean('TRUE').value, 'true');
  assert.equal(parseSettingBoolean('False').value, 'false');
  assert.equal(parseSettingBoolean('').value, null);
});

test('parseSheetNumber handles the locale forms the payroll import produces', () => {
  assert.equal(parseSheetNumber(1234.5).value, 1234.5);
  assert.equal(parseSheetNumber('1234.5').value, 1234.5);
  assert.equal(parseSheetNumber('1.234,5').value, 1234.5);
  assert.equal(parseSheetNumber('1234,5').value, 1234.5);
  assert.equal(parseSheetNumber('1,234,567').value, 1234567);
  assert.equal(parseSheetNumber('').value, 0);
});

test('parseSheetNumber reads Indonesian dot grouping and flags the assumption', () => {
  // pdfNumLike_ reads '15.000' as 15, a 10000x error that lands in payroll
  // totals. Grouping is read instead, and the interpretation is reported.
  const grouped = parseSheetNumber('15.000');
  assert.equal(grouped.value, 15000);
  assert.equal(grouped.anomaly.code, 'indonesian_thousands_separator_assumed');

  assert.equal(parseSheetNumber('1.234.567').value, 1234567);

  // A one or two digit fraction is an ordinary decimal and is not flagged.
  assert.equal(parseSheetNumber('12.34').value, 12.34);
  assert.equal(parseSheetNumber('12.34').anomaly, null);
});

test('parseSheetNumber strips a currency prefix and reports it', () => {
  const result = parseSheetNumber('Rp 3.000.000');
  assert.equal(result.value, 3000000);
  assert.equal(result.anomaly.code, 'currency_prefix_stripped');

  assert.equal(parseSheetNumber('(500)').value, -500);
});

test('parseSheetNumber reports unparsable values instead of coercing to zero', () => {
  const result = parseSheetNumber('abc');
  assert.equal(result.value, null);
  assert.equal(result.anomaly.code, 'unparsable_number');
});

test('toCents is the money representation used by every D1 amount column', () => {
  assert.equal(toCents(1234.5), 123450);
  assert.equal(toCents(0), 0);
  assert.equal(toCents(NaN), null);
  assert.equal(toCents(1234.567), 123457, 'rounds half away from zero');
});

test('parseSheetInteger rounds and rejects unusable years', () => {
  assert.equal(parseSheetInteger('12').value, 12);
  assert.equal(parseSheetInteger(12.7).value, 13);
  assert.equal(parseSheetInteger('').value, 0);
});

test('normalizers match the legacy comparison rules', () => {
  assert.equal(normalizeUsername('  Admin  '), 'admin');
  assert.equal(normalizeName('  Dapur   Utama '), 'dapur utama');
  assert.equal(normalizeShiftCode(' m1 '), 'M1');
  assert.equal(normalizeText('  a   b '), 'a b');
  assert.equal(normalizeText(''), null);
});

test('isValidLegacyId accepts the genId shape and rejects junk', () => {
  assert.ok(isValidLegacyId('EMP-A1B2C3D4'));
  assert.ok(isValidLegacyId('FU-1001'));
  assert.ok(!isValidLegacyId(''));
  assert.ok(!isValidLegacyId('has space'));
  assert.ok(!isValidLegacyId('a'.repeat(80)));
});

test('normalizeAudience keeps the dual legacy shape queryable', () => {
  assert.equal(normalizeAudience('ALL').value, '"ALL"');
  assert.equal(normalizeAudience('').value, '"ALL"');
  assert.equal(normalizeAudience('["Dapur","Layanan"]').value, '["Dapur","Layanan"]');
  const wrapped = normalizeAudience('Dapur');
  assert.equal(wrapped.value, '["Dapur"]');
  assert.equal(wrapped.anomaly.code, 'audience_plain_text_wrapped_as_array');
});

test('business zone helpers use a fixed +08:00 offset', () => {
  // 2026-10-01T17:00:00Z is already 2026-10-02 in Bali.
  assert.equal(toBusinessDate(new Date('2026-10-01T17:00:00Z')), '2026-10-02');
  assert.equal(toBusinessTime(new Date('2026-10-01T17:00:00Z')), '01:00');
});
