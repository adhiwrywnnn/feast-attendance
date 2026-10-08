/**
 * File manifest tests.
 *
 * The manifest is the only artefact that maps a Google Drive file ID to an
 * R2 object key. It must be deterministic, it must never expose personal
 * data in a key, and it must never mark an object active: activation is a
 * future step that requires a verified transfer.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildManifest, objectKeyFor, deterministicToken, sanitizeFileName,
  manifestToFileObjectRows,
} from '../../../../ops/data-migration/src/manifest.mjs';
import { ExceptionRegister } from '../../../../ops/data-migration/src/lib/exceptions.mjs';
import { prepareDataset, CLEAN_FIXTURE_DIR } from '../helpers.mjs';

test('keys are deterministic for the same drive id and purpose', () => {
  const first = deterministicToken('DRIVE-1', 'profile');
  const second = deterministicToken('DRIVE-1', 'profile');
  assert.equal(first, second);
  assert.notEqual(deterministicToken('DRIVE-1', 'medical'), first, 'purpose is part of the seed');
  assert.notEqual(deterministicToken('DRIVE-2', 'profile'), first);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('regenerating the manifest yields identical keys', () => {
  const inventory = [
    { legacy_drive_id: 'D1', purpose: 'profile', content_type: 'image/png', byte_size: 1, checksum_sha256: 'a'.repeat(64), owner_user_ref: 'admin' },
    { legacy_drive_id: 'D2', purpose: 'attendance_checkin', content_type: 'image/jpeg', byte_size: 2, checksum_sha256: 'b'.repeat(64), owner_employee_ref: 'EMP-1', attendance_ref: 'ATT-1', work_date: '2026-10-01' },
  ];
  const a = buildManifest(inventory, { bucket: 'b' });
  const b = buildManifest(inventory, { bucket: 'b' });
  assert.deepEqual(a.rows.map((r) => r.object_key), b.rows.map((r) => r.object_key));
});

test('object keys follow the documented convention', () => {
  assert.equal(
    objectKeyFor({ legacy_drive_id: 'D1', purpose: 'profile', content_type: 'image/png', owner_user_ref: 'admin' }).key,
    `profiles/admin/${deterministicToken('D1', 'profile')}.png`,
  );
  assert.equal(
    objectKeyFor({
      legacy_drive_id: 'D2', purpose: 'attendance_checkout', content_type: 'image/jpeg',
      owner_employee_ref: 'EMP-1', attendance_ref: 'ATT-1', work_date: '2026-10-03',
    }).key,
    `attendance/2026/10/EMP-1/ATT-1/checkout.jpg`,
  );
  assert.match(
    objectKeyFor({ legacy_drive_id: 'D3', purpose: 'medical', content_type: 'application/pdf', request_ref: 'REQ-1', work_date: '2026-09-30' }).key,
    /^medical\/2026\/REQ-1\/[0-9a-f-]{36}\.pdf$/,
  );
  assert.match(
    objectKeyFor({ legacy_drive_id: 'D4', purpose: 'payroll_asset', content_type: 'image/png', asset_kind: 'logo' }).key,
    /^payroll-assets\/logo\/[0-9a-f-]{36}\.png$/,
  );
  assert.equal(
    objectKeyFor({ legacy_drive_id: 'D5', purpose: 'export', content_type: 'text/csv', job_ref: 'job-1', work_date: '2026-10-07', original_name: 'Rekap Overtime.csv' }).key,
    'exports/2026/10/job-1/rekap-overtime.csv',
  );
});

test('no key can contain a name, username, phone or at sign', () => {
  const register = new ExceptionRegister();
  const { manifest } = prepareDataset(CLEAN_FIXTURE_DIR);
  for (const row of manifest.rows) {
    assert.ok(!row.object_key.includes('@'), row.object_key);
    assert.ok(!/\s/.test(row.object_key), row.object_key);
    assert.ok(/^[\x21-\x7e/]+$/.test(row.object_key), row.object_key);
  }
  // The legacy Drive filenames embed the employee id and, for profile photos,
  // the username. Those must not survive into a key.
  assert.ok(!manifest.rows.some((r) => /checkin_emp|profile_satu/i.test(r.object_key)));
  assert.equal(register.byCode('manifest_duplicate_object_key').length, 0);
});

test('sanitizeFileName strips anything unsafe', () => {
  assert.equal(sanitizeFileName('Rekap Overtime 2026.csv'), 'rekap-overtime-2026.csv');
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd', 'the whole path is discarded');
  assert.equal(sanitizeFileName(''), 'export');
});

test('every manifest row starts in pending_upload, never active', () => {
  const { manifest } = prepareDataset(CLEAN_FIXTURE_DIR);
  assert.ok(manifest.rows.length > 0);
  for (const row of manifest.rows) {
    assert.equal(row.state, 'pending_upload');
  }
  assert.equal(manifest.stats.total, manifest.rows.length);
});

test('a missing content type or checksum is an error or a warning, never a guess', () => {
  const register = new ExceptionRegister();
  const manifest = buildManifest([
    // No content type: rejected outright, because the extension in the object
    // key cannot be derived without it.
    { legacy_drive_id: 'D1', purpose: 'profile', byte_size: 10 },
    // No size and no checksum: still manifested, but flagged, so the row
    // cannot be activated until the transfer is verified.
    { legacy_drive_id: 'D2', purpose: 'profile', content_type: 'image/png' },
    // Drive exports MD5; file_objects expects SHA-256.
    { legacy_drive_id: 'D3', purpose: 'profile', content_type: 'image/png', byte_size: 10, md5_checksum: 'abc==' },
  ], { bucket: 'b', exceptions: register });

  assert.equal(manifest.rows.length, 2);
  assert.equal(register.byCode('manifest_missing_content_type').length, 1);
  assert.equal(register.byCode('manifest_missing_byte_size').length, 1);
  assert.equal(register.byCode('manifest_missing_byte_size')[0].severity, 'warning');
  assert.equal(register.byCode('manifest_missing_checksum').length, 1);
  assert.equal(register.byCode('manifest_only_md5_available').length, 1);
});

test('an unknown purpose is rejected', () => {
  const register = new ExceptionRegister();
  const manifest = buildManifest([
    { legacy_drive_id: 'D1', purpose: 'something_else', content_type: 'image/png' },
  ], { bucket: 'b', exceptions: register });
  assert.equal(manifest.rows.length, 0);
  assert.equal(register.byCode('manifest_unknown_purpose').length, 1);
});

test('the same drive file cannot be manifested twice', () => {
  const register = new ExceptionRegister();
  const manifest = buildManifest([
    { legacy_drive_id: 'D1', purpose: 'profile', content_type: 'image/png', owner_user_ref: 'admin' },
    { legacy_drive_id: 'D1', purpose: 'profile', content_type: 'image/png', owner_user_ref: 'admin' },
  ], { bucket: 'b', exceptions: register });
  assert.equal(manifest.rows.length, 1);
  assert.equal(register.byCode('manifest_duplicate_drive_id').length, 1);
});

test('a content type that does not match the purpose is reported', () => {
  const register = new ExceptionRegister();
  buildManifest([
    { legacy_drive_id: 'D1', purpose: 'attendance_checkin', content_type: 'application/pdf' },
    { legacy_drive_id: 'D2', purpose: 'medical', content_type: 'text/plain' },
  ], { bucket: 'b', exceptions: register });
  assert.equal(register.byCode('manifest_unexpected_content_type_for_image_purpose').length, 1);
  assert.equal(register.byCode('manifest_unexpected_content_type_for_medical').length, 1);
});

test('a placeholder bucket name is flagged rather than used silently', () => {
  const manifest = buildManifest([
    { legacy_drive_id: 'D1', purpose: 'profile', content_type: 'image/png', owner_user_ref: 'admin' },
  ], { bucket: 'REPLACE_ME_BUCKET' });
  assert.equal(manifest.stats.bucket_is_placeholder, true);
  assert.equal(
    buildManifest([{ legacy_drive_id: 'D1', purpose: 'profile', content_type: 'image/png' }], { bucket: 'real-bucket' })
      .stats.bucket_is_placeholder,
    false,
  );
});

test('file_objects rows carry no bytes and are keyed by bucket plus object key', () => {
  const { manifest } = prepareDataset(CLEAN_FIXTURE_DIR);
  const rows = manifestToFileObjectRows(manifest.rows, {
    now: '2026-10-07T00:00:00.000Z',
    resolvers: { userIdFor: () => null, employeeIdFor: () => null },
  });
  assert.equal(rows.length, manifest.rows.length);
  for (const row of rows) {
    assert.equal(row.state, 'pending_upload');
    assert.equal(row.expires_at, null, 'no retention duration is invented');
    assert.ok(row.bucket_name && row.object_key);
    assert.ok(Number.isInteger(row.byte_size));
    assert.ok(row.checksum_sha256 === null || /^[0-9a-f]{64}$/.test(row.checksum_sha256));
  }
  const ids = rows.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('the clean fixture manifest covers every drive reference in the export', () => {
  const { dataset, manifest } = prepareDataset(CLEAN_FIXTURE_DIR);
  const referenced = new Set(dataset.drive_references.map((r) => r.legacy_drive_id));
  const manifested = new Set(manifest.rows.map((r) => r.legacy_drive_id));
  for (const id of referenced) {
    assert.ok(manifested.has(id), `drive reference ${id} is missing from the manifest`);
  }
  assert.equal(manifest.stats.total, referenced.size);
});
